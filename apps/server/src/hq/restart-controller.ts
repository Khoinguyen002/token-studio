import type { HqRestartDrainState, HqRestartDrainStatus } from "@studio/protocol";
import type { LoggerBus } from "../logging/bus.js";

export interface ScheduleRestartRequest {
  pendingRestartId?: string | null;
  sha?: string | null;
  scope?: string | null;
  requestedBySessionId?: string | null;
  reason?: string | null;
  maxWaitMs?: number;
}

export interface ExecuteRestartRequest {
  pendingRestartId: string | null;
  sha: string | null;
  scope: string;
  reason: string | null;
}

export interface GracefulRestartControllerOptions {
  getActiveTurnCount: () => number;
  setDrainingForRestart?: (draining: boolean) => void;
  executeRestart: (req: ExecuteRestartRequest) => Promise<void>;
  settleDelayMs?: number;
  defaultMaxWaitMs?: number;
  loggerBus?: LoggerBus;
}

interface PendingDrainState {
  pendingRestartId: string | null;
  sha: string | null;
  scope: string;
  requestedBySessionId: string | null;
  reason: string | null;
  requestedAt: number;
  maxWaitMs: number;
}

const DEFAULT_SETTLE_DELAY_MS = 600;
const DEFAULT_MAX_WAIT_MS = 5 * 60_000;
const MIN_MAX_WAIT_MS = 50;
const MAX_MAX_WAIT_MS = 15 * 60_000;

export class GracefulRestartController {
  private state: HqRestartDrainState = "idle";
  private pending: PendingDrainState | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  private readonly settleDelayMs: number;
  private readonly defaultMaxWaitMs: number;

  constructor(private readonly opts: GracefulRestartControllerOptions) {
    this.settleDelayMs = Math.max(0, opts.settleDelayMs ?? DEFAULT_SETTLE_DELAY_MS);
    this.defaultMaxWaitMs = Math.min(
      MAX_MAX_WAIT_MS,
      Math.max(MIN_MAX_WAIT_MS, opts.defaultMaxWaitMs ?? DEFAULT_MAX_WAIT_MS),
    );
  }

  getStatus(): HqRestartDrainStatus {
    const activeTurnsCount = Math.max(0, this.opts.getActiveTurnCount());
    const pending = this.pending;
    const remainingWaitMs =
      this.state === "draining" && pending
        ? Math.max(0, pending.requestedAt + pending.maxWaitMs - Date.now())
        : null;
    return {
      state: this.state,
      activeTurnsCount,
      pendingRestartId: pending?.pendingRestartId ?? null,
      sha: pending?.sha ?? null,
      scope: pending?.scope ?? null,
      reason: pending?.reason ?? null,
      requestedAt: pending?.requestedAt ?? null,
      maxWaitMs: pending?.maxWaitMs ?? null,
      remainingWaitMs,
    };
  }

  isDrainingOrRestarting(): boolean {
    return this.state === "draining" || this.state === "restarting";
  }

  scheduleRestart(req: ScheduleRestartRequest): HqRestartDrainStatus {
    if (this.disposed) return this.getStatus();
    if (this.state === "restarting") {
      return this.getStatus();
    }
    const nextPendingId = req.pendingRestartId?.trim() || null;
    const nextSha = req.sha?.trim() || null;
    const nextScope = req.scope?.trim() || null;
    const nextReason = req.reason?.trim() || null;
    const nextRequestedBy = req.requestedBySessionId?.trim() || null;

    if (this.state === "draining" && this.pending) {
      if (nextPendingId) this.pending.pendingRestartId = nextPendingId;
      if (nextSha) this.pending.sha = nextSha;
      if (nextScope) this.pending.scope = nextScope;
      if (nextReason) this.pending.reason = nextReason;
      if (nextRequestedBy) this.pending.requestedBySessionId = nextRequestedBy;
      this.maybeScheduleSettle();
      return this.getStatus();
    }

    const effectiveMaxWaitMs = Math.min(
      MAX_MAX_WAIT_MS,
      Math.max(MIN_MAX_WAIT_MS, req.maxWaitMs ?? this.defaultMaxWaitMs),
    );
    this.state = "draining";
    this.pending = {
      pendingRestartId: nextPendingId,
      sha: nextSha,
      scope: nextScope ?? "server_restart",
      requestedBySessionId: nextRequestedBy,
      reason: nextReason,
      requestedAt: Date.now(),
      maxWaitMs: effectiveMaxWaitMs,
    };
    try {
      this.opts.setDrainingForRestart?.(true);
    } catch {
      // ignore drain hook failure
    }
    this.opts.loggerBus?.info(
      "system",
      "hq.restart_drain_started",
      `Scheduled graceful restart drain (activeTurns=${this.opts.getActiveTurnCount()}, sha=${this.pending.sha?.slice(0, 7) ?? "unknown"}).`,
      {
        sessionId: this.pending.requestedBySessionId ?? undefined,
        data: {
          pendingRestartId: this.pending.pendingRestartId,
          sha: this.pending.sha,
          scope: this.pending.scope,
          reason: this.pending.reason,
          maxWaitMs: effectiveMaxWaitMs,
          activeTurnsCount: this.opts.getActiveTurnCount(),
        },
      },
    );
    this.clearTimers();
    this.maxWaitTimer = setTimeout(() => {
      this.maxWaitTimer = null;
      this.handleMaxWaitTimeout();
    }, effectiveMaxWaitMs);
    this.maxWaitTimer.unref?.();
    this.maybeScheduleSettle();
    return this.getStatus();
  }

