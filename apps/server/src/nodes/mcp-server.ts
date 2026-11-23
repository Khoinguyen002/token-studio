import crypto from "node:crypto";
import type { NodeMcpConfig, PermissionMode } from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import { NodeHub, NodeOfflineError, NodeTimeoutError, nodePathError, parseDirList } from "./hub.js";
import type { NodeStore } from "./store.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_NODE_MCP_TOKEN";
const FS_TIMEOUT_MS = 30_000;
const EXEC_TIMEOUT_MS = 120_000;

interface NodeMcpTurnContext {
  token: string;
  sessionId: string;
  turnId: string;
  nodeId: string;
  nodeName: string;
  permissionMode: PermissionMode;
  graceTimer?: NodeJS.Timeout;
}

const PathArgs = z.object({ path: z.string().max(4096) });
const WriteArgs = z.object({ path: z.string().min(1).max(4096), content: z.string().max(4 * 1024 * 1024) });
const ExecArgs = z.object({ command: z.string().min(1).max(20_000), cwd: z.string().max(4096).optional() });

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
function mcpToolOk(payload: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}
function mcpToolErr(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * MCP bridge: the VPS-side codex CLI talks MCP over HTTP to this server;
 * each tool call is translated into a tunnel command executed by the node
 * script on the user's machine. The node itself never speaks MCP.
 */
export class NodeMcpServer {
  private readonly portProvider: () => number;
  private readonly store: NodeStore;
  private readonly hub: NodeHub;
  private readonly tokens = new Map<string, NodeMcpTurnContext>();

  constructor(opts: { portProvider: () => number; store: NodeStore; hub: NodeHub }) {
    this.portProvider = opts.portProvider;
    this.store = opts.store;
    this.hub = opts.hub;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    nodeId: string;
    nodeName: string;
    permissionMode: PermissionMode;
  }): NodeMcpConfig {
    const token = `node-mcp-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, { token, ...params });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/node-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
      nodeName: params.nodeName,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => this.tokens.delete(token), MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    return [...this.tokens.values()].map((e) => ({
      value: e.token,
      mask: `node-mcp-…${e.token.slice(-4)}`,
    }));
  }

  disposeAll(): void {
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
  }

  private toolDefinitions(permissionMode: PermissionMode) {
    const readOnly = permissionMode === "plan";
    const tools: Array<Record<string, unknown>> = [
      {
        name: "node_list",
        description: "List a directory on the remote node. Paths are relative to the node root; \"\" = root.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "Relative directory path (\"\" for root)" } },
          required: ["path"],
        },
      },
      {
        name: "node_read",
        description: "Read a text file (<=2MB) on the remote node. Returns UTF-8 content.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "Relative file path" } },
          required: ["path"],
        },
      },
    ];
    if (readOnly) return tools;
    tools.push(
      {
        name: "node_write",
        description: "Write/overwrite a text file on the remote node (creates parent dirs). Use for ALL file edits on the node.",
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path" },
            content: { type: "string", description: "Full new file content (UTF-8)" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "node_mkdir",
        description: "Create a directory (recursive) on the remote node.",
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "node_delete",
        description: "Delete a file or directory (recursive) on the remote node. Destructive — confirm intent with the user first.",
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "node_exec",
        description: "Run a shell command ON THE REMOTE NODE (bash on Linux/macOS, cmd.exe on Windows). Returns combined output + exit code. Use for ALL shell work on the node (builds, git, tests...). Output capped at 1MB; server timeout 120s.",
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: "Shell command text" },
            cwd: { type: "string", description: "Relative working directory (default node root)" },
          },
          required: ["command"],
        },
      },
    );
    return tools;
  }

  private async runOp(
    ctx: NodeMcpTurnContext,
    op: "list" | "read" | "write" | "mkdir" | "delete" | "exec",
    path: string,
    cwd: string,
    body: Buffer | null,
    timeoutMs: number,
  ) {
    const node = this.store.getById(ctx.nodeId);
    if (!node) return mcpToolErr(`Node "${ctx.nodeName}" no longer exists on the server.`);
    try {
      const result = await this.hub.enqueue(ctx.nodeId, node.lastSeenAt, { op, path, cwd, body }, timeoutMs);
      if (!result.ok) return mcpToolErr(result.body.toString("utf8") || `${op} failed on node`);
      return result;
    } catch (err) {
      if (err instanceof NodeOfflineError) {
        return mcpToolErr(`Node "${ctx.nodeName}" is offline. Ask the user to run the connect command on that machine.`);
      }
      if (err instanceof NodeTimeoutError) return mcpToolErr(err.message);
      return mcpToolErr(err instanceof Error ? err.message : String(err));
    }
  }

  private async handleToolCall(ctx: NodeMcpTurnContext, name: string, args: unknown) {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (name) {
      case "node_list": {
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const p = parsed.data.path;
        const pe = nodePathError(p, true);
        if (pe) return mcpToolErr(pe);
        const r = await this.runOp(ctx, "list", p, "", null, FS_TIMEOUT_MS);
        if ("isError" in r) return r;
        return mcpToolOk({ path: p, entries: parseDirList(r.body, p) });
      }
      case "node_read": {
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const pe = nodePathError(parsed.data.path, false);
        if (pe) return mcpToolErr(pe);
        const r = await this.runOp(ctx, "read", parsed.data.path, "", null, FS_TIMEOUT_MS);
        if ("isError" in r) return r;
        return mcpToolOk({
          path: parsed.data.path,
          size: r.body.length,
          mtimeMs: r.mtimeMs ?? 0,
          content: r.body.toString("utf8"),
        });
      }
      case "node_write": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = WriteArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path + content required");
        const pe = nodePathError(parsed.data.path, false);
        if (pe) return mcpToolErr(pe);
        const bytes = Buffer.from(parsed.data.content, "utf8");
        const r = await this.runOp(ctx, "write", parsed.data.path, "", bytes, FS_TIMEOUT_MS);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: parsed.data.path, size: bytes.length });
      }
      case "node_mkdir": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const pe = nodePathError(parsed.data.path, false);
        if (pe) return mcpToolErr(pe);
        const r = await this.runOp(ctx, "mkdir", parsed.data.path, "", null, FS_TIMEOUT_MS);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: parsed.data.path });
      }
      case "node_delete": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const pe = nodePathError(parsed.data.path, false);
        if (pe) return mcpToolErr(pe);
        const r = await this.runOp(ctx, "delete", parsed.data.path, "", null, FS_TIMEOUT_MS);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: parsed.data.path });
      }
      case "node_exec": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: exec is disabled");
        const parsed = ExecArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: command required");
        const ce = nodePathError(parsed.data.cwd ?? "", true);
        if (ce) return mcpToolErr(ce);
        const r = await this.runOp(
          ctx, "exec", "", parsed.data.cwd ?? "", Buffer.from(parsed.data.command, "utf8"), EXEC_TIMEOUT_MS,
        );
        if ("isError" in r) return r;
        return mcpToolOk({ exitCode: r.exitCode ?? -1, output: r.body.toString("utf8") });
      }
      default:
        return mcpToolErr(`Unknown tool: ${name}`);
    }
  }

  async handleRequest(c: Context): Promise<Response> {
    const host = c.req.header("host")?.split(":")[0] ?? "";
    if (host !== "127.0.0.1" && host !== "localhost") {
      return c.json({ error: "Forbidden host" }, 403);
    }
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx) return c.json({ error: "Unauthorized MCP token" }, 401);

    const method = c.req.method.toUpperCase();
    if (method === "GET") return c.text("Method Not Allowed", 405);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST") return c.text("Method Not Allowed", 405);

    let body: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }
    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpcMethod === "initialize") {
      const protoVer = typeof body.params?.protocolVersion === "string" ? body.params.protocolVersion : "2025-06-18";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "studio_node", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }
    if (rpcMethod === "ping") return c.json(jsonRpcResult(id, {}));
    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: this.toolDefinitions(ctx.permissionMode) }));
    }
    if (rpcMethod === "tools/call") {
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const result = await this.handleToolCall(ctx, toolName, body.params?.arguments);
      return c.json(jsonRpcResult(id, result));
    }
    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
