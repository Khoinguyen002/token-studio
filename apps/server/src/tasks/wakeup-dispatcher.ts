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
      messageKind: "info" | "blocked";
      turnSeq?: number;
    }
  | {
      kind: "devops_finished";
      timestamp: number;
      jobId: string;
      projectId: string;
      projectName: string;
      action: string;
      status: "completed" | "failed" | "aborted" | "conflict";
      durationMs: number;
      summary: string;
      sha?: string;
      restarted?: boolean;
      restartScheduled?: boolean;
      pendingRestartId?: string;
    };

export interface WakeupHost {
  isSessionBusy(sessionId: string): boolean;
  isQueuePaused(sessionId: string): boolean;
  clearQueuePaused(sessionId: string): void;
  hasQueuedMessages(sessionId: string): boolean;
  getRuntimeDefaultsSafe(): { apiKey: string; globalSystemPrompt?: string } | undefined;
  requiresGlobalApiKey?: (adapterId: AdapterId, accountId?: string | null) => boolean;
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
    isStaleCleanupWakeup?: boolean;
  }): Promise<void>;
  broadcast(event: StudioEvent): void;
}

function formatWakeupItems(items: PendingWakeupItem[]): string {
  const hasOnlySubagent = items.every(
    (it) => it.kind === "subagent_finished" || it.kind === "subagent_message",
  );
  const hasOnlyDevOps = items.every((it) => it.kind === "devops_finished");
  const sections: string[] = hasOnlySubagent
    ? [
        "[SUBAGENT NOTIFICATION]",
        "The following update(s) arrived from your spawned subagent(s):",
      ]
    : hasOnlyDevOps
      ? [
          "[DEVOPS NOTIFICATION]",
          "The following @devops job(s) finished while idle:",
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
        `- Title: ${item.title} | Kind: ${
          item.messageKind === "blocked"
            ? "blocked (waiting for parent input)"
            : "info (non-blocking progress)"
        }${item.turnSeq ? ` | Turn #${item.turnSeq}` : ""}`,
        `- Message:\n${item.message}`,
      );
    } else if (item.kind === "devops_finished") {
      const dur = `${(item.durationMs / 1000).toFixed(1)}s`;
      const trimmedSummary = item.summary.trim();
      const clipped = trimmedSummary.length > 4000 ? `${trimmedSummary.slice(0, 4000)}\n…(truncated — call ask_devops(action="status", jobId="${item.jobId}") for details)` : trimmedSummary;
      const extras = [
        item.sha ? `SHA: \`${item.sha}\`` : "",
        item.restarted ? "restarted: true" : "",
        item.restartScheduled ? `restartScheduled: true${item.pendingRestartId ? ` (${item.pendingRestartId})` : ""}` : "",
      ].filter(Boolean);
      sections.push(
        `\n### @devops Job Finished: ${item.jobId} (${item.action} on ${item.projectName})`,
        `- Status: ${item.status} | Duration: ${dur}${extras.length > 0 ? ` | ${extras.join(" | ")}` : ""}`,
        clipped ? `- Summary:\n${clipped}` : "- Summary: (empty)",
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
  private readonly maxCoalesceMs: number;
  private readonly maxAutoWakeups: number;

  private readonly pendingBySession = new Map<string, PendingWakeupItem[]>();
  private readonly passiveSubagentMessages = new Map<
    string,
    Array<Extract<PendingWakeupItem, { kind: "subagent_message" }>>
  >();
  private readonly seenTaskCompletions = new Map<string, Set<string>>();
  private readonly seenDevOpsCompletions = new Map<string, Set<string>>();
  private readonly acknowledgedSubagentTurnSeq = new Map<string, number>();
  private readonly flushTimers = new Map<string, NodeJS.Timeout>();
  private readonly flushWindowFirstAt = new Map<string, number>();
  private readonly flushingSessions = new Map<string, symbol>();
  private readonly deliveryPausedSessions = new Set<string>();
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
    maxCoalesceMs?: number;
    maxAutoWakeups?: number;
  }) {
    this.repo = opts.repo;
    this.scheduleManager = opts.scheduleManager;
    this.host = opts.host;
    this.bus = opts.bus;
    this.coalesceMs = opts.coalesceMs ?? WAKEUP_COALESCE_MS;
    this.maxCoalesceMs = opts.maxCoalesceMs ?? 2000;
    this.maxAutoWakeups = opts.maxAutoWakeups ?? MAX_CONSECUTIVE_AUTO_WAKEUPS;
  }

  enqueueTaskFinished(task: BackgroundTaskSummary, tail: string): void {
    // Atomic cancellation of matching one-shot timers BEFORE dispatching wakeup
    this.scheduleManager.cancelMatchingTimers(task.sessionId, task.id);
    if (this.seenTaskCompletions.get(task.sessionId)?.has(task.id)) return;
    this.pushItem(task.sessionId, {
      kind: "task_finished",
      timestamp: Date.now(),
      task,
      tail,
    });
  }

  /**
   * Called for EVERY terminal task transition (including killed tasks and tasks
   * with wakeOnExit disabled) so cancelOn fallback timers are always pruned.
   */
  notifyTaskTerminal(task: BackgroundTaskSummary): void {
    this.scheduleManager.cancelMatchingTimers(task.sessionId, task.id);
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

  private subagentAckKey(parentSessionId: string, subagentId: string): string {
    return `${parentSessionId}:${subagentId}`;
  }

  private isSubagentItemStale(parentSessionId: string, item: PendingWakeupItem): boolean {
    if (item.kind !== "subagent_finished" && item.kind !== "subagent_message") {
      return false;
    }
    const ackSeq =
      this.acknowledgedSubagentTurnSeq.get(this.subagentAckKey(parentSessionId, item.subagentId)) ??
      0;
    if (item.kind === "subagent_finished" && item.turnSeq <= ackSeq) {
      return true;
    }
    if (item.kind === "subagent_message" && item.turnSeq !== undefined && item.turnSeq <= ackSeq) {
      return true;
    }
    const sub = this.repo.getSession(item.subagentId);
    if (!sub || sub.archived || sub.subagentClosed) {
      return true;
    }
    if (item.turnSeq !== undefined && sub.turnCount > item.turnSeq) {
      return true;
    }
    return false;
  }

  private filterStaleItems(parentSessionId: string, items: PendingWakeupItem[]): PendingWakeupItem[] {
    const seenTasks = this.seenTaskCompletions.get(parentSessionId);
    const seenDevOps = this.seenDevOpsCompletions.get(parentSessionId);
    return items.filter((item) => {
      if (item.kind === "task_finished") return !seenTasks?.has(item.task.id);
      if (item.kind === "devops_finished") return !seenDevOps?.has(item.jobId);
      return !this.isSubagentItemStale(parentSessionId, item);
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
    const ackSeq =
      this.acknowledgedSubagentTurnSeq.get(
        this.subagentAckKey(params.parentSessionId, params.subagentId),
      ) ?? 0;
    if (params.turnSeq <= ackSeq) {
      return;
    }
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
    messageKind?: "info" | "blocked";
    turnSeq?: number;
  }): void {
    if (this.shuttingDown) return;
    const messageKind = params.messageKind ?? "info";
    const ackSeq =
      this.acknowledgedSubagentTurnSeq.get(
        this.subagentAckKey(params.parentSessionId, params.subagentId),
      ) ?? 0;
    if (params.turnSeq !== undefined && params.turnSeq <= ackSeq) {
      return;
    }
    const item: Extract<PendingWakeupItem, { kind: "subagent_message" }> = {
      kind: "subagent_message",
      timestamp: Date.now(),
      subagentId: params.subagentId,
      role: params.role,
      title: params.title,
      message: params.message,
      messageKind,
      ...(params.turnSeq !== undefined ? { turnSeq: params.turnSeq } : {}),
    };
    if (messageKind === "blocked") {
      this.pushItem(params.parentSessionId, item);
      return;
    }
    const existing = this.passiveSubagentMessages.get(params.parentSessionId) ?? [];
    const next = [...existing, item];
    if (next.length > 20) {
      next.splice(0, next.length - 20);
    }
    this.passiveSubagentMessages.set(params.parentSessionId, next);
  }

  consumeSubagentNotifications(
    parentSessionId: string,
    subagentId: string,
    opts?: { upToTurnSeq?: number; includeMessages?: boolean; pruneAllMessages?: boolean },
  ): number {
    if (opts?.upToTurnSeq !== undefined && opts.upToTurnSeq > 0) {
      const key = this.subagentAckKey(parentSessionId, subagentId);
      const prev = this.acknowledgedSubagentTurnSeq.get(key) ?? 0;
      if (opts.upToTurnSeq > prev) {
        this.acknowledgedSubagentTurnSeq.set(key, opts.upToTurnSeq);
      }
    }
    const includeMessages = opts?.includeMessages ?? true;
    const pruneAllMessages = opts?.pruneAllMessages ?? false;
    const shouldDrop = (item: PendingWakeupItem): boolean => {
      if (item.kind === "subagent_finished") {
        if (item.subagentId !== subagentId) return false;
        return opts?.upToTurnSeq === undefined || item.turnSeq <= opts.upToTurnSeq;
      }
      if (item.kind === "subagent_message") {
        if (!includeMessages || item.subagentId !== subagentId) return false;
        if (pruneAllMessages || opts?.upToTurnSeq === undefined) return true;
        return (item.turnSeq ?? 0) <= opts.upToTurnSeq;
      }
      return false;
    };

    let removed = this.prunePendingItems(parentSessionId, shouldDrop);

    const passive = this.passiveSubagentMessages.get(parentSessionId);
    if (passive && passive.length > 0) {
      const keptPassive = passive.filter((it) => {
        if (shouldDrop(it)) {
          removed += 1;
          return false;
        }
        return true;
      });
      if (keptPassive.length === 0) {
        this.passiveSubagentMessages.delete(parentSessionId);
      } else if (keptPassive.length !== passive.length) {
        this.passiveSubagentMessages.set(parentSessionId, keptPassive);
      }
    }

    return removed;
  }

  /**
   * Prunes pending background-task wakeup items (`task_finished` / `task_pattern`)
   * once the agent or user has observed completion or killed the task.
   */
  enqueueDevOpsFinished(params: {
    callerSessionId: string;
    jobId: string;
    projectId: string;
    projectName: string;
    action: string;
    status: "completed" | "failed" | "aborted" | "conflict";
    durationMs: number;
    summary: string;
    sha?: string;
    restarted?: boolean;
    restartScheduled?: boolean;
    pendingRestartId?: string;
  }): void {
    if (this.seenDevOpsCompletions.get(params.callerSessionId)?.has(params.jobId)) return;
    this.pushItem(params.callerSessionId, {
      kind: "devops_finished",
      timestamp: Date.now(),
      jobId: params.jobId,
      projectId: params.projectId,
      projectName: params.projectName,
      action: params.action,
      status: params.status,
      durationMs: params.durationMs,
      summary: params.summary,
      ...(params.sha ? { sha: params.sha } : {}),
      ...(params.restarted !== undefined ? { restarted: params.restarted } : {}),
      ...(params.restartScheduled !== undefined ? { restartScheduled: params.restartScheduled } : {}),
      ...(params.pendingRestartId ? { pendingRestartId: params.pendingRestartId } : {}),
    });
  }

  consumeDevOpsNotifications(sessionId: string, jobId: string): number {
    const seen = this.seenDevOpsCompletions.get(sessionId) ?? new Set<string>();
    seen.add(jobId);
    if (seen.size > 256) seen.delete(seen.values().next().value!);
    this.seenDevOpsCompletions.set(sessionId, seen);
    return this.prunePendingItems(sessionId, (item) => item.kind === "devops_finished" && item.jobId === jobId);
  }

  consumeTaskNotifications(
    sessionId: string,
    taskId: string,
    opts?: { finished?: boolean; pattern?: boolean },
  ): number {
    const includeFinished = opts?.finished ?? true;
    const includePattern = opts?.pattern ?? true;
    if (!includeFinished && !includePattern) return 0;

    // A completion may still be in flight when status reaches EOF. Keep a
    // bounded history for delayed callbacks and batches restored after failure.
    if (includeFinished) {
      const seen = this.seenTaskCompletions.get(sessionId) ?? new Set<string>();
      seen.add(taskId);
      if (seen.size > 256) seen.delete(seen.values().next().value!);
      this.seenTaskCompletions.set(sessionId, seen);
    }

    return this.prunePendingItems(
      sessionId,
      (item) =>
        (item.kind === "task_finished" && includeFinished && item.task.id === taskId) ||
        (item.kind === "task_pattern" && includePattern && item.task.id === taskId),
    );
  }

  /**
   * Removes pending schedule wakeup items for a cancelled cron job.
   */
  prunePendingForJob(sessionId: string, jobId: string): number {
    return this.prunePendingItems(
      sessionId,
      (item) => item.kind === "schedule" && item.job.id === jobId,
    );
  }

  private prunePendingItems(
    sessionId: string,
    shouldDrop: (item: PendingWakeupItem) => boolean,
  ): number {
    const active = this.pendingBySession.get(sessionId);
    if (!active || active.length === 0) return 0;

    let removed = 0;
    const kept = active.filter((it) => {
      if (shouldDrop(it)) {
        removed += 1;
        return false;
      }
      return true;
    });
    if (removed === 0) return 0;

    const prevPaused = this.pausedBySession.get(sessionId);
    if (kept.length === 0) {
      this.pendingBySession.delete(sessionId);
      const t = this.flushTimers.get(sessionId);
      if (t) {
        clearTimeout(t);
        this.flushTimers.delete(sessionId);
      }
      if (prevPaused) {
        this.pausedBySession.delete(sessionId);
        this.host.broadcast({
          type: "wakeup_paused",
          sessionId,
          reason: "",
          pendingCount: 0,
        });
      }
    } else {
      this.pendingBySession.set(sessionId, kept);
      if (prevPaused) {
        this.setPaused(sessionId, prevPaused.reason, kept.length);
      }
    }
    return removed;
  }

  private pushItem(sessionId: string, item: PendingWakeupItem): void {
    if (this.shuttingDown) return;
    const list = this.pendingBySession.get(sessionId) ?? [];
    list.push(item);
    this.pendingBySession.set(sessionId, list);
    this.scheduleFlush(sessionId);
  }

  private scheduleFlush(sessionId: string, delayMs?: number): void {
    if (this.shuttingDown) return;
    const now = Date.now();
    const explicitDelay = delayMs !== undefined;
    let effectiveDelay = delayMs ?? this.coalesceMs;
    if (!explicitDelay) {
      // Debounce resets on every event, but never postpone past maxCoalesceMs
      // from the first enqueued event in this window (prevents starvation).
      const firstAt = this.flushWindowFirstAt.get(sessionId) ?? now;
      if (!this.flushWindowFirstAt.has(sessionId)) {
        this.flushWindowFirstAt.set(sessionId, firstAt);
      }
      const remaining = this.maxCoalesceMs - (now - firstAt);
      if (effectiveDelay > remaining) {
        effectiveDelay = Math.max(0, remaining);
      }
    }
    const existing = this.flushTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const t = setTimeout(() => {
      this.flushTimers.delete(sessionId);
      this.flushWindowFirstAt.delete(sessionId);
      void this.flushSession(sessionId).catch((err) => {
        this.bus?.error(
          "agent",
          "wakeup.flush_error",
          `Wakeup flush failed: ${err instanceof Error ? err.message : String(err)}`,
          { sessionId },
        );
      });
    }, effectiveDelay);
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
    this.deliveryPausedSessions.delete(sessionId);
    this.flushWindowFirstAt.delete(sessionId);
    const t = this.flushTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.flushTimers.delete(sessionId);
    }
    const items = this.pendingBySession.get(sessionId) ?? [];
    const passive = this.passiveSubagentMessages.get(sessionId) ?? [];
    this.pendingBySession.delete(sessionId);
    this.passiveSubagentMessages.delete(sessionId);
    const fresh = this.filterStaleItems(sessionId, [...items, ...passive]);
    if (fresh.length === 0) return null;
    fresh.sort((a, b) => a.timestamp - b.timestamp);
    return formatWakeupItems(fresh);
  }

  resumeSession(sessionId: string): void {
    this.consecutiveCounts.set(sessionId, 0);
    this.pausedBySession.delete(sessionId);
    this.deliveryPausedSessions.delete(sessionId);
    this.flushWindowFirstAt.delete(sessionId);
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
    this.seenTaskCompletions.delete(sessionId);
    this.seenDevOpsCompletions.delete(sessionId);
    const t = this.flushTimers.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.flushTimers.delete(sessionId);
    }
    this.pendingBySession.delete(sessionId);
    this.passiveSubagentMessages.delete(sessionId);
    const prefix = `${sessionId}:`;
    for (const key of this.acknowledgedSubagentTurnSeq.keys()) {
      if (key.startsWith(prefix)) {
        this.acknowledgedSubagentTurnSeq.delete(key);
      }
    }
    this.consecutiveCounts.delete(sessionId);
    this.pausedBySession.delete(sessionId);
    this.deliveryPausedSessions.delete(sessionId);
    this.flushWindowFirstAt.delete(sessionId);
    this.flushingSessions.delete(sessionId);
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
    this.flushWindowFirstAt.clear();
    this.flushingSessions.clear();
    this.deliveryPausedSessions.clear();
    this.pendingBySession.clear();
    this.passiveSubagentMessages.clear();
    this.seenTaskCompletions.clear();
    this.seenDevOpsCompletions.clear();
    this.acknowledgedSubagentTurnSeq.clear();
    this.activeCronJobIds.clear();
    this.inflightCronJobsBySession.clear();
  }

  private setPaused(sessionId: string, reason: string, pendingCount: number): void {
    const prev = this.pausedBySession.get(sessionId);
    const state: WakeupPausedState = { reason, pendingCount };
    this.pausedBySession.set(sessionId, state);
    if (!prev || prev.reason !== reason || prev.pendingCount !== pendingCount) {
      this.bus?.warn("agent", "wakeup.paused", `${reason} (pending=${pendingCount})`, {
        sessionId,
        data: {
          reason,
          pendingCount,
          consecutive: this.consecutiveCounts.get(sessionId) ?? 0,
          maxAutoWakeups: this.maxAutoWakeups,
        },
      });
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
    if (this.deliveryPausedSessions.has(sessionId)) return false;
    if (this.flushingSessions.has(sessionId)) return false;
    const items = this.pendingBySession.get(sessionId);
    if (!items || items.length === 0) return false;

    const session = this.repo.getSession(sessionId);
    if (!session || session.archived || session.subagentClosed) {
      this.pendingBySession.delete(sessionId);
      this.passiveSubagentMessages.delete(sessionId);
      return false;
    }

    const freshItems = this.filterStaleItems(sessionId, items);
    if (freshItems.length === 0) {
      this.pendingBySession.delete(sessionId);
      this.pausedBySession.delete(sessionId);
      const passive = this.passiveSubagentMessages.get(sessionId);
      if (passive) {
        const freshPassive = this.filterStaleItems(sessionId, passive);
        if (freshPassive.length === 0) {
          this.passiveSubagentMessages.delete(sessionId);
        } else {
          this.passiveSubagentMessages.set(
            sessionId,
            freshPassive as Array<Extract<PendingWakeupItem, { kind: "subagent_message" }>>,
          );
        }
      }
      return false;
    }
    if (freshItems.length !== items.length) {
      this.pendingBySession.set(sessionId, freshItems);
    }

    if (this.host.isSessionBusy(sessionId) || this.host.hasQueuedMessages(sessionId)) {
      return false;
    }

    if (this.host.isQueuePaused(sessionId)) {
      this.setPaused(sessionId, "Auto-wakeup paused after manual Stop.", freshItems.length);
      return false;
    }

    const consecutive = this.consecutiveCounts.get(sessionId) ?? 0;
    if (consecutive >= this.maxAutoWakeups) {
      this.setPaused(
        sessionId,
        `Auto-wakeup paused after ${this.maxAutoWakeups} consecutive background turns without user input.`,
        freshItems.length,
      );
      return false;
    }

    const defaults = this.host.getRuntimeDefaultsSafe();
    const requiresApiKey = this.host.requiresGlobalApiKey
      ? this.host.requiresGlobalApiKey(session.adapterId, session.accountId)
      : session.adapterId !== "codex-openai" &&
        session.adapterId !== "agy-acp" &&
        session.adapterId !== "claude-code";
    if (requiresApiKey && !defaults?.apiKey) {
      this.bus?.warn("agent", "wakeup.no_api_key", "Skipped auto-wakeup: API key is not configured", {
        sessionId,
      });
      this.setPaused(sessionId, "Auto-wakeup paused: API key is not configured.", freshItems.length);
      return false;
    }

    const token = Symbol(sessionId);
    this.flushingSessions.set(sessionId, token);

    // Consume pending active items and coalesce any buffered non-blocking subagent messages
    this.pendingBySession.delete(sessionId);
    const passiveRaw = this.passiveSubagentMessages.get(sessionId) ?? [];
    this.passiveSubagentMessages.delete(sessionId);
    const freshPassive = this.filterStaleItems(sessionId, passiveRaw);
    const batch = [...freshItems, ...freshPassive].sort((a, b) => a.timestamp - b.timestamp);

    this.pausedBySession.delete(sessionId);
    this.consecutiveCounts.set(sessionId, consecutive + 1);

    const cronJobIds: string[] = [];
    let hasSchedule = false;
    let hasSubagent = false;
    for (const item of batch) {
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

    const prompt = formatWakeupItems(batch);
    const trigger: "wakeup" | "schedule" | "subagent" = hasSchedule
      ? "schedule"
      : hasSubagent
        ? "subagent"
        : "wakeup";
    let isStaleCleanupWakeup = false;
    if (session.sessionType === "sub" && trigger === "wakeup" && batch.length > 0) {
      const latestTurn = this.repo.getSessionWithTurns(sessionId, { turnLimit: 1 })?.turns.at(-1);
      if (latestTurn && latestTurn.status === "completed" && typeof latestTurn.finishedAt === "number") {
        isStaleCleanupWakeup = batch.every(
          (item) =>
            item.kind === "task_finished" &&
            item.task.status === "completed" &&
            item.task.exitCode === 0 &&
            Boolean(item.task.originTurnId) &&
            item.task.originTurnId === latestTurn.id &&
            typeof item.task.finishedAt === "number" &&
            item.task.finishedAt <= latestTurn.finishedAt!,
        );
      }
    }

    let delivered = false;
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
        ...(isStaleCleanupWakeup ? { isStaleCleanupWakeup: true } : {}),
      });
      delivered = true;
      return true;
    } catch (err) {
      this.bus?.error(
        "agent",
        "wakeup.turn_error",
        `Wakeup turn failed: ${err instanceof Error ? err.message : String(err)}`,
        { sessionId },
      );
      if (!this.shuttingDown && this.flushingSessions.get(sessionId) === token) {
        for (const id of cronJobIds) this.activeCronJobIds.delete(id);
        this.inflightCronJobsBySession.delete(sessionId);

        // Restore the failed batch ahead of items that arrived during the await.
        const keptFresh = this.filterStaleItems(sessionId, freshItems);
        const newItems = this.pendingBySession.get(sessionId) ?? [];
        const restoredItems = [...keptFresh, ...newItems];
        if (restoredItems.length > 0) {
          this.pendingBySession.set(sessionId, restoredItems);
        }

        const keptPassive = this.filterStaleItems(sessionId, freshPassive).filter(
          (it): it is Extract<PendingWakeupItem, { kind: "subagent_message" }> =>
            it.kind === "subagent_message",
        );
        const newPassive = this.passiveSubagentMessages.get(sessionId) ?? [];
        const restoredPassive = [...keptPassive, ...newPassive].slice(-20);
        if (restoredPassive.length > 0) {
          this.passiveSubagentMessages.set(sessionId, restoredPassive);
        } else {
          this.passiveSubagentMessages.delete(sessionId);
        }

        if (this.consecutiveCounts.get(sessionId) === consecutive + 1) {
          this.consecutiveCounts.set(sessionId, consecutive);
        }
        if (restoredItems.length === 0 && restoredPassive.length === 0) return false;
        this.deliveryPausedSessions.add(sessionId);
        this.setPaused(
          sessionId,
          "Auto-wakeup paused: delivery failed.",
          this.pendingBySession.get(sessionId)?.length ?? 0,
        );
      }
      return false;
    } finally {
      const stillOwnsFlush = this.flushingSessions.get(sessionId) === token;
      if (stillOwnsFlush) {
        this.flushingSessions.delete(sessionId);
      }
      if (
        delivered &&
        stillOwnsFlush &&
        !this.shuttingDown &&
        !this.deliveryPausedSessions.has(sessionId) &&
        !this.pausedBySession.has(sessionId) &&
        (this.pendingBySession.get(sessionId)?.length ?? 0) > 0
      ) {
        this.scheduleFlush(sessionId);
      }
    }
  }
}
