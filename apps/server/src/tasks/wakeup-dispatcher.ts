import type {
  AdapterId,
  BackgroundTaskSummary,
  PermissionMode,
  ScheduledJobSummary,
  StudioEvent,
  WakeupPausedState,
} from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { ScheduleManager } from "./schedule-manager.js";

export const WAKEUP_COALESCE_MS = 500;
export const MAX_CONSECUTIVE_AUTO_WAKEUPS = 10;

export type PendingWakeupItem =
  | {
      kind: "task_finished";
      timestamp: number;
      task: BackgroundTaskSummary;
      tail: string;
    }
  | {
      kind: "task_pattern";
      timestamp: number;
      task: BackgroundTaskSummary;
      snippet: string;
      tail: string;
    }
  | {
      kind: "schedule";
      timestamp: number;
      job: ScheduledJobSummary;
    }
  | {
      kind: "subagent_finished";
      timestamp: number;
      subagentId: string;
      role: string;
      title: string;
      adapterId: AdapterId;
      model: string;
      turnSeq: number;
      status: "completed" | "aborted" | "error";
      text: string;
      error?: string;
      durationMs: number;
    }
  | {
      kind: "subagent_message";
      timestamp: number;
      subagentId: string;
      role: string;
      title: string;
      message: string;
    };

export interface WakeupHost {
  isSessionBusy(sessionId: string): boolean;
  isQueuePaused(sessionId: string): boolean;
  clearQueuePaused(sessionId: string): void;
  hasQueuedMessages(sessionId: string): boolean;
  getRuntimeDefaultsSafe(): { apiKey: string; globalSystemPrompt?: string } | undefined;
  runWakeupTurn(params: {
    sessionId: string;
    prompt: string;
    trigger: "wakeup" | "schedule" | "subagent";
    adapterId: AdapterId;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    apiKey: string;
    globalSystemPrompt?: string;
  }): Promise<void>;
  broadcast(event: StudioEvent): void;
}

function formatWakeupItems(items: PendingWakeupItem[]): string {
  const hasOnlySubagent = items.every(
    (it) => it.kind === "subagent_finished" || it.kind === "subagent_message",
  );
  const sections: string[] = hasOnlySubagent
    ? [
        "[SUBAGENT NOTIFICATION]",
        "The following update(s) arrived from your spawned subagent(s):",
      ]
    : [
        "[BACKGROUND TASK / SCHEDULE NOTIFICATION]",
        "The following asynchronous event(s) arrived while idle:",
      ];

  for (const item of items) {
    if (item.kind === "task_finished") {
      const t = item.task;
      const dur = t.finishedAt ? `${((t.finishedAt - t.startedAt) / 1000).toFixed(1)}s` : "unknown";
      sections.push(
        `\n### Task Finished: ${t.id} (${t.summary})`,
        `- Status: ${t.status} | Exit code: ${t.exitCode ?? "null"}${t.signal ? ` | Signal: ${t.signal}` : ""} | Duration: ${dur}`,
        `- Command: \`${t.command}\``,
        item.tail.trim()
          ? `- Output tail:\n\`\`\`\n${item.tail.slice(-3000)}\n\`\`\``
          : `- Output tail: (empty)`,
      );
    } else if (item.kind === "task_pattern") {
      const t = item.task;
      sections.push(
        `\n### Task Pattern Matched: ${t.id} (${t.summary})`,
        `- Matched regex: \`${t.wakeOnPattern ?? ""}\``,
        `- Matched line: \`${item.snippet}\``,
        `- Task status: ${t.status}`,
        item.tail.trim()
          ? `- Recent output:\n\`\`\`\n${item.tail.slice(-2000)}\n\`\`\``
          : "",
      );
    } else if (item.kind === "subagent_finished") {
      const dur = `${(item.durationMs / 1000).toFixed(1)}s`;
      const trimmedText = item.text.trim();
      const clipped = trimmedText.length > 8000 ? `${trimmedText.slice(0, 8000)}\n…(truncated — call studio_subagent:read_subagent for full output)` : trimmedText;
      sections.push(
        `\n### Subagent Turn Finished: ${item.subagentId} (${item.role || item.title})`,
        `- Title: ${item.title} | Model: \`${item.adapterId}/${item.model}\` | Turn #${item.turnSeq} | Status: ${item.status} | Duration: ${dur}`,
        item.error ? `- Error: ${item.error}` : "",
        clipped ? `- Output:\n${clipped}` : `- Output: (empty)`,
      );
    } else if (item.kind === "subagent_message") {
      sections.push(
        `\n### Message from Subagent: ${item.subagentId} (${item.role || item.title})`,
        `- Title: ${item.title}`,
        `- Message:\n${item.message}`,
      );
    } else {
      const j = item.job;
      sections.push(
        `\n### Scheduled ${j.kind === "cron" ? "Cron" : "Timer"} Fired: ${j.id}`,
        j.cronExpr ? `- Cron: \`${j.cronExpr}\` (fired #${j.firedCount})` : `- One-shot timer`,
        `- Instruction: ${j.prompt}`,
      );
    }
  }

  return sections.filter(Boolean).join("\n");
}

