import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { PermissionMode, TaskMcpConfig } from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import type { StudioRepository } from "../db/repository.js";
import { redactString, type RedactContext } from "../logging/redact.js";
import { resolveNodeScopedPath } from "../nodes/paths.js";
import { PathSecurityError } from "../workspace/fs.js";
import { isInsideRoot } from "../workspace/security.js";
import type { ScheduleManager } from "./schedule-manager.js";
import type { BackgroundTaskManager } from "./task-manager.js";
import type { WakeupDispatcher } from "./wakeup-dispatcher.js";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_TASK_MCP_TOKEN";

export interface TaskMcpTurnContext {
  token: string;
  sessionId: string;
  turnId: string;
  workDir: string;
  permissionMode: PermissionMode;
  nodeId?: string;
  nodeName?: string;
  nodePlatform?: string | null;
  nodeProjectPath?: string;
  turnGate?: TurnToolGate;
  graceTimer?: NodeJS.Timeout;
  revoked?: boolean;
}

const RunBackgroundCommandArgsSchema = z.object({
  command: z.string().min(1),
  summary: z.string().min(1).max(200).optional(),
  cwd: z.string().optional(),
  tty: z.boolean().optional(),
  isDaemon: z.boolean().optional(),
  waitMsBeforeAsync: z
    .number()
    .finite()
    .transform((v) => Math.min(15000, Math.max(500, Math.round(v))))
    .optional(),
  wakeOnExit: z.boolean().optional(),
  wakeOnPattern: z.string().optional(),
});

const ManageTaskArgsSchema = z.object({
  action: z.enum(["list", "status", "send_input", "kill"]),
  taskId: z.string().optional(),
  input: z.string().optional(),
  fromOffset: z.number().int().nonnegative().optional(),
  tailBytes: z.number().int().positive().max(32768).optional(),
});

const ScheduleArgsSchema = z.object({
  durationSeconds: z.number().positive().optional(),
  cronExpression: z.string().optional(),
  prompt: z.string().min(1),
  cancelOn: z.string().optional(),
  isDaemon: z.boolean().optional(),
  maxIterations: z.number().int().positive().max(10000).optional(),
});

const ConversationSearchArgsSchema = z.object({
  query: z.string().trim().min(1).max(200),
  limit: z.number().int().min(1).max(20).optional(),
});

const ConversationReadTurnArgsSchema = z.object({
  seq: z.number().int().min(1),
  includeTools: z.boolean().optional(),
  maxChars: z.number().int().min(500).max(40_000).optional(),
  offset: z.number().int().min(0).optional(),
  toolOffset: z.number().int().min(0).optional(),
  toolLimit: z.number().int().min(1).max(60).optional(),
  toolOutputMaxChars: z.number().int().min(200).max(4000).optional(),
});

const HISTORY_MCP_TOOL_RE = /(?:^|:)conversation_(?:search|read_turn)$/i;
const SEARCH_BATCH_SIZE = 25;

function extractMatchSnippet(text: string, needleLower: string, radius = 140): string {
  const idx = text.toLowerCase().indexOf(needleLower);
  if (idx < 0) return "";
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + needleLower.length + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

function resolveTaskCwd(
  workspaceRoot: string,
  requestedCwd: string | undefined,
  permissionMode: PermissionMode,
): string {
  const realRoot = fs.realpathSync(workspaceRoot);
  if (!requestedCwd || !requestedCwd.trim()) {
    return realRoot;
  }

  const trimmed = requestedCwd.trim();
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(realRoot, trimmed);

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`Working directory does not exist: ${resolved}`);
  }
  const realTarget = fs.realpathSync(resolved);

  if (permissionMode !== "bypassPermissions" && !isInsideRoot(realRoot, realTarget)) {
    throw new PathSecurityError(
      `Requested cwd "${requestedCwd}" escapes session workspace root (${realRoot}).`,
    );
  }
  return realTarget;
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

export class TaskMcpServer {
  private readonly portProvider: () => number;
  private readonly taskManager: BackgroundTaskManager;
  private readonly scheduleManager: ScheduleManager;
  private readonly wakeupDispatcher?: WakeupDispatcher;
  private readonly repo?: StudioRepository;
  private readonly redactContext?: RedactContext;
  private readonly tokens = new Map<string, TaskMcpTurnContext>();

