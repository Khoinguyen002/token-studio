import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  ExtMcpServerEndpoint,
  ExtMcpTurnConfig,
  McpServerRuntimeConfig,
  McpToolSummary,
} from "@studio/protocol";
import type { Context } from "hono";
import type { LoggerBus } from "../logging/bus.js";
import { resolveNodeScopedPath } from "../nodes/paths.js";
import type { SfClient, SfExecStream } from "../nodes/sf-client.js";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import { BUILTIN_MCP_SERVER_NAMES } from "./builtins.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_EXT_MCP_TOKEN";
const RESERVED_MCP_NAMES = new Set(
  [...BUILTIN_MCP_SERVER_NAMES].filter((name) => name !== "studio_sf").concat("studio_mcp"),
);
const LAZY_BRIDGE_NAME = "studio_mcp";
const LAZY_BRIDGE_TOOLS = ["mcp_get_server_info", "mcp_get_tool_schema", "mcp_call_tool"] as const;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 150_000;
const DEFAULT_TEST_TIMEOUT_MS = 15_000;
const MAX_STDERR_BYTES = 4096;

export interface McpTestResult {
  ok: boolean;
  tools: McpToolSummary[];
  error?: string;
  durationMs: number;
}

interface JsonRpcRequestPayload {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

interface PendingRpc {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface StdioTransportAdapter {
  writeLine(line: string): void;
  close(): void;
}

export class StdioJsonRpcClient {
  private readonly decoder = new StringDecoder("utf8");
  private lineBuf = "";
  private stderrTail = "";
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingRpc>();
  private transport: StdioTransportAdapter | null = null;
  private exitError: Error | null = null;
  private onDead?: () => void;

  attachTransport(transport: StdioTransportAdapter, onDead?: () => void): void {
    this.transport = transport;
    this.onDead = onDead;
  }

  handleStdoutChunk(chunk: Buffer | string): void {
    if (this.closed) return;
    const text = typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    this.lineBuf += text;
    let nl = this.lineBuf.indexOf("\n");
    while (nl !== -1) {
      const line = this.lineBuf.slice(0, nl).replace(/\r$/, "").trim();
      this.lineBuf = this.lineBuf.slice(nl + 1);
      nl = this.lineBuf.indexOf("\n");
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const idVal = msg.id;
      if (typeof idVal === "number" && this.pending.has(idVal)) {
        const entry = this.pending.get(idVal)!;
        this.pending.delete(idVal);
        clearTimeout(entry.timer);
        entry.resolve(msg);
      }
    }
  }

  handleStderrChunk(chunk: Buffer | string): void {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!str) return;
    this.stderrTail = (this.stderrTail + str).slice(-MAX_STDERR_BYTES);
  }

  handleExit(code: number | null, detail?: string): void {
    if (this.closed) return;
    this.closed = true;
    const tail = this.stderrTail.trim();
    const parts = [
      `MCP stdio process exited (code ${code === null ? "null" : String(code)})`,
      detail?.trim() || "",
      tail ? `stderr: ${tail.slice(-360)}` : "",
    ].filter(Boolean);
    const err = new Error(parts.join(" — "));
    this.exitError = err;
    this.rejectAllPending(err);
    this.onDead?.();
  }

  getExitError(): Error | null {
    return this.exitError;
  }

