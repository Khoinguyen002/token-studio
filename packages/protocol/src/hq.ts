import { z } from "zod";
import type { AdapterId } from "./events.js";
import type { ProjectRecord, SessionSummary, StoredTurn } from "./sessions.js";

export const HqRoleSchema = z.enum(["chief", "lead", "devops", "worker"]);
export type HqRole = z.infer<typeof HqRoleSchema>;

export const HqPersistentRoleSchema = z.enum(["chief", "lead", "devops"]);
export type HqPersistentRole = z.infer<typeof HqPersistentRoleSchema>;

export const HqTaskStatusSchema = z.enum([
  "queued",
  "routing",
  "running",
  "reviewing",
  "awaiting_approval",
  "ready_to_deploy",
  "deploying",
  "completed",
  "failed",
  "cancelled",
]);
export type HqTaskStatus = z.infer<typeof HqTaskStatusSchema>;

export const HqApprovalPolicySchema = z.enum([
  "always_ask",
  "auto_web_only",
  "never_auto",
]);
export type HqApprovalPolicy = z.infer<typeof HqApprovalPolicySchema>;

export const HqTrustedAdapterIdSchema = z.enum([
  "claude-code",
  "codex",
  "codex-openai",
  "opencode",
  "acp",
  "agy-acp",
]);
export type HqTrustedAdapterId = z.infer<typeof HqTrustedAdapterIdSchema>;

export const HqAgentProfileSchema = z.object({
  id: z.string().trim().min(1).max(160),
  role: HqPersistentRoleSchema,
  projectId: z.string().min(1).nullable(),
  adapterId: HqTrustedAdapterIdSchema,
  accountId: z.string().trim().min(1).max(64).nullable().optional(),
  model: z.string().trim().min(1).max(200),
  thinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  systemPromptOverride: z.string().max(16_000).nullable().optional(),
  approvalPolicy: HqApprovalPolicySchema.default("always_ask"),
  compactTokenThreshold: z.number().int().min(20_000).max(200_000).default(80_000),
  updatedAt: z.number(),
});
export type HqAgentProfile = z.infer<typeof HqAgentProfileSchema>;

export const UpsertHqAgentProfileSchema = HqAgentProfileSchema.omit({ updatedAt: true });
export type UpsertHqAgentProfile = z.infer<typeof UpsertHqAgentProfileSchema>;

export const ProjectRunbookSchema = z.object({
  projectId: z.string().min(1),
  deployScript: z.string().max(240).nullable(),
  runbookMarkdown: z.string().max(8_000),
  requireRestartGlobs: z.array(z.string().min(1).max(200)).default(["apps/server/**", "packages/**"]),
  webOnlyGlobs: z.array(z.string().min(1).max(200)).default(["apps/web/**"]),
  updatedAt: z.number(),
});
export type ProjectRunbook = z.infer<typeof ProjectRunbookSchema>;

export const UpsertProjectRunbookSchema = ProjectRunbookSchema.omit({ updatedAt: true });
export type UpsertProjectRunbook = z.infer<typeof UpsertProjectRunbookSchema>;

export const HqProjectLockSchema = z.object({
  projectId: z.string().min(1),
  ownerTaskId: z.string().min(1),
  ownerSessionId: z.string().min(1),
  ownerRole: z.enum(["worker", "devops"]),
  reason: z.string().max(300),
  acquiredAt: z.number(),
  heartbeatAt: z.number(),
  expiresAt: z.number(),
});
export type HqProjectLock = z.infer<typeof HqProjectLockSchema>;

export const HqDeployScopeSchema = z.enum([
  "none",
  "web_only",
  "server_restart",
  "sf_binary",
  "custom",
]);
export type HqDeployScope = z.infer<typeof HqDeployScopeSchema>;

export const HqTaskReceiptSchema = z.object({
  taskId: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().optional(),
  rolePath: z.string(),
  status: HqTaskStatusSchema,
  headline: z.string().max(180),
  metricsLine: z.string().max(120).optional(),
  sessionId: z.string().nullable(),
  turnId: z.string().nullable(),
  filesChanged: z.array(z.string()).max(20).optional(),
  needsDeploy: z.boolean().default(false),
  deployScope: HqDeployScopeSchema.optional(),
  commitSha: z.string().max(40).optional(),
  updatedAt: z.number(),
});
export type HqTaskReceipt = z.infer<typeof HqTaskReceiptSchema>;

export const HqReplyRefSchema = z.object({
  taskId: z.string(),
  projectId: z.string().nullable(),
  sessionId: z.string().nullable(),
  turnId: z.string().nullable(),
  label: z.string().max(120),
});
export type HqReplyRef = z.infer<typeof HqReplyRefSchema>;

export const HqApprovalKindSchema = z.enum(["deploy", "restart", "ops_mutating"]);
export type HqApprovalKind = z.infer<typeof HqApprovalKindSchema>;

export const HqApprovalStatusSchema = z.enum(["pending", "approved", "rejected", "expired"]);
export type HqApprovalStatus = z.infer<typeof HqApprovalStatusSchema>;

export const HqApprovalPayloadSchema = z.object({
  files: z.array(z.string()).default([]),
  commitMessage: z.string().optional(),
  scope: z.string().default("custom"),
  requiresRestart: z.boolean().default(false),
  activeTurnsCount: z.number().int().nonnegative().optional(),
  notes: z.string().optional(),
});
export type HqApprovalPayload = z.infer<typeof HqApprovalPayloadSchema>;

