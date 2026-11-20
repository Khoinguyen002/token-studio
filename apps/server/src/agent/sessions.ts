import crypto from "node:crypto";
import fs from "node:fs";
import type { AdapterRegistry } from "@studio/adapters";
import {
  appendTurnBlockDelta,
  appendTurnToolBlock,
  isNightDiscountActive,
  type ActiveSessionRuntimeSummary,
  type AdapterId,
  type AdapterTurnDiagnostics,
  type AttachedContext,
  type PermissionMode,
  type SessionDetail,
  type SessionSummary,
  type StoredPermissionEvent,
  type StoredToolTrace,
  type StoredTurnBlock,
  type StudioEvent,
  type TurnStatus,
  type UsageMetrics,
} from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { LlmProxyLiveEvent, LlmProxyManager } from "../logging/llm-proxy.js";
import type { LogStore } from "../logging/store.js";
import {
  ensureScratchDir,
  safeRemoveAttachmentsDir,
  safeRemoveScratchDir,
} from "../workspace/security.js";

export interface SessionObservability {
  store: LogStore;
  bus: LoggerBus;
  proxy: LlmProxyManager;
}

const DEFAULT_UNTITLED = new Set([
  "New Chat",
  "New Conversation",
  "New Project Chat",
  "Untitled Chat",
]);

interface ActiveTurnRuntime {
  sessionId: string;
  turnId: string;
  seq: number;
  workDir: string;
  permissionMode: PermissionMode;
  status: "queued" | "running";
  abortController: AbortController;
  startedAt: number;
  eventSeq: number;
  thinking: string;
  text: string;
  tools: StoredToolTrace[];
  blocks: StoredTurnBlock[];
  permissions: StoredPermissionEvent[];
  statusNote?: string;
  usage?: UsageMetrics;
  error?: string;
  dirty: boolean;
  flushTimer: NodeJS.Timeout | null;
  donePromise: Promise<void>;
  firstThinkingDeltaAt?: number;
  firstTextDeltaAt?: number;
  thinkingDeltaCount: number;
  textDeltaCount: number;
  maxTextDeltaChars: number;
  lastTextDeltaAt?: number;
  maxTextDeltaGapMs: number;
}

export class AgentSessionManager {
  private readonly activeTurns = new Map<string, ActiveTurnRuntime>();
  private readonly deletingSessions = new Set<string>();
  private readonly subscribers = new Set<(event: StudioEvent) => void>();
  private readonly registry: AdapterRegistry;
  private readonly repo: StudioRepository;
  private readonly obs?: SessionObservability;
  private shuttingDown = false;

  constructor(
    registry: AdapterRegistry,
    repo: StudioRepository,
    obs?: SessionObservability,
  ) {
    this.registry = registry;
    this.repo = repo;
    this.obs = obs;

    this.registry.semaphore.setOnChange((stats) => {
      this.broadcast({
        type: "concurrency_updated",
        active: stats.active,
        queued: stats.queued,
        max: stats.max,
      });
    });
  }

  subscribe(listener: (event: StudioEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private broadcast(event: StudioEvent): void {
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // isolate failing socket subscriber
      }
    }
  }

  hasActiveTurns(): boolean {
    return this.activeTurns.size > 0;
  }

  isSessionActive(sessionId: string): boolean {
    return this.activeTurns.has(sessionId);
  }

  listActiveSummaries(): ActiveSessionRuntimeSummary[] {
    const out: ActiveSessionRuntimeSummary[] = [];
    for (const rt of this.activeTurns.values()) {
      out.push({
        sessionId: rt.sessionId,
        turnId: rt.turnId,
        workDir: rt.workDir,
        permissionMode: rt.permissionMode,
        status: rt.status,
      });
    }
    return out;
  }