  constructor(opts: {
    portProvider: () => number;
    taskManager: BackgroundTaskManager;
    scheduleManager: ScheduleManager;
    wakeupDispatcher?: WakeupDispatcher;
    repo?: StudioRepository;
    redactContext?: RedactContext;
  }) {
    this.portProvider = opts.portProvider;
    this.taskManager = opts.taskManager;
    this.scheduleManager = opts.scheduleManager;
    this.wakeupDispatcher = opts.wakeupDispatcher;
    this.repo = opts.repo;
    this.redactContext = opts.redactContext;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    workDir: string;
    permissionMode: PermissionMode;
    nodeId?: string | null;
    nodeName?: string;
    nodePlatform?: string | null;
    nodeProjectPath?: string;
    turnGate?: TurnToolGate;
  }): TaskMcpConfig {
    const token = `ts-mcp-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, {
      token,
      sessionId: params.sessionId,
      turnId: params.turnId,
      workDir: params.workDir,
      permissionMode: params.permissionMode,
      nodeId: params.nodeId ?? undefined,
      nodeName: params.nodeName,
      nodePlatform: params.nodePlatform ?? null,
      nodeProjectPath: params.nodeProjectPath,
      turnGate: params.turnGate,
    });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    entry.revoked = true;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.tokens.delete(token);
    }, MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    const out: Array<{ value: string; mask: string }> = [];
    for (const entry of this.tokens.values()) {
      out.push({
        value: entry.token,
        mask: `ts-mcp-…${entry.token.slice(-4)}`,
      });
    }
    return out;
  }

  disposeAll(): void {
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
  }

  private getToolDefinitions(ctx: TaskMcpTurnContext) {
    const { permissionMode } = ctx;
    const manageTool = {
      name: "manage_task",
      description:
        "Inspect, interact with, or terminate background tasks and scheduled jobs in this session. Actions: 'list' (lists tasks and schedules), 'status' (reads task log from fromOffset or tailBytes and acknowledges completion at EOF for that task only), 'send_input' (writes input to a running task stdin/PTY; include \\n for Enter or \\x03 for Ctrl-C), 'kill' (stops a running task or cancels a schedule id).",
      annotations: {
        readOnlyHint: permissionMode === "plan",
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["list", "status", "send_input", "kill"] },
          taskId: { type: "string", description: "Task ID (task_...) or schedule ID (sched_...)" },
          input: { type: "string", description: "Raw input to deliver when action='send_input'" },
          fromOffset: { type: "integer", minimum: 0, description: "Byte offset to read logs incrementally" },
          tailBytes: { type: "integer", minimum: 256, maximum: 32768, description: "Max bytes to return" },
        },
        required: ["action"],
      },
    };

    const historyTools: Array<Record<string, unknown>> = this.repo
      ? [
          {
            name: "conversation_search",
            description:
              "Search earlier turns in THIS conversation (prompts, responses, attachments, and tool calls/outputs) by keyword. Use after a provider switch or compaction when you need exact details from earlier turns.",
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: false,
            },
            inputSchema: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Case-insensitive keyword or phrase to search for in prior turns",
                },
                limit: {
                  type: "integer",
                  minimum: 1,
                  maximum: 20,
                  description: "Max matching turns to return (default 8, most recent first)",
                },
              },
              required: ["query"],
            },
          },
          {
            name: "conversation_read_turn",
            description:
              "Read the full prompt, attachment metadata, assistant response, and tool summary of a specific earlier turn (`seq`) in THIS conversation. Supports offset/maxChars pagination for very long turns.",
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: false,
            },
            inputSchema: {
              type: "object",
              properties: {
                seq: {
                  type: "integer",
                  minimum: 1,
                  description:
                    "1-based turn sequence number (e.g. from the handover transcript or conversation_search)",
                },
                includeTools: {
                  type: "boolean",
                  description: "Include tool call summaries and error/output snippets (default true)",
                },
                maxChars: {
                  type: "integer",
                  minimum: 500,
                  maximum: 40000,
                  description:
                    "Max characters of assistant response text to return per call (default 16000)",
                },
                offset: {
                  type: "integer",
                  minimum: 0,
                  description:
                    "Character offset into assistant response text for pagination (default 0)",
                },
                toolOffset: {
                  type: "integer",
                  minimum: 0,
                  description:
                    "0-based offset into the turn's tool list for paginating large tool histories (default 0)",
                },
                toolLimit: {
                  type: "integer",
                  minimum: 1,
                  maximum: 60,
                  description: "Max tools to return per call (default 30, max 60)",
                },
                toolOutputMaxChars: {
                  type: "integer",
                  minimum: 200,
                  maximum: 4000,
                  description: "Max characters per tool output snippet (default 600)",
                },
              },
              required: ["seq"],
            },
          },
        ]
      : [];

    if (permissionMode === "plan") {
      return [manageTool, ...historyTools];
    }

    let runDescription =
      "Run a shell command in the background with optional PTY and automatic turn wakeup on exit or output pattern match. If it finishes within waitMsBeforeAsync, returns synchronously; otherwise moves to background and notifies this session automatically later.";
    let commandDescription = "Shell command executed via /bin/bash -lc";
    let cwdDescription = "Working directory (defaults to session workspace)";

    if (ctx.nodeId) {
      const platform = ctx.nodePlatform?.trim() || "";
      const isWindows = /^win/i.test(platform);
      const isKnownPosix = Boolean(platform && !isWindows);
      const targetLabel = ctx.nodeName
        ? `"${ctx.nodeName}"${platform ? ` (${platform})` : ""}`
        : ctx.nodeId;
      const scopeLabel = ctx.nodeProjectPath
        ? `project "${ctx.nodeProjectPath}" on ${targetLabel}`
        : `node root of ${targetLabel}`;
      const shellDesc = isWindows
        ? "powershell.exe -NoProfile -NonInteractive -Command"
        : isKnownPosix
          ? "bash"
          : "bash on Linux/macOS or powershell.exe (-NoProfile -NonInteractive -Command) on Windows";

      runDescription =
        `Run a shell command in the background ON REMOTE NODE ${targetLabel} via ${shellDesc} ` +
        `(NOT the hub server's local shell) with automatic turn wakeup on exit or output pattern match. ` +
        `Default cwd is ${scopeLabel}. If it finishes within waitMsBeforeAsync, returns synchronously; ` +
        `otherwise moves to background and notifies this session automatically later.`;
      commandDescription = isWindows
        ? `PowerShell command executed on remote node ${targetLabel} via powershell.exe -NoProfile -NonInteractive -Command (use PowerShell syntax such as Get-Date, Start-Sleep, $env:VAR; do NOT use bash/POSIX syntax)`
        : isKnownPosix
          ? `Bash command executed on remote node ${targetLabel} via bash`
          : `Shell command executed on remote node ${targetLabel} (bash on Linux/macOS, powershell.exe on Windows)`;
      cwdDescription = `Working directory relative to ${scopeLabel} (defaults to scope root)`;
    }

    const runTool = {
      name: "run_background_command",
      description: runDescription,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", description: commandDescription },
          summary: { type: "string", description: "Short 2-6 word label shown in UI" },
          cwd: { type: "string", description: cwdDescription },
          tty: {
            type: "boolean",
            description:
              "Request interactive stream mode (supported locally; on remote nodes commands run with piped stdin/stdout so manage_task send_input works)",
          },
          isDaemon: { type: "boolean", description: "Set true for long-running servers/watchers; disables normal exit wakeup (still wakes on crash)" },
          waitMsBeforeAsync: { type: "integer", minimum: 500, maximum: 15000, description: "Wait window in ms before moving to background (500..15000, default 5000, or 1000 for daemons; out-of-range values are clamped)" },
          wakeOnExit: { type: "boolean", description: "Override whether exiting triggers an automatic wakeup turn" },
          wakeOnPattern: { type: "string", description: "Regex matched against live output lines to wake the session early while still running" },
        },
        required: ["command"],
      },
    };

    const scheduleTool = {
      name: "schedule",
      description:
        "Schedule a one-shot timer (durationSeconds) or recurring 5-field cron job (cronExpression) that wakes this session with `prompt`. Use cancelOn='any' or '<taskId>' on timers so they auto-cancel if the awaited task finishes earlier.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: {
        type: "object",
        properties: {
          durationSeconds: { type: "number", minimum: 5, maximum: 86400, description: "Delay in seconds for one-shot timer (mutually exclusive with cronExpression)" },
          cronExpression: { type: "string", description: "Standard 5-field cron expression in server local time (mutually exclusive with durationSeconds)" },
          prompt: { type: "string", description: "Instruction delivered to this session when the timer/cron fires" },
          cancelOn: { type: "string", description: "Timer only: 'never' (default), 'any', or a specific taskId" },
          isDaemon: { type: "boolean", description: "Cron metadata flag" },
          maxIterations: { type: "integer", minimum: 1, maximum: 10000, description: "Cron only: stop automatically after N firings" },
        },
        required: ["prompt"],
      },
    };

    return [runTool, manageTool, scheduleTool, ...historyTools];
  }

  private async handleToolCall(
    ctx: TaskMcpTurnContext,
    toolName: string,
    rawArgs: unknown,
  ): Promise<ReturnType<typeof mcpToolOk>> {
    if (toolName === "run_background_command") {
      if (ctx.permissionMode === "plan") {
        return mcpToolErr("Permission denied in 'plan' mode: cannot start background commands.");
      }
      const parsed = RunBackgroundCommandArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      try {
        let cwd: string;
        if (ctx.nodeId) {
          const scoped = resolveNodeScopedPath(
            ctx.nodeProjectPath ?? "",
            parsed.data.cwd ?? "",
            true,
          );
          if (!scoped.ok) {
            return mcpToolErr(scoped.error);
          }
          cwd = scoped.nodePath;
        } else {
          cwd = resolveTaskCwd(ctx.workDir, parsed.data.cwd, ctx.permissionMode);
        }
        const res = await this.taskManager.startCommand({
          sessionId: ctx.sessionId,
          originTurnId: ctx.turnId,
          command: parsed.data.command,
          cwd,
          nodeId: ctx.nodeId,
          summary: parsed.data.summary ?? parsed.data.command.slice(0, 80),
          tty: parsed.data.tty,
          isDaemon: parsed.data.isDaemon,
          waitMsBeforeAsync: parsed.data.waitMsBeforeAsync,
          wakeOnExit: parsed.data.wakeOnExit,
          wakeOnPattern: parsed.data.wakeOnPattern,
        });
        return mcpToolOk({
          status: res.status,
          backgrounded: res.backgrounded,
          taskId: res.task.id,
          pid: res.task.pid,
          exitCode: res.task.exitCode,
          patternMatched: res.task.patternMatched,
          logBytes: res.logBytes,
          output: res.output,
        });
      } catch (err) {
        return mcpToolErr(err instanceof Error ? err.message : String(err));
      }
    }

    if (toolName === "manage_task") {
      const parsed = ManageTaskArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const { action, taskId, input, fromOffset, tailBytes } = parsed.data;
      try {
        if (action === "list") {
          return mcpToolOk({
            tasks: this.taskManager.listTasks(ctx.sessionId),
            schedules: this.scheduleManager.listJobs(ctx.sessionId),
          });
        }

        if (!taskId) {
          return mcpToolErr(`taskId is required for action='${action}'.`);
        }

        if (action === "status") {
          if (taskId.startsWith("sched_")) {
            const job = this.scheduleManager.listJobs(ctx.sessionId).find((j) => j.id === taskId);
            if (!job) return mcpToolErr(`Schedule not found: ${taskId}`);
            return mcpToolOk({ schedule: job });
          }
          const log = this.taskManager.readTaskLog(taskId, {
            sessionId: ctx.sessionId,
            fromOffset,
            tailBytes,
          });
          // Reaching EOF on a terminal task (incremental EOF or default tail) acknowledges
          // completion so onTurnFinished will not fire a redundant wakeup turn.
          if (log.task.status !== "running" && log.nextOffset >= log.logBytes) {
            this.wakeupDispatcher?.consumeTaskNotifications(ctx.sessionId, taskId);
          }
          return mcpToolOk(log);
        }

        if (ctx.permissionMode === "plan") {
          return mcpToolErr(`Permission denied in 'plan' mode for action='${action}'.`);
        }

        if (action === "send_input") {
          if (input === undefined) {
            return mcpToolErr("input is required for action='send_input'.");
          }
          return mcpToolOk(this.taskManager.sendInput(taskId, input, ctx.sessionId));
        }

        if (action === "kill") {
          if (taskId.startsWith("sched_")) {
            const cancelled = this.scheduleManager.cancelJob(taskId, ctx.sessionId);
            if (!cancelled) return mcpToolErr(`Schedule not found: ${taskId}`);
            return mcpToolOk({ ok: true, schedule: cancelled });
          }
          const killed = await this.taskManager.killTask(taskId, ctx.sessionId);
          this.wakeupDispatcher?.consumeTaskNotifications(ctx.sessionId, taskId);
          return mcpToolOk({ ok: true, task: killed });
        }

        return mcpToolErr(`Unsupported action: ${String(action)}`);
      } catch (err) {
        return mcpToolErr(err instanceof Error ? err.message : String(err));
      }
    }

    if (toolName === "schedule") {
      if (ctx.permissionMode === "plan") {
        return mcpToolErr("Permission denied in 'plan' mode: cannot create schedules.");
      }
      const parsed = ScheduleArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      try {
        const job = this.scheduleManager.createSchedule({
          sessionId: ctx.sessionId,
          durationSeconds: parsed.data.durationSeconds,
          cronExpression: parsed.data.cronExpression,
          prompt: parsed.data.prompt,
          cancelOn: parsed.data.cancelOn,
          isDaemon: parsed.data.isDaemon,
          maxIterations: parsed.data.maxIterations,
        });
        return mcpToolOk({
          ok: true,
          schedule: job,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
      } catch (err) {
        return mcpToolErr(err instanceof Error ? err.message : String(err));
      }
    }

    if (toolName === "conversation_search") {
      if (!this.repo) {
        return mcpToolErr("Conversation history retrieval is not enabled on this server.");
      }
      const parsed = ConversationSearchArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const needle = parsed.data.query.toLowerCase();
      const limit = parsed.data.limit ?? 8;
      const totalPriorTurns = this.repo.countSessionTurns(ctx.sessionId, ctx.turnId);
      const matches: Array<{
        seq: number;
        adapterId: string;
        model: string;
        status: string;
        startedAt: number;
        matchedIn: string[];
        snippet: string;
      }> = [];
      for (let offset = 0; matches.length < limit; offset += SEARCH_BATCH_SIZE) {
        const batch = this.repo.listTurnSearchBatch(ctx.sessionId, {
          excludeTurnId: ctx.turnId,
          limit: SEARCH_BATCH_SIZE,
          offset,
        });
        if (batch.length === 0) break;
        for (const t of batch) {
          if (matches.length >= limit) break;
          const matchedIn: string[] = [];
          let snippet = "";
          const redactedPrompt = redactString(t.prompt, this.redactContext);
          const redactedText = redactString(t.text, this.redactContext);
          const redactedError = t.error ? redactString(t.error, this.redactContext) : "";
          if (redactedPrompt.toLowerCase().includes(needle)) {
            matchedIn.push("prompt");
            snippet = extractMatchSnippet(redactedPrompt, needle);
          }
          if (redactedText.toLowerCase().includes(needle)) {
            matchedIn.push("response");
            if (!snippet) snippet = extractMatchSnippet(redactedText, needle);
          }
          if (redactedError && redactedError.toLowerCase().includes(needle)) {
            matchedIn.push("error");
            if (!snippet) snippet = extractMatchSnippet(redactedError, needle);
          }
          const attNames = (t.attachedContext ?? [])
            .map((a) => a.name || a.path)
            .join(", ");
          if (attNames && attNames.toLowerCase().includes(needle)) {
            matchedIn.push("attachments");
            if (!snippet) snippet = extractMatchSnippet(attNames, needle);
          }
          for (const tl of t.tools) {
            // Skip self-referential history lookups so repeated searches don't echo old matches.
            if (HISTORY_MCP_TOOL_RE.test(tl.name)) continue;
            const inputText = redactString(
              typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {}),
              this.redactContext,
            );
            const outputText = tl.output ? redactString(tl.output, this.redactContext) : "";
            const hay = `${tl.name} ${inputText} ${outputText}`;
            if (hay.toLowerCase().includes(needle)) {
              matchedIn.push("tools");
              if (!snippet) snippet = extractMatchSnippet(hay, needle);
              break;
            }
          }
          if (matchedIn.length > 0) {
            matches.push({
              seq: t.seq,
              adapterId: t.adapterId,
              model: t.model,
              status: t.status,
              startedAt: t.startedAt,
              matchedIn,
              snippet,
            });
          }
        }
        if (batch.length < SEARCH_BATCH_SIZE) break;
      }
      return mcpToolOk({
        query: parsed.data.query,
        totalPriorTurns,
        matchCount: matches.length,
        matches,
      });
    }

    if (toolName === "conversation_read_turn") {
      if (!this.repo) {
        return mcpToolErr("Conversation history retrieval is not enabled on this server.");
      }
      const parsed = ConversationReadTurnArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const turn = this.repo.getTurnBySeq(ctx.sessionId, parsed.data.seq);
      const totalPriorTurns = this.repo.countSessionTurns(ctx.sessionId, ctx.turnId);
      if (!turn || turn.id === ctx.turnId) {
        return mcpToolErr(
          `Turn #${parsed.data.seq} not found among prior turns in this conversation (totalPriorTurns: ${totalPriorTurns}).`,
        );
      }
      const maxChars = parsed.data.maxChars ?? 16_000;
      const offset = parsed.data.offset ?? 0;
      const redactedText = redactString(turn.text, this.redactContext);
      const slice = redactedText.slice(offset, offset + maxChars);
      const truncated = offset + slice.length < redactedText.length;
      const includeTools = parsed.data.includeTools ?? true;
      const toolOffset = parsed.data.toolOffset ?? 0;
      const toolLimit = parsed.data.toolLimit ?? 30;
      const toolOutputMaxChars = parsed.data.toolOutputMaxChars ?? 600;
      const toolSlice = includeTools ? turn.tools.slice(toolOffset, toolOffset + toolLimit) : [];
      const nextToolOffset =
        includeTools && toolOffset + toolSlice.length < turn.tools.length
          ? toolOffset + toolSlice.length
          : null;
      return mcpToolOk({
        seq: turn.seq,
        totalPriorTurns,
        adapterId: turn.adapterId,
        model: turn.model,
        thinkingLevel: turn.thinkingLevel ?? null,
        status: turn.status,
        startedAt: turn.startedAt,
        durationMs: turn.durationMs ?? null,
        prompt: redactString(turn.prompt, this.redactContext),
        attachments: (turn.attachedContext ?? []).map((a) => ({
          name: a.name ?? path.basename(a.path),
          mimeType: a.mimeType ?? null,
          size: a.size ?? null,
        })),
        text: slice,
        textTotalChars: redactedText.length,
        truncated,
        nextOffset: truncated ? offset + slice.length : null,
        error: turn.error ? redactString(turn.error, this.redactContext) : null,
        ...(includeTools
          ? {
              toolCount: turn.tools.length,
              toolOffset,
              nextToolOffset,
              tools: toolSlice.map((tl, idx) => {
                const rawIn = redactString(
                  typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {}),
                  this.redactContext,
                );
                const rawOut = tl.output ? redactString(tl.output, this.redactContext) : "";
                return {
                  index: toolOffset + idx,
                  name: tl.name,
                  isError: Boolean(tl.isError),
                  input: rawIn.length > 350 ? `${rawIn.slice(0, 350)}…` : rawIn,
                  ...(rawOut
                    ? {
                        output:
                          rawOut.length > toolOutputMaxChars
                            ? `${rawOut.slice(0, toolOutputMaxChars)}…`
                            : rawOut,
                      }
                    : {}),
                };
              }),
            }
          : {}),
      });
    }

    return mcpToolErr(`Unknown tool: ${toolName}`);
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
    if (!ctx || ctx.revoked) {
      return c.json({ error: "Unauthorized MCP token" }, 401);
    }

    const method = c.req.method.toUpperCase();
    if (method === "GET") {
      return c.text("Method Not Allowed", 405);
    }
    if (method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    if (method !== "POST") {
      return c.text("Method Not Allowed", 405);
    }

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
    if (ctx.revoked || !this.tokens.has(token)) {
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
          serverInfo: { name: "studio_tasks", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }

    if (rpcMethod === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (rpcMethod === "tools/list") {
      return c.json(
        jsonRpcResult(id, {
          tools: this.getToolDefinitions(ctx),
        }),
      );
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
        if (ctx.revoked || !this.tokens.has(token)) {
          return c.json({ error: "Unauthorized MCP token" }, 401);
        }
        const result = await this.handleToolCall(ctx, toolName, args);
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