  async sendRequest(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    if (this.closed) {
      throw this.exitError ?? new Error("MCP stdio session is closed");
    }
    if (!this.transport) {
      throw new Error("MCP stdio transport not attached");
    }

    const internalId = this.nextId++;
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(internalId);
        const tail = this.stderrTail.trim();
        reject(
          new Error(
            `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for MCP stdio response (${method})${tail ? `: ${tail.slice(-240)}` : ""}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(internalId, { resolve, reject, timer });
      try {
        this.transport!.writeLine(
          JSON.stringify({
            jsonrpc: "2.0",
            id: internalId,
            method,
            ...(params !== undefined ? { params } : {}),
          }),
        );
      } catch (err) {
        this.pending.delete(internalId);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendNotification(method: string, params?: unknown): void {
    if (this.closed || !this.transport) return;
    try {
      this.transport.writeLine(
        JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params !== undefined ? { params } : {}),
        }),
      );
    } catch {
      // ignore notification write failure on closing stream
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error("MCP stdio session closed"));
    try {
      this.transport?.close();
    } catch {
      // ignore
    }
    this.onDead?.();
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }
}

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

export function parseMcpToolsPayload(result: unknown): McpToolSummary[] {
  if (!result || typeof result !== "object") return [];
  const rawTools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(rawTools)) return [];
  const out: McpToolSummary[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name === "string" && obj.name.trim()) {
      out.push({
        name: obj.name.trim(),
        description:
          typeof obj.description === "string" && obj.description.trim()
            ? obj.description.trim().slice(0, 220)
            : undefined,
      });
    }
  }
  return out;
}

function parseSseOrJsonRpc(
  text: string,
  contentType: string,
  expectedId: string | number | null,
): Record<string, unknown> {
  if (contentType.includes("text/event-stream")) {
    const events: string[] = [];
    let dataLines: string[] = [];
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine === "") {
        if (dataLines.length > 0) {
          events.push(dataLines.join("\n"));
          dataLines = [];
        }
        continue;
      }
      if (rawLine.startsWith("data:")) {
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) events.push(dataLines.join("\n"));

    let fallbackMsg: Record<string, unknown> | null = null;
    for (const rawData of events) {
      const trimmed = rawData.trim();
      if (!trimmed || trimmed === "[DONE]") continue;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        fallbackMsg = msg;
        if (expectedId !== null && msg.id === expectedId) {
          return msg;
        }
      } catch {
        // continue
      }
    }
    if (fallbackMsg) return fallbackMsg;
    throw new Error("Empty SSE response from MCP server");
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function buildHttpUpstreamHeaders(
  srv: McpServerRuntimeConfig,
  sessionHeader?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  let hasAuth = false;
  for (const [k, v] of Object.entries(srv.headers ?? {})) {
    const lower = k.toLowerCase();
    if (lower === "content-type" || lower === "accept") continue;
    if (lower === "authorization") hasAuth = true;
    headers[k] = v;
  }
  if (!hasAuth && srv.bearerTokenEnvVar) {
    const tokenVal = process.env[srv.bearerTokenEnvVar]?.trim();
    if (!tokenVal) {
      throw new Error(`Environment variable ${srv.bearerTokenEnvVar} is not set on server`);
    }
    headers.Authorization = `Bearer ${tokenVal}`;
  }
  if (sessionHeader) {
    headers["mcp-session-id"] = sessionHeader;
  }
  return headers;
}

function resolveHubStdioCwd(srv: McpServerRuntimeConfig, workDir?: string): string | undefined {
  if (srv.cwd?.trim()) {
    const candidate = path.isAbsolute(srv.cwd)
      ? path.resolve(srv.cwd)
      : path.resolve(workDir || process.cwd(), srv.cwd);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  }
  if (workDir && fs.existsSync(workDir) && fs.statSync(workDir).isDirectory()) {
    return workDir;
  }
  return undefined;
}

function spawnHubStdioClient(
  srv: McpServerRuntimeConfig,
  workDir: string | undefined,
  onDead?: () => void,
): StdioJsonRpcClient {
  if (!srv.command) {
    throw new Error(`MCP "${srv.name}": missing stdio command`);
  }
  const client = new StdioJsonRpcClient();
  const child = spawn(srv.command, srv.args ?? [], {
    cwd: resolveHubStdioCwd(srv, workDir),
    env: { ...process.env, ...(srv.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });

  client.attachTransport(
    {
      writeLine(line: string) {
        if (!child.stdin.destroyed) {
          child.stdin.write(`${line}\n`);
        }
      },
      close() {
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          try {
            if (!child.killed) child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 600);
        killTimer.unref?.();
      },
    },
    onDead,
  );

  child.on("error", (err) => {
    client.handleExit(null, err.message);
  });
  child.stderr.on("data", (chunk: Buffer) => client.handleStderrChunk(chunk));
  child.stdout.on("data", (chunk: Buffer) => client.handleStdoutChunk(chunk));
  child.on("close", (code) => {
    client.handleExit(code);
  });

  return client;
}

async function spawnNodeStdioClient(
  sfClient: SfClient | undefined,
  srv: McpServerRuntimeConfig,
  onDead?: () => void,
): Promise<StdioJsonRpcClient> {
  if (!sfClient) {
    throw new Error(`MCP "${srv.name}": remote node client unavailable`);
  }
  if (!srv.nodeId) {
    throw new Error(`MCP "${srv.name}": missing target nodeId for remote execution`);
  }
  if (!srv.command) {
    throw new Error(`MCP "${srv.name}": missing stdio command`);
  }

  let dir = srv.projectPath ?? "";
  if (srv.cwd?.trim()) {
    const base = srv.scope === "project" ? srv.projectPath ?? "" : "";
    const scoped = resolveNodeScopedPath(base, srv.cwd.trim(), true);
    if (!scoped.ok) {
      throw new Error(`MCP "${srv.name}" invalid cwd: ${scoped.error}`);
    }
    dir = scoped.nodePath;
  }

  const client = new StdioJsonRpcClient();
  let streamRef: SfExecStream | null = null;
  let closedBeforeAttach = false;

  const stream = await sfClient.openExecStream(srv.nodeId, {
    command: srv.command,
    args: srv.args ?? [],
    env: srv.env,
    expandEnvKeys: srv.expandEnvKeys,
    dir,
    direct: true,
    onStdout: (chunk) => client.handleStdoutChunk(chunk),
    onStderr: (chunk) => client.handleStderrChunk(chunk),
    onExit: (code, error) => {
      const hint =
        code !== 0 && !error
          ? "verify the command/PATH on the remote node (and ensure sf agent supports direct exec)"
          : undefined;
      client.handleExit(code, [error, hint].filter(Boolean).join("; "));
    },
    onError: (err) => {
      client.handleExit(null, err.message);
    },
  });

  streamRef = stream;
  if (closedBeforeAttach) {
    stream.cancel();
  }

  client.attachTransport(
    {
      writeLine(line: string) {
        streamRef?.writeStdin(`${line}\n`);
      },
      close() {
        closedBeforeAttach = true;
        if (streamRef) {
          streamRef.closeStdin();
          streamRef.cancel();
        }
      },
    },
    onDead,
  );

  return client;
}

interface ExtMcpTurnContext {
  token: string;
  sessionId: string;
  turnId: string;
  workDir: string;
  eagerServersByName: Map<string, McpServerRuntimeConfig>;
  lazyServersByName: Map<string, McpServerRuntimeConfig>;
  lazyServersOrdered: McpServerRuntimeConfig[];
  stdioSessions: Map<string, Promise<StdioJsonRpcClient>>;
  httpSessionIds: Map<string, string>;
  lazyInitPromises: Map<string, Promise<void>>;
  lazyToolsCache: Map<string, Array<Record<string, unknown>>>;
  lazyServerInstructions: Map<string, string>;
  abortSignal?: AbortSignal;
  turnGate?: TurnToolGate;
  abortHandler?: () => void;
  graceTimer?: NodeJS.Timeout;
  revoked?: boolean;
}

export class ExtMcpProxy {
  private readonly portProvider: () => number;
  private readonly sfClient?: SfClient;
  private readonly bus?: LoggerBus;
  private readonly tokens = new Map<string, ExtMcpTurnContext>();

  constructor(opts: {
    portProvider: () => number;
    sfClient?: SfClient;
    bus?: LoggerBus;
  }) {
    this.portProvider = opts.portProvider;
    this.sfClient = opts.sfClient;
    this.bus = opts.bus;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    workDir: string;
    servers: McpServerRuntimeConfig[];
    lazyBuiltins?: McpServerRuntimeConfig[];
    abortSignal?: AbortSignal;
    turnGate?: TurnToolGate;
  }): ExtMcpTurnConfig | undefined {
    const valid = params.servers.filter(
      (s) => !RESERVED_MCP_NAMES.has(s.name.toLowerCase()),
    );
    const eager = valid.filter((s) => s.enabledForTurn);
    const lazyExternal = valid.filter((s) => !s.enabledForTurn);
    const seenLazy = new Set(lazyExternal.map((s) => s.name.toLowerCase()));
    const lazyBuiltins = (params.lazyBuiltins ?? []).filter(
      (s) => !seenLazy.has(s.name.toLowerCase()),
    );
    const lazy = [...lazyExternal, ...lazyBuiltins].sort((a, b) => a.name.localeCompare(b.name));
    if (eager.length === 0 && lazy.length === 0) return undefined;

    const token = `ts-extmcp-${crypto.randomBytes(24).toString("hex")}`;
    const eagerServersByName = new Map(eager.map((s) => [s.name.toLowerCase(), s]));
    const lazyServersByName = new Map(lazy.map((s) => [s.name.toLowerCase(), s]));
    const ctx: ExtMcpTurnContext = {
      token,
      sessionId: params.sessionId,
      turnId: params.turnId,
      workDir: params.workDir,
      eagerServersByName,
      lazyServersByName,
      lazyServersOrdered: lazy,
      stdioSessions: new Map(),
      httpSessionIds: new Map(),
      lazyInitPromises: new Map(),
      lazyToolsCache: new Map(),
      lazyServerInstructions: new Map(),
      abortSignal: params.abortSignal,
      turnGate: params.turnGate,
    };

    if (params.abortSignal) {
      const onAbort = () => {
        void this.closeTurnSessions(ctx);
      };
      ctx.abortHandler = onAbort;
      params.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    this.tokens.set(token, ctx);
    const port = this.portProvider();
    const endpoints: ExtMcpServerEndpoint[] = eager.map((s) => ({
      name: s.name,
      url: `http://127.0.0.1:${port}/internal/ext-mcp/${encodeURIComponent(s.name)}`,
    }));
    if (lazy.length > 0) {
      endpoints.push({
        name: LAZY_BRIDGE_NAME,
        url: `http://127.0.0.1:${port}/internal/ext-mcp`,
        approveTools: [...LAZY_BRIDGE_TOOLS],
      });
    }
    return {
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
      servers: endpoints,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    entry.revoked = true;
    void this.closeTurnSessions(entry);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.cleanupTurnContext(token);
    }, MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    const out: Array<{ value: string; mask: string }> = [];
    for (const entry of this.tokens.values()) {
      out.push({
        value: entry.token,
        mask: `ts-extmcp-…${entry.token.slice(-4)}`,
      });
    }
    return out;
  }

