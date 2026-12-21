import crypto from "node:crypto";
import type { ScheduledJobSummary } from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import { nextCronTimestamp, parseCronExpression } from "./cron.js";

export const MAX_ACTIVE_SCHEDULES_PER_SESSION = 10;
export const MIN_DURATION_SECONDS = 5;
export const MAX_DURATION_SECONDS = 86_400;
export const MISFIRE_WINDOW_MS = 5 * 60 * 1000;
const MAX_TIMEOUT_CHUNK_MS = 2_000_000_000; // < 2^31 - 1 Node.js setTimeout cap

export interface CreateScheduleParams {
  sessionId: string;
  durationSeconds?: number;
  cronExpression?: string;
  prompt: string;
  cancelOn?: string;
  isDaemon?: boolean;
  maxIterations?: number;
}

export interface ScheduleManagerCallbacks {
  onScheduleUpdated?: (job: ScheduledJobSummary) => void;
  onJobFired?: (job: ScheduledJobSummary) => void;
  onJobCancelled?: (job: ScheduledJobSummary) => void;
}

export class ScheduleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ScheduleError";
    this.code = code;
  }
}

export class ScheduleManager {
  private readonly repo: StudioRepository;
  private readonly bus?: LoggerBus;
  private readonly callbacks: ScheduleManagerCallbacks;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private shuttingDown = false;

  constructor(opts: {
    repo: StudioRepository;
    bus?: LoggerBus;
    callbacks?: ScheduleManagerCallbacks;
  }) {
    this.repo = opts.repo;
    this.bus = opts.bus;
    this.callbacks = opts.callbacks ?? {};
  }

  private emitUpdated(job: ScheduledJobSummary): void {
    this.callbacks.onScheduleUpdated?.(job);
  }

  private emitCancelled(job: ScheduledJobSummary): void {
    this.callbacks.onJobCancelled?.(job);
  }

  private clearTimer(jobId: string): void {
    const t = this.timers.get(jobId);
    if (t) {
      clearTimeout(t);
      this.timers.delete(jobId);
    }
  }

  private armJob(job: ScheduledJobSummary): void {
    this.clearTimer(job.id);
    if (this.shuttingDown || job.status !== "active" || job.fireAt == null) return;

    const scheduleWait = () => {
      if (this.shuttingDown) return;
      const delayMs = job.fireAt! - Date.now();
      if (delayMs <= 0) {
        this.handleFire(job.id);
        return;
      }
      const chunk = Math.min(delayMs, MAX_TIMEOUT_CHUNK_MS);
      const t = setTimeout(() => {
        this.timers.delete(job.id);
        if (this.shuttingDown) return;
        const fresh = this.repo.getScheduledJob(job.id);
        if (!fresh || fresh.status !== "active" || fresh.fireAt == null) return;
        if (fresh.fireAt - Date.now() > 50) {
          this.armJob(fresh);
        } else {
          this.handleFire(job.id);
        }
      }, chunk);
      t.unref?.();
      this.timers.set(job.id, t);
    };

    scheduleWait();
  }

