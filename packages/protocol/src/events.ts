import { TurnWidgetSchema } from "./widgets.js";
import { z } from "zod";
import {
  HqApprovalItemSchema,
  HqProjectLockSchema,
  HqTaskReceiptSchema,
} from "./hq.js";
import {
  AgyPendingElicitationSchema,
  AgySessionRuntimeStateSchema,
  PermissionDecisionSchema,
  PermissionOptionSchema,
} from "./agy.js";
import {
  BackgroundTaskSummarySchema,
  ScheduledJobSummarySchema,
  TurnTriggerSchema,
} from "./tasks.js";
import { SessionTodoItemSchema } from "./todos.js";
import { MuseAuditAlertSchema, MuseAuditSummarySchema } from "./muse.js";

export const AdapterIdSchema = z.enum([
  "claude-code",
  "codex",
  "codex-openai",
  "muse",
  "opencode",
  "acp",
  "agy-acp",
]);
export type AdapterId = z.infer<typeof AdapterIdSchema>;

export const PermissionModeSchema = z.enum([
  "default",
  "plan",
  "acceptEdits",
  "auto",
  "dontAsk",
  "bypassPermissions",
]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const UsageMetricsSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  cachedTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  contextUsedTokens: z.number().nonnegative().optional(),
  contextWindowTokens: z.number().nonnegative().optional(),
  totalCostNote: z.string().optional(),
});
export type UsageMetrics = z.infer<typeof UsageMetricsSchema>;

/** Merge incremental usage updates without discarding previously reported fields. */
export function mergeUsageMetrics(
  prev: UsageMetrics | undefined,
  next: UsageMetrics,
): UsageMetrics {
  if (!prev) return { ...next };
  const merged: UsageMetrics = { ...prev };
  if (next.inputTokens !== undefined) merged.inputTokens = next.inputTokens;
  if (next.outputTokens !== undefined) merged.outputTokens = next.outputTokens;
  if (next.cachedTokens !== undefined) merged.cachedTokens = next.cachedTokens;
  if (next.cacheWriteTokens !== undefined) merged.cacheWriteTokens = next.cacheWriteTokens;
  if (next.contextUsedTokens !== undefined) merged.contextUsedTokens = next.contextUsedTokens;
  if (next.contextWindowTokens !== undefined) merged.contextWindowTokens = next.contextWindowTokens;
  if (next.totalCostNote !== undefined) merged.totalCostNote = next.totalCostNote;
  return merged;
}

/**
 * Normalize legacy rows where `inputTokens` was recorded as uncached-only
 * (making `cachedTokens > inputTokens`), so total input includes cached tokens.
 */
export function resolveEffectiveInputTokens(
  inputTokens: number | undefined,
  cachedTokens?: number,
  cacheWriteTokens?: number,
): number {
  const input = Math.max(0, inputTokens ?? 0);
  const cached = Math.max(0, cachedTokens ?? 0);
  if (cached > input) {
    return input + cached + Math.max(0, cacheWriteTokens ?? 0);
  }
  return input;
}