export class WakeupDispatcher {
  private readonly repo: StudioRepository;
  private readonly scheduleManager: ScheduleManager;
  private readonly host: WakeupHost;
  private readonly bus?: LoggerBus;
  private readonly coalesceMs: number;
  private readonly maxAutoWakeups: number;

  private readonly pendingBySession = new Map<string, PendingWakeupItem[]>();
  private readonly flushTimers = new Map<string, NodeJS.Timeout>();
  private readonly consecutiveCounts = new Map<string, number>();
  private readonly pausedBySession = new Map<string, WakeupPausedState>();
  private readonly activeCronJobIds = new Set<string>();
  private readonly inflightCronJobsBySession = new Map<string, string[]>();
  private shuttingDown = false;

  constructor(opts: {
    repo: StudioRepository;
    scheduleManager: ScheduleManager;
    host: WakeupHost;
    bus?: LoggerBus;
    coalesceMs?: number;
    maxAutoWakeups?: number;
  }) {
    this.repo = opts.repo;
    this.scheduleManager = opts.scheduleManager;
    this.host = opts.host;
    this.bus = opts.bus;
    this.coalesceMs = opts.coalesceMs ?? WAKEUP_COALESCE_MS;
    this.maxAutoWakeups = opts.maxAutoWakeups ?? MAX_CONSECUTIVE_AUTO_WAKEUPS;
  }

  enqueueTaskFinished(task: BackgroundTaskSummary, tail: string): void {
    // Atomic cancellation of matching one-shot timers BEFORE dispatching wakeup
    this.scheduleManager.cancelMatchingTimers(task.sessionId, task.id);
    this.pushItem(task.sessionId, {
      kind: "task_finished",
      timestamp: Date.now(),
      task,
      tail,
    });
  }

  enqueueTaskPatternMatched(task: BackgroundTaskSummary, snippet: string, tail: string): void {
    this.pushItem(task.sessionId, {
      kind: "task_pattern",
      timestamp: Date.now(),
      task,
      snippet,
      tail,
    });
  }

  enqueueScheduleFired(job: ScheduledJobSummary): void {
    if (job.kind === "cron" && this.activeCronJobIds.has(job.id)) {
      this.bus?.info("agent", "schedule.skip_running", `Skipped cron ${job.id} (previous run still active)`, {
        sessionId: job.sessionId,
        data: { jobId: job.id },
      });
      return;
    }
    this.pushItem(job.sessionId, {
      kind: "schedule",
      timestamp: Date.now(),
      job,
    });
  }

  enqueueSubagentFinished(params: {
    parentSessionId: string;
    subagentId: string;
    role: string;
    title: string;
    adapterId: AdapterId;
    model: string;
    turnSeq: number;
    status: "completed" | "aborted" | "error";
    text: string;
    error?: string;
    durationMs: number;
  }): void {
    this.pushItem(params.parentSessionId, {
      kind: "subagent_finished",
      timestamp: Date.now(),
      subagentId: params.subagentId,
      role: params.role,
      title: params.title,
      adapterId: params.adapterId,
      model: params.model,
      turnSeq: params.turnSeq,
      status: params.status,
      text: params.text,
      error: params.error,
      durationMs: params.durationMs,
    });
  }

  enqueueSubagentMessage(params: {
    parentSessionId: string;
    subagentId: string;
    role: string;
    title: string;
    message: string;
  }): void {
    this.pushItem(params.parentSessionId, {
      kind: "subagent_message",
      timestamp: Date.now(),
      subagentId: params.subagentId,
      role: params.role,
      title: params.title,
      message: params.message,
    });
  }

  private pushItem(sessionId: string, item: PendingWakeupItem): void {
    if (this.shuttingDown) return;
    const list = this.pendingBySession.get(sessionId) ?? [];
    list.push(item);
    this.pendingBySession.set(sessionId, list);
    this.scheduleFlush(sessionId);
  }

