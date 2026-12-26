import { z } from "zod";
import { AdapterIdSchema, AttachedContextSchema, PermissionModeSchema } from "./events.js";

export interface FileNode {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
  children?: FileNode[];
}

export interface FileReadResult {
  path: string;
  content: string;
  hash: string;
  size: number;
  mtimeMs: number;
  language: string;
}

export interface GitStatusEntry {
  path: string;
  status: string;
  staged: boolean;
}

export interface GitLogEntry {
  sha: string;
  shortSha: string;
  parents: string[];
  subject: string;
  authorName: string;
  /** Unix seconds */
  authoredAt: number;
  /** Ref decorations, e.g. "HEAD -> main", "origin/main", "tag: v1.0" */
  refs: string[];
}

export interface FsChangedMessage {
  type: "fs_changed";
  events: Array<{
    kind: "add" | "change" | "unlink" | "addDir" | "unlinkDir";
    path: string;
    hash?: string;
  }>;
}

export const SaveFileBodySchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  expectedHash: z.string().optional(),
  force: z.boolean().optional(),
});

export const CreatePathBodySchema = z.object({
  path: z.string().min(1),
  type: z.enum(["file", "directory"]),
  content: z.string().optional(),
});

export const AgentPromptRequestSchema = z.object({
  type: z.literal("run_turn"),
  sessionId: z.string().min(1),
  clientTurnId: z.string().min(1).optional(),
  prompt: z.string(),
  adapterId: AdapterIdSchema,
  accountId: z.string().trim().min(1).max(64).nullable().optional(),
  model: z.string().min(1),
  thinkingLevel: z.string().min(1).nullable().optional(),
  permissionMode: PermissionModeSchema.default("acceptEdits"),
  attachedContext: z.array(AttachedContextSchema).optional(),
});

export const AgentAbortRequestSchema = z.object({
  type: z.literal("abort_turn"),
  sessionId: z.string().min(1),
});

export const AgentPermissionResponseSchema = z.object({
  type: z.literal("permission_response"),
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  optionId: z.string().min(1),
  allow: z.boolean(),
});

export const AgentElicitationResponseSchema = z.object({
  type: z.literal("elicitation_response"),
  sessionId: z.string().min(1),
  requestId: z.string().min(1),
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});

export const AgentPingMessageSchema = z.object({
  type: z.literal("ping"),
  ts: z.number().optional(),
});

export const AgentClientMessageSchema = z.discriminatedUnion("type", [
  AgentPromptRequestSchema,
  AgentAbortRequestSchema,
  AgentPermissionResponseSchema,
  AgentElicitationResponseSchema,
  AgentPingMessageSchema,
]);

export const TerminalClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string() }),
  z.object({
    type: z.literal("resize"),
    cols: z.number().int().min(10).max(500),
    rows: z.number().int().min(4).max(200),
  }),
]);

export const NodeConfigOverrideSchema = z.object({
  defaultAdapter: AdapterIdSchema.nullable().optional(),
  defaultModel: z.string().trim().min(1).max(200).nullable().optional(),
  defaultThinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  systemPrompt: z.string().max(32_000).nullable().optional(),
  /** true (default) = append after inherited layers; false = replace them. */
  appendToGlobalPrompt: z.boolean().optional(),
  /** Optional custom path to the `agy` binary on this node (default: `agy` on PATH). */
  agyAcpBinary: z.string().trim().min(1).max(512).nullable().optional(),
});
export type NodeConfigOverride = z.infer<typeof NodeConfigOverrideSchema>;

export const InlineCodeColorSchema = z.enum(["coastal", "amber", "zinc", "accent", "custom"]);
export type InlineCodeColor = z.infer<typeof InlineCodeColorSchema>;

/** Custom chip background hex (#rrggbb); foreground auto-picked for contrast. */
export const InlineCodeCustomColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const ConcurrencyProviderKeySchema = z.enum(["codex", "codex-openai", "agy-acp", "claude-code"]);
export type ConcurrencyProviderKey = z.infer<typeof ConcurrencyProviderKeySchema>;

export const ProviderConcurrencyLimitsSchema = z.object({
  codex: z.number().int().min(1).max(16).optional(),
  "codex-openai": z.number().int().min(1).max(16).optional(),
  "agy-acp": z.number().int().min(1).max(16).optional(),
  "claude-code": z.number().int().min(1).max(16).optional(),
});
export type ProviderConcurrencyLimits = z.infer<typeof ProviderConcurrencyLimitsSchema>;

