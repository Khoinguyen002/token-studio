import { z } from "zod";

export const ClaudeCodeAuthModeSchema = z.enum(["auto", "auth-token", "api-key"]);
export type ClaudeCodeAuthMode = z.infer<typeof ClaudeCodeAuthModeSchema>;

export const ClaudeCodeAuthHeaderModeSchema = z.enum(["bearer", "x-api-key"]);
export type ClaudeCodeAuthHeaderMode = z.infer<typeof ClaudeCodeAuthHeaderModeSchema>;

export const ClaudeCodeThinkingOptionSchema = z.object({
  value: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
});
export type ClaudeCodeThinkingOption = z.infer<typeof ClaudeCodeThinkingOptionSchema>;

export const DEFAULT_CLAUDE_EFFORT_LEVELS: ClaudeCodeThinkingOption[] = [
  { value: "low", name: "Low", description: "Fast responses with minimal reasoning" },
  { value: "medium", name: "Medium", description: "Balanced speed and depth" },
  { value: "high", name: "High", description: "Deep reasoning for coding & architecture" },
  { value: "max", name: "Max", description: "Maximum effort budget" },
];

export const HAIKU_CLAUDE_EFFORT_LEVELS: ClaudeCodeThinkingOption[] = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
];

export const ClaudeCodeModelPricingSchema = z.object({
  inputPerMillion: z.number().min(0).optional(),
  outputPerMillion: z.number().min(0).optional(),
  cacheReadPerMillion: z.number().min(0).optional(),
  cacheWritePerMillion: z.number().min(0).optional(),
  /** Flat price per call (Stali `req/*` lane). */
  perRequest: z.number().min(0).optional(),
  /** Minimum charge per call (Stali "Sàn tối thiểu"). */
  minChargePerCall: z.number().min(0).optional(),
  currency: z.string().trim().min(1).max(20).optional(),
  source: z.enum(["api", "gamikey-web", "stali-web", "manual"]).optional(),
});
export type ClaudeCodeModelPricing = z.infer<typeof ClaudeCodeModelPricingSchema>;

/** Formats one price amount. VND/ST (Stali: 1 ST = 1 VND) renders as "7.700 ST", USD as "$3". */
export function formatClaudePriceAmount(val: number, currency?: string): string {
  const cur = (currency || "USD").trim().toUpperCase();
  if (cur === "VND" || cur === "ST") {
    return `${Math.round(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")} ST`;
  }
  if (val === 0) return "$0";
  if (Number.isInteger(val)) return `$${val}`;
  const str = Number(val.toFixed(6)).toString();
  const dotIdx = str.indexOf(".");
  if (dotIdx >= 0 && str.length - dotIdx - 1 === 1) return `$${val.toFixed(2)}`;
  return `$${str}`;
}

/**
 * Human-readable pricing for model pickers.
 * - `full`: tooltip / settings line ("In $3 · Out $15 /1M", "7.700 ST /1M (gộp in/out/cache) · sàn 100 ST", "1.200 ST/req").
 * - `short`: compact chip ("$3/$15", "7.700 ST/1M", "1.200 ST/req").
 */
export function describeClaudePricing(
  pricing?: ClaudeCodeModelPricing | null,
): { full: string; short: string | null } | null {
  if (!pricing) return null;
  const fmt = (v: number) => formatClaudePriceAmount(v, pricing.currency);
  const minNote =
    pricing.minChargePerCall !== undefined && pricing.minChargePerCall > 0
      ? ` · sàn ${fmt(pricing.minChargePerCall)}`
      : "";
  if (pricing.perRequest !== undefined) {
    const s = `${fmt(pricing.perRequest)}/req`;
    return { full: s, short: s };
  }
  const { inputPerMillion: i, outputPerMillion: o, cacheReadPerMillion: cr, cacheWritePerMillion: cw } = pricing;
  if (i !== undefined && i === o && i === cr && i === cw) {
    return { full: `${fmt(i)} /1M (gộp in/out/cache)${minNote}`, short: `${fmt(i)}/1M` };
  }
  const parts: string[] = [];
  if (i !== undefined) parts.push(`In ${fmt(i)}`);
  if (o !== undefined) parts.push(`Out ${fmt(o)}`);
  if (cr !== undefined) parts.push(`Cache ${fmt(cr)}`);
  if (cw !== undefined) parts.push(`Write ${fmt(cw)}`);
  if (parts.length === 0) return null;
  const short = i !== undefined && o !== undefined ? `${fmt(Number(i.toFixed(2)))}/${fmt(Number(o.toFixed(2)))}` : null;
  return { full: `${parts.join(" · ")} /1M${minNote}`, short };
}