  private scheduleFlush(sessionId: string, delayMs = this.coalesceMs): void {
    if (this.shuttingDown) return;
    const existing = this.flushTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.flushTimers.delete(sessionId);
      void this.flushSession(sessionId);
    }, delayMs);
    t.unref?.();
    this.flushTimers.set(sessionId, t);
  }

  /**
   * Called when an explicit user turn begins. Resets the auto-wakeup loop guard,
   * clears any pause state, and returns pending wakeup text to merge into the user turn.
   */
  notifyUserTurn(sessionId: string): string | null {
    this.consecutiveCounts.set(sessionId, 0);
    this.pausedBySession.delete(sessionId);
    const t = this.flushTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.flushTimers.delete(sessionId);
    }
    const items = this.pendingBySession.get(sessionId);
    if (!items || items.length === 0) return null;
    this.pendingBySession.delete(sessionId);
    return formatWakeupItems(items);
  }

  resumeSession(sessionId: string): void {
    this.consecutiveCounts.set(sessionId, 0);
    this.pausedBySession.delete(sessionId);
    this.host.clearQueuePaused(sessionId);
    const pending = this.pendingBySession.get(sessionId);
    if (pending && pending.length > 0) {
      this.scheduleFlush(sessionId, 0);
    }
  }

  onTurnFinished(sessionId: string): void {
    const cronIds = this.inflightCronJobsBySession.get(sessionId);
    if (cronIds) {
      for (const id of cronIds) this.activeCronJobIds.delete(id);
      this.inflightCronJobsBySession.delete(sessionId);
    }
    const pending = this.pendingBySession.get(sessionId);
    if (pending && pending.length > 0 && !this.shuttingDown) {
      this.scheduleFlush(sessionId);
    }
  }

  getPausedState(sessionId: string): WakeupPausedState | null {
    return this.pausedBySession.get(sessionId) ?? null;
  }

  clearSession(sessionId: string): void {
    const t = this.flushTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.flushTimers.delete(sessionId);
    }
    this.pendingBySession.delete(sessionId);
    this.consecutiveCounts.delete(sessionId);
    this.pausedBySession.delete(sessionId);
    const cronIds = this.inflightCronJobsBySession.get(sessionId);
    if (cronIds) {
      for (const id of cronIds) this.activeCronJobIds.delete(id);
      this.inflightCronJobsBySession.delete(sessionId);
    }
  }

  disposeAll(): void {
    this.shuttingDown = true;
    for (const t of this.flushTimers.values()) clearTimeout(t);
    this.flushTimers.clear();
    this.pendingBySession.clear();
    this.activeCronJobIds.clear();
    this.inflightCronJobsBySession.clear();
  }

  private setPaused(sessionId: string, reason: string, pendingCount: number): void {
    const prev = this.pausedBySession.get(sessionId);
    const state: WakeupPausedState = { reason, pendingCount };
    this.pausedBySession.set(sessionId, state);
    if (!prev || prev.reason !== reason || prev.pendingCount !== pendingCount) {
      this.host.broadcast({
        type: "wakeup_paused",
        sessionId,
        reason,
        pendingCount,
      });
    }
  }

  async flushSession(sessionId: string): Promise<boolean> {
    if (this.shuttingDown) return false;
    const items = this.pendingBySession.get(sessionId);
    if (!items || items.length === 0) return false;

    const session = this.repo.getSession(sessionId);
    if (!session || session.archived || session.subagentClosed) {
      this.pendingBySession.delete(sessionId);
      return false;
    }

    if (this.host.isSessionBusy(sessionId) || this.host.hasQueuedMessages(sessionId)) {
      return false;
    }

    if (this.host.isQueuePaused(sessionId)) {
      this.setPaused(sessionId, "Auto-wakeup paused after manual Stop.", items.length);
      return false;
    }

    const consecutive = this.consecutiveCounts.get(sessionId) ?? 0;
    if (consecutive >= this.maxAutoWakeups) {
      this.setPaused(
        sessionId,
        `Auto-wakeup paused after ${this.maxAutoWakeups} consecutive background turns without user input.`,
        items.length,
      );
      return false;
    }

    const defaults = this.host.getRuntimeDefaultsSafe();
    const requiresApiKey = session.adapterId !== "codex-openai" && session.adapterId !== "agy-acp";
    if (requiresApiKey && !defaults?.apiKey) {
      this.bus?.warn("agent", "wakeup.no_api_key", "Skipped auto-wakeup: API key is not configured", {
        sessionId,
      });
      this.setPaused(sessionId, "Auto-wakeup paused: API key is not configured.", items.length);
      return false;
    }

    // Consume pending batch atomically
    this.pendingBySession.delete(sessionId);
    this.pausedBySession.delete(sessionId);
    this.consecutiveCounts.set(sessionId, consecutive + 1);

    const cronJobIds: string[] = [];
    let hasSchedule = false;
    let hasSubagent = false;
    for (const item of items) {
      if (item.kind === "schedule") {
        hasSchedule = true;
        if (item.job.kind === "cron") {
          cronJobIds.push(item.job.id);
          this.activeCronJobIds.add(item.job.id);
        }
      } else if (item.kind === "subagent_finished" || item.kind === "subagent_message") {
        hasSubagent = true;
      }
    }
    if (cronJobIds.length > 0) {
      this.inflightCronJobsBySession.set(sessionId, cronJobIds);
    }

    const prompt = formatWakeupItems(items);
    const trigger: "wakeup" | "schedule" | "subagent" = hasSchedule
      ? "schedule"
      : hasSubagent
        ? "subagent"
        : "wakeup";

    try {
      await this.host.runWakeupTurn({
        sessionId,
        prompt,
        trigger,
        adapterId: session.adapterId,
        model: session.model,
        thinkingLevel: session.thinkingLevel ?? undefined,
        permissionMode: session.permissionMode,
        apiKey: defaults?.apiKey ?? "",
        globalSystemPrompt: defaults?.globalSystemPrompt,
      });
      return true;
    } catch (err) {
      this.bus?.error(
        "agent",
        "wakeup.turn_error",
        `Wakeup turn failed: ${err instanceof Error ? err.message : String(err)}`,
        { sessionId },
      );
      for (const id of cronJobIds) this.activeCronJobIds.delete(id);
      this.inflightCronJobsBySession.delete(sessionId);
      return false;
    }
  }
}