  getActiveCountsByProjectId(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const rt of this.activeTurns.values()) {
      const session = this.repo.getSession(rt.sessionId);
      if (session?.projectId) {
        counts.set(session.projectId, (counts.get(session.projectId) ?? 0) + 1);
      }
    }
    return counts;
  }

  enrichSessionSummary(summary: SessionSummary): SessionSummary {
    const rt = this.activeTurns.get(summary.id);
    if (!rt) return summary;
    return {
      ...summary,
      activeStatus: rt.status,
      activeTurnId: rt.turnId,
    };
  }

  getSessionWithLiveState(sessionId: string): SessionDetail | null {
    const detail = this.repo.getSessionWithTurns(sessionId);
    if (!detail) return null;
    const rt = this.activeTurns.get(sessionId);
    if (!rt) return detail;

    const turns = detail.turns.map((t) =>
      t.id === rt.turnId
        ? {
            ...t,
            status: rt.status,
            thinking: rt.thinking,
            text: rt.text,
            tools: [...rt.tools],
            blocks: [...rt.blocks],
            permissions: [...rt.permissions],
            statusNote: rt.statusNote,
            usage: rt.usage,
            error: rt.error,
            liveEventSeq: rt.eventSeq,
          }
        : t,
    );

    return {
      ...detail,
      activeStatus: rt.status,
      activeTurnId: rt.turnId,
      turns,
    };
  }

  abortTurn(sessionId: string): boolean {
    const rt = this.activeTurns.get(sessionId);
    if (!rt) return false;
    rt.abortController.abort();
    return true;
  }

  async abortAndWait(sessionId: string, timeoutMs = 3000): Promise<void> {
    const rt = this.activeTurns.get(sessionId);
    if (!rt) return;
    if (rt.flushTimer) {
      clearTimeout(rt.flushTimer);
      rt.flushTimer = null;
    }
    rt.abortController.abort();
    await Promise.race([
      rt.donePromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  async deleteSessionSafe(sessionId: string): Promise<boolean> {
    const session = this.repo.getSession(sessionId);
    if (!session) return false;

    this.deletingSessions.add(sessionId);
    try {
      await this.abortAndWait(sessionId, 3000);
      const deleted = this.repo.deleteSession(sessionId);
      if (deleted) {
        this.obs?.store.deleteSessionLogs(sessionId);
        safeRemoveAttachmentsDir(sessionId);
        if (session.isScratch) {
          safeRemoveScratchDir(session.workDir, session.id, true);
        }
      }
      return deleted;
    } finally {
      this.deletingSessions.delete(sessionId);
    }
  }

  async abortAllAndShutdown(timeoutMs = 3000): Promise<void> {
    this.shuttingDown = true;
    const ids = [...this.activeTurns.keys()];
    await Promise.all(ids.map((id) => this.abortAndWait(id, timeoutMs)));
  }

  private scheduleFlush(rt: ActiveTurnRuntime, immediate = false): void {
    if (this.deletingSessions.has(rt.sessionId)) return;

    const doFlush = () => {
      if (rt.flushTimer) {
        clearTimeout(rt.flushTimer);
        rt.flushTimer = null;
      }
      if (!rt.dirty || this.deletingSessions.has(rt.sessionId)) return;
      rt.dirty = false;
      try {
        this.repo.updateTurnLive(rt.turnId, {
          status: rt.status,
          thinking: rt.thinking,
          text: rt.text,
          tools: rt.tools,
          blocks: rt.blocks,
          permissions: rt.permissions,
          usage: rt.usage ?? null,
          error: rt.error ?? null,
        });
      } catch {
        // ignore if row was concurrently removed
      }
    };

    rt.dirty = true;
    if (immediate) {
      doFlush();
      return;
    }
    if (!rt.flushTimer) {
      rt.flushTimer = setTimeout(doFlush, 500);
    }
  }

  async runTurn(params: {
    sessionId: string;
    clientTurnId?: string;
    prompt: string;
    adapterId: AdapterId;
    model: string;
    permissionMode: PermissionMode;
    apiKey: string;
    globalSystemPrompt?: string;
    attachedContext?: AttachedContext[];
  }): Promise<void> {
    if (this.shuttingDown) {
      this.broadcast({
        type: "error",
        sessionId: params.sessionId,
        turnId: "shutdown",
        code: "SERVER_SHUTTING_DOWN",
        message: "Server is shutting down.",
      });
      return;
    }

    if (this.deletingSessions.has(params.sessionId)) {
      this.broadcast({
        type: "error",
        sessionId: params.sessionId,
        turnId: "deleting",
        code: "SESSION_DELETING",
        message: "Session is being deleted.",
      });
      return;
    }

    const session = this.repo.getSession(params.sessionId);
    if (!session) {
      this.broadcast({
        type: "error",
        sessionId: params.sessionId,
        turnId: "missing",
        code: "SESSION_NOT_FOUND",
        message: "Session not found.",
      });
      return;
    }

    if (this.activeTurns.has(params.sessionId)) {
      this.broadcast({
        type: "error",
        sessionId: params.sessionId,
        turnId: "busy",
        code: "SESSION_BUSY",
        message: "This session already has an active turn running. Abort it first.",
      });
      return;
    }

    // Ensure working directory exists (auto-create scratch dir if needed; reject deleted project folder)
    let workDir = session.workDir;
    if (session.isScratch && !fs.existsSync(workDir)) {
      workDir = ensureScratchDir(session.id);
    }
    if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
      this.broadcast({
        type: "error",
        sessionId: params.sessionId,
        turnId: "invalid-workdir",
        code: "WORKDIR_MISSING",
        message: `Working directory no longer exists on disk: ${workDir}`,
      });
      return;
    }

    // Reset externalSessionId if adapter changed
    let externalSessionId = session.externalSessionId;
    if (session.adapterId !== params.adapterId) {
      externalSessionId = undefined;
      this.repo.updateSession(session.id, {
        adapterId: params.adapterId,
        externalSessionId: null,
      });
    }

    const turnId = crypto.randomUUID();
    const startedAt = Date.now();
    const statsBefore = this.registry.semaphore.stats();
    const initialStatus: "queued" | "running" =
      statsBefore.active >= statsBefore.max ? "queued" : "running";

    const storedTurn = this.repo.createTurn({
      id: turnId,
      sessionId: session.id,
      prompt: params.prompt,
      attachedContext: params.attachedContext,
      adapterId: params.adapterId,
      model: params.model,
      permissionMode: params.permissionMode,
      status: initialStatus,
      startedAt,
    });

    // Auto-title session on first turn if still using default title
    if (storedTurn.seq === 1 && (DEFAULT_UNTITLED.has(session.title) || session.title.startsWith("Session "))) {
      const cleaned = params.prompt.replace(/\s+/g, " ").trim();
      const autoTitle = cleaned.length > 60 ? `${cleaned.slice(0, 60)}…` : cleaned;
      if (autoTitle) {
        this.repo.updateSession(session.id, { title: autoTitle, lastMessageAt: startedAt });
        this.broadcast({
          type: "session_updated",
          sessionId: session.id,
          title: autoTitle,
          updatedAt: startedAt,
          lastMessageAt: startedAt,
        });
      }
    } else {
      this.broadcast({
        type: "session_updated",
        sessionId: session.id,
        updatedAt: startedAt,
        lastMessageAt: startedAt,
      });
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const abortController = new AbortController();
    const rt: ActiveTurnRuntime = {
      sessionId: session.id,
      turnId,
      seq: storedTurn.seq,
      workDir,
      permissionMode: params.permissionMode,
      status: initialStatus,
      abortController,
      startedAt,
      eventSeq: 0,
      thinking: "",
      text: "",
      tools: [],
      blocks: [],
      permissions: [],
      dirty: false,
      flushTimer: null,
      donePromise,
      thinkingDeltaCount: 0,
      textDeltaCount: 0,
      maxTextDeltaChars: 0,
      maxTextDeltaGapMs: 0,
    };

    this.activeTurns.set(session.id, rt);
    const traceId = `trace-${turnId}`;

    const emitSequenced = (event: StudioEvent) => {
      rt.eventSeq += 1;
      const stamped = { ...event, eventSeq: rt.eventSeq } as StudioEvent;

      switch (stamped.type) {
        case "turn_status":
          rt.status = stamped.status;
          this.scheduleFlush(rt, true);
          break;
        case "status":
          rt.statusNote = stamped.message;
          break;
        case "thinking_delta": {
          const now = Date.now();
          if (rt.firstThinkingDeltaAt === undefined) rt.firstThinkingDeltaAt = now;
          rt.thinkingDeltaCount += 1;
          const res = appendTurnBlockDelta(rt.blocks, "thinking", stamped.delta, stamped.blockId);
          rt.blocks = res.blocks;
          const sep =
            res.startedNewBlock &&
            rt.thinking.length > 0 &&
            !rt.thinking.endsWith("\n") &&
            !stamped.delta.startsWith("\n")
              ? "\n\n"
              : "";
          rt.thinking += sep + stamped.delta;
          this.scheduleFlush(rt, false);
          break;
        }
        case "text_delta": {
          const now = Date.now();
          if (rt.firstTextDeltaAt === undefined) rt.firstTextDeltaAt = now;
          if (rt.lastTextDeltaAt !== undefined) {
            const gap = now - rt.lastTextDeltaAt;
            if (gap > rt.maxTextDeltaGapMs) rt.maxTextDeltaGapMs = gap;
          }
          rt.lastTextDeltaAt = now;
          rt.textDeltaCount += 1;
          if (stamped.delta.length > rt.maxTextDeltaChars) {
            rt.maxTextDeltaChars = stamped.delta.length;
          }
          const res = appendTurnBlockDelta(rt.blocks, "text", stamped.delta, stamped.blockId);
          rt.blocks = res.blocks;
          const sep =
            res.startedNewBlock &&
            rt.text.length > 0 &&
            !rt.text.endsWith("\n") &&
            !stamped.delta.startsWith("\n")
              ? "\n\n"
              : "";
          rt.text += sep + stamped.delta;
          this.scheduleFlush(rt, false);
          break;
        }
        case "tool_call": {
          const existingTool = rt.tools.find((t) => t.id === stamped.toolCallId);
          if (existingTool) {
            existingTool.input = stamped.input;
            this.obs?.store.recordToolCall({
              sessionId: session.id,
              turnId,
              toolCallId: stamped.toolCallId,
              toolName: stamped.toolName,
              input: stamped.input,
            });
            this.scheduleFlush(rt, true);
            break;
          }
          rt.tools.push({
            id: stamped.toolCallId,
            name: stamped.toolName,
            input: stamped.input,
          });
          rt.blocks = appendTurnToolBlock(rt.blocks, stamped.toolCallId);
          this.obs?.store.recordToolCall({
            sessionId: session.id,
            turnId,
            toolCallId: stamped.toolCallId,
            toolName: stamped.toolName,
            input: stamped.input,
          });
          this.obs?.bus.info("tool", "tool.call", `Tool ${stamped.toolName}`, {
            traceId,
            sessionId: session.id,
            turnId,
            toolCallId: stamped.toolCallId,
            adapterId: params.adapterId,
          });
          this.scheduleFlush(rt, true);
          break;
        }
        case "tool_result": {
          const existing = rt.tools.find((t) => t.id === stamped.toolCallId);
          if (existing) {
            existing.output = stamped.output;
            existing.isError = stamped.isError;
          }
          this.obs?.store.recordToolResult({
            toolCallId: stamped.toolCallId,
            output: stamped.output,
            isError: stamped.isError,
          });
          this.obs?.bus.log({
            level: stamped.isError ? "warn" : "debug",
            subsystem: "tool",
            event: "tool.result",
            traceId,
            sessionId: session.id,
            turnId,
            toolCallId: stamped.toolCallId,
            adapterId: params.adapterId,
            summary: `Tool result (${stamped.isError ? "error" : "ok"}, ${stamped.output.length} chars)`,
          });
          this.scheduleFlush(rt, true);
          break;
        }
        case "permission_request":
          rt.permissions.push({
            requestId: stamped.requestId,
            toolName: stamped.toolName,
            summary: stamped.summary,
            decision: stamped.decision,
          });
          this.obs?.bus.info(
            "agent",
            "permission.decision",
            `${stamped.toolName}: ${stamped.decision}`,
            {
              traceId,
              sessionId: session.id,
              turnId,
              adapterId: params.adapterId,
            },
          );
          this.scheduleFlush(rt, true);
          break;
        case "usage":
          rt.usage = stamped.usage;
          this.scheduleFlush(rt, true);
          break;
        case "error":
          rt.error = stamped.message;
          this.obs?.bus.error("agent", "turn.error", stamped.message, {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: { code: stamped.code },
          });
          this.scheduleFlush(rt, true);
          break;
      }

      this.broadcast(stamped);
    };

    emitSequenced({
      type: "turn_start",
      sessionId: session.id,
      turnId,
      clientTurnId: params.clientTurnId,
      seq: storedTurn.seq,
      prompt: params.prompt,
      adapterId: params.adapterId,
      model: params.model,
      permissionMode: params.permissionMode,
      status: initialStatus,
      timestamp: startedAt,
    });

    this.obs?.bus.info(
      "agent",
      initialStatus === "queued" ? "turn.queued" : "turn.start",
      `Turn #${storedTurn.seq} (${params.adapterId} / ${params.model}, mode=${params.permissionMode})`,
      {
        traceId,
        sessionId: session.id,
        turnId,
        adapterId: params.adapterId,
        data: { workDir, concurrency: statsBefore },
      },
    );

    if (initialStatus === "queued") {
      emitSequenced({
        type: "status",
        sessionId: session.id,
        turnId,
        message: `Queued (Token Plan concurrency limit ${statsBefore.max} reached)...`,
      });
    }

    // Live SSE bridge for Codex: `codex exec --json` buffers reasoning, text, and web_search
    // until item.completed. Tapping LlmWireProxy SSE streams token-by-token live into the UI
    // while deduplicating against Codex's delayed item.completed events.
    const enableCodexLiveBridge = params.adapterId === "codex" && Boolean(this.obs && params.apiKey);
    const proxyTextItems = new Map<string, string>();
    const proxyThinkingItems = new Map<string, string>();
    const proxyWebSearchIds = new Set<string>();
    const suppressedAdapterToolIds = new Set<string>();
    let unmatchedProxyWebSearches = 0;
    let activeSubagentToolCalls = 0;

    const consumeMatchingProxyDelta = (
      bucket: Map<string, string>,
      incoming: string,
    ): boolean => {
      const norm = incoming.trim();
      if (!norm) return true;
      for (const [key, accText] of bucket.entries()) {
        const accNorm = accText.trim();
        if (!accNorm) continue;
        if (
          accNorm === norm ||
          (norm.length >= 12 && accNorm.includes(norm)) ||
          (accNorm.length >= 12 && norm.includes(accNorm))
        ) {
          bucket.delete(key);
          return true;
        }
      }
      return false;
    };

    const handleProxyLiveEvent = enableCodexLiveBridge
      ? (ev: LlmProxyLiveEvent) => {
          if (abortController.signal.aborted || activeSubagentToolCalls > 0) return;
          if (ev.type === "thinking_delta") {
            proxyThinkingItems.set(ev.itemId, (proxyThinkingItems.get(ev.itemId) ?? "") + ev.delta);
            emitSequenced({
              type: "thinking_delta",
              sessionId: session.id,
              turnId,
              delta: ev.delta,
              blockId: ev.itemId,
            });
          } else if (ev.type === "text_delta") {
            proxyTextItems.set(ev.itemId, (proxyTextItems.get(ev.itemId) ?? "") + ev.delta);
            emitSequenced({
              type: "text_delta",
              sessionId: session.id,
              turnId,
              delta: ev.delta,
              blockId: ev.itemId,
            });
          } else if (ev.type === "web_search_start") {
            if (!proxyWebSearchIds.has(ev.itemId)) {
              proxyWebSearchIds.add(ev.itemId);
              unmatchedProxyWebSearches += 1;
              emitSequenced({
                type: "tool_call",
                sessionId: session.id,
                turnId,
                toolCallId: ev.itemId,
                toolName: "WebSearch",
                input: { query: ev.query ?? "", action: ev.action },
              });
            }
          } else if (ev.type === "web_search_done") {
            if (!proxyWebSearchIds.has(ev.itemId)) {
              proxyWebSearchIds.add(ev.itemId);
              unmatchedProxyWebSearches += 1;
            }
            emitSequenced({
              type: "tool_call",
              sessionId: session.id,
              turnId,
              toolCallId: ev.itemId,
              toolName: "WebSearch",
              input: { query: ev.query ?? "", action: ev.action },
            });
            emitSequenced({
              type: "tool_result",
              sessionId: session.id,
              turnId,
              toolCallId: ev.itemId,
              toolName: "WebSearch",
              output: JSON.stringify(ev.action ?? { query: ev.query ?? "" }, null, 2).slice(0, 12000),
              isError: false,
            });
          }
        }
      : undefined;

    const adapterEmit = (event: StudioEvent) => {
      if (enableCodexLiveBridge) {
        if (event.type === "tool_call" && event.toolName.startsWith("Subagent:")) {
          activeSubagentToolCalls += 1;
        } else if (event.type === "tool_result" && event.toolName?.startsWith("Subagent:")) {
          activeSubagentToolCalls = Math.max(0, activeSubagentToolCalls - 1);
        }

        if (event.type === "text_delta" && consumeMatchingProxyDelta(proxyTextItems, event.delta)) {
          return;
        }
        if (
          event.type === "thinking_delta" &&
          consumeMatchingProxyDelta(proxyThinkingItems, event.delta)
        ) {
          return;
        }
        if (
          event.type === "tool_call" &&
          event.toolName === "WebSearch" &&
          unmatchedProxyWebSearches > 0
        ) {
          unmatchedProxyWebSearches -= 1;
          suppressedAdapterToolIds.add(event.toolCallId);
          return;
        }
        if (event.type === "tool_result" && suppressedAdapterToolIds.has(event.toolCallId)) {
          suppressedAdapterToolIds.delete(event.toolCallId);
          return;
        }
      }
      emitSequenced(event);
    };

    let release: (() => void) | undefined;
    let aborted = false;
    let nextExternalSessionId = externalSessionId;
    let adapterDiagnostics: AdapterTurnDiagnostics | undefined;
    const proxyConfig =
      this.obs && params.apiKey
        ? this.obs.proxy.issueTurnProxyConfig({
            sessionId: session.id,
            turnId,
            traceId,
            adapterId: params.adapterId,
            realApiKey: params.apiKey,
            turnAbortSignal: abortController.signal,
            onLiveEvent: handleProxyLiveEvent,
          })
        : undefined;

    try {
      release = await this.registry.semaphore.acquire(abortController.signal);

      if (rt.status !== "running") {
        rt.statusNote = undefined;
        emitSequenced({
          type: "turn_status",
          sessionId: session.id,
          turnId,
          status: "running",
        });
        this.obs?.bus.info("agent", "turn.start", `Turn #${storedTurn.seq} acquired concurrency slot`, {
          traceId,
          sessionId: session.id,
          turnId,
          adapterId: params.adapterId,
        });
      }

      const project = session.projectId ? this.repo.getProject(session.projectId) : null;
      const effectiveSystemPrompt =
        project && project.systemPrompt !== null
          ? project.systemPrompt
          : (params.globalSystemPrompt ?? "");

      const adapter = this.registry.get(params.adapterId);
      const result = await adapter.runTurn(
        {
          sessionId: session.id,
          turnId,
          prompt: params.prompt,
          workspaceRoot: workDir,
          model: params.model,
          apiKey: params.apiKey,
          permissionMode: params.permissionMode,
          systemPrompt: effectiveSystemPrompt.trim() || undefined,
          externalSessionId: adapter.supportsResume ? externalSessionId : undefined,
          attachedContext: params.attachedContext,
          proxyConfig,
        },
        adapterEmit,
        abortController.signal,
      );

      aborted = Boolean(result.aborted) || abortController.signal.aborted;
      adapterDiagnostics = result.diagnostics;
      if (adapter.supportsResume && result.externalSessionId && !aborted) {
        nextExternalSessionId = result.externalSessionId;
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        aborted = true;
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        emitSequenced({
          type: "error",
          sessionId: session.id,
          turnId,
          code: "ADAPTER_ERROR",
          message: msg,
        });
      }
    } finally {
      release?.();
      if (proxyConfig && this.obs) {
        this.obs.proxy.releaseTurnProxyConfig(proxyConfig.ephemeralToken);
      }
      if (rt.flushTimer) {
        clearTimeout(rt.flushTimer);
        rt.flushTimer = null;
      }

      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      const finalStatus: TurnStatus = aborted
        ? "aborted"
        : rt.error
          ? "error"
          : "completed";

      if (!this.deletingSessions.has(session.id)) {
        try {
          this.repo.finishTurn(turnId, {
            thinking: rt.thinking,
            text: rt.text,
            tools: rt.tools,
            blocks: rt.blocks,
            permissions: rt.permissions,
            usage: rt.usage,
            error: rt.error,
            status: finalStatus,
            finishedAt,
            durationMs,
          });
          this.repo.updateSession(session.id, {
            externalSessionId: nextExternalSessionId ?? null,
            lastMessageAt: finishedAt,
          });

          // Fallback adapter_events LLM record when an adapter bypassed the wire proxy (e.g., opencode serve)
          if (this.obs && (rt.text || rt.thinking || rt.usage || rt.error)) {
            const existingProxyReqs = this.obs.store.listLlmRequests({ turnId, limit: 1 });
            if (existingProxyReqs.length === 0) {
              const fallbackId = crypto.randomUUID();
              this.obs.store.createLlmRequest({
                id: fallbackId,
                traceId,
                sessionId: session.id,
                turnId,
                stepIndex: 1,
                adapterId: params.adapterId,
                source: "adapter_events",
                provider: "unknown",
                endpoint: `adapter://${params.adapterId}`,
                requestedModel: params.model,
                streaming: true,
                startedAt,
                nightDiscountActive: isNightDiscountActive(),
                messages: [{ role: "user", content: params.prompt }],
              });
              this.obs.store.finishLlmRequest(fallbackId, {
                status: finalStatus === "completed" ? "completed" : finalStatus === "aborted" ? "aborted" : "error",
                finishedAt,
                durationMs,
                usage: rt.usage,
                toolCallCount: rt.tools.length,
                error: rt.error,
                responsePayload: {
                  thinking: rt.thinking || undefined,
                  text: rt.text || undefined,
                  toolCalls: rt.tools.map((t) => ({ id: t.id, name: t.name, arguments: t.input })),
                },
              });
            }
          }
        } catch {
          // ignore if session was removed concurrently
        }
      }

      const turnMetrics = {
        firstThinkingDeltaMs:
          rt.firstThinkingDeltaAt !== undefined
            ? Math.max(0, rt.firstThinkingDeltaAt - startedAt)
            : undefined,
        firstTextDeltaMs:
          rt.firstTextDeltaAt !== undefined
            ? Math.max(0, rt.firstTextDeltaAt - startedAt)
            : undefined,
        thinkingDeltaCount: rt.thinkingDeltaCount,
        textDeltaCount: rt.textDeltaCount,
        maxTextDeltaChars: rt.maxTextDeltaChars,
        maxTextDeltaGapMs: rt.maxTextDeltaGapMs > 0 ? rt.maxTextDeltaGapMs : undefined,
        thinkingLen: rt.thinking.length,
        textLen: rt.text.length,
        blocksCount: rt.blocks.length,
        toolCount: rt.tools.length,
        lastEventSeq: rt.eventSeq,
        wsSubscriberCount: this.subscribers.size,
      };

      if (
        adapterDiagnostics &&
        ((adapterDiagnostics.unknownEvents?.length ?? 0) > 0 ||
          (adapterDiagnostics.nonJsonLineCount ?? 0) > 0 ||
          (finalStatus === "completed" && Boolean(adapterDiagnostics.stderrPreview)))
      ) {
        this.obs?.bus.warn(
          "adapter",
          "adapter.diagnostics",
          `Adapter ${params.adapterId} reported non-standard output (${[
            adapterDiagnostics.unknownEvents?.length
              ? `${adapterDiagnostics.unknownEvents.length} unknown event(s)`
              : null,
            adapterDiagnostics.nonJsonLineCount
              ? `${adapterDiagnostics.nonJsonLineCount} non-JSON line(s)`
              : null,
            adapterDiagnostics.stderrPreview ? "non-empty stderr" : null,
          ]
            .filter(Boolean)
            .join(", ")})`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: adapterDiagnostics as unknown as Record<string, unknown>,
          },
        );
      }

      if (finalStatus === "completed" && rt.text.length >= 500 && rt.textDeltaCount === 1) {
        this.obs?.bus.warn(
          "agent",
          "turn.stream_buffered",
          `Turn #${storedTurn.seq} arrived as a single unstreamed burst (${rt.text.length} chars in 1 delta, firstText=${turnMetrics.firstTextDeltaMs ?? "?"}ms)`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: {
              textLen: rt.text.length,
              firstTextDeltaMs: turnMetrics.firstTextDeltaMs,
              adapterEventCounts: adapterDiagnostics?.eventCounts,
            },
          },
        );
      }

      if (this.obs && finalStatus === "completed" && rt.text.length === 0) {
        const proxyReqs = this.obs.store.listLlmRequests({ turnId, limit: 25 });
        const proxyTextChars = proxyReqs.reduce(
          (sum, req) => sum + (req.streamMetrics?.textChars ?? 0),
          0,
        );
        const proxyOutputNoTool = proxyReqs.some(
          (req) =>
            req.status === "completed" &&
            req.toolCallCount === 0 &&
            (req.usage.outputTokens ?? 0) >= 20,
        );
        if (proxyTextChars > 0 || proxyOutputNoTool) {
          this.obs.bus.warn(
            "agent",
            "turn.output_mismatch",
            `Turn #${storedTurn.seq} saved 0 text chars despite LLM proxy output (proxyTextChars=${proxyTextChars})`,
            {
              traceId,
              sessionId: session.id,
              turnId,
              adapterId: params.adapterId,
              data: {
                proxyRequestCount: proxyReqs.length,
                proxyTextChars,
                adapterDiagnostics,
              },
            },
          );
        }
      }

      this.obs?.bus.log({
        level: finalStatus === "error" ? "error" : finalStatus === "aborted" ? "warn" : "info",
        subsystem: "agent",
        event:
          finalStatus === "aborted"
            ? "turn.abort"
            : finalStatus === "error"
              ? "turn.error"
              : "turn.done",
        traceId,
        sessionId: session.id,
        turnId,
        adapterId: params.adapterId,
        durationMs,
        summary: `Turn #${storedTurn.seq} ${finalStatus} in ${(durationMs / 1000).toFixed(1)}s`,
        data: {
          status: finalStatus,
          toolCount: rt.tools.length,
          usage: rt.usage,
          metrics: turnMetrics,
          adapterEventCounts: adapterDiagnostics?.eventCounts,
        },
      });

      this.activeTurns.delete(session.id);

      emitSequenced({
        type: "turn_done",
        sessionId: session.id,
        turnId,
        externalSessionId: nextExternalSessionId,
        aborted,
        status: finalStatus,
        durationMs,
      });

      this.broadcast({
        type: "session_updated",
        sessionId: session.id,
        updatedAt: finishedAt,
        lastMessageAt: finishedAt,
      });

      resolveDone();
    }
  }
}