export const ClaudeCodeModelOptionSchema = z.object({
  id: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(200),
  description: z.string().max(500).optional(),
  contextWindow: z.number().int().min(1_000).max(10_000_000).optional(),
  supportsEffort: z.boolean().default(true),
  thinkingLevels: z.array(ClaudeCodeThinkingOptionSchema).optional(),
  defaultThinkingLevel: z.string().trim().min(1).max(60).optional(),
  pricing: ClaudeCodeModelPricingSchema.optional(),
});
export type ClaudeCodeModelOption = z.infer<typeof ClaudeCodeModelOptionSchema>;

export const ClaudeCodeQuotaStatusSchema = z.enum([
  "active",
  "paused",
  "exhausted",
  "expired",
  "unknown",
]);
export type ClaudeCodeQuotaStatus = z.infer<typeof ClaudeCodeQuotaStatusSchema>;

export const ClaudeCodeQuotaSchema = z.object({
  available: z.boolean(),
  unsupported: z.boolean().optional(),
  source: z.enum(["gamikey-balance", "billing-subscription"]).optional(),
  limitUsd: z.number().nullable().optional(),
  spentUsd: z.number().nullable().optional(),
  remainingUsd: z.number().nullable().optional(),
  remainingPercent: z.number().min(0).max(100).nullable().optional(),
  status: ClaudeCodeQuotaStatusSchema.optional(),
  expiresAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
  fetchedAt: z.number(),
  error: z.string().optional(),
});
export type ClaudeCodeQuota = z.infer<typeof ClaudeCodeQuotaSchema>;

export const DEFAULT_CLAUDE_CODE_MODELS: ClaudeCodeModelOption[] = [
  {
    id: "claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    description: "Fast balanced coding & agentic execution",
    contextWindow: 200_000,
    supportsEffort: true,
    thinkingLevels: DEFAULT_CLAUDE_EFFORT_LEVELS,
    defaultThinkingLevel: "medium",
  },
  {
    id: "claude-opus-4-6",
    label: "Claude Opus 4.6",
    description: "Flagship deep reasoning & complex refactors",
    contextWindow: 200_000,
    supportsEffort: true,
    thinkingLevels: DEFAULT_CLAUDE_EFFORT_LEVELS,
    defaultThinkingLevel: "high",
  },
  {
    id: "claude-haiku-4-5-20251001",
    label: "Claude Haiku 4.5",
    description: "Ultra-fast lightweight assistant",
    contextWindow: 200_000,
    supportsEffort: true,
    thinkingLevels: HAIKU_CLAUDE_EFFORT_LEVELS,
    defaultThinkingLevel: "medium",
  },
];

export const ClaudeCodeStatusSchema = z.object({
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  configured: z.boolean(),
  baseUrl: z.string(),
  baseUrlSource: z.enum(["config", "env", "none"]),
  authTokenConfigured: z.boolean(),
  authTokenMasked: z.string().nullable(),
  authTokenSource: z.enum(["config", "env", "none"]),
  authMode: ClaudeCodeAuthModeSchema,
  resolvedAuthHeader: ClaudeCodeAuthHeaderModeSchema,
  defaultModel: z.string(),
  models: z.array(ClaudeCodeModelOptionSchema),
  quota: ClaudeCodeQuotaSchema.optional(),
  error: z.string().optional(),
});
export type ClaudeCodeStatus = z.infer<typeof ClaudeCodeStatusSchema>;

export const UpdateClaudeCodeConfigBodySchema = z.object({
  baseUrl: z.string().trim().max(500).optional(),
  authToken: z.string().trim().max(2000).optional(),
  clearAuthToken: z.boolean().optional(),
  authMode: ClaudeCodeAuthModeSchema.optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  models: z.array(ClaudeCodeModelOptionSchema).max(200).optional(),
});
export type UpdateClaudeCodeConfigBody = z.infer<typeof UpdateClaudeCodeConfigBodySchema>;

