import crypto from "node:crypto";
import type { SkillsMcpConfig } from "@studio/protocol";
import type { Context } from "hono";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import type { StoredConfig } from "../config.js";
import type { RedactContext } from "../logging/redact.js";
import type { RemoteSkillFsClient, SkillProjectTarget } from "./manager.js";
import {
  getSkillsToolDefinitions,
  skillList,
  skillRead,
  skillReadFile,
  type SkillsAccessResult,
} from "./skills-access.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_SKILLS_MCP_TOKEN";

function sha256Hex(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export interface SkillsMcpTurnContext {
  tokenHash: string;
  rawToken: string;
  sessionId: string;
  turnId: string;
  projectTarget?: SkillProjectTarget;
  widgetsAvailable: boolean;
  todosAvailable: boolean;
  abortSignal?: AbortSignal;
  revokeController: AbortController;
  turnGate?: TurnToolGate;
  revoked: boolean;
  graceTimer?: NodeJS.Timeout;
}

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toMcpResponse(res: SkillsAccessResult) {
  if (res.ok) {
    return {
      content: [{ type: "text", text: JSON.stringify(res.payload, null, 2) }],
      isError: false,
    };
  }
  return {
    content: [{ type: "text", text: res.error }],
    isError: true,
  };
}

export class SkillsMcpServer {
  private readonly portProvider: () => number;
  private readonly sfClient?: RemoteSkillFsClient;
  private readonly redactContext?: RedactContext;
  private readonly getStoredConfig: () => StoredConfig;
  private readonly tokensByHash = new Map<string, SkillsMcpTurnContext>();

  constructor(opts: {
    portProvider: () => number;
    sfClient?: RemoteSkillFsClient;
    redactContext?: RedactContext;
    getStoredConfig: () => StoredConfig;
  }) {
    this.portProvider = opts.portProvider;
    this.sfClient = opts.sfClient;
    this.redactContext = opts.redactContext;
    this.getStoredConfig = opts.getStoredConfig;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    projectTarget?: SkillProjectTarget;
    widgetsAvailable: boolean;
    todosAvailable: boolean;
    abortSignal?: AbortSignal;
    turnGate?: TurnToolGate;
  }): SkillsMcpConfig {
    const rawToken = `ts-skills-${crypto.randomBytes(24).toString("hex")}`;
    const tokenHash = sha256Hex(rawToken);
    this.tokensByHash.set(tokenHash, {
      tokenHash,
      rawToken,
      sessionId: params.sessionId,
      turnId: params.turnId,
      projectTarget: params.projectTarget,
      widgetsAvailable: params.widgetsAvailable,
      todosAvailable: params.todosAvailable,
      abortSignal: params.abortSignal,
      revokeController: new AbortController(),
      turnGate: params.turnGate,
      revoked: false,
    });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/skills-mcp`,
      bearerToken: rawToken,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  /**
   * H6 + M6: Immediately marks token revoked AND aborts in-flight calls so new or ongoing
   * MCP calls are denied right away, while retaining the secret for 5s trailing log redaction.
   */
  revokeTurnToken(rawToken: string): void {
    const tokenHash = sha256Hex(rawToken);
    const entry = this.tokensByHash.get(tokenHash);
    if (!entry) return;
    entry.revoked = true;
    entry.revokeController.abort();
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.tokensByHash.delete(tokenHash);
    }, MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    const out: Array<{ value: string; mask: string }> = [];
    for (const entry of this.tokensByHash.values()) {
      out.push({
        value: entry.rawToken,
        mask: `ts-skills-…${entry.rawToken.slice(-4)}`,
      });
    }
    return out;
  }

  disposeAll(): void {
    for (const entry of this.tokensByHash.values()) {
      entry.revoked = true;
      entry.revokeController.abort();
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokensByHash.clear();
  }

  private async handleToolCall(
    ctx: SkillsMcpTurnContext,
    toolName: string,
    rawArgs: unknown,
    reqSignal?: AbortSignal,
  ): Promise<ReturnType<typeof toMcpResponse>> {
    if (
      ctx.revoked ||
      ctx.revokeController.signal.aborted ||
      ctx.abortSignal?.aborted ||
      reqSignal?.aborted
    ) {
      return toMcpResponse({ ok: false, error: "Turn aborted or token revoked." });
    }
    const signals = [ctx.revokeController.signal];
    if (ctx.abortSignal) signals.push(ctx.abortSignal);
    if (reqSignal) signals.push(reqSignal);
    const signal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
    const accessCtx = {
      projectTarget: ctx.projectTarget,
      stored: this.getStoredConfig(),
      sfClient: this.sfClient,
      redactContext: this.redactContext,
      strictMuseRedaction: false,
      widgetsAvailable: ctx.widgetsAvailable,
      todosAvailable: ctx.todosAvailable,
      signal,
    };

    try {
      let res: SkillsAccessResult;
      if (toolName === "skill_list") {
        res = await skillList(accessCtx, rawArgs);
      } else if (toolName === "skill_read") {
        res = await skillRead(accessCtx, rawArgs);
      } else if (toolName === "skill_read_file") {
        res = await skillReadFile(accessCtx, rawArgs);
      } else {
        return toMcpResponse({ ok: false, error: `Unknown tool: ${toolName}` });
      }
      // M6: Re-check revocation/abort after async I/O before serializing response.
      if (ctx.revoked || signal.aborted) {
        return toMcpResponse({ ok: false, error: "Turn aborted or token revoked." });
      }
      return toMcpResponse(res);
    } catch {
      return toMcpResponse({ ok: false, error: "Internal skills tool error." });
    }
  }

  async handleRequest(c: Context): Promise<Response> {
    const hostHeader = c.req.header("host") ?? "";
    const hostName = hostHeader.split(":")[0]?.toLowerCase() ?? "";
    if (hostName !== "127.0.0.1" && hostName !== "localhost") {
      return c.json({ error: "Forbidden host" }, 403);
    }

    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const ctx = token ? this.tokensByHash.get(sha256Hex(token)) : undefined;
    if (!ctx || ctx.revoked) {
      return c.json({ error: "Unauthorized MCP token" }, 401);
    }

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

    // Re-check revocation/abort after async body read so initialize/ping/tools/list cannot bypass revoke.
    if (
      ctx.revoked ||
      ctx.revokeController.signal.aborted ||
      ctx.abortSignal?.aborted ||
      c.req.raw?.signal?.aborted
    ) {
      return c.json({ error: "Unauthorized MCP token" }, 401);
    }

    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) {
      return new Response(null, { status: 202 });
    }

    if (rpcMethod === "initialize") {
      const protoVer =
        typeof body.params?.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-06-18";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "studio_skills", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }

    if (rpcMethod === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: getSkillsToolDefinitions() }));
    }

    if (rpcMethod === "tools/call") {
      if (ctx.revoked || ctx.revokeController.signal.aborted || ctx.abortSignal?.aborted) {
        return c.json({ error: "Unauthorized MCP token" }, 401);
      }
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const args = body.params?.arguments;
      const gate = ctx.turnGate?.beginMcpTool(toolName);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(
            id,
            toMcpResponse({
              ok: false,
              error:
                "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
            }),
          ),
        );
      }
      try {
        const result = await this.handleToolCall(ctx, toolName, args, c.req.raw?.signal);
        if (ctx.revoked) {
          return c.json({ error: "Unauthorized MCP token" }, 401);
        }
        return c.json(jsonRpcResult(id, result));
      } catch {
        return c.json(jsonRpcError(id, -32603, "Internal skills tool error."), 500);
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
