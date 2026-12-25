import crypto from "node:crypto";
import {
  PermissionModeSchema,
  type PermissionMode,
  type SessionType,
  type SubagentMcpConfig,
} from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import type { SubagentManager } from "./manager.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_SUBAGENT_MCP_TOKEN";

export interface SubagentMcpTurnContext {
  token: string;
  sessionId: string;
  turnId: string;
  sessionType: SessionType;
  parentSessionId?: string | null;
  subagentRole?: string | null;
  permissionMode: PermissionMode;
  abortSignal?: AbortSignal;
  turnGate?: TurnToolGate;
  graceTimer?: NodeJS.Timeout;
}

const ListModelsArgsSchema = z.object({
  provider: z.string().trim().min(1).max(60).optional(),
  refresh: z.boolean().optional(),
});

const SpawnSubagentArgsSchema = z.object({
  role: z.string().trim().min(1).max(60),
  prompt: z.string().trim().min(1),
  title: z.string().trim().min(1).max(120).optional(),
  adapterId: z.string().trim().min(1).max(60).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  thinkingLevel: z.string().trim().min(1).max(60).optional(),
  accountId: z.string().trim().min(1).max(64).optional(),
  permissionMode: PermissionModeSchema.optional(),
});

const SendToSubagentArgsSchema = z.object({
  subagentId: z.string().trim().min(1).max(120),
  message: z.string().trim().min(1),
  mode: z.enum(["queue", "graceful", "force"]).optional(),
});

const ListSubagentsArgsSchema = z.object({
  includeClosed: z.boolean().optional(),
});

const ReadSubagentArgsSchema = z.object({
  subagentId: z.string().trim().min(1).max(120),
  turnSeq: z.number().int().min(1).optional(),
  includeTools: z.boolean().optional(),
  includePrompt: z.boolean().optional(),
  maxChars: z.number().int().min(500).max(40_000).optional(),
  offset: z.number().int().min(0).optional(),
});

const WaitSubagentArgsSchema = z.object({
  subagentId: z.string().trim().min(1).max(120).optional(),
  subagentIds: z.array(z.string().trim().min(1).max(120)).optional(),
  timeoutSeconds: z.number().min(1).max(120).optional(),
});

const SubagentIdArgsSchema = z.object({
  subagentId: z.string().trim().min(1).max(120),
});