export interface ResolvedProviderConcurrencyLimits {
  codex: number;
  "codex-openai": number;
  "agy-acp": number;
  "claude-code": number;
}

export const DEFAULT_PROVIDER_CONCURRENCY_LIMITS: ResolvedProviderConcurrencyLimits = {
  codex: 2,
  "codex-openai": 4,
  "agy-acp": 4,
  "claude-code": 4,
};

export const ProviderEnabledModelsSchema = z.object({
  codex: z.array(z.string().min(1)).nullable().optional(),
  "codex-openai": z.array(z.string().min(1)).nullable().optional(),
  "agy-acp": z.array(z.string().min(1)).nullable().optional(),
  "claude-code": z.array(z.string().min(1)).nullable().optional(),
});
export type ProviderEnabledModels = z.infer<typeof ProviderEnabledModelsSchema>;

export interface ResolvedProviderEnabledModels {
  codex: string[] | null;
  "codex-openai": string[] | null;
  "agy-acp": string[] | null;
  "claude-code": string[] | null;
}

export const DEFAULT_PROVIDER_ENABLED_MODELS: ResolvedProviderEnabledModels = {
  codex: null,
  "codex-openai": null,
  "agy-acp": null,
  "claude-code": null,
};

export const DEFAULT_PROVIDER_ORDER = [
  "muse",
  "codex-openai",
  "agy-acp",
  "claude-code",
  "codex",
] as const;

export type ProviderOrderId = (typeof DEFAULT_PROVIDER_ORDER)[number];

export const ProviderOrderIdSchema = z.enum(DEFAULT_PROVIDER_ORDER);

const PROVIDER_ORDER_SET: ReadonlySet<string> = new Set(DEFAULT_PROVIDER_ORDER);

/**
 * Normalizes a persisted or user-supplied provider display order:
 * - ignores unknown or non-string ids
 * - deduplicates keeping the first occurrence
 * - appends any missing known providers in `DEFAULT_PROVIDER_ORDER`
 */
export function normalizeProviderOrder(raw?: readonly string[] | null): ProviderOrderId[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    return [...DEFAULT_PROVIDER_ORDER];
  }
  const ordered: ProviderOrderId[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!PROVIDER_ORDER_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id as ProviderOrderId);
  }
  for (const fallback of DEFAULT_PROVIDER_ORDER) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      ordered.push(fallback);
    }
  }
  return ordered;
}

export const AccountIdListSchema = z.array(z.string().max(120)).max(200);

export const ProviderAccountOrderSchema = z.object({
  muse: AccountIdListSchema.nullable().optional(),
  "codex-openai": AccountIdListSchema.nullable().optional(),
  "agy-acp": AccountIdListSchema.nullable().optional(),
  "claude-code": AccountIdListSchema.nullable().optional(),
  codex: AccountIdListSchema.nullable().optional(),
});
export type ProviderAccountOrder = z.infer<typeof ProviderAccountOrderSchema>;

export type ResolvedProviderAccountOrder = Record<ProviderOrderId, string[]>;

export const DEFAULT_PROVIDER_ACCOUNT_ORDER: ResolvedProviderAccountOrder = {
  muse: [],
  "codex-openai": [],
  "agy-acp": [],
  "claude-code": [],
  codex: [],
};

export function normalizeAccountIdList(raw?: readonly unknown[] | null): string[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || id.length > 120 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 200) break;
  }
  return out;
}