  disposeAll(): void {
    for (const token of [...this.tokens.keys()]) {
      this.cleanupTurnContext(token);
    }
  }

  private cleanupTurnContext(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    this.tokens.delete(token);
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    if (entry.abortSignal && entry.abortHandler) {
      entry.abortSignal.removeEventListener("abort", entry.abortHandler);
    }
    void this.closeTurnSessions(entry);
  }

  private async closeTurnSessions(ctx: ExtMcpTurnContext): Promise<void> {
    const sessions = [...ctx.stdioSessions.values()];
    ctx.stdioSessions.clear();
    await Promise.allSettled(
      sessions.map(async (p) => {
        const client = await p.catch(() => null);
        client?.close();
      }),
    );
  }

  private async getOrStartStdioSession(
    ctx: ExtMcpTurnContext,
    srv: McpServerRuntimeConfig,
  ): Promise<StdioJsonRpcClient> {
    const key = srv.name.toLowerCase();
    const existing = ctx.stdioSessions.get(key);
    if (existing) {
      const client = await existing;
      if (!client.getExitError()) return client;
      ctx.stdioSessions.delete(key);
    }

    const onDead = () => {
      ctx.stdioSessions.delete(key);
      ctx.lazyInitPromises.delete(key);
      ctx.lazyToolsCache.delete(key);
      ctx.lazyServerInstructions.delete(key);
    };

    const startPromise =
      srv.runOn === "node"
        ? spawnNodeStdioClient(this.sfClient, srv, onDead)
        : Promise.resolve(spawnHubStdioClient(srv, ctx.workDir, onDead));

    ctx.stdioSessions.set(key, startPromise);
    try {
      return await startPromise;
    } catch (err) {
      ctx.stdioSessions.delete(key);
      throw err;
    }
  }

