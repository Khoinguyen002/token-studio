import type { HqProjectLock } from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";

export const DEFAULT_HQ_LOCK_TTL_MS = 10 * 60_000;
export const DEFAULT_HQ_LOCK_HEARTBEAT_MS = 60_000;

export class ProjectWriteLockManager {
  private readonly heartbeats = new Map<string, ReturnType<typeof setInterval>>();

  constructor(
    private readonly repo: StudioRepository,
    private readonly opts: {
      loggerBus?: LoggerBus;
      defaultTtlMs?: number;
      heartbeatMs?: number;
      onLockChanged?: (projectId: string, lock: HqProjectLock | null) => void;
    } = {},
  ) {}

  getLock(projectId: string): HqProjectLock | null {
    return this.repo.getHqProjectLock(projectId);
  }

  listLocks(): HqProjectLock[] {
    return this.repo.listHqProjectLocks();
  }

  acquire(input: {
    projectId: string;
    ownerTaskId: string;
    ownerSessionId: string;
    ownerRole: "worker" | "devops";
    reason: string;
    ttlMs?: number;
  }): { ok: true; lock: HqProjectLock } | { ok: false; holder: HqProjectLock } {
    const now = Date.now();
    const ttlMs = input.ttlMs ?? this.opts.defaultTtlMs ?? DEFAULT_HQ_LOCK_TTL_MS;
    const candidate: HqProjectLock = {
      projectId: input.projectId,
      ownerTaskId: input.ownerTaskId,
      ownerSessionId: input.ownerSessionId,
      ownerRole: input.ownerRole,
      reason: input.reason.slice(0, 300),
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt: now + ttlMs,
    };
    const res = this.repo.acquireHqProjectLock(candidate, now);
    if (res.ok) {
      this.startHeartbeat(input.projectId, input.ownerTaskId, ttlMs);
      this.opts.onLockChanged?.(input.projectId, res.lock);
      this.opts.loggerBus?.info(
        "agent",
        "hq.lock_acquired",
        `Acquired project write lock for ${input.projectId} (role=${input.ownerRole}, task=${input.ownerTaskId})`,
        { sessionId: input.ownerSessionId, data: { projectId: input.projectId, ownerRole: input.ownerRole } },
      );
    } else {
      this.opts.loggerBus?.warn(
        "agent",
        "hq.lock_conflict",
        `Project write lock busy for ${input.projectId} (held by ${res.holder.ownerRole}/${res.holder.ownerTaskId})`,
        {
          sessionId: input.ownerSessionId,
          data: { projectId: input.projectId, holder: res.holder },
        },
      );
    }
    return res;
  }

  heartbeat(projectId: string, ownerTaskId: string, ttlMs?: number): boolean {
    return this.repo.heartbeatHqProjectLock(
      projectId,
      ownerTaskId,
      ttlMs ?? this.opts.defaultTtlMs ?? DEFAULT_HQ_LOCK_TTL_MS,
    );
  }

  release(projectId: string, ownerTaskId?: string): boolean {
    const released = this.repo.releaseHqProjectLock(projectId, ownerTaskId);
    if (released) {
      this.stopHeartbeat(projectId);
      this.opts.onLockChanged?.(projectId, null);
      this.opts.loggerBus?.info(
        "agent",
        "hq.lock_released",
        `Released project write lock for ${projectId}`,
        { data: { projectId, ownerTaskId } },
      );
    }
    return released;
  }

  releaseBySession(sessionId: string): number {
    const impacted: string[] = [];
    for (const lock of this.repo.listHqProjectLocks()) {
      if (lock.ownerSessionId === sessionId) {
        this.stopHeartbeat(lock.projectId);
        impacted.push(lock.projectId);
      }
    }
    const count = this.repo.releaseHqProjectLocksBySession(sessionId);
    if (count > 0) {
      for (const pid of impacted) {
        this.opts.onLockChanged?.(pid, null);
      }
    }
    return count;
  }

  async withProjectLock<T>(
    input: {
      projectId: string;
      ownerTaskId: string;
      ownerSessionId: string;
      ownerRole: "worker" | "devops";
      reason: string;
      ttlMs?: number;
    },
    fn: (lock: HqProjectLock) => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; holder: HqProjectLock }> {
    const acquired = this.acquire(input);
    if (!acquired.ok) return acquired;
    try {
      const value = await fn(acquired.lock);
      return { ok: true, value };
    } finally {
      this.release(input.projectId, input.ownerTaskId);
    }
  }

  disposeAll(): void {
    for (const timer of this.heartbeats.values()) {
      clearInterval(timer);
    }
    this.heartbeats.clear();
  }

  private startHeartbeat(projectId: string, ownerTaskId: string, ttlMs: number): void {
    this.stopHeartbeat(projectId);
    const intervalMs = this.opts.heartbeatMs ?? DEFAULT_HQ_LOCK_HEARTBEAT_MS;
    const timer = setInterval(() => {
      const ok = this.heartbeat(projectId, ownerTaskId, ttlMs);
      if (!ok) {
        this.stopHeartbeat(projectId);
      }
    }, intervalMs);
    timer.unref?.();
    this.heartbeats.set(projectId, timer);
  }

  private stopHeartbeat(projectId: string): void {
    const timer = this.heartbeats.get(projectId);
    if (timer) {
      clearInterval(timer);
      this.heartbeats.delete(projectId);
    }
  }
}
