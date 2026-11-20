import { z } from "zod";

export const AdapterIdSchema = z.enum(["claude-code", "codex", "opencode", "acp"]);
export type AdapterId = z.infer<typeof AdapterIdSchema>;

export const PermissionModeSchema = z.enum([
  "plan",
  "acceptEdits",
  "dontAsk",
  "bypassPermissions",
]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const UsageMetricsSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  cachedTokens: z.number().nonnegative().optional(),
  totalCostNote: z.string().optional(),
});
export type UsageMetrics = z.infer<typeof UsageMetricsSchema>;

export const StudioEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("turn_start"),
    sessionId: z.string(),
    turnId: z.string(),
    clientTurnId: z.string().optional(),
    seq: z.number().int().positive().optional(),
    prompt: z.string().optional(),
    adapterId: AdapterIdSchema,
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
    decision: z.enum(["pending", "auto_allowed", "auto_denied"]),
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
    type: z.literal("session_updated"),
    sessionId: z.string(),
    title: z.string().optional(),
    updatedAt: z.number(),
    lastMessageAt: z.number(),
  }),
  z.object({
    type: z.literal("concurrency_updated"),
    active: z.number().int().nonnegative(),
    queued: z.number().int().nonnegative(),
    max: z.number().int().positive(),
  }),
]);

export type StudioEvent = z.infer<typeof StudioEventSchema>;