export function normalizeProviderAccountOrder(raw?: unknown): ResolvedProviderAccountOrder {
  const out: ResolvedProviderAccountOrder = {
    muse: [],
    "codex-openai": [],
    "agy-acp": [],
    "claude-code": [],
    codex: [],
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  for (const key of DEFAULT_PROVIDER_ORDER) {
    const val = obj[key];
    out[key] = Array.isArray(val) ? normalizeAccountIdList(val) : [];
  }
  return out;
}

export const ProviderDefaultThinkingByProviderSchema = z.object({
  codex: z.record(z.string().min(1), z.string().trim().min(1).max(60)).optional(),
  "codex-openai": z.record(z.string().min(1), z.string().trim().min(1).max(60)).optional(),
  "agy-acp": z.record(z.string().min(1), z.string().trim().min(1).max(60)).optional(),
  "claude-code": z.record(z.string().min(1), z.string().trim().min(1).max(60)).optional(),
});
export type ProviderDefaultThinkingByProvider = z.infer<
  typeof ProviderDefaultThinkingByProviderSchema
>;

export interface ResolvedProviderDefaultThinkingByProvider {
  codex: Record<string, string>;
  "codex-openai": Record<string, string>;
  "agy-acp": Record<string, string>;
  "claude-code": Record<string, string>;
}

export const DEFAULT_PROVIDER_DEFAULT_THINKING_BY_PROVIDER: ResolvedProviderDefaultThinkingByProvider =
  {
    codex: {},
    "codex-openai": {},
    "agy-acp": {},
    "claude-code": {},
  };

export const PinnedModelEntrySchema = z.object({
  model: z.string().trim().min(1).max(200),
  accountId: z.string().trim().min(1).max(120).nullable().optional(),
});
export type PinnedModelEntry = z.infer<typeof PinnedModelEntrySchema>;

export const ProviderPinnedModelsSchema = z.object({
  codex: PinnedModelEntrySchema.nullable().optional(),
  "codex-openai": PinnedModelEntrySchema.nullable().optional(),
  "agy-acp": PinnedModelEntrySchema.nullable().optional(),
  "claude-code": PinnedModelEntrySchema.nullable().optional(),
});
export type ProviderPinnedModels = z.infer<typeof ProviderPinnedModelsSchema>;

export interface ResolvedProviderPinnedModels {
  codex: PinnedModelEntry | null;
  "codex-openai": PinnedModelEntry | null;
  "agy-acp": PinnedModelEntry | null;
  "claude-code": PinnedModelEntry | null;
}

export const DEFAULT_PROVIDER_PINNED_MODELS: ResolvedProviderPinnedModels = {
  codex: null,
  "codex-openai": null,
  "agy-acp": null,
  "claude-code": null,
};

export function normalizePinnedModelEntry(raw: unknown): PinnedModelEntry | null {
  if (typeof raw === "string") {
    const model = raw.trim();
    if (!model || model.length > 200) return null;
    return { model };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.model !== "string") return null;
  const model = obj.model.trim();
  if (!model || model.length > 200) return null;
  const rawAcc = typeof obj.accountId === "string" ? obj.accountId.trim() : "";
  const accountId = rawAcc && rawAcc.length <= 120 ? rawAcc : undefined;
  return accountId ? { model, accountId } : { model };
}

export function normalizeProviderPinnedModels(raw?: unknown): ResolvedProviderPinnedModels {
  const out: ResolvedProviderPinnedModels = { ...DEFAULT_PROVIDER_PINNED_MODELS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  const keys: ConcurrencyProviderKey[] = ["codex", "codex-openai", "agy-acp", "claude-code"];
  for (const key of keys) {
    out[key] = normalizePinnedModelEntry(obj[key]);
  }
  return out;
}

export const UpdateSettingsSchema = z.object({
  defaultAdapter: AdapterIdSchema.optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  defaultThinkingLevel: z.string().trim().min(1).max(60).nullable().optional(),
  systemPrompt: z.string().max(32_000).optional(),
  maxConcurrentAgents: z.number().int().min(1).max(16).optional(),
  providerConcurrencyLimits: ProviderConcurrencyLimitsSchema.optional(),
  openCodeServerUrl: z.string().url().optional(),
  acpCommand: z.string().min(1).optional(),
  acpArgs: z.string().optional(),
  enabledModels: z.array(z.string().min(1)).nullable().optional(),
  enabledModelsByProvider: ProviderEnabledModelsSchema.optional(),
  modelOrderByProvider: ProviderEnabledModelsSchema.optional(),
  providerOrder: z.array(z.string().min(1)).max(32).nullable().optional(),
  accountOrderByProvider: ProviderAccountOrderSchema.nullable().optional(),
  defaultThinkingByProvider: ProviderDefaultThinkingByProviderSchema.optional(),
  pinnedModelsByProvider: ProviderPinnedModelsSchema.optional(),
  /** Per-remote-node config layer: global > node > project inheritance. */
  nodeOverrides: z.record(z.string().min(1), NodeConfigOverrideSchema).optional(),
  inlineCodeColor: InlineCodeColorSchema.optional(),
  inlineCodeCustomColor: InlineCodeCustomColorSchema.optional(),
  egressProxyUrl: z.string().trim().max(512).nullable().optional(),
  egressProxyRequired: z.boolean().optional(),
});

export const ChangeWorkspaceSchema = z.object({
  path: z.string().min(1),
});
