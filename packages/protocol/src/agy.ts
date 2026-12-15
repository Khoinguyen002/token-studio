import { z } from "zod";

export const PermissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().min(1),
  kind: z.string().min(1),
});
export type PermissionOption = z.infer<typeof PermissionOptionSchema>;

export const PermissionDecisionSchema = z.enum([
  "pending",
  "auto_allowed",
  "auto_denied",
  "allowed",
  "denied",
]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export const AcpConfigSelectOptionSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
});
export type AcpConfigSelectOption = z.infer<typeof AcpConfigSelectOptionSchema>;

export const AcpConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.enum(["select", "boolean"]).default("select"),
  currentValue: z.union([z.string(), z.boolean()]),
  options: z.array(AcpConfigSelectOptionSchema).optional(),
});
export type AcpConfigOption = z.infer<typeof AcpConfigOptionSchema>;

export const AgyNativeTaskSchema = z.object({
  id: z.string(),
  toolCallId: z.string().optional(),
  kind: z.enum(["command", "timer", "other"]),
  title: z.string(),
  command: z.string().optional(),
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
});
export type AgyNativeTask = z.infer<typeof AgyNativeTaskSchema>;

export const AgyNativeSubagentSchema = z.object({
  id: z.string(),
  toolCallId: z.string().optional(),
  role: z.string(),
  typeName: z.string().optional(),
  model: z.string().optional(),
  promptPreview: z.string().optional(),
  status: z.enum(["running", "completed", "failed", "cancelled"]),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  summary: z.string().optional(),
});
export type AgyNativeSubagent = z.infer<typeof AgyNativeSubagentSchema>;

export const AgyNativeArtifactSchema = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  kind: z.enum(["plan", "walkthrough", "markdown", "html", "image", "file"]),
  updatedAt: z.number(),
});
export type AgyNativeArtifact = z.infer<typeof AgyNativeArtifactSchema>;

export const AgyElicitationFieldSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  type: z.enum(["string", "number", "boolean", "enum"]).default("string"),
  required: z.boolean().optional(),
  enumValues: z.array(z.string()).optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
export type AgyElicitationField = z.infer<typeof AgyElicitationFieldSchema>;

export const AgyPendingElicitationSchema = z.object({
  requestId: z.string(),
  sessionId: z.string(),
  turnId: z.string(),
  message: z.string(),
  mode: z.enum(["form", "url"]).default("form"),
  url: z.string().optional(),
  fields: z.array(AgyElicitationFieldSchema).optional(),
  createdAt: z.number(),
  status: z.enum(["pending", "accepted", "declined", "cancelled"]).default("pending"),
});
export type AgyPendingElicitation = z.infer<typeof AgyPendingElicitationSchema>;

export const AgyAvailableCommandSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputHint: z.string().optional(),
});
export type AgyAvailableCommand = z.infer<typeof AgyAvailableCommandSchema>;

export const AgySessionRuntimeStateSchema = z.object({
  sessionId: z.string(),
  nodeId: z.string(),
  connected: z.boolean(),
  externalSessionId: z.string().optional(),
  activeModel: z.string().optional(),
  activeThinkingLevel: z.string().optional(),
  activeMode: z.string().optional(),
  configOptions: z.array(AcpConfigOptionSchema).default([]),
  availableCommands: z.array(AgyAvailableCommandSchema).default([]),
  tasks: z.array(AgyNativeTaskSchema).default([]),
  subagents: z.array(AgyNativeSubagentSchema).default([]),
  artifacts: z.array(AgyNativeArtifactSchema).default([]),
  pendingElicitations: z.array(AgyPendingElicitationSchema).default([]),
  autonomousWakeupActive: z.boolean().default(false),
  updatedAt: z.number(),
});
export type AgySessionRuntimeState = z.infer<typeof AgySessionRuntimeStateSchema>;

export const AgyAccountTierSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  upgradeUri: z.string().optional(),
});
export type AgyAccountTier = z.infer<typeof AgyAccountTierSchema>;

export const AgyNodeModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  thinkingLevels: z.array(AcpConfigSelectOptionSchema).optional(),
  defaultThinkingLevel: z.string().optional(),
});
export type AgyNodeModelOption = z.infer<typeof AgyNodeModelOptionSchema>;

export const AgyAccountSummarySchema = z.object({
  id: z.string(),
  label: z.string().optional(),
  email: z.string().optional(),
  tier: AgyAccountTierSchema.optional(),
  authenticated: z.boolean(),
  isDefault: z.boolean().default(false),
  models: z.array(AgyNodeModelOptionSchema).default([]),
  defaultModel: z.string().optional(),
  thinkingLevels: z.array(AcpConfigSelectOptionSchema).default([]),
  defaultThinkingLevel: z.string().optional(),
  quota: z.lazy(() => AgyNodeQuotaSchema).nullable().optional(),
  fetchedAt: z.number().optional(),
  error: z.string().optional(),
});
export type AgyAccountSummary = z.infer<typeof AgyAccountSummarySchema>;