const MessageParentArgsSchema = z.object({
  message: z.string().trim().min(1),
  kind: z.enum(["info", "blocked"]).optional(),
});

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function mcpToolOk(payload: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function mcpToolErr(message: string) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export class SubagentMcpServer {
  private readonly portProvider: () => number;
  private readonly manager: SubagentManager;
  private readonly tokens = new Map<string, SubagentMcpTurnContext>();

  constructor(opts: {
    portProvider: () => number;
    manager: SubagentManager;
  }) {
    this.portProvider = opts.portProvider;
    this.manager = opts.manager;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    sessionType: SessionType;
    parentSessionId?: string | null;
    subagentRole?: string | null;
    permissionMode: PermissionMode;
    abortSignal?: AbortSignal;
    turnGate?: TurnToolGate;
  }): SubagentMcpConfig {
    const token = `ts-sub-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, {
      token,
      sessionId: params.sessionId,
      turnId: params.turnId,
      sessionType: params.sessionType,
      parentSessionId: params.parentSessionId,
      subagentRole: params.subagentRole,
      permissionMode: params.permissionMode,
      abortSignal: params.abortSignal,
      turnGate: params.turnGate,
    });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/subagent-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.tokens.delete(token);
    }, MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    return [...this.tokens.values()].map((e) => ({
      value: e.token,
      mask: `ts-sub-…${e.token.slice(-4)}`,
    }));
  }

  disposeAll(): void {
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
  }

  private getToolDefinitions(ctx: SubagentMcpTurnContext) {
    const listModelsTool = {
      name: "list_subagent_models",
      description:
        "Fetch live/cached list of valid K Studio providers (agy-acp, codex-openai, claude-code, codex, muse), authenticated accounts/profiles, model IDs, default models, and supported thinkingLevels for spawning subagents. Note: 'muse' is available only in project sessions (read-only, 1 concurrent).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          provider: {
            type: "string",
            enum: ["agy-acp", "codex-openai", "claude-code", "codex", "muse"],
            description:
              "Optional filter to inspect only one provider (supports Anthropic Compat aliases like openrouter, stali, gamikey, anthropic, OpenAI Compat aliases like alibaba, dashscope, openrouter-openai, openai-api, stali-openai, gamikey-openai, and muse).",
          },
          refresh: {
            type: "boolean",
            description: "Force a fresh probe of live provider model lists (default false).",
          },
        },
      },
    };

    if (ctx.sessionType === "sub") {
      return [
        listModelsTool,
        {
          name: "message_parent",
          description:
            "Send an update or blocking question back to your parent K Studio session. Use `kind=\"info\"` (default) for non-blocking progress notes while you keep working (buffered and coalesced with your next update/completion without interrupting the parent), OR `kind=\"blocked\"` ONLY when you cannot proceed without an answer and want to wake the parent immediately.",
          annotations: {
            readOnlyHint: false,
            destructiveHint: false,
            openWorldHint: false,
          },
          inputSchema: {
            type: "object",
            properties: {
              message: {
                type: "string",
                description: "Concise status update, blocking question, or partial finding for the parent agent.",
              },
              kind: {
                type: "string",
                enum: ["info", "blocked"],
                description:
                  "Delivery semantics: 'info' (default, non-blocking progress buffered until turn end) or 'blocked' (wakes parent immediately because you are blocked waiting for input).",
              },
            },
            required: ["message"],
          },
        },
      ];
    }

    const providerHint = this.manager.getCachedProviderHintLine();
    const isPlanMode = ctx.permissionMode === "plan";

    return [
      listModelsTool,
      {
        name: "spawn_subagent",
        description:
          `Spawn an independent K Studio subagent session (session_type='sub', hidden from sidebar, visible live in the UI Subagents split panel). Runs asynchronously via normal K Studio turns and automatically wakes this parent session with results when finished. ${providerHint}`,
        annotations: {
          readOnlyHint: isPlanMode,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            role: {
              type: "string",
              description: "Short role label (e.g. 'Code Reviewer', 'Bug Hunter', 'Refactor Worker').",
            },
            prompt: {
              type: "string",
              description: "Complete self-contained task instruction, file scope, and expected output format.",
            },
            title: {
              type: "string",
              description: "Optional concise title shown in the Subagents tab.",
            },
            adapterId: {
              type: "string",
              enum: ["agy-acp", "codex-openai", "claude-code", "codex", "muse"],
              description: "Optional provider ID (auto-inferred when `model` uniquely matches one provider). 'muse' is allowed only in project sessions and is forced read-only (plan mode, max 1 concurrent).",
            },
            model: {
              type: "string",
              description: "Optional model ID (call list_subagent_models for exact valid IDs; defaults to parent's model).",
            },
            thinkingLevel: {
              type: "string",
              description:
                "Optional thinking/effort level for agy-acp, codex-openai, claude-code (Anthropic Compat), or codex (OpenAI Compat) models.",
            },
            accountId: {
              type: "string",
              description:
                "Optional account/profile ID for multi-account/profile providers (agy-acp, codex-openai, claude-code, or codex OpenAI Compat profiles).",
            },
            permissionMode: {
              type: "string",
              enum: ["plan", "acceptEdits", "bypassPermissions", "default", "auto", "dontAsk"],
              description: "Optional permission mode ('plan' recommended for read-only review/research; capped at 'plan' if parent is in 'plan' mode).",
            },
          },
          required: ["role", "prompt"],
        },
      },
      {
        name: "send_to_subagent",
        description:
          "Send a follow-up message to an existing subagent (resuming its K Studio conversation thread). If idle, starts a new turn; if busy, queues or gracefully drains & interrupts.",
        annotations: {
          readOnlyHint: isPlanMode,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            subagentId: { type: "string", description: "Target subagent session ID." },
            message: { type: "string", description: "Follow-up prompt or clarification." },
            mode: {
              type: "string",
              enum: ["queue", "graceful", "force"],
              description: "Delivery when subagent is busy: 'queue' (wait for turn end, default), 'graceful' (finish current tool step then deliver), or 'force' (abort immediately).",
            },
          },
          required: ["subagentId", "message"],
        },
      },
      {
        name: "list_subagents",
        description:
          "List subagents spawned by this parent conversation with their current status, model, role, turnCount, and last output preview.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            includeClosed: {
              type: "boolean",
              description: "Include closed/archived subagents (default true; set false to hide closed/archived items).",
            },
          },
        },
      },
      {
        name: "read_subagent",
        description:
          "Read the output text, prompt preview/char count, and tool call details of a subagent's latest (or specific) turn, even while running live. Reading a completed/aborted/errored turn acknowledges its pending wakeup notification.",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            subagentId: { type: "string", description: "Subagent session ID." },
            turnSeq: { type: "integer", minimum: 1, description: "Optional 1-based turn number (defaults to latest turn)." },
            includeTools: { type: "boolean", description: "Include tool call summaries (default true)." },
            includePrompt: { type: "boolean", description: "Include full redacted prompt text (default false; promptPreview and promptTotalChars are always returned)." },
            maxChars: { type: "integer", minimum: 500, maximum: 40000, description: "Max response chars (default 16000)." },
            offset: { type: "integer", minimum: 0, description: "Character offset into response text." },
          },
          required: ["subagentId"],
        },
      },
      {
        name: "wait_subagent",
        description:
          "Wait briefly for one or more subagents to finish their active turn (blocked automatically with a 'would_deadlock' response if waiting would deadlock the shared provider concurrency pool — in that case, simply end your turn and wait for automatic wakeup).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            subagentId: { type: "string", description: "Single subagent ID to wait on." },
            subagentIds: {
              type: "array",
              items: { type: "string" },
              description: "Multiple subagent IDs to wait on (defaults to all running subagents).",
            },
            timeoutSeconds: {
              type: "number",
              minimum: 1,
              maximum: 120,
              description: "Max wait seconds (default 30, max 120).",
            },
          },
        },
      },
      {
        name: "stop_subagent",
        description: "Abort a currently running subagent turn without closing the subagent.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            subagentId: { type: "string", description: "Subagent session ID to stop." },
          },
          required: ["subagentId"],
        },
      },
      {
        name: "close_subagent",
        description: "Stop (if active) and permanently mark a subagent as closed so it no longer receives messages.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            subagentId: { type: "string", description: "Subagent session ID to close." },
          },
          required: ["subagentId"],
        },
      },
    ];
  }

  private async handleToolCall(
    ctx: SubagentMcpTurnContext,
    toolName: string,
    rawArgs: unknown,
    reqSignal?: AbortSignal,
  ): Promise<ReturnType<typeof mcpToolOk>> {
    try {
      if (toolName === "list_subagent_models") {
        const parsed = ListModelsArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        const rawProviders = await this.manager.listValidModels({
          ...parsed.data,
          parentSessionId: ctx.sessionId,
        });
        const nowMs = Date.now();
        const providers = rawProviders.map((p) => ({
          ...p,
          ...(p.accounts
            ? {
                accounts: p.accounts.map(({ quota, quotaExhaustedUntil, models: acctModels, ...rest }) => {
                  const cooldownActive = Boolean(quotaExhaustedUntil && quotaExhaustedUntil > nowMs);
                  const activeFracs = (quota?.available ? quota.groups : [])
                    .flatMap((g) => g.buckets)
                    .filter((b) => !b.disabled && typeof b.remainingFraction === "number")
                    .map((b) => b.remainingFraction as number);
                  const quotaExhausted =
                    cooldownActive ||
                    rest.quotaStatus === "exhausted" ||
                    (activeFracs.length > 0 && activeFracs.some((f) => f <= 0));
                  return {
                    ...rest,
                    ...(quotaExhausted ? { quotaExhausted: true } : {}),
                    ...(cooldownActive ? { quotaExhaustedUntil } : {}),
                    ...(p.adapterId === "agy-acp" && acctModels
                      ? { modelIds: acctModels.map((m) => m.id) }
                      : acctModels
                        ? { models: acctModels }
                        : {}),
                  };
                }),
              }
            : {}),
        }));
        return mcpToolOk({ providers });
      }

      if (toolName === "message_parent") {
        const parsed = MessageParentArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        return mcpToolOk(
          this.manager.messageParent(ctx, parsed.data.message, parsed.data.kind ?? "info"),
        );
      }

      if (ctx.sessionType === "sub") {
        return mcpToolErr(
          `Tool "${toolName}" is not available inside a subagent session (max depth reached). Use message_parent to communicate with the parent.`,
        );
      }

      if (toolName === "spawn_subagent") {
        const parsed = SpawnSubagentArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        const res = await this.manager.spawnSubagent(ctx, parsed.data);
        return mcpToolOk(res);
      }

      if (toolName === "send_to_subagent") {
        const parsed = SendToSubagentArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        const res = await this.manager.sendToSubagent(ctx, parsed.data);
        return mcpToolOk(res);
      }

      if (toolName === "list_subagents") {
        const parsed = ListSubagentsArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        const includeClosed = parsed.data.includeClosed ?? true;
        const allSubs = this.manager.listSubagents(ctx.sessionId);
        let activeCount = 0;
        let openCount = 0;
        let closedCount = 0;
        for (const s of allSubs) {
          if (s.closed || s.status === "closed") {
            closedCount += 1;
          } else {
            openCount += 1;
            if (s.status === "running" || s.status === "queued") {
              activeCount += 1;
            }
          }
        }
        const subagents = includeClosed
          ? allSubs
          : allSubs.filter((s) => !s.closed && s.status !== "closed");
        return mcpToolOk({
          activeCount,
          openCount,
          closedCount,
          subagents,
        });
      }

      if (toolName === "read_subagent") {
        const parsed = ReadSubagentArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        return mcpToolOk(this.manager.readSubagent(ctx, parsed.data));
      }

      if (toolName === "wait_subagent") {
        const parsed = WaitSubagentArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        const ids = [
          ...(parsed.data.subagentIds ?? []),
          ...(parsed.data.subagentId ? [parsed.data.subagentId] : []),
        ];
        const res = await this.manager.waitSubagents(
          ctx,
          {
            subagentIds: ids.length > 0 ? ids : undefined,
            timeoutSeconds: parsed.data.timeoutSeconds,
          },
          combineSignals(ctx.abortSignal, reqSignal),
        );
        return mcpToolOk(res);
      }

      if (toolName === "stop_subagent") {
        const parsed = SubagentIdArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        return mcpToolOk(await this.manager.stopSubagent(ctx, parsed.data.subagentId));
      }

      if (toolName === "close_subagent") {
        const parsed = SubagentIdArgsSchema.safeParse(rawArgs ?? {});
        if (!parsed.success) {
          return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
        }
        return mcpToolOk(await this.manager.closeSubagent(ctx, parsed.data.subagentId));
      }

      return mcpToolErr(`Unknown tool: ${toolName}`);
    } catch (err) {
      return mcpToolErr(err instanceof Error ? err.message : String(err));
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
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx) {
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
          serverInfo: { name: "studio_subagent", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }

    if (rpcMethod === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: this.getToolDefinitions(ctx) }));
    }

    if (rpcMethod === "tools/call") {
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const args = body.params?.arguments;
      const gate = ctx.turnGate?.beginMcpTool(toolName);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
            ),
          ),
        );
      }
      try {
        const result = await this.handleToolCall(ctx, toolName, args, c.req.raw?.signal);
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