  private handleFire(jobId: string): void {
    if (this.shuttingDown) return;
    this.clearTimer(jobId);
    const job = this.repo.getScheduledJob(jobId);
    if (!job || job.status !== "active") return;

    const now = Date.now();
    const nextCount = job.firedCount + 1;

    if (job.kind === "timer") {
      const updated = this.repo.updateScheduledJob(job.id, {
        status: "fired",
        firedCount: nextCount,
        lastFiredAt: now,
      });
      if (!updated) {
        this.bus?.warn(
          "agent",
          "schedule.update_failed",
          `Timer ${job.id} fired but could not be updated; skipping emission.`,
          { sessionId: job.sessionId, data: { jobId: job.id, kind: "timer" } },
        );
        return;
      }
      this.emitUpdated(updated);
      this.bus?.info("agent", "schedule.fired", `Timer ${job.id} fired`, {
        sessionId: job.sessionId,
        data: { jobId: job.id, kind: "timer" },
      });
      this.callbacks.onJobFired?.(updated);
      return;
    }

    // Cron job
    const reachedMax = job.maxIterations != null && nextCount >= job.maxIterations;
    let nextFireAt: number | null = null;
    let nextStatus: "active" | "completed" = reachedMax ? "completed" : "active";

    if (!reachedMax && job.cronExpr) {
      try {
        // nextCronTimestamp is strictly-after, so anchoring at the scheduled
        // fireAt (or now if we're already late) avoids skipping the next tick.
        nextFireAt = nextCronTimestamp(job.cronExpr, Math.max(now, job.fireAt ?? now));
      } catch {
        nextStatus = "completed";
      }
    }

    const updated = this.repo.updateScheduledJob(job.id, {
      status: nextStatus,
      firedCount: nextCount,
      lastFiredAt: now,
      fireAt: nextFireAt,
    });
    if (!updated) {
      this.bus?.warn(
        "agent",
        "schedule.update_failed",
        `Cron ${job.id} fired but could not be updated; skipping re-arm.`,
        { sessionId: job.sessionId, data: { jobId: job.id, kind: "cron" } },
      );
      return;
    }

    this.emitUpdated(updated);
    this.bus?.info(
      "agent",
      "schedule.fired",
      `Cron ${job.id} fired (#${nextCount}${nextFireAt ? `, next=${new Date(nextFireAt).toISOString()}` : ", completed"})`,
      {
        sessionId: job.sessionId,
        data: { jobId: job.id, kind: "cron", firedCount: nextCount, nextFireAt },
      },
    );

    if (updated.status === "active" && updated.fireAt != null) {
      this.armJob(updated);
    }
    this.callbacks.onJobFired?.(updated);
  }

  createSchedule(params: CreateScheduleParams): ScheduledJobSummary {
    if (this.shuttingDown) {
      throw new ScheduleError("SERVER_SHUTTING_DOWN", "Server is shutting down.");
    }
    const prompt = params.prompt.trim();
    if (!prompt) {
      throw new ScheduleError("INVALID_PROMPT", "Schedule prompt cannot be empty.");
    }

    const hasDur = params.durationSeconds !== undefined;
    const hasCron = params.cronExpression !== undefined && params.cronExpression.trim().length > 0;
    if (hasDur === hasCron) {
      throw new ScheduleError(
        "INVALID_SCHEDULE",
        "Provide exactly one of durationSeconds or cronExpression.",
      );
    }

    const activeCount = this.repo
      .listScheduledJobs(params.sessionId)
      .filter((j) => j.status === "active").length;
    if (activeCount >= MAX_ACTIVE_SCHEDULES_PER_SESSION) {
      throw new ScheduleError(
        "SCHEDULE_QUOTA_EXCEEDED",
        `Session already has ${activeCount} active schedules (max ${MAX_ACTIVE_SCHEDULES_PER_SESSION}). Cancel one first.`,
      );
    }

    const now = Date.now();
    const id = `sched_${crypto.randomBytes(4).toString("hex")}`;

    if (hasDur) {
      const sec = Number(params.durationSeconds);
      if (!Number.isFinite(sec) || sec < MIN_DURATION_SECONDS || sec > MAX_DURATION_SECONDS) {
        throw new ScheduleError(
          "INVALID_DURATION",
          `durationSeconds must be between ${MIN_DURATION_SECONDS} and ${MAX_DURATION_SECONDS}.`,
        );
      }
      const fireAt = now + Math.round(sec * 1000);
      const cancelOn = params.cancelOn?.trim() || "never";
      const job = this.repo.insertScheduledJob({
        id,
        sessionId: params.sessionId,
        kind: "timer",
        prompt,
        fireAt,
        cancelOn,
        isDaemon: false,
        createdAt: now,
      });
      this.emitUpdated(job);
      this.armJob(job);
      return job;
    }

    if (params.maxIterations !== undefined && params.maxIterations !== null) {
      if (!Number.isInteger(params.maxIterations) || params.maxIterations < 1) {
        throw new ScheduleError("INVALID_ARGUMENT", "maxIterations must be an integer >= 1.");
      }
    }

    const cronExpr = params.cronExpression!.trim();
    let fireAt: number;
    try {
      parseCronExpression(cronExpr);
      fireAt = nextCronTimestamp(cronExpr, now);
    } catch (err) {
      throw new ScheduleError(
        "INVALID_CRON",
        err instanceof Error ? err.message : String(err),
      );
    }
    const job = this.repo.insertScheduledJob({
      id,
      sessionId: params.sessionId,
      kind: "cron",
      prompt,
      cronExpr,
      fireAt,
      cancelOn: "never",
      isDaemon: Boolean(params.isDaemon),
      maxIterations: params.maxIterations ?? null,
      createdAt: now,
    });
    this.emitUpdated(job);
    this.armJob(job);
    return job;
  }

