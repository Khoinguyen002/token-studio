import type { TurnWidget } from "./widgets.js";
import type { HqReplyRef, HqRole } from "./hq.js";
import { z } from "zod";
import type { PermissionDecision, PermissionOption } from "./agy.js";
import {
  AdapterIdSchema,
  AttachedContextSchema,
  PermissionModeSchema,
  SessionTypeSchema,
  SubagentStatusSchema,
  SubagentSummarySchema,
  type AdapterId,
  type SessionType,
  type SubagentStatus,
  type SubagentSummary,
  type UsageMetrics,
} from "./events.js";
export {
  SessionTypeSchema,
  SubagentStatusSchema,
  SubagentSummarySchema,
  type SessionType,
  type SubagentStatus,
  type SubagentSummary,
};
import type { AttachedContext } from "./adapter.js";
import type { TurnTrigger } from "./tasks.js";

export const SessionKindSchema = z.enum(["project", "conversation"]);
export type SessionKind = z.infer<typeof SessionKindSchema>;

export const TurnStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "aborted",
  "error",
]);
export type TurnStatus = z.infer<typeof TurnStatusSchema>;

export interface ProjectRecord {
  id: string;
  name: string;
  /** VPS: absolute path. Remote node: path relative to the node root ("" = root). */
  path: string;
  /** null = project lives on the VPS disk; otherwise on this remote node. */
  nodeId: string | null;
  exists: boolean;
  pinned: boolean;
  defaultAdapter: AdapterId | null;
  defaultModel: string | null;
  defaultThinkingLevel: string | null;
  systemPrompt: string | null;
  /** true = global system prompt is prepended and `systemPrompt` is appended after it. */
  appendToGlobalPrompt: boolean;
  createdAt: number;
  updatedAt: number;
  sessionCount: number;
  activeCount: number;
  isGitRepo: boolean;
  gitBranch?: string;
}

export interface StoredToolTrace {
  id: string;
  name: string;
  input: unknown;
  output?: string;
  isError?: boolean;
  startedAt?: number;
  finishedAt?: number;
  detailsTruncated?: boolean;
  diffStats?: { added: number; removed: number };
}

export interface StoredPermissionEvent {
  requestId: string;
  toolName: string;
  summary: string;
  decision: PermissionDecision;
  options?: PermissionOption[];
  resolvedOptionId?: string;
}

export type StoredTurnBlock =
  | { id: string; type: "widget"; widget: TurnWidget; createdAt?: number }
  | { id: string; type: "thinking"; text: string; startedAt?: number; finishedAt?: number }
  | { id: string; type: "text"; text: string; startedAt?: number; finishedAt?: number }
  | { id: string; type: "tool"; toolCallId: string; startedAt?: number };

// Status-only reasoning items have no summary. Preserve their timing without
// inserting placeholder text into transcripts or future model context.
export function applyThinkingStatus(
  blocks: StoredTurnBlock[],
  { blockId, phase, at }: { blockId: string; phase: "started" | "completed"; at: number },
): StoredTurnBlock[] {
  const index = blocks.findIndex((b) => b.type === "thinking" && b.id === blockId);
  const block = blocks[index];
  if (block?.type === "thinking") {
    if (phase === "started" || block.finishedAt !== undefined) return blocks;
    const next = blocks.slice();
    next[index] = { ...block, finishedAt: Math.max(block.startedAt ?? at, at) };
    return next;
  }
  const last = blocks[blocks.length - 1];
  const next = blocks.slice();
  if (last?.type === "thinking" && last.finishedAt === undefined) {
    next[next.length - 1] = { ...last, finishedAt: at };
  }
  next.push({
    id: blockId, type: "thinking", text: "",
    ...(phase === "started" ? { startedAt: at } : { finishedAt: at }),
  });
  return next;
}