export const HqApprovalItemSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  chiefSessionId: z.string(),
  chiefTurnId: z.string(),
  widgetId: z.string(),
  projectId: z.string().nullable(),
  projectName: z.string().optional(),
  kind: HqApprovalKindSchema,
  summary: z.string(),
  payload: HqApprovalPayloadSchema,
  status: HqApprovalStatusSchema,
  decisionNote: z.string().nullable().optional(),
  createdAt: z.number(),
  resolvedAt: z.number().nullable().optional(),
});
export type HqApprovalItem = z.infer<typeof HqApprovalItemSchema>;

export const HqTaskAssignedRoleSchema = z.enum(["lead", "devops", "worker"]);
export type HqTaskAssignedRole = z.infer<typeof HqTaskAssignedRoleSchema>;

export const HqTaskRecordSchema = z.object({
  id: z.string(),
  chiefSessionId: z.string(),
  chiefTurnId: z.string(),
  widgetId: z.string(),
  parentTaskId: z.string().nullable(),
  projectId: z.string().nullable(),
  projectName: z.string().optional(),
  assignedRole: HqTaskAssignedRoleSchema,
  leadSessionId: z.string().nullable(),
  workerSessionId: z.string().nullable(),
  workerTurnId: z.string().nullable(),
  rolePath: z.string(),
  status: HqTaskStatusSchema,
  headline: z.string(),
  metricsLine: z.string().nullable().optional(),
  filesChanged: z.array(z.string()).default([]),
  needsDeploy: z.boolean().default(false),
  deployScope: HqDeployScopeSchema.nullable().optional(),
  commitSha: z.string().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type HqTaskRecord = z.infer<typeof HqTaskRecordSchema>;

export function toHqTaskReceipt(task: HqTaskRecord): HqTaskReceipt {
  const headline = task.headline.replace(/\s+/g, " ").trim().slice(0, 180);
  const metrics = task.metricsLine
    ? task.metricsLine.replace(/\s+/g, " ").trim().slice(0, 120)
    : undefined;
  const files = task.filesChanged.slice(0, 20);
  return {
    taskId: task.id,
    projectId: task.projectId,
    ...(task.projectName ? { projectName: task.projectName } : {}),
    rolePath: task.rolePath,
    status: task.status,
    headline,
    ...(metrics ? { metricsLine: metrics } : {}),
    sessionId: task.workerSessionId,
    turnId: task.workerTurnId,
    ...(files.length > 0 ? { filesChanged: files } : {}),
    needsDeploy: task.needsDeploy,
    ...(task.deployScope ? { deployScope: task.deployScope } : {}),
    ...(task.commitSha ? { commitSha: task.commitSha.slice(0, 40) } : {}),
    updatedAt: task.updatedAt,
  };
}

export interface HqPeekTurnResponse {
  sessionId: string;
  turnId: string;
  projectId: string | null;
  projectName?: string;
  nodeId: string | null;
  sessionTitle: string;
  hqRole?: HqRole | null;
  adapterId: AdapterId;
  model: string;
  thinkingLevel?: string;
  turn: StoredTurn;
}

export const HqDevOpsActionSchema = z.enum(["deploy", "check", "verify"]);
export type HqDevOpsAction = z.infer<typeof HqDevOpsActionSchema>;

export const HqDevOpsDispatchResultSchema = z.object({
  ok: z.boolean(),
  devopsSessionId: z.string().nullable(),
  turnId: z.string().nullable(),
  status: z.enum(["completed", "failed", "aborted", "conflict", "pending_restart"]),
  summary: z.string(),
  sha: z.string().optional(),
  restarted: z.boolean().optional(),
  verify: z.record(z.string(), z.unknown()).optional(),
  lockHolder: HqProjectLockSchema.optional(),
});
export type HqDevOpsDispatchResult = z.infer<typeof HqDevOpsDispatchResultSchema>;

export interface HqPendingRestartRecord {
  id: string;
  projectId: string | null;
  devopsSessionId: string;
  callerSessionId: string | null;
  sha: string;
  scope: string;
  verifyCommands: string[];
  createdAt: number;
}

export interface HqBootstrapResponse {
  chiefSession: SessionSummary | null;
  setupRequired?: boolean;
  setupMessage?: string;
  turns: StoredTurn[];
  hasMoreTurns: boolean;
  activeTasks: HqTaskRecord[];
  recentTasks: HqTaskRecord[];
  pendingApprovals: HqApprovalItem[];
  locks: HqProjectLock[];
  projects: ProjectRecord[];
  profiles: {
    chief: HqAgentProfile | null;
    leadDefault: HqAgentProfile | null;
    devops: HqAgentProfile | null;
  };
}

export const HqSendMessageBodySchema = z.object({
  prompt: z.string().trim().min(1).max(32_000),
  projectId: z.string().min(1).optional(),
  replyRef: HqReplyRefSchema.nullable().optional(),
  clientTurnId: z.string().min(1).max(120).optional(),
});
export type HqSendMessageBody = z.infer<typeof HqSendMessageBodySchema>;

export interface HqSendMessageResponse {
  ok: true;
  sessionId: string;
  turnId: string;
  seq: number;
  status: "queued" | "running";
  deduplicated?: boolean;
}

export interface HqArchiveResponse {
  ok: true;
  compacted: boolean;
  totalTurns: number;
  message?: string;
}