export const AttachedContextSchema = z.object({
  path: z.string(),
  name: z.string().optional(),
  mimeType: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  kind: z.enum(["workspace", "upload"]).optional(),
  previewUrl: z.string().optional(),
  selection: z.string().optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

/** A user message waiting in the per-session queue until the active turn ends. */
export const QueuedMessageSchema = z.object({
  id: z.string(),
  sessionId: z.string(),
  trigger: TurnTriggerSchema.optional(),
  prompt: z.string(),
  attachedContext: z.array(AttachedContextSchema).optional(),
  adapterId: AdapterIdSchema,
  accountId: z.string().nullable().optional(),
  model: z.string(),
  thinkingLevel: z.string().nullable().optional(),
  permissionMode: PermissionModeSchema,
  createdAt: z.number(),
});
export type QueuedMessage = z.infer<typeof QueuedMessageSchema>;

export const SessionTypeSchema = z.enum(["main", "sub"]);
export type SessionType = z.infer<typeof SessionTypeSchema>;

export const SubagentStatusSchema = z.enum([
  "queued",
  "running",
  "idle",
  "completed",
  "aborted",
  "error",
  "closed",
]);
export type SubagentStatus = z.infer<typeof SubagentStatusSchema>;

export const SubagentSummarySchema = z.object({
  id: z.string(),
  parentSessionId: z.string(),
  parentTurnId: z.string().optional(),
  role: z.string(),
  title: z.string(),
  adapterId: AdapterIdSchema,
  accountId: z.string().optional(),
  model: z.string(),
  thinkingLevel: z.string().optional(),
  permissionMode: PermissionModeSchema,
  status: SubagentStatusSchema,
  closed: z.boolean(),
  turnCount: z.number().int().nonnegative(),
  activeTurnId: z.string().optional(),
  lastTurnPreview: z.string().optional(),
  lastTurnError: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastMessageAt: z.number(),
});
export type SubagentSummary = z.infer<typeof SubagentSummarySchema>;

export const StoredTurnBlockSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string(),
    type: z.literal("widget"),
    widget: TurnWidgetSchema,
    createdAt: z.number().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("thinking"),
    text: z.string(),
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("text"),
    text: z.string(),
    startedAt: z.number().optional(),
    finishedAt: z.number().optional(),
  }),
  z.object({
    id: z.string(),
    type: z.literal("tool"),
    toolCallId: z.string(),
    startedAt: z.number().optional(),
  }),
]);
export type StoredTurnBlock = z.infer<typeof StoredTurnBlockSchema>;