export const TestClaudeCodeBodySchema = z.object({
  baseUrl: z.string().trim().max(500).optional(),
  authToken: z.string().trim().max(2000).optional(),
  authMode: ClaudeCodeAuthModeSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
});
export type TestClaudeCodeBody = z.infer<typeof TestClaudeCodeBodySchema>;

export interface ClaudeCodeTestResult {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  resolvedAuthHeader: ClaudeCodeAuthHeaderMode;
  discoveredModelsCount?: number;
  message?: string;
  error?: string;
}

export interface ClaudeCodeFetchModelsResult {
  ok: boolean;
  models: ClaudeCodeModelOption[];
  latencyMs: number;
  httpStatus?: number;
  pricingSource?: "api" | "gamikey-web" | "stali-web" | "mixed" | null;
  pricedModelsCount?: number;
  error?: string;
}

/**
 * Normalizes a Claude / Anthropic-compatible base URL:
 * strips trailing slashes and a trailing `/v1` suffix because the Claude Code CLI
 * appends `/v1/messages` automatically (e.g. `https://ai.gamikey.com/v1/` -> `https://ai.gamikey.com`).
 */
export function normalizeClaudeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "")
    .replace(/\/+$/, "");
}

/**
 * Resolves the upstream authentication header mode based on `authMode` and hostname.
 * Official Anthropic endpoints use `x-api-key`, whereas third-party gateways (such as Gamikey / Stali)
 * expect `Authorization: Bearer <token>` via `ANTHROPIC_AUTH_TOKEN`.
 */
export function resolveClaudeAuthHeaderMode(
  baseUrl: string,
  authMode: ClaudeCodeAuthMode = "auto",
): ClaudeCodeAuthHeaderMode {
  if (authMode === "auth-token") return "bearer";
  if (authMode === "api-key") return "x-api-key";
  const normalized = baseUrl.trim();
  if (!normalized) return "bearer";
  try {
    const parsed = new URL(normalized);
    const host = parsed.hostname.toLowerCase();
    if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) {
      return "x-api-key";
    }
  } catch {
    // Fallback to bearer for malformed/partial URLs
  }
  return "bearer";
}

function formatClaudeModelLabel(id: string): string {
  const known = DEFAULT_CLAUDE_CODE_MODELS.find((m) => m.id === id);
  if (known) return known.label;
  // Turn e.g. "claude-sonnet-4-6" or "claude-opus-4-5-20251101" into a clean label
  const stripped = id.replace(/-\d{8}$/, "");
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-(.+))?$/i.exec(stripped);
  if (m) {
    const family = m[1]!.charAt(0).toUpperCase() + m[1]!.slice(1).toLowerCase();
    const ver = m[3] ? `${m[2]}.${m[3]}` : m[2];
    const extra = m[4] ? ` (${m[4]})` : "";
    return `Claude ${family} ${ver}${extra}`;
  }
  return id;
}

export function inferClaudeModelMeta(
  id: string,
  displayName?: string,
): ClaudeCodeModelOption {
  const trimmed = id.trim();
  const known = DEFAULT_CLAUDE_CODE_MODELS.find((m) => m.id === trimmed);
  const label = (displayName?.trim() || known?.label || formatClaudeModelLabel(trimmed)) || trimmed;
  const isHaiku = /haiku/i.test(trimmed);
  const isOpus = /opus/i.test(trimmed);
  const has1m = /\[1m\]|(?:^|[-_.])1m(?:$|\b)/i.test(trimmed);
  return {
    id: trimmed,
    label,
    ...(known?.description ? { description: known.description } : {}),
    contextWindow: has1m ? 1_000_000 : (known?.contextWindow ?? 200_000),
    supportsEffort: known?.supportsEffort ?? true,
    thinkingLevels: known?.thinkingLevels ?? (isHaiku ? HAIKU_CLAUDE_EFFORT_LEVELS : DEFAULT_CLAUDE_EFFORT_LEVELS),
    defaultThinkingLevel: known?.defaultThinkingLevel ?? (isOpus ? "high" : "medium"),
  };
}
