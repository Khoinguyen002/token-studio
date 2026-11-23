import crypto from "node:crypto";
import type { NodeMcpConfig, PermissionMode } from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import {
  isLikelyBinaryBuffer,
  NodeAbortedError,
  NodeHub,
  NodeOfflineError,
  NodeTimeoutError,
  parseDirList,
  resolveNodeScopedPath,
} from "./hub.js";
import type { NodeStore } from "./store.js";
import { sha256 } from "../workspace/fs.js";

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
  projectPath: string;
  permissionMode: PermissionMode;
  abortSignal?: AbortSignal;
  graceTimer?: NodeJS.Timeout;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

const PathArgs = z.object({ path: z.string().max(4096) });
const TreeArgs = z.object({
  path: z.string().max(4096).optional(),
  maxEntries: z.number().int().min(1).max(2000).optional(),
});
const GlobArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  maxResults: z.number().int().min(1).max(500).optional(),
});
const GrepArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  glob: z.string().max(256).optional(),
  caseSensitive: z.boolean().optional(),
  regex: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(200).optional(),
});
const ReadArgs = z.object({
  path: z.string().min(1).max(4096),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});
const EditArgs = z.object({
  path: z.string().min(1).max(4096),
  oldString: z.string().min(1).max(1024 * 1024),
  newString: z.string().max(1024 * 1024),
  replaceAll: z.boolean().optional(),
  expectedHash: z.string().max(128).optional(),
});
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
    projectPath?: string;
    permissionMode: PermissionMode;
    abortSignal?: AbortSignal;
  }): NodeMcpConfig {
    const projectPath = params.projectPath ?? "";
    const token = `node-mcp-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, { token, ...params, projectPath });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/node-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
      nodeName: params.nodeName,
      projectPath,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    if (entry.abortSignal?.aborted) {
      this.tokens.delete(token);
      return;
    }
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
        description: "List a directory on the remote node. Paths are relative to the active project directory (or node root); \"\" = current scope root.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: "Relative directory path (\"\" for scope root)" } },
          required: ["path"],
        },
      },
      {
        name: "node_tree",
        description: "List recursive directory tree (depth <=4, skips node_modules/.git/dist) on the remote node in one call.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative directory path (default scope root)" },
            maxEntries: { type: "integer", description: "Max entries to return (1..2000, default 500)" },
          },
        },
      },
      {
        name: "node_glob",
        description: "Find files matching a glob pattern (e.g. \"**/*.ts\", \"*.json\") on the remote node.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern to match file paths" },
            path: { type: "string", description: "Relative search directory (default scope root)" },
            maxResults: { type: "integer", description: "Max matches to return (1..500, default 200)" },
          },
          required: ["pattern"],
        },
      },
      {
        name: "node_grep",
        description: "Search text/code inside files on the remote node (skips node_modules/.git/binary files). Returns matching file, line number, and snippet.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Search query (literal by default; set regex=true for regex)" },
            path: { type: "string", description: "Relative directory or file path (default scope root)" },
            glob: { type: "string", description: "Optional file glob filter (e.g. \"*.ts\")" },
            caseSensitive: { type: "boolean", description: "Case-sensitive search (default false)" },
            regex: { type: "boolean", description: "Treat pattern as regex (default false)" },
            maxResults: { type: "integer", description: "Max matches to return (1..200, default 100)" },
          },
          required: ["pattern"],
        },
      },
      {
        name: "node_read",
        description: "Read a UTF-8 text file (<=4MB) on the remote node; rejects binary files. Supports optional 1-based startLine/endLine slicing and returns sha256 hash for node_edit.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path" },
            startLine: { type: "integer", description: "Optional 1-based inclusive start line" },
            endLine: { type: "integer", description: "Optional 1-based inclusive end line" },
          },
          required: ["path"],
        },
      },
    ];
    if (readOnly) return tools;
    tools.push(
      {
        name: "node_edit",
        description: "Targeted search-and-replace edit in a text file on the remote node. Prefer this over node_write for modifying existing files; pass expectedHash from node_read to avoid overwriting concurrent changes.",
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path" },
            oldString: { type: "string", description: "Exact text to find and replace" },
            newString: { type: "string", description: "Replacement text" },
            replaceAll: { type: "boolean", description: "Replace all occurrences instead of requiring a unique match" },
            expectedHash: { type: "string", description: "Optional sha256 hash from node_read for optimistic concurrency check" },
          },
          required: ["path", "oldString", "newString"],
        },
      },
      {
        name: "node_write",
        description: "Write/overwrite a full text file on the remote node (creates parent dirs). Prefer node_edit for small edits; use node_write for new files or full rewrites.",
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
            cwd: { type: "string", description: "Relative working directory inside scope (default scope root)" },
          },
          required: ["command"],
        },
      },
    );
    return tools;
  }

  private async runOp(
    ctx: NodeMcpTurnContext,
    op: "list" | "read" | "write" | "mkdir" | "delete" | "exec" | "tree" | "glob" | "grep",
    path: string,
    cwd: string,
    body: Buffer | null,
    timeoutMs: number,
    reqSignal?: AbortSignal,
  ) {
    const node = this.store.getById(ctx.nodeId);
    if (!node) return mcpToolErr(`Node "${ctx.nodeName}" no longer exists on the server.`);
    try {
      const result = await this.hub.enqueue(
        ctx.nodeId,
        node.lastSeenAt,
        { op, path, cwd, body },
        timeoutMs,
        combineSignals(ctx.abortSignal, reqSignal),
      );
      if (!result.ok) return mcpToolErr(result.body.toString("utf8") || `${op} failed on node`);
      return result;
    } catch (err) {
      if (err instanceof NodeAbortedError) return mcpToolErr("Turn aborted");
      if (err instanceof NodeOfflineError) {
        return mcpToolErr(`Node "${ctx.nodeName}" is offline. Ask the user to run the connect command on that machine.`);
      }
      if (err instanceof NodeTimeoutError) return mcpToolErr(err.message);
      return mcpToolErr(err instanceof Error ? err.message : String(err));
    }
  }

  private async handleToolCall(
    ctx: NodeMcpTurnContext,
    name: string,
    args: unknown,
    reqSignal?: AbortSignal,
  ) {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (name) {
      case "node_list": {
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(ctx, "list", scoped.nodePath, "", null, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ path: scoped.displayPath, entries: parseDirList(r.body, scoped.displayPath) });
      }
      case "node_tree": {
        const parsed = TreeArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_tree");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(ctx, "tree", scoped.nodePath, "", null, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in r) return r;
        const maxEntries = parsed.data.maxEntries ?? 500;
        const all: Array<{ path: string; type: "directory" | "file"; size: number }> = [];
        for (const line of r.body.toString("utf8").split("\n")) {
          if (!line) continue;
          const t1 = line.indexOf("\t");
          const t2 = line.indexOf("\t", t1 + 1);
          if (t1 < 1 || t2 < 0) continue;
          const rel = line.slice(t2 + 1);
          if (!rel) continue;
          all.push({
            path: rel,
            type: line.slice(0, t1) === "d" ? "directory" : "file",
            size: Number(line.slice(t1 + 1, t2)) || 0,
          });
        }
        const entries = all.slice(0, maxEntries);
        return mcpToolOk({
          path: scoped.displayPath,
          count: entries.length,
          truncated: all.length > maxEntries,
          entries,
        });
      }
      case "node_glob": {
        const parsed = GlobArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: pattern required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(
          ctx,
          "glob",
          scoped.nodePath,
          "",
          Buffer.from(parsed.data.pattern, "utf8"),
          FS_TIMEOUT_MS,
          reqSignal,
        );
        if ("isError" in r) return r;
        const maxResults = parsed.data.maxResults ?? 200;
        const all = r.body
          .toString("utf8")
          .split(/\r?\n/)
          .filter(Boolean);
        const matches = all.slice(0, maxResults);
        return mcpToolOk({
          basePath: scoped.displayPath,
          pattern: parsed.data.pattern,
          count: matches.length,
          truncated: all.length > maxResults,
          matches,
        });
      }
      case "node_grep": {
        const parsed = GrepArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: pattern required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxResults = parsed.data.maxResults ?? 100;
        const safeGlob = (parsed.data.glob ?? "").replace(/[\r\n:]/g, "");
        const flags = `${parsed.data.caseSensitive ? "1" : "0"}:${parsed.data.regex ? "1" : "0"}:${maxResults}:${safeGlob}`;
        const r = await this.runOp(
          ctx,
          "grep",
          scoped.nodePath,
          flags,
          Buffer.from(parsed.data.pattern, "utf8"),
          FS_TIMEOUT_MS,
          reqSignal,
        );
        if ("isError" in r) return r;
        const matches: Array<{ path: string; line: number; text: string }> = [];
        for (const rawLine of r.body.toString("utf8").split(/\r?\n/)) {
          if (!rawLine) continue;
          const mFull = /^(.+?):(\d+):(.*)$/.exec(rawLine);
          if (mFull) {
            matches.push({ path: mFull[1]!, line: Number(mFull[2]), text: mFull[3]! });
          } else {
            const mSingle = /^(\d+):(.*)$/.exec(rawLine);
            if (mSingle) {
              matches.push({ path: scoped.displayPath, line: Number(mSingle[1]), text: mSingle[2]! });
            }
          }
          if (matches.length >= maxResults) break;
        }
        return mcpToolOk({
          basePath: scoped.displayPath,
          pattern: parsed.data.pattern,
          count: matches.length,
          truncated: matches.length >= maxResults,
          matches,
        });
      }
      case "node_read": {
        const parsed = ReadArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        if (parsed.data.startLine && parsed.data.endLine && parsed.data.endLine < parsed.data.startLine) {
          return mcpToolErr("Invalid args: endLine must be >= startLine");
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(ctx, "read", scoped.nodePath, "", null, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in r) return r;
        if (isLikelyBinaryBuffer(r.body)) {
          return mcpToolErr(`Refusing to read binary file: ${scoped.displayPath} (${r.body.length} bytes)`);
        }
        const hash = sha256(r.body);
        const fullText = r.body.toString("utf8");
        const lines = r.body.length === 0 ? [] : fullText.split(/\r?\n/);
        const totalLines = lines.length;
        if (parsed.data.startLine !== undefined || parsed.data.endLine !== undefined) {
          const from = Math.max(1, parsed.data.startLine ?? 1);
          const to = Math.min(totalLines, parsed.data.endLine ?? totalLines);
          const slice = totalLines === 0 || from > to ? "" : lines.slice(from - 1, to).join("\n");
          return mcpToolOk({
            path: scoped.displayPath,
            hash,
            size: r.body.length,
            mtimeMs: r.mtimeMs ?? 0,
            totalLines,
            startLine: from,
            endLine: to,
            content: slice,
          });
        }
        return mcpToolOk({
          path: scoped.displayPath,
          hash,
          size: r.body.length,
          mtimeMs: r.mtimeMs ?? 0,
          totalLines,
          content: fullText,
        });
      }
      case "node_edit": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: edits are disabled");
        const parsed = EditArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path, oldString, and newString required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const cur = await this.runOp(ctx, "read", scoped.nodePath, "", null, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in cur) return cur;
        if (isLikelyBinaryBuffer(cur.body)) {
          return mcpToolErr(`Refusing to edit binary file: ${scoped.displayPath}`);
        }
        const currentHash = sha256(cur.body);
        if (parsed.data.expectedHash && parsed.data.expectedHash !== currentHash) {
          return mcpToolErr(
            `Conflict: ${scoped.displayPath} changed on node (expected ${parsed.data.expectedHash}, current ${currentHash}). Re-read the file first.`,
          );
        }
        const content = cur.body.toString("utf8");
        let matchOld = parsed.data.oldString;
        let matchNew = parsed.data.newString;
        let parts = content.split(matchOld);
        if (parts.length === 1 && content.includes("\r\n") && !matchOld.includes("\r\n")) {
          const crlfOld = matchOld.replace(/\n/g, "\r\n");
          const crlfParts = content.split(crlfOld);
          if (crlfParts.length > 1) {
            matchOld = crlfOld;
            matchNew = matchNew.replace(/\r?\n/g, "\r\n");
            parts = crlfParts;
          }
        }
        const count = parts.length - 1;
        if (count === 0) {
          return mcpToolErr(`oldString not found in ${scoped.displayPath}`);
        }
        if (count > 1 && !parsed.data.replaceAll) {
          return mcpToolErr(
            `oldString matched ${count} places in ${scoped.displayPath}; provide more context or set replaceAll=true`,
          );
        }
        const nextContent = parsed.data.replaceAll
          ? parts.join(matchNew)
          : parts[0]! + matchNew + parts.slice(1).join(matchOld);
        const nextBytes = Buffer.from(nextContent, "utf8");
        const wRes = await this.runOp(ctx, "write", scoped.nodePath, "", nextBytes, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in wRes) return wRes;
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          replacements: parsed.data.replaceAll ? count : 1,
          hash: sha256(nextBytes),
          size: nextBytes.length,
        });
      }
      case "node_write": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = WriteArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path + content required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const bytes = Buffer.from(parsed.data.content, "utf8");
        const r = await this.runOp(ctx, "write", scoped.nodePath, "", bytes, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath, size: bytes.length });
      }
      case "node_mkdir": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(ctx, "mkdir", scoped.nodePath, "", null, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }
      case "node_delete": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(ctx, "delete", scoped.nodePath, "", null, FS_TIMEOUT_MS, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }
      case "node_exec": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: exec is disabled");
        const parsed = ExecArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: command required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runOp(
          ctx, "exec", "", scoped.nodePath, Buffer.from(parsed.data.command, "utf8"), EXEC_TIMEOUT_MS, reqSignal,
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
      const result = await this.handleToolCall(ctx, toolName, body.params?.arguments, c.req.raw?.signal);
      return c.json(jsonRpcResult(id, result));
    }
    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