  listJobs(sessionId: string): ScheduledJobSummary[] {
    return this.repo.listScheduledJobs(sessionId);
  }

  cancelJob(jobId: string, sessionId?: string): ScheduledJobSummary | null {
    const job = this.repo.getScheduledJob(jobId);
    if (!job || (sessionId && job.sessionId !== sessionId)) {
      return null;
    }
    this.clearTimer(jobId);
    if (job.status !== "active") return job;
    const updated = this.repo.updateScheduledJob(jobId, { status: "cancelled" }) ?? job;
    this.emitUpdated(updated);
    if (updated.status === "cancelled") this.emitCancelled(updated);
    return updated;
  }

  cancelMatchingTimers(sessionId: string, completedTaskId: string): number {
    const jobs = this.repo.listScheduledJobs(sessionId);
    let cancelled = 0;
    for (const job of jobs) {
      if (job.status !== "active" || job.kind !== "timer") continue;
      if (job.cancelOn === "any" || job.cancelOn === completedTaskId) {
        this.clearTimer(job.id);
        const updated = this.repo.updateScheduledJob(job.id, { status: "cancelled" });
        if (updated) {
          this.emitUpdated(updated);
          this.emitCancelled(updated);
        }
        cancelled += 1;
      }
    }
    return cancelled;
  }

  cancelSessionOneShotTimers(sessionId: string): number {
    const jobs = this.repo.listScheduledJobs(sessionId);
    let cancelled = 0;
    for (const job of jobs) {
      if (job.status === "active" && job.kind === "timer") {
        this.clearTimer(job.id);
        const updated = this.repo.updateScheduledJob(job.id, { status: "cancelled" });
        if (updated) {
          this.emitUpdated(updated);
          this.emitCancelled(updated);
        }
        cancelled += 1;
      }
    }
    return cancelled;
  }

  cancelSessionJobs(sessionId: string): void {
    for (const job of this.repo.listScheduledJobs(sessionId)) {
      this.clearTimer(job.id);
      if (job.status === "active") {
        const updated = this.repo.updateScheduledJob(job.id, { status: "cancelled" });
        if (updated) {
          this.emitUpdated(updated);
          this.emitCancelled(updated);
        }
      }
    }
  }

  restoreOnBoot(): { armed: number; misfired: number; cancelled: number } {
    const activeJobs = this.repo.listActiveScheduledJobs();
    const now = Date.now();
    let armed = 0;
    let misfired = 0;
    let cancelled = 0;

    for (const job of activeJobs) {
      if (job.kind === "cron" && job.cronExpr) {
        try {
          const nextFireAt =
            job.fireAt && job.fireAt > now ? job.fireAt : nextCronTimestamp(job.cronExpr, now);
          const updated =
            nextFireAt !== job.fireAt
              ? (this.repo.updateScheduledJob(job.id, { fireAt: nextFireAt }) ?? job)
              : job;
          this.armJob(updated);
          armed += 1;
        } catch {
          this.repo.updateScheduledJob(job.id, { status: "cancelled" });
          cancelled += 1;
        }
        continue;
      }

      if (job.kind === "timer" && job.fireAt != null) {
        if (job.fireAt > now) {
          this.armJob(job);
          armed += 1;
        } else if (now - job.fireAt <= MISFIRE_WINDOW_MS) {
          // Recently missed during restart: fire 2s after boot so server settles.
          // Persist the rescheduled fireAt so a subsequent restart stays consistent.
          const updated = this.repo.updateScheduledJob(job.id, { fireAt: now + 2000 });
          if (updated) {
            this.emitUpdated(updated);
            this.armJob(updated);
            misfired += 1;
          }
        } else {
          this.repo.updateScheduledJob(job.id, { status: "cancelled" });
          cancelled += 1;
        }
      }
    }

    return { armed, misfired, cancelled };
  }

  shutdownAll(): void {
    this.shuttingDown = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }
}