  private async forwardHttpMcp(
    srv: McpServerRuntimeConfig,
    body: JsonRpcRequestPayload,
    sessionHeader: string | undefined,
    onSessionId: (sid: string) => void,
    signal?: AbortSignal,
  ): Promise<{ status: number; payload?: Record<string, unknown> }> {
    if (!srv.url) throw new Error(`MCP "${srv.name}": missing URL`);
    const headers = buildHttpUpstreamHeaders(srv, sessionHeader);
    const rpcMethod = body.method ?? "";
    const isNotification = rpcMethod.startsWith("notifications/");

    const timeoutMs = rpcMethod === "tools/call" ? DEFAULT_CALL_TIMEOUT_MS : DEFAULT_INIT_TIMEOUT_MS;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

    try {
      const res = await fetch(srv.url, {
        method: "POST",
        headers,
        signal: combinedSignal,
        body: JSON.stringify(body),
      });
      const newSessionId = res.headers.get("mcp-session-id");
      if (newSessionId) onSessionId(newSessionId);

      if (isNotification) {
        await res.arrayBuffer().catch(() => {});
        return { status: 202 };
      }

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 260)}`);
      }
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      const parsed = parseSseOrJsonRpc(text, ct, body.id ?? null);
      return { status: 200, payload: parsed };
    } finally {
      clearTimeout(timer);
    }
  }

  private authorizeLoopbackRequest(
    c: Context,
  ): { ok: true; ctx: ExtMcpTurnContext } | { ok: false; response: Response } {
    const host = c.req.header("host")?.split(":")[0] ?? "";
    if (host !== "127.0.0.1" && host !== "localhost") {
      return { ok: false, response: c.json({ error: "Forbidden host" }, 403) };
    }
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx || ctx.revoked || ctx.abortSignal?.aborted) {
      return { ok: false, response: c.json({ error: "Unauthorized MCP token" }, 401) };
    }
    return { ok: true, ctx };
  }

  private async callUpstreamRpc(
    ctx: ExtMcpTurnContext,
    srv: McpServerRuntimeConfig,
    body: JsonRpcRequestPayload,
    opts?: { signal?: AbortSignal; lazy?: boolean; logCall?: boolean },
  ): Promise<{ isNotification: boolean; payload?: Record<string, unknown> }> {
    if (ctx.revoked || ctx.abortSignal?.aborted || opts?.signal?.aborted) {
      throw new Error("MCP bridge session revoked or aborted.");
    }
    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;
    const isNotification = rpcMethod.startsWith("notifications/");
    const startedAt = Date.now();
    const key = srv.name.toLowerCase();
    const toolName =
      rpcMethod === "tools/call" && body.params && typeof body.params === "object"
        ? String((body.params as Record<string, unknown>).name ?? "")
        : undefined;

    try {
      let payload: Record<string, unknown> | undefined;
      if (srv.transport === "http") {
        const res = await this.forwardHttpMcp(
          srv,
          body,
          ctx.httpSessionIds.get(key),
          (sid) => ctx.httpSessionIds.set(key, sid),
          opts?.signal,
        );
        if (res.status === 202 || isNotification) {
          return { isNotification: true };
        }
        payload = res.payload ?? jsonRpcResult(id, {});
      } else {
        const client = await this.getOrStartStdioSession(ctx, srv);
        if (isNotification) {
          client.sendNotification(rpcMethod, body.params);
          return { isNotification: true };
        }
        const timeoutMs =
          rpcMethod === "tools/call" ? DEFAULT_CALL_TIMEOUT_MS : DEFAULT_INIT_TIMEOUT_MS;
        const upstreamRes = await client.sendRequest(rpcMethod, body.params, timeoutMs);
        payload = { ...upstreamRes, id };
      }

      if (opts?.logCall !== false && (rpcMethod === "tools/list" || rpcMethod === "tools/call")) {
        const durationMs = Math.max(0, Date.now() - startedAt);
        this.bus?.info(
          "tool",
          "mcp.proxy.call",
          `MCP ${srv.name} ${rpcMethod}${toolName ? ` (${toolName})` : ""}`,
          {
            sessionId: ctx.sessionId,
            turnId: ctx.turnId,
            durationMs,
            data: {
              server: srv.name,
              method: rpcMethod,
              toolName,
              runOn: srv.runOn,
              ...(opts?.lazy ? { lazy: true } : {}),
            },
          },
        );
      }
      return { isNotification: false, payload };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const durationMs = Math.max(0, Date.now() - startedAt);
      this.bus?.warn(
        "tool",
        "mcp.proxy.error",
        `MCP ${srv.name} ${rpcMethod} failed: ${msg}`,
        {
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          durationMs,
          data: {
            server: srv.name,
            method: rpcMethod,
            toolName,
            runOn: srv.runOn,
            error: msg,
            ...(opts?.lazy ? { lazy: true } : {}),
          },
        },
      );
      throw err;
    }
  }

  private async ensureLazyUpstreamInitialized(
    ctx: ExtMcpTurnContext,
    srv: McpServerRuntimeConfig,
    signal?: AbortSignal,
  ): Promise<void> {
    const key = srv.name.toLowerCase();
    const existing = ctx.lazyInitPromises.get(key);
    if (existing) {
      await existing;
      return;
    }

    const initPromise = (async () => {
      const initRes = await this.callUpstreamRpc(
        ctx,
        srv,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "token-studio", version: "0.1.0" },
          },
        },
        { signal, lazy: true, logCall: false },
      );
      if (initRes.payload?.error) {
        throw new Error(`MCP initialize error: ${JSON.stringify(initRes.payload.error)}`);
      }
      const initResult = initRes.payload?.result;
      if (
        initResult &&
        typeof initResult === "object" &&
        typeof (initResult as Record<string, unknown>).instructions === "string"
      ) {
        const remoteInst = String((initResult as Record<string, unknown>).instructions).trim();
        if (remoteInst) {
          ctx.lazyServerInstructions.set(key, remoteInst);
        }
      }
      await this.callUpstreamRpc(
        ctx,
        srv,
        { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
        { signal, lazy: true, logCall: false },
      ).catch(() => {});
    })();

    ctx.lazyInitPromises.set(key, initPromise);
    try {
      await initPromise;
    } catch (err) {
      ctx.lazyInitPromises.delete(key);
      throw err;
    }
  }

  private async fetchLazyServerTools(
    ctx: ExtMcpTurnContext,
    srv: McpServerRuntimeConfig,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    const key = srv.name.toLowerCase();
    const cached = ctx.lazyToolsCache.get(key);
    if (cached) return cached;

    await this.ensureLazyUpstreamInitialized(ctx, srv, signal);
    const listRes = await this.callUpstreamRpc(
      ctx,
      srv,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { signal, lazy: true, logCall: true },
    );
    if (listRes.payload?.error) {
      throw new Error(`MCP tools/list error: ${JSON.stringify(listRes.payload.error)}`);
    }
    const result = listRes.payload?.result;
    if (
      !result ||
      typeof result !== "object" ||
      !Array.isArray((result as Record<string, unknown>).tools)
    ) {
      throw new Error(`Malformed MCP tools/list response from "${srv.name}": missing tools array`);
    }
    const rawTools = (result as Record<string, unknown>).tools as unknown[];
    const tools = rawTools.filter(
      (t): t is Record<string, unknown> => Boolean(t) && typeof t === "object" && typeof (t as Record<string, unknown>).name === "string",
    );
    ctx.lazyToolsCache.set(key, tools);
    return tools;
  }

  private buildLazyBridgeToolDefinitions(ctx: ExtMcpTurnContext) {
    const serverNames = ctx.lazyServersOrdered.map((s) => s.name);
    const catalogLines = ctx.lazyServersOrdered.map((s) => {
      const names = (s.cachedTools ?? []).map((t) => t.name).slice(0, 30);
      const toolList =
        names.length > 0
          ? `${names.join(", ")}${(s.cachedTools?.length ?? 0) > 30 ? ", …" : ""}`
          : "call mcp_get_tool_schema with server only to list tools";
      const rawDesc =
        s.description?.trim() ||
        (s.instructions ?? "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith("#")) ||
        "";
      const shortDesc = rawDesc
        ? rawDesc.length > 140
          ? `${rawDesc.slice(0, 139).trimEnd()}…`
          : rawDesc
        : "";
      const descPart = shortDesc ? `${shortDesc} | ` : "";
      return `- ${s.name} (${s.transport}, ${s.runOn}, ${s.scope}): ${descPart}tools: ${toolList}`;
    });

    return [
      {
        name: "mcp_get_server_info",
        description:
          "Read the overview description, full instructions (configured + MCP initialize instructions), and tool list for an on-demand MCP server.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            server: {
              type: "string",
              enum: serverNames,
              description: "On-demand MCP server name.",
            },
          },
          required: ["server"],
        },
      },
      {
        name: "mcp_get_tool_schema",
        description: [
          "Inspect available tools and full inputSchema(s) for an on-demand MCP server before calling them with mcp_call_tool. Pass `tools: [...]` to fetch multiple tool schemas in one call, `tool` for one, or omit both to list all tools.",
          "Available on-demand MCP servers:",
          ...catalogLines,
        ].join("\n"),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            server: {
              type: "string",
              enum: serverNames,
              description: "On-demand MCP server name.",
            },
            tool: {
              type: "string",
              description:
                "Optional single tool name to fetch full inputSchema; omit both tool and tools to list all tools on that server.",
            },
            tools: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional list of tool names to fetch full inputSchemas in one batch call (preferred over calling mcp_get_tool_schema repeatedly).",
            },
          },
          required: ["server"],
        },
      },
      {
        name: "mcp_call_tool",
        description:
          "Invoke a tool on an on-demand MCP server after inspecting its schema via mcp_get_tool_schema. Always call this on server \"studio_mcp\" (never pass an on-demand server name directly as ServerName).",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: true,
        },
        inputSchema: {
          type: "object",
          properties: {
            server: {
              type: "string",
              enum: serverNames,
              description: "On-demand MCP server name.",
            },
            tool: {
              type: "string",
              description: "Exact tool name to invoke on that MCP server.",
            },
            arguments: {
              type: "object",
              additionalProperties: true,
              description: "JSON arguments matching the tool's inputSchema.",
            },
          },
          required: ["server", "tool"],
        },
      },
    ];
  }

  private async handleLazyToolCall(
    ctx: ExtMcpTurnContext,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    const serverArg = typeof args.server === "string" ? args.server.trim() : "";
    const srv = serverArg ? ctx.lazyServersByName.get(serverArg.toLowerCase()) : undefined;
    if (!srv) {
      const available = ctx.lazyServersOrdered.map((s) => s.name).join(", ") || "none";
      return {
        content: [
          {
            type: "text",
            text: `Unknown or non-lazy MCP server "${serverArg}". Available on-demand servers: ${available}`,
          },
        ],
        isError: true,
      };
    }

    const invokeViaSummary = `Call tool "mcp_call_tool" on server "studio_mcp" with { server: "${srv.name}", tool: "<tool_name>", arguments: { ... } }. Do NOT call server "${srv.name}" directly.`;

    if (toolName === "mcp_get_server_info") {
      try {
        const tools = await this.fetchLazyServerTools(ctx, srv, signal);
        const remoteInstructions = ctx.lazyServerInstructions.get(srv.name.toLowerCase());
        const combinedInstructions = [srv.instructions?.trim(), remoteInstructions?.trim()]
          .filter((v, idx, arr): v is string => Boolean(v) && arr.indexOf(v) === idx)
          .join("\n\n");
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  server: srv.name,
                  scope: srv.scope,
                  transport: srv.transport,
                  runOn: srv.runOn,
                  invokeVia: invokeViaSummary,
                  ...(srv.description ? { description: srv.description } : {}),
                  ...(combinedInstructions ? { instructions: combinedInstructions } : {}),
                  tools: tools.map((t) => ({
                    name: t.name,
                    ...(typeof t.description === "string" ? { description: t.description } : {}),
                  })),
                },
                null,
                2,
              ),
            },
          ],
          isError: false,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        };
      }
    }

    if (toolName === "mcp_get_tool_schema") {
      try {
        const tools = await this.fetchLazyServerTools(ctx, srv, signal);
        const targetTool = typeof args.tool === "string" ? args.tool.trim() : "";
        const rawToolsList = Array.isArray(args.tools)
          ? args.tools
              .map((v) => (typeof v === "string" ? v.trim() : ""))
              .filter(Boolean)
          : [];

        if (!targetTool && rawToolsList.length === 0) {
          const hasInstructions = Boolean(
            srv.instructions?.trim() || ctx.lazyServerInstructions.get(srv.name.toLowerCase()),
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    server: srv.name,
                    invokeVia: invokeViaSummary,
                    ...(srv.description ? { description: srv.description } : {}),
                    ...(hasInstructions ? { hasInstructions: true } : {}),
                    tools: tools.map((t) => ({
                      name: t.name,
                      ...(typeof t.description === "string" ? { description: t.description } : {}),
                    })),
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: false,
          };
        }

        if (rawToolsList.length > 0) {
          const combined = [...(targetTool ? [targetTool] : []), ...rawToolsList];
          const requestedNames: string[] = [];
          const seenRequested = new Set<string>();
          for (const name of combined) {
            const lower = name.toLowerCase();
            if (seenRequested.has(lower)) continue;
            seenRequested.add(lower);
            requestedNames.push(name);
          }

          const matchedTools: Array<Record<string, unknown>> = [];
          const seenMatched = new Set<string>();
          const missingTools: string[] = [];
          for (const name of requestedNames) {
            const matched =
              tools.find((t) => t.name === name) ??
              tools.find((t) => String(t.name).toLowerCase() === name.toLowerCase());
            if (!matched) {
              missingTools.push(name);
              continue;
            }
            const canonicalLower = String(matched.name).toLowerCase();
            if (seenMatched.has(canonicalLower)) continue;
            seenMatched.add(canonicalLower);
            matchedTools.push(matched);
          }

          if (matchedTools.length === 0) {
            return {
              content: [
                {
                  type: "text",
                  text: `Tool(s) not found on "${srv.name}": ${missingTools.join(", ")}. Available tools: ${tools.map((t) => t.name).join(", ")}`,
                },
              ],
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    server: srv.name,
                    invokeVia: invokeViaSummary,
                    tools: matchedTools,
                    ...(missingTools.length > 0
                      ? {
                          missing: missingTools,
                          availableTools: tools.map((t) => String(t.name)),
                        }
                      : {}),
                  },
                  null,
                  2,
                ),
              },
            ],
            isError: false,
          };
        }

        const matched =
          tools.find((t) => t.name === targetTool) ??
          tools.find((t) => String(t.name).toLowerCase() === targetTool.toLowerCase());
        if (!matched) {
          return {
            content: [
              {
                type: "text",
                text: `Tool "${targetTool}" not found on "${srv.name}". Available tools: ${tools.map((t) => t.name).join(", ")}`,
              },
            ],
            isError: true,
          };
        }
        const matchedName = String(matched.name);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  server: srv.name,
                  invokeVia: `Call tool "mcp_call_tool" on server "studio_mcp" with callTemplate below (filling in arguments). Do NOT call server "${srv.name}" directly.`,
                  callTemplate: {
                    server: srv.name,
                    tool: matchedName,
                    arguments: {},
                  },
                  tool: matched,
                },
                null,
                2,
              ),
            },
          ],
          isError: false,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        };
      }
    }

    if (toolName === "mcp_call_tool") {
      const targetTool = typeof args.tool === "string" ? args.tool.trim() : "";
      if (!targetTool) {
        return {
          content: [{ type: "text", text: "Missing required argument: tool" }],
          isError: true,
        };
      }
      const toolArgs =
        args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? (args.arguments as Record<string, unknown>)
          : {};

      try {
        await this.ensureLazyUpstreamInitialized(ctx, srv, signal);
        const callRes = await this.callUpstreamRpc(
          ctx,
          srv,
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: targetTool, arguments: toolArgs },
          },
          { signal, lazy: true, logCall: true },
        );
        if (callRes.payload?.error) {
          const errObj = callRes.payload.error as Record<string, unknown>;
          return {
            content: [
              {
                type: "text",
                text:
                  typeof errObj.message === "string"
                    ? errObj.message
                    : JSON.stringify(callRes.payload.error),
              },
            ],
            isError: true,
          };
        }
        const resultObj = callRes.payload?.result;
        if (resultObj && typeof resultObj === "object") {
          return resultObj as Record<string, unknown>;
        }
        return { content: [{ type: "text", text: JSON.stringify(resultObj ?? null) }], isError: false };
      } catch (err) {
        return {
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        };
      }
    }

    return {
      content: [{ type: "text", text: `Unknown tool on studio_mcp: ${toolName}` }],
      isError: true,
    };
  }

  async invokeLazyToolByToken(
    token: string,
    toolName: string,
    rawArgs: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx || ctx.revoked || ctx.abortSignal?.aborted || signal?.aborted) {
      return {
        content: [{ type: "text", text: "Unauthorized or expired MCP bridge session." }],
        isError: true,
      };
    }
    return this.handleLazyToolCall(ctx, toolName, rawArgs, signal);
  }

  async handleLazyBridgeRequest(c: Context): Promise<Response> {
    const auth = this.authorizeLoopbackRequest(c);
    if (!auth.ok) return auth.response;
    const { ctx } = auth;

    const method = c.req.method.toUpperCase();
    if (method === "GET") return c.text("Method Not Allowed", 405);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST") return c.text("Method Not Allowed", 405);

    let body: JsonRpcRequestPayload;
    try {
      body = (await c.req.json()) as JsonRpcRequestPayload;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }
    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpcMethod === "initialize") {
      const paramsObj =
        body.params && typeof body.params === "object"
          ? (body.params as Record<string, unknown>)
          : undefined;
      const protoVer =
        typeof paramsObj?.protocolVersion === "string" ? paramsObj.protocolVersion : "2025-06-18";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: LAZY_BRIDGE_NAME, version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }
    if (rpcMethod === "ping") return c.json(jsonRpcResult(id, {}));
    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: this.buildLazyBridgeToolDefinitions(ctx) }));
    }
    if (rpcMethod === "tools/call") {
      const paramsObj =
        body.params && typeof body.params === "object"
          ? (body.params as Record<string, unknown>)
          : undefined;
      const toolName = typeof paramsObj?.name === "string" ? paramsObj.name : "";
      const gate = ctx.turnGate?.beginMcpTool(`studio_mcp:${toolName}`);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(id, {
            content: [
              {
                type: "text",
                text: "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
              },
            ],
            isError: true,
          }),
        );
      }
      try {
        const result = await this.handleLazyToolCall(
          ctx,
          toolName,
          paramsObj?.arguments,
          c.req.raw?.signal,
        );
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }
    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }

  async handleRequest(c: Context): Promise<Response> {
    const auth = this.authorizeLoopbackRequest(c);
    if (!auth.ok) return auth.response;
    const { ctx } = auth;

    const rawName = c.req.param("name") ?? "";
    let serverName = rawName;
    try {
      serverName = decodeURIComponent(rawName);
    } catch {
      return c.json({ error: "Invalid MCP server name" }, 400);
    }
    const srv = ctx.eagerServersByName.get(serverName.toLowerCase());
    if (!srv) {
      return c.json({ error: `MCP server "${serverName}" is not active for this turn` }, 404);
    }

    const httpMethod = c.req.method.toUpperCase();
    if (httpMethod === "GET") return c.text("Method Not Allowed", 405);
    if (httpMethod === "DELETE") {
      const p = ctx.stdioSessions.get(srv.name.toLowerCase());
      if (p) {
        ctx.stdioSessions.delete(srv.name.toLowerCase());
        const client = await p.catch(() => null);
        client?.close();
      }
      const upstreamSid = ctx.httpSessionIds.get(srv.name.toLowerCase());
      if (srv.transport === "http" && srv.url && upstreamSid) {
        ctx.httpSessionIds.delete(srv.name.toLowerCase());
        try {
          await fetch(srv.url, {
            method: "DELETE",
            headers: buildHttpUpstreamHeaders(srv, upstreamSid),
          });
        } catch {
          // best-effort upstream DELETE
        }
      }
      return new Response(null, { status: 204 });
    }
    if (httpMethod !== "POST") return c.text("Method Not Allowed", 405);

    let body: JsonRpcRequestPayload;
    try {
      body = (await c.req.json()) as JsonRpcRequestPayload;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }

    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;
    const isNotification = rpcMethod.startsWith("notifications/");

    let gate: { allowed: true; release: () => void } | { allowed: false } | undefined;
    if (rpcMethod === "tools/call") {
      const paramsObj =
        body.params && typeof body.params === "object"
          ? (body.params as Record<string, unknown>)
          : undefined;
      const toolName = typeof paramsObj?.name === "string" ? paramsObj.name : "";
      gate = ctx.turnGate?.beginMcpTool(`${srv.name}:${toolName}`);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(id, {
            content: [
              {
                type: "text",
                text: "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
              },
            ],
            isError: true,
          }),
        );
      }
    }

    try {
      const res = await this.callUpstreamRpc(ctx, srv, body, {
        signal: c.req.raw?.signal,
        lazy: false,
        logCall: true,
      });
      if (res.isNotification || isNotification) {
        return new Response(null, { status: 202 });
      }
      return c.json(res.payload ?? jsonRpcResult(id, {}), 200, { "mcp-session-id": ctx.turnId });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotification) return new Response(null, { status: 202 });
      return c.json(jsonRpcError(id, -32000, msg), 200);
    } finally {
      if (gate?.allowed) gate.release();
    }
  }

  async testServer(
    srv: McpServerRuntimeConfig,
    opts?: { workDir?: string; timeoutMs?: number },
  ): Promise<McpTestResult> {
    const startedAt = Date.now();
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;

    try {
      if (srv.transport === "http") {
        let sessionId: string | undefined;
        const initRes = await this.forwardHttpMcp(
          srv,
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "token-studio", version: "0.1.0" },
            },
          },
          undefined,
          (sid) => {
            sessionId = sid;
          },
        );
        if (initRes.payload?.error) {
          throw new Error(`MCP initialize error: ${JSON.stringify(initRes.payload.error)}`);
        }

        await this.forwardHttpMcp(
          srv,
          { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
          sessionId,
          (sid) => {
            sessionId = sid;
          },
        ).catch(() => {});

        const listRes = await this.forwardHttpMcp(
          srv,
          { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
          sessionId,
          (sid) => {
            sessionId = sid;
          },
        );
        if (listRes.payload?.error) {
          throw new Error(`MCP tools/list error: ${JSON.stringify(listRes.payload.error)}`);
        }
        if (sessionId && srv.url) {
          await fetch(srv.url, {
            method: "DELETE",
            headers: buildHttpUpstreamHeaders(srv, sessionId),
            signal: AbortSignal.timeout(1000),
          }).catch(() => {});
        }
        return {
          ok: true,
          tools: parseMcpToolsPayload(listRes.payload?.result),
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      }

      const client =
        srv.runOn === "node"
          ? await spawnNodeStdioClient(this.sfClient, srv)
          : spawnHubStdioClient(srv, opts?.workDir);

      try {
        const initMsg = await client.sendRequest(
          "initialize",
          {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "token-studio", version: "0.1.0" },
          },
          timeoutMs,
        );
        if (initMsg.error) {
          throw new Error(`MCP initialize error: ${JSON.stringify(initMsg.error)}`);
        }
        client.sendNotification("notifications/initialized", {});
        const listMsg = await client.sendRequest("tools/list", {}, timeoutMs);
        if (listMsg.error) {
          throw new Error(`MCP tools/list error: ${JSON.stringify(listMsg.error)}`);
        }
        return {
          ok: true,
          tools: parseMcpToolsPayload(listMsg.result),
          durationMs: Math.max(0, Date.now() - startedAt),
        };
      } finally {
        client.close();
      }
    } catch (err) {
      return {
        ok: false,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    }
  }
}