  onActiveTurnsChanged(activeCount?: number): void {
    if (this.disposed || this.state !== "draining") return;
    const count = activeCount ?? this.opts.getActiveTurnCount();
    if (count <= 0) {
      this.maybeScheduleSettle();
    } else if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  cancelDrain(reason = "manual"): boolean {
    if (this.state !== "draining") return false;
    const prev = this.pending;
    this.clearTimers();
    this.state = "idle";
    this.pending = null;
    try {
      this.opts.setDrainingForRestart?.(false);
    } catch {
      // ignore drain hook failure
    }
    this.opts.loggerBus?.info(
      "system",
      "hq.restart_drain_cancelled",
      `Cancelled graceful restart drain (reason=${reason}).`,
      {
        sessionId: prev?.requestedBySessionId ?? undefined,
        data: {
          reason,
          pendingRestartId: prev?.pendingRestartId ?? null,
          sha: prev?.sha ?? null,
        },
      },
    );
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
  }

  private maybeScheduleSettle(): void {
    if (this.disposed || this.state !== "draining") return;
    if (this.opts.getActiveTurnCount() > 0) return;
    if (this.settleTimer) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.triggerRestartIfStillIdle();
    }, this.settleDelayMs);
    this.settleTimer.unref?.();
  }

  private async triggerRestartIfStillIdle(): Promise<void> {
    if (this.disposed || this.state !== "draining") return;
    if (this.opts.getActiveTurnCount() > 0) return;
    const req = this.pending;
    if (!req) return;
    this.clearTimers();
    this.state = "restarting";
    this.opts.loggerBus?.info(
      "system",
      "hq.restart_executing",
      `All active turns drained; executing restart (sha=${req.sha?.slice(0, 7) ?? "unknown"}).`,
      {
        sessionId: req.requestedBySessionId ?? undefined,
        data: {
          pendingRestartId: req.pendingRestartId,
          sha: req.sha,
          scope: req.scope,
          reason: req.reason,
        },
      },
    );
    try {
      await this.opts.executeRestart({
        pendingRestartId: req.pendingRestartId,
        sha: req.sha,
        scope: req.scope,
        reason: req.reason,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.loggerBus?.error(
        "system",
        "hq.restart_execute_failed",
        `Graceful restart failed: ${msg}`,
        {
          sessionId: req.requestedBySessionId ?? undefined,
          data: {
            pendingRestartId: req.pendingRestartId,
            sha: req.sha,
            scope: req.scope,
            error: msg,
          },
        },
      );
      this.state = "idle";
      this.pending = null;
      try {
        this.opts.setDrainingForRestart?.(false);
      } catch {
        // ignore drain hook failure
      }
    }
  }

  private handleMaxWaitTimeout(): void {
    if (this.disposed || this.state !== "draining") return;
    if (this.opts.getActiveTurnCount() <= 0) {
      void this.triggerRestartIfStillIdle();
      return;
    }
    this.opts.loggerBus?.warn(
      "system",
      "hq.restart_drain_timeout",
      `Graceful restart drain timed out with ${this.opts.getActiveTurnCount()} active turn(s); cancelling drain without interrupting turns.`,
      {
        sessionId: this.pending?.requestedBySessionId ?? undefined,
        data: {
          pendingRestartId: this.pending?.pendingRestartId ?? null,
          sha: this.pending?.sha ?? null,
          activeTurnsCount: this.opts.getActiveTurnCount(),
        },
      },
    );
    this.cancelDrain("max_wait_timeout");
  }
}