const SAFE_ORCHESTRATOR_MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/;

const AgyOrchestratorRoleValueSchema = z
  .string()
  .trim()
  .max(120)
  .refine(
    (v) => v === "" || (SAFE_ORCHESTRATOR_MODEL_SLUG_RE.test(v) && !/orchestrator/i.test(v)),
    "Invalid Orchestrator role model identifier.",
  );

export const AgyOrchestratorConfigSchema = z.object({
  planner: z.string().trim().max(120).default(""),
  executor: z.string().trim().max(120).default(""),
});
export type AgyOrchestratorConfig = z.infer<typeof AgyOrchestratorConfigSchema>;

export const AgyOrchestratorUpdateBodySchema = z
  .object({
    planner: AgyOrchestratorRoleValueSchema.optional(),
    executor: AgyOrchestratorRoleValueSchema.optional(),
  })
  .refine(
    (d) => d.planner !== undefined || d.executor !== undefined,
    "At least one of planner or executor must be provided.",
  );
export type AgyOrchestratorUpdateBody = z.infer<typeof AgyOrchestratorUpdateBodySchema>;

export const AgyNodeStatusSchema = z.object({
  nodeId: z.string(),
  online: z.boolean(),
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  versionSupported: z.boolean().default(true),
  versionWarning: z.string().optional(),
  authenticated: z.boolean(),
  authHint: z.string().optional(),
  accountId: z.string().optional(),
  defaultAccountId: z.string().optional(),
  accounts: z.array(AgyAccountSummarySchema).optional(),
  accountEmail: z.string().optional(),
  tier: AgyAccountTierSchema.optional(),
  models: z.array(AgyNodeModelOptionSchema).default([]),
  defaultModel: z.string().optional(),
  thinkingLevels: z.array(AcpConfigSelectOptionSchema).default([]),
  defaultThinkingLevel: z.string().optional(),
  modes: z.array(AcpConfigSelectOptionSchema).default([]),
  supportsListSessions: z.boolean().default(false),
  hubMode: z.boolean().optional(),
  agyHome: z.string().optional(),
  orchestrator: AgyOrchestratorConfigSchema.optional(),
  fetchedAt: z.number(),
  error: z.string().optional(),
});
export type AgyNodeStatus = z.infer<typeof AgyNodeStatusSchema>;

export const AgyHubLoginStateSchema = z.object({
  status: z.enum(["idle", "pending", "succeeded", "failed", "cancelled"]),
  accountId: z.string().optional(),
  label: z.string().optional(),
  authUrl: z.string().optional(),
  startedAt: z.number().optional(),
  completedAt: z.number().optional(),
  error: z.string().optional(),
});
export type AgyHubLoginState = z.infer<typeof AgyHubLoginStateSchema>;

export const AgyHubLoginStartBodySchema = z.object({
  accountId: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(80).optional(),
  addNew: z.boolean().optional(),
});
export type AgyHubLoginStartBody = z.infer<typeof AgyHubLoginStartBodySchema>;

export const AgyHubLoginCompleteBodySchema = z.object({
  code: z.string().trim().min(1),
});
export type AgyHubLoginCompleteBody = z.infer<typeof AgyHubLoginCompleteBodySchema>;

export const AgyQuotaBucketSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  window: z.string().optional(),
  remainingFraction: z.number().optional(),
  resetTime: z.string().optional(),
  disabled: z.boolean().optional(),
});
export type AgyQuotaBucket = z.infer<typeof AgyQuotaBucketSchema>;

export const AgyQuotaGroupSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  buckets: z.array(AgyQuotaBucketSchema).default([]),
});
export type AgyQuotaGroup = z.infer<typeof AgyQuotaGroupSchema>;

export const AgyNodeQuotaSchema = z.object({
  nodeId: z.string(),
  accountId: z.string().optional(),
  available: z.boolean(),
  accountEmail: z.string().optional(),
  tier: AgyAccountTierSchema.optional(),
  description: z.string().optional(),
  groups: z.array(AgyQuotaGroupSchema).default([]),
  fetchedAt: z.number(),
  error: z.string().optional(),
});
export type AgyNodeQuota = z.infer<typeof AgyNodeQuotaSchema>;

export const AgyRemoteSessionSummarySchema = z.object({
  externalSessionId: z.string(),
  cwd: z.string().optional(),
  title: z.string().optional(),
  updatedAt: z.number().optional(),
});
export type AgyRemoteSessionSummary = z.infer<typeof AgyRemoteSessionSummarySchema>;
