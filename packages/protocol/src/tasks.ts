import { z } from "zod";

export const TurnTriggerSchema = z.enum(["user", "wakeup", "schedule", "subagent"]);
export type TurnTrigger = z.infer<typeof TurnTriggerSchema>;

export const BackgroundTaskKindSchema = z.enum(["command", "daemon"]);
export type BackgroundTaskKind = z.infer<typeof BackgroundTaskKindSchema>;

export const BackgroundTaskStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "killed",
  "orphaned",
]);
export type BackgroundTaskStatus = z.infer<typeof BackgroundTaskStatusSchema>;

export const BackgroundTaskSummarySchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  originTurnId: z.string().optional(),
  kind: BackgroundTaskKindSchema,
  summary: z.string(),
  command: z.string(),
  cwd: z.string(),
  tty: z.boolean(),
  pid: z.number().int().nullable().optional(),
  status: BackgroundTaskStatusSchema,
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
  wakeOnExit: z.boolean(),
  wakeOnPattern: z.string().nullable().optional(),
  patternMatched: z.boolean(),
  logBytes: z.number().int().nonnegative(),
  startedAt: z.number(),
  finishedAt: z.number().nullable().optional(),
});
export type BackgroundTaskSummary = z.infer<typeof BackgroundTaskSummarySchema>;

export const ScheduledJobKindSchema = z.enum(["timer", "cron"]);
export type ScheduledJobKind = z.infer<typeof ScheduledJobKindSchema>;

export const ScheduledJobStatusSchema = z.enum([
  "active",
  "fired",
  "cancelled",
  "completed",
]);
export type ScheduledJobStatus = z.infer<typeof ScheduledJobStatusSchema>;

export const ScheduledJobSummarySchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  kind: ScheduledJobKindSchema,
  prompt: z.string(),
  cronExpr: z.string().nullable().optional(),
  fireAt: z.number().nullable().optional(),
  cancelOn: z.string(),
  isDaemon: z.boolean(),
  maxIterations: z.number().int().positive().nullable().optional(),
  firedCount: z.number().int().nonnegative(),
  status: ScheduledJobStatusSchema,
  createdAt: z.number(),
  lastFiredAt: z.number().nullable().optional(),
});
export type ScheduledJobSummary = z.infer<typeof ScheduledJobSummarySchema>;

export const WakeupPausedStateSchema = z.object({
  reason: z.string(),
  pendingCount: z.number().int().nonnegative(),
});
export type WakeupPausedState = z.infer<typeof WakeupPausedStateSchema>;