export const StudioEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn_widget"),
    sessionId: z.string(),
    turnId: z.string(),
    widget: TurnWidgetSchema,
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("turn_start"),
    sessionId: z.string(),
    turnId: z.string(),
    trigger: TurnTriggerSchema.optional(),
    clientTurnId: z.string().optional(),
    seq: z.number().int().positive().optional(),
    prompt: z.string().optional(),
    attachedContext: z.array(AttachedContextSchema).optional(),
    adapterId: AdapterIdSchema,
    accountId: z.string().optional(),
    model: z.string(),
    permissionMode: PermissionModeSchema.optional(),
    status: z.enum(["queued", "running"]).optional(),
    timestamp: z.number(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("turn_status"),
    sessionId: z.string(),
    turnId: z.string(),
    status: z.enum(["queued", "running"]),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("thinking_status"),
    sessionId: z.string(),
    turnId: z.string(),
    blockId: z.string(),
    phase: z.enum(["started", "completed"]),
    at: z.number(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("thinking_delta"),
    sessionId: z.string(),
    turnId: z.string(),
    delta: z.string(),
    blockId: z.string().optional(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("text_delta"),
    sessionId: z.string(),
    turnId: z.string(),
    delta: z.string(),
    blockId: z.string().optional(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("tool_call"),
    sessionId: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    toolName: z.string(),
    input: z.unknown(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("tool_result"),
    sessionId: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    toolName: z.string().optional(),
    output: z.string(),
    isError: z.boolean().optional(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("permission_request"),
    sessionId: z.string(),
    turnId: z.string(),
    requestId: z.string(),
    toolName: z.string(),
    summary: z.string(),
    decision: PermissionDecisionSchema,
    options: z.array(PermissionOptionSchema).optional(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("permission_resolved"),
    sessionId: z.string(),
    turnId: z.string(),
    requestId: z.string(),
    decision: z.enum(["allowed", "denied"]),
    optionId: z.string().optional(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("elicitation_request"),
    sessionId: z.string(),
    turnId: z.string(),
    elicitation: AgyPendingElicitationSchema,
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("elicitation_resolved"),
    sessionId: z.string(),
    turnId: z.string(),
    requestId: z.string(),
    status: z.enum(["accepted", "declined", "cancelled"]),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("usage"),
    sessionId: z.string(),
    turnId: z.string(),
    usage: UsageMetricsSchema,
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("status"),
    sessionId: z.string(),
    turnId: z.string(),
    message: z.string(),
    kind: z.enum(["info", "approval_needed"]).optional(),
    approvalKey: z.string().optional(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("error"),
    sessionId: z.string(),
    turnId: z.string(),
    code: z.string().optional(),
    message: z.string(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("turn_done"),
    sessionId: z.string(),
    turnId: z.string(),
    externalSessionId: z.string().optional(),
    aborted: z.boolean().optional(),
    status: z.enum(["completed", "aborted", "error"]).optional(),
    durationMs: z.number(),
    eventSeq: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("turn_updated"),
    sessionId: z.string(),
    turnId: z.string(),
    revision: z.number().int().positive(),
    text: z.string(),
    blocks: z.array(StoredTurnBlockSchema),
    updatedAt: z.number(),
  }),
  z.object({
    type: z.literal("session_updated"),
    sessionId: z.string(),
    title: z.string().optional(),
    updatedAt: z.number(),
    lastMessageAt: z.number(),
  }),
  z.object({
    type: z.literal("queue_updated"),
    sessionId: z.string(),
    items: z.array(QueuedMessageSchema),
  }),
  z.object({
    type: z.literal("turns_reverted"),
    sessionId: z.string(),
    fromSeq: z.number().int().positive(),
    removedTurnIds: z.array(z.string()),
    turnCount: z.number().int().nonnegative(),
    updatedAt: z.number(),
  }),
  z.object({
    type: z.literal("concurrency_updated"),
    active: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    max: z.number().int().positive(),
    byProvider: z
      .object({
        codex: z.object({
          active: z.number().int().nonnegative(),
          queued: z.number().int().nonnegative(),
          max: z.number().int().positive(),
        }),
        "codex-openai": z.object({
          active: z.number().int().nonnegative(),
          queued: z.number().int().nonnegative(),
          max: z.number().int().positive(),
        }),
        "agy-acp": z.object({
          active: z.number().int().nonnegative(),
          queued: z.number().int().nonnegative(),
          max: z.number().int().positive(),
        }),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("task_updated"),
    sessionId: z.string(),
    task: BackgroundTaskSummarySchema,
  }),
  z.object({
    type: z.literal("schedule_updated"),
    sessionId: z.string(),
    job: ScheduledJobSummarySchema,
  }),
  z.object({
    type: z.literal("wakeup_paused"),
    sessionId: z.string(),
    reason: z.string(),
    pendingCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("agy_runtime_updated"),
    sessionId: z.string(),
    runtime: AgySessionRuntimeStateSchema,
  }),
  z.object({
    type: z.literal("subagent_updated"),
    parentSessionId: z.string(),
    subagent: SubagentSummarySchema,
  }),
  z.object({
    type: z.literal("session_todos_updated"),
    sessionId: z.string(),
    items: z.array(SessionTodoItemSchema),
  }),
  z.object({
    type: z.literal("send_now_updated"),
    sessionId: z.string(),
    messageId: z.string().nullable(),
    phase: z.enum(["draining", "aborting"]).nullable(),
    waitingTools: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("muse_audit_alert"),
    accountId: z.string(),
    accountLabel: z.string(),
    alert: MuseAuditAlertSchema,
    quarantined: z.boolean(),
  }),
  z.object({
    type: z.literal("muse_watch_status"),
    accountId: z.string(),
    watch: MuseAuditSummarySchema,
  }),
  z.object({
    type: z.literal("hq_task_updated"),
    task: HqTaskReceiptSchema,
  }),
  z.object({
    type: z.literal("hq_approval_updated"),
    approval: HqApprovalItemSchema,
  }),
  z.object({
    type: z.literal("hq_lock_updated"),
    projectId: z.string(),
    lock: HqProjectLockSchema.nullable(),
  }),
]);

export type StudioEvent = z.infer<typeof StudioEventSchema>;
