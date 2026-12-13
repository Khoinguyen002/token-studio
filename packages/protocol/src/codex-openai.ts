import { z } from "zod";

export const CodexOpenAiReasoningEffortOptionSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
});
export type CodexOpenAiReasoningEffortOption = z.infer<
  typeof CodexOpenAiReasoningEffortOptionSchema
>;

export const CodexOpenAiModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  isDefault: z.boolean().optional(),
  hidden: z.boolean().optional(),
  supportsVision: z.boolean().optional(),
  thinkingLevels: z.array(CodexOpenAiReasoningEffortOptionSchema).default([]),
  defaultThinkingLevel: z.string().optional(),
});
export type CodexOpenAiModelOption = z.infer<typeof CodexOpenAiModelOptionSchema>;

export const CodexOpenAiAccountSchema = z.object({
  type: z.enum(["chatgpt", "apiKey", "other"]),
  email: z.string().nullable().optional(),
  planType: z.string().nullable().optional(),
  workspaceName: z.string().nullable().optional(),
});
export type CodexOpenAiAccount = z.infer<typeof CodexOpenAiAccountSchema>;

export const CodexOpenAiRateLimitWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  usedPercent: z.number(),
  remainingPercent: z.number(),
  windowDurationMins: z.number().nullable().optional(),
  resetsAt: z.number().nullable().optional(),
});
export type CodexOpenAiRateLimitWindow = z.infer<typeof CodexOpenAiRateLimitWindowSchema>;

export const CodexOpenAiRateLimitBucketSchema = z.object({
  limitId: z.string(),
  limitName: z.string(),
  planType: z.string().nullable().optional(),
  windows: z.array(CodexOpenAiRateLimitWindowSchema).default([]),
});
export type CodexOpenAiRateLimitBucket = z.infer<typeof CodexOpenAiRateLimitBucketSchema>;

export const CodexOpenAiQuotaSchema = z.object({
  accountId: z.string().optional(),
  available: z.boolean(),
  planType: z.string().nullable().optional(),
  ordinaryUsageAllowed: z.boolean().nullable().optional(),
  buckets: z.array(CodexOpenAiRateLimitBucketSchema).default([]),
  fetchedAt: z.number(),
  error: z.string().optional(),
});
export type CodexOpenAiQuota = z.infer<typeof CodexOpenAiQuotaSchema>;

export const CodexOpenAiAccountSummarySchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  authenticated: z.boolean(),
  isDefault: z.boolean().default(false),
  account: CodexOpenAiAccountSchema.nullable().optional(),
  models: z.array(CodexOpenAiModelOptionSchema).default([]),
  defaultModel: z.string().optional(),
  quota: CodexOpenAiQuotaSchema.nullable().optional(),
  fetchedAt: z.number().optional(),
  error: z.string().optional(),
});
export type CodexOpenAiAccountSummary = z.infer<typeof CodexOpenAiAccountSummarySchema>;

export const CodexOpenAiLoginStateSchema = z.object({
  status: z.enum(["idle", "pending", "succeeded", "failed", "cancelled"]),
  accountId: z.string().optional(),
  label: z.string().optional(),
  mode: z.enum(["chatgptDeviceCode", "apiKey"]).optional(),
  loginId: z.string().optional(),
  verificationUrl: z.string().optional(),
  userCode: z.string().optional(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  error: z.string().optional(),
});
export type CodexOpenAiLoginState = z.infer<typeof CodexOpenAiLoginStateSchema>;

export const CodexOpenAiStatusSchema = z.object({
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  codexHome: z.string(),
  authenticated: z.boolean(),
  accountId: z.string().optional(),
  defaultAccountId: z.string().optional(),
  accounts: z.array(CodexOpenAiAccountSummarySchema).optional(),
  account: CodexOpenAiAccountSchema.nullable().optional(),
  requiresOpenaiAuth: z.boolean().optional(),
  models: z.array(CodexOpenAiModelOptionSchema).default([]),
  defaultModel: z.string().optional(),
  quota: CodexOpenAiQuotaSchema.nullable().optional(),
  login: CodexOpenAiLoginStateSchema,
  fetchedAt: z.number(),
  error: z.string().optional(),
});
export type CodexOpenAiStatus = z.infer<typeof CodexOpenAiStatusSchema>;

export const CodexOpenAiLoginStartBodySchema = z.object({
  mode: z.enum(["chatgptDeviceCode", "apiKey"]).default("chatgptDeviceCode"),
  apiKey: z.string().trim().min(1).optional(),
  accountId: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80).optional(),
  addNew: z.boolean().optional(),
});
export type CodexOpenAiLoginStartBody = z.infer<typeof CodexOpenAiLoginStartBodySchema>;