export function appendTurnBlockDelta(
  blocks: StoredTurnBlock[],
  kind: "thinking" | "text",
  delta: string,
  blockId?: string,
  now = Date.now(),
): { blocks: StoredTurnBlock[]; startedNewBlock: boolean } {
  if (!delta) return { blocks, startedNewBlock: false };
  const last = blocks[blocks.length - 1];
  if (last && last.type === kind && (!blockId || last.id === blockId)) {
    const next = blocks.slice(0, -1);
    next.push({
      ...last,
      text: last.text + delta,
      startedAt: last.startedAt ?? now,
      finishedAt: kind === "thinking" ? last.finishedAt : now,
    });
    return { blocks: next, startedNewBlock: kind === "thinking" && !last.text };
  }
  const id = blockId ?? `${kind}-${blocks.length + 1}`;
  const prefix =
    last && last.type === "thinking" && last.finishedAt === undefined
      ? [...blocks.slice(0, -1), { ...last, finishedAt: now }]
      : blocks;
  return {
    blocks: [
      ...prefix,
      kind === "thinking"
        ? { id, type: kind, text: delta, startedAt: now }
        : { id, type: kind, text: delta, startedAt: now, finishedAt: now },
    ],
    startedNewBlock: true,
  };
}

export function appendTurnToolBlock(
  blocks: StoredTurnBlock[],
  toolCallId: string,
  now = Date.now(),
): StoredTurnBlock[] {
  if (blocks.some((b) => b.type === "tool" && b.toolCallId === toolCallId)) {
    return blocks;
  }
  const last = blocks[blocks.length - 1];
  const prefix =
    last && last.type === "thinking" && last.finishedAt === undefined
      ? [...blocks.slice(0, -1), { ...last, finishedAt: now }]
      : blocks;
  return [...prefix, { id: `tool:${toolCallId}`, type: "tool", toolCallId, startedAt: now }];
}

export function appendTurnWidgetBlock(
  blocks: StoredTurnBlock[],
  widget: TurnWidget,
  now = Date.now(),
): StoredTurnBlock[] {
  if (blocks.some((b) => b.type === "widget" && b.widget.id === widget.id)) {
    return blocks;
  }
  const last = blocks[blocks.length - 1];
  const prefix =
    last && last.type === "thinking" && last.finishedAt === undefined
      ? [...blocks.slice(0, -1), { ...last, finishedAt: now }]
      : blocks;
  return [...prefix, { id: `widget:${widget.id}`, type: "widget", widget, createdAt: now }];
}

export function upsertTurnWidgetBlock(
  blocks: StoredTurnBlock[],
  widget: TurnWidget,
  now = Date.now(),
): StoredTurnBlock[] {
  const index = blocks.findIndex((b) => b.type === "widget" && b.widget.id === widget.id);
  if (index < 0) return appendTurnWidgetBlock(blocks, widget, now);
  return blocks.map((b, i) =>
    i === index && b.type === "widget" ? { ...b, widget, createdAt: b.createdAt ?? now } : b,
  );
}

export interface StoredTurn {
  id: string;
  sessionId: string;
  seq: number;
  trigger?: TurnTrigger;
  prompt: string;
  attachedContext?: AttachedContext[];
  adapterId: z.infer<typeof AdapterIdSchema>;
  accountId?: string;
  model: string;
  thinkingLevel?: string;
  permissionMode: z.infer<typeof PermissionModeSchema>;
  thinking: string;
  text: string;
  tools: StoredToolTrace[];
  blocks?: StoredTurnBlock[];
  permissions: StoredPermissionEvent[];
  statusNote?: string;
  usage?: UsageMetrics;
  error?: string;
  status: TurnStatus;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  liveEventSeq?: number;
  hqReplyRef?: HqReplyRef | null;
}

export interface SessionSummary {
  id: string;
  kind: SessionKind;
  projectId: string | null;
  projectName?: string;
  workDir: string;
  workDirExists: boolean;
  isScratch: boolean;
  nodeId?: string | null;
  title: string;
  /** True once the user explicitly renamed the session; blocks auto-title overwrites. */
  titleLocked?: boolean;
  adapterId: z.infer<typeof AdapterIdSchema>;
  accountId?: string;
  model: string;
  thinkingLevel?: string;
  permissionMode: z.infer<typeof PermissionModeSchema>;
  externalSessionId?: string;
  /** Adapter/account that owns `externalSessionId`, used for lazy handover on cross-provider switches. */
  externalSessionAdapterId?: z.infer<typeof AdapterIdSchema>;
  externalSessionAccountId?: string;
  compactedAt?: number;
  compactedUpToSeq?: number;
  hasCompactedSummary?: boolean;
  /** "compact" = LLM summary handover; "revert" = transcript handover after rollback; "switch" = transcript handover after provider/account switch. */
  handoverKind?: "compact" | "revert" | "switch";
  pinned: boolean;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  lastMessageAt: number;
  turnCount: number;
  activeStatus?: "queued" | "running";
  activeTurnId?: string;
  runningTaskCount?: number;
  activeScheduleCount?: number;
  sessionType?: SessionType;
  parentSessionId?: string | null;
  parentTurnId?: string | null;
  subagentRole?: string | null;
  subagentClosed?: boolean;
  subagentCount?: number;
  runningSubagentCount?: number;
  hqRole?: HqRole | null;
  hqAgentId?: string | null;
}

