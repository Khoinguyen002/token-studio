import crypto from "node:crypto";
import type { NodeMcpConfig, PermissionMode, RemoteDirEntry } from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import {
  isLikelyBinaryBuffer,
  NodeAbortedError,
  NodeOfflineError,
  NodeTimeoutError,
  resolveNodeScopedPath,
  SfHubError,
} from "./paths.js";
import type { SfClient, SfFsRequest, SfFsResponse } from "./sf-client.js";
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
  nodePlatform?: string | null;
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
const WriteArgs = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(4 * 1024 * 1024),
});
const ExecArgs = z.object({
  command: z.string().min(1).max(20_000),
  cwd: z.string().max(4096).optional(),
});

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
 * each tool call is translated into an ssh-fleet (sf hub) stream request
 * executed by the remote machine's `sf agent`.
 */
export class NodeMcpServer {
  private readonly portProvider: () => number;
  private readonly sf: SfClient;
  private readonly tokens = new Map<string, NodeMcpTurnContext>();

  constructor(opts: { portProvider: () => number; sf: SfClient }) {
    this.portProvider = opts.portProvider;
    this.sf = opts.sf;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    nodeId: string;
    nodeName: string;
    nodePlatform?: string | null;
    projectPath?: string;
    permissionMode: PermissionMode;
    abortSignal?: AbortSignal;
  }): NodeMcpConfig {
    const projectPath = params.projectPath ?? "";
    const token = `node-mcp-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, {
      token,
      ...params,
      nodePlatform: params.nodePlatform ?? null,
      projectPath,
    });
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

  private toolDefinitions(ctx: NodeMcpTurnContext) {
    const readOnly = ctx.permissionMode === "plan";
    const platform = ctx.nodePlatform?.trim() || "";
    const isWindows = /^win/i.test(platform);
    const hasKnownPosix = Boolean(platform && !isWindows);
    const targetLabel = `"${ctx.nodeName}"${platform ? ` (${platform})` : ""}`;
    const execShellDesc = isWindows
      ? "powershell.exe -NoProfile -NonInteractive -Command"
      : hasKnownPosix
        ? "bash"
        : "bash on Linux/macOS, powershell.exe (-NoProfile -NonInteractive -Command) on Windows";
    const execCmdDesc = isWindows
      ? `PowerShell command text for ${targetLabel} (powershell.exe; use PowerShell syntax, not bash/POSIX)`
      : hasKnownPosix
        ? `Bash command text for ${targetLabel}`
        : `Shell command text for ${targetLabel}`;
    const tools: Array<Record<string, unknown>> = [
      {
        name: "node_list",
        description:
          'List a directory on the remote node. Paths are relative to the active project directory (or node root); "" = current scope root.',
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: 'Relative directory path ("" for scope root)' },
          },
          required: ["path"],
        },
      },
      {
        name: "node_tree",
        description:
          "List recursive directory tree (depth <=4, skips node_modules/.git/dist) on the remote node in one call.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative directory path (default scope root)" },
            maxEntries: {
              type: "integer",
              description: "Max entries to return (1..2000, default 500)",
            },
          },
        },
      },
      {
        name: "node_glob",
        description:
          'Find files matching a glob pattern (e.g. "**/*.ts", "*.json") on the remote node.',
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern to match file paths" },
            path: { type: "string", description: "Relative search directory (default scope root)" },
            maxResults: {
              type: "integer",
              description: "Max matches to return (1..500, default 200)",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "node_grep",
        description:
          "Search text/code inside files on the remote node (skips node_modules/.git/binary files). Returns matching file, line number, and snippet.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "Search query (literal by default; set regex=true for regex)",
            },
            path: {
              type: "string",
              description: "Relative directory or file path (default scope root)",
            },
            glob: { type: "string", description: 'Optional file glob filter (e.g. "*.ts")' },
            caseSensitive: { type: "boolean", description: "Case-sensitive search (default false)" },
            regex: { type: "boolean", description: "Treat pattern as regex (default false)" },
            maxResults: {
              type: "integer",
              description: "Max matches to return (1..200, default 100)",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "node_read",
        description:
          "Read a UTF-8 text file (<=4MB) on the remote node; rejects binary files. Supports optional 1-based startLine/endLine slicing and returns sha256 hash for node_edit.",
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
        description:
          "Targeted search-and-replace edit in a text file on the remote node. Prefer this over node_write for modifying existing files; pass expectedHash from node_read to avoid overwriting concurrent changes.",
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Relative file path" },
            oldString: { type: "string", description: "Exact text to find and replace" },
            newString: { type: "string", description: "Replacement text" },
            replaceAll: {
              type: "boolean",
              description: "Replace all occurrences instead of requiring a unique match",
            },
            expectedHash: {
              type: "string",
              description: "Optional sha256 hash from node_read for optimistic concurrency check",
            },
          },
          required: ["path", "oldString", "newString"],
        },
      },
      {
        name: "node_write",
        description:
          "Write/overwrite a full text file on the remote node (creates parent dirs). Prefer node_edit for small edits; use node_write for new files or full rewrites.",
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
        description:
          "Delete a file or directory (recursive) on the remote node. Destructive — confirm intent with the user first.",
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
      {
        name: "node_exec",
        description:
          `Run a shell command ON REMOTE NODE ${targetLabel} via ${execShellDesc}. Returns combined output + exit code. Use for quick shell work (<5s) on the node (use studio_tasks:run_background_command for longer jobs). Output capped at 1MB; server timeout 120s.`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: execCmdDesc },
            cwd: {
              type: "string",
              description: "Relative working directory inside scope (default scope root)",
            },
          },
          required: ["command"],
        },
      },
    );
    return tools;
  }

  private translateError(ctx: NodeMcpTurnContext, err: unknown) {
    if (err instanceof NodeAbortedError) return mcpToolErr("Turn aborted");
    if (err instanceof NodeOfflineError) {
      return mcpToolErr(
        `Node "${ctx.nodeName}" is offline. Ask the user to start sf agent or wake that machine.`,
      );
    }
    if (err instanceof NodeTimeoutError) return mcpToolErr(err.message);
    if (err instanceof SfHubError) return mcpToolErr(err.message);
    return mcpToolErr(err instanceof Error ? err.message : String(err));
  }

  private async runFs(
    ctx: NodeMcpTurnContext,
    req: Omit<SfFsRequest, "id">,
    reqSignal?: AbortSignal,
  ): Promise<SfFsResponse | ReturnType<typeof mcpToolErr>> {
    try {
      const res = await this.sf.fsRequest(
        ctx.nodeId,
        req,
        FS_TIMEOUT_MS,
        combineSignals(ctx.abortSignal, reqSignal),
      );
      if (!res.ok) return mcpToolErr(res.error || `${req.op} failed on node`);
      return res;
    } catch (err) {
      return this.translateError(ctx, err);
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
        const r = await this.runFs(ctx, { op: "list", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        const entries: RemoteDirEntry[] = (r.entries ?? []).map((e) => ({
          name: e.name,
          path: scoped.displayPath ? `${scoped.displayPath}/${e.name}` : e.name,
          type: e.type,
          size: e.size,
          mtimeMs: e.mtime_ms,
        }));
        entries.sort((x, y) =>
          x.type === y.type ? x.name.localeCompare(y.name) : x.type === "directory" ? -1 : 1,
        );
        return mcpToolOk({ path: scoped.displayPath, entries });
      }
      case "node_tree": {
        const parsed = TreeArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_tree");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxEntries = parsed.data.maxEntries ?? 500;
        const r = await this.runFs(
          ctx,
          { op: "tree", path: scoped.nodePath, max_depth: 4, max_results: maxEntries },
          reqSignal,
        );
        if ("isError" in r) return r;
        const all = (r.entries ?? []).map((e) => ({
          path: e.path,
          type: e.type,
          size: e.size,
        }));
        const entries = all.slice(0, maxEntries);
        return mcpToolOk({
          path: scoped.displayPath,
          count: entries.length,
          truncated: Boolean(r.truncated || all.length > maxEntries),
          entries,
        });
      }
      case "node_glob": {
        const parsed = GlobArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: pattern required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxResults = parsed.data.maxResults ?? 200;
        const r = await this.runFs(
          ctx,
          {
            op: "glob",
            path: scoped.nodePath,
            pattern: parsed.data.pattern,
            max_results: maxResults,
          },
          reqSignal,
        );
        if ("isError" in r) return r;
        const all = r.matches ?? [];
        const matches = all.slice(0, maxResults);
        return mcpToolOk({
          basePath: scoped.displayPath,
          pattern: parsed.data.pattern,
          count: matches.length,
          truncated: Boolean(r.truncated || all.length > maxResults),
          matches,
        });
      }
      case "node_grep": {
        const parsed = GrepArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: pattern required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxResults = parsed.data.maxResults ?? 100;
        const r = await this.runFs(
          ctx,
          {
            op: "grep",
            path: scoped.nodePath,
            pattern: parsed.data.pattern,
            glob: parsed.data.glob || undefined,
            case_sensitive: Boolean(parsed.data.caseSensitive),
            regex: Boolean(parsed.data.regex),
            max_results: maxResults,
          },
          reqSignal,
        );
        if ("isError" in r) return r;
        const all = r.grep ?? [];
        const matches = all.slice(0, maxResults);
        return mcpToolOk({
          basePath: scoped.displayPath,
          pattern: parsed.data.pattern,
          count: matches.length,
          truncated: Boolean(r.truncated || all.length > maxResults),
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
        const r = await this.runFs(ctx, { op: "read", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(buf)) {
          return mcpToolErr(
            `Refusing to read binary file: ${scoped.displayPath} (${buf.length} bytes)`,
          );
        }
        const hash = sha256(buf);
        const fullText = buf.toString("utf8");
        const lines = buf.length === 0 ? [] : fullText.split(/\r?\n/);
        const totalLines = lines.length;
        if (parsed.data.startLine !== undefined || parsed.data.endLine !== undefined) {
          const from = Math.max(1, parsed.data.startLine ?? 1);
          const to = Math.min(totalLines, parsed.data.endLine ?? totalLines);
          const slice = totalLines === 0 || from > to ? "" : lines.slice(from - 1, to).join("\n");
          return mcpToolOk({
            path: scoped.displayPath,
            hash,
            size: buf.length,
            mtimeMs: r.mtime_ms ?? 0,
            totalLines,
            startLine: from,
            endLine: to,
            content: slice,
          });
        }
        return mcpToolOk({
          path: scoped.displayPath,
          hash,
          size: buf.length,
          mtimeMs: r.mtime_ms ?? 0,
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
        const cur = await this.runFs(ctx, { op: "read", path: scoped.nodePath }, reqSignal);
        if ("isError" in cur) return cur;
        const curBuf = Buffer.from(cur.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(curBuf)) {
          return mcpToolErr(`Refusing to edit binary file: ${scoped.displayPath}`);
        }
        const currentHash = sha256(curBuf);
        if (parsed.data.expectedHash && parsed.data.expectedHash !== currentHash) {
          return mcpToolErr(
            `Conflict: ${scoped.displayPath} changed on node (expected ${parsed.data.expectedHash}, current ${currentHash}). Re-read the file first.`,
          );
        }
        const content = curBuf.toString("utf8");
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
        const wRes = await this.runFs(
          ctx,
          { op: "write", path: scoped.nodePath, content_b64: nextBytes.toString("base64") },
          reqSignal,
        );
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
        const r = await this.runFs(
          ctx,
          { op: "write", path: scoped.nodePath, content_b64: bytes.toString("base64") },
          reqSignal,
        );
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath, size: bytes.length });
      }
      case "node_mkdir": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(ctx, { op: "mkdir", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }
      case "node_delete": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(ctx, { op: "delete", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }
      case "node_exec": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: exec is disabled");
        const parsed = ExecArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: command required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        try {
          const r = await this.sf.exec(
            ctx.nodeId,
            parsed.data.command,
            scoped.nodePath,
            EXEC_TIMEOUT_MS,
            combineSignals(ctx.abortSignal, reqSignal),
          );
          return mcpToolOk({ exitCode: r.exitCode, output: r.output });
        } catch (err) {
          return this.translateError(ctx, err);
        }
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

    let body: {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }
    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpcMethod === "initialize") {
      const protoVer =
        typeof body.params?.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-06-18";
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
      return c.json(jsonRpcResult(id, { tools: this.toolDefinitions(ctx) }));
    }
    if (rpcMethod === "tools/call") {
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const result = await this.handleToolCall(ctx, toolName, body.params?.arguments, c.req.raw?.signal);
      return c.json(jsonRpcResult(id, result));
    }
    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