export interface SendNowPendingState {
  messageId: string;
  phase: "draining" | "aborting";
  waitingTools: string[];
  requestedAt: number;
}

export interface SessionDetail extends SessionSummary {
  turns: StoredTurn[];
  hasMoreTurns?: boolean;
  totalTurns?: number;
  compactedSummary?: string;
  compactedArchivePath?: string;
  pendingSendNow?: SendNowPendingState | null;
}

export interface SessionTurnsPage {
  turns: StoredTurn[];
  hasMore: boolean;
  totalTurns: number;
}

export interface CompactSessionResult {
  session: SessionDetail;
  compactModel: string;
  summaryChars: number;
  estimatedSummaryTokens: number;
  archivePath: string;
  compactedTurns: number;
}

export interface ActiveSessionRuntimeSummary {
  sessionId: string;
  turnId: string;
  workDir: string;
  permissionMode: z.infer<typeof PermissionModeSchema>;
  status: "queued" | "running";
}

export interface BrowseDirEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface BrowseDirResponse {
  currentPath: string;
  parentPath: string | null;
  homePath: string;
  entries: BrowseDirEntry[];
  truncated: boolean;
}

export const CreateProjectSchema = z.object({
  path: z.string(),
  name: z.string().trim().min(1).max(120).optional(),
  nodeId: z.string().min(1).nullable().optional(),
});

export const UpdateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  pinned: z.boolean().optional(),
  defaultAdapter: AdapterIdSchema.nullable().optional(),
  defaultModel: z.string().trim().min(1).max(200).nullable().optional(),
  defaultThinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  systemPrompt: z.string().max(32_000).nullable().optional(),
  appendToGlobalPrompt: z.boolean().optional(),
});

export const CreateSessionSchema = z.object({
  kind: SessionKindSchema.default("conversation"),
  projectId: z.string().min(1).optional(),
  workDir: z.string().min(1).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  adapterId: AdapterIdSchema.optional(),
  accountId: z.string().trim().min(1).max(64).optional(),
  model: z.string().min(1).optional(),
  thinkingLevel: z.string().trim().min(1).max(60).optional(),
  permissionMode: PermissionModeSchema.default("acceptEdits"),
  nodeId: z.string().min(1).nullable().optional(),
  externalSessionId: z.string().trim().min(1).max(200).optional(),
});

export const UpdateSessionSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  adapterId: AdapterIdSchema.optional(),
  accountId: z.string().trim().min(1).max(64).nullable().optional(),
  model: z.string().min(1).optional(),
  thinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
  workDir: z.string().min(1).optional(),
  projectId: z.string().min(1).nullable().optional(),
  nodeId: z.string().min(1).nullable().optional(),
});

export const EnqueueMessageSchema = z.object({
  prompt: z.string().min(1),
  attachedContext: z.array(AttachedContextSchema).optional(),
  adapterId: AdapterIdSchema,
  accountId: z.string().trim().min(1).max(64).nullable().optional(),
  model: z.string().min(1),
  thinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  permissionMode: PermissionModeSchema.default("acceptEdits"),
});

export const StartTurnSchema = z.object({
  clientTurnId: z.string().trim().min(1).max(128).optional(),
  prompt: z.string(),
  adapterId: AdapterIdSchema,
  accountId: z.string().trim().min(1).max(64).nullable().optional(),
  model: z.string().min(1),
  thinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  permissionMode: PermissionModeSchema.default("acceptEdits"),
  attachedContext: z.array(AttachedContextSchema).optional(),
});

export interface StartTurnResult {
  ok: true;
  turnId: string;
  seq: number;
  status: "queued" | "running";
  deduplicated?: boolean;
  clientTurnId?: string;
}

export const RevertSessionSchema = z.object({
  turnId: z.string().min(1),
});

export interface RevertSessionResult {
  session: SessionDetail;
  revertedTurns: number;
  archivePath: string;
  restoredPrompt: string;
  restoredAttachments: AttachedContext[];
}
