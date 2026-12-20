import { z } from "zod";
import {
  resolveEffortSpec,
  toEffortOptions,
  type EffortOverride,
} from "./effort.js";

export const ClaudeCodeAuthModeSchema = z.enum(["auto", "auth-token", "api-key"]);
export type ClaudeCodeAuthMode = z.infer<typeof ClaudeCodeAuthModeSchema>;

export const ClaudeCodeAuthHeaderModeSchema = z.enum(["bearer", "x-api-key"]);
export type ClaudeCodeAuthHeaderMode = z.infer<typeof ClaudeCodeAuthHeaderModeSchema>;

export const ClaudeProviderIdSchema = z.enum([
  "anthropic",
  "alibaba",
  "openrouter",
  "stali",
  "gamikey",
  "custom",
]);
export type ClaudeProviderId = z.infer<typeof ClaudeProviderIdSchema>;

export const ClaudeProfileIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);

export const ClaudeGatewayCapabilitiesSchema = z.object({
  modelsApi: z.boolean(),
  inlinePricing: z.boolean(),
  webPricing: z.boolean(),
  balanceQuota: z.boolean(),
  webSearch: z.boolean(),
  customHeaders: z.boolean(),
});
export type ClaudeGatewayCapabilities = z.infer<typeof ClaudeGatewayCapabilitiesSchema>;

export const ClaudeProviderPresetSchema = z.object({
  id: ClaudeProviderIdSchema,
  label: z.string(),
  description: z.string().optional(),
  defaultBaseUrl: z.string(),
  defaultAuthMode: ClaudeCodeAuthModeSchema,
  tokenPlaceholder: z.string().optional(),
  capabilities: ClaudeGatewayCapabilitiesSchema,
});
export type ClaudeProviderPreset = z.infer<typeof ClaudeProviderPresetSchema>;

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
  /** Flat price per call (e.g. `req/*` flat-rate lane). */
  perRequest: z.number().min(0).optional(),
  /** Minimum charge per call when enforced by gateway. */
  minChargePerCall: z.number().min(0).optional(),
  currency: z.string().trim().min(1).max(20).optional(),
  /** Canonical ("api" | "web" | "manual") or legacy ("gamikey-web" | "stali-web"). */
  source: z.string().trim().min(1).max(40).optional(),
  sourceLabel: z.string().trim().min(1).max(60).optional(),
  providerId: ClaudeProviderIdSchema.optional(),
});
export type ClaudeCodeModelPricing = z.infer<typeof ClaudeCodeModelPricingSchema>;

/** Formats one price amount. VND/ST renders as "7.700 ST", USD as "$3". */
export function formatClaudePriceAmount(val: number, currency?: string): string {
  const cur = (currency || "USD").trim().toUpperCase();
  if (cur === "VND" || cur === "ST") {
    return `${Math.round(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")} ST`;
  }
  const prefix = cur === "USD" ? "$" : `${cur} `;
  if (val === 0) return `${prefix}0`;
  if (Number.isInteger(val)) return `${prefix}${val}`;
  const str = Number(val.toFixed(6)).toString();
  const dotIdx = str.indexOf(".");
  if (dotIdx >= 0 && str.length - dotIdx - 1 === 1) return `${prefix}${val.toFixed(2)}`;
  return `${prefix}${str}`;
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

export const EffortOverrideSchema = z.enum(["enabled", "disabled"]);

export const OpenRouterProviderSortSchema = z.enum(["price", "throughput", "latency"]);
export type OpenRouterProviderSort = z.infer<typeof OpenRouterProviderSortSchema>;

export const OpenRouterProviderRoutingSchema = z.object({
  /** Ordered list of preferred OpenRouter provider slugs/tags (maps to `provider.order`). */
  order: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  /** Strict allowlist of OpenRouter provider slugs/tags (maps to `provider.only`). */
  only: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  /** Excluded OpenRouter provider slugs/tags (maps to `provider.ignore`). */
  ignore: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
  /** Whether OpenRouter may fall back outside `order`/`only` (maps to `provider.allow_fallbacks`). */
  allowFallbacks: z.boolean().optional(),
  /** Optional OpenRouter provider sort preference (`price`, `throughput`, `latency`). */
  sort: OpenRouterProviderSortSchema.optional(),
});
export type OpenRouterProviderRouting = z.infer<typeof OpenRouterProviderRoutingSchema>;

export const OpenRouterEndpointInfoSchema = z.object({
  tag: z.string(),
  name: z.string(),
  providerName: z.string(),
  quantization: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(),
  contextLength: z.number().nullable().optional(),
  maxCompletionTokens: z.number().nullable().optional(),
  uptimeLast30m: z.number().nullable().optional(),
  uptimeLast1d: z.number().nullable().optional(),
  supportsImplicitCaching: z.boolean().optional(),
  inputPerMillion: z.number().nullable().optional(),
  cacheReadPerMillion: z.number().nullable().optional(),
  cacheWritePerMillion: z.number().nullable().optional(),
  outputPerMillion: z.number().nullable().optional(),
  status: z.number().nullable().optional(),
});
export type OpenRouterEndpointInfo = z.infer<typeof OpenRouterEndpointInfoSchema>;

export interface OpenRouterEndpointsResult {
  ok: boolean;
  model: string;
  endpoints: OpenRouterEndpointInfo[];
  latencyMs: number;
  cached?: boolean;
  error?: string;
}

const SAFE_OPENROUTER_TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,79}$/;

function sanitizeOpenRouterTagList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || !SAFE_OPENROUTER_TAG_RE.test(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= 20) break;
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizeOpenRouterProviderRouting(
  raw: unknown,
): OpenRouterProviderRouting | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const order = sanitizeOpenRouterTagList(r.order);
  const only = sanitizeOpenRouterTagList(r.only);
  const ignore = sanitizeOpenRouterTagList(r.ignore);
  const allowFallbacks = typeof r.allowFallbacks === "boolean" ? r.allowFallbacks : undefined;
  const sort =
    r.sort === "price" || r.sort === "throughput" || r.sort === "latency" ? r.sort : undefined;
  if (!order && !only && !ignore && allowFallbacks === undefined && !sort) {
    return undefined;
  }
  return {
    ...(order ? { order } : {}),
    ...(only ? { only } : {}),
    ...(ignore ? { ignore } : {}),
    ...(allowFallbacks !== undefined ? { allowFallbacks } : {}),
    ...(sort ? { sort } : {}),
  };
}

/**
 * Converts stored `OpenRouterProviderRouting` into the OpenRouter API wire `provider` payload.
 * Works identically on `/api/v1/messages`, `/api/v1/responses`, and `/api/v1/chat/completions`.
 */
export function buildOpenRouterProviderPayload(
  raw: OpenRouterProviderRouting | null | undefined,
): Record<string, unknown> | undefined {
  const routing = sanitizeOpenRouterProviderRouting(raw);
  if (!routing) return undefined;
  const payload: Record<string, unknown> = {};
  if (routing.order && routing.order.length > 0) payload.order = routing.order;
  if (routing.only && routing.only.length > 0) payload.only = routing.only;
  if (routing.ignore && routing.ignore.length > 0) payload.ignore = routing.ignore;
  if (routing.allowFallbacks !== undefined) payload.allow_fallbacks = routing.allowFallbacks;
  if (routing.sort) payload.sort = routing.sort;
  return Object.keys(payload).length > 0 ? payload : undefined;
}

export function describeOpenRouterProviderRouting(
  raw: OpenRouterProviderRouting | null | undefined,
): string | null {
  const routing = sanitizeOpenRouterProviderRouting(raw);
  if (!routing) return null;
  const pinned = routing.only ?? routing.order;
  if (pinned && pinned.length > 0) {
    const head = pinned.slice(0, 2).join(" → ");
    const extra = pinned.length > 2 ? ` +${pinned.length - 2}` : "";
    const mode = routing.allowFallbacks === true ? " (fallback)" : "";
    return `${head}${extra}${mode}`;
  }
  if (routing.ignore && routing.ignore.length > 0) {
    return `ignore ${routing.ignore.length}`;
  }
  if (routing.sort) {
    return `sort:${routing.sort}`;
  }
  return null;
}

export const ClaudeCodeModelOptionSchema = z.object({
  id: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(200),
  description: z.string().max(500).optional(),
  contextWindow: z.number().int().min(1_000).max(10_000_000).optional(),
  supportsEffort: z.boolean().default(true),
  thinkingLevels: z.array(ClaudeCodeThinkingOptionSchema).optional(),
  defaultThinkingLevel: z.string().trim().min(1).max(60).optional(),
  effortOverride: EffortOverrideSchema.optional(),
  pricing: ClaudeCodeModelPricingSchema.optional(),
  providerRouting: OpenRouterProviderRoutingSchema.optional(),
});
export type ClaudeCodeModelOption = z.infer<typeof ClaudeCodeModelOptionSchema>;

/**
 * Mutation input schema preserves omitted `supportsEffort` (`undefined`) vs explicit boolean
 * and accepts `effortOverride: null` / `providerRouting: null` to clear manual overrides.
 */
export const ClaudeCodeModelOptionInputSchema = ClaudeCodeModelOptionSchema.extend({
  supportsEffort: z.boolean().optional(),
  effortOverride: EffortOverrideSchema.nullable().optional(),
  providerRouting: OpenRouterProviderRoutingSchema.nullable().optional(),
});
export type ClaudeCodeModelOptionInput = z.infer<typeof ClaudeCodeModelOptionInputSchema>;

export const ClaudeCodeQuotaStatusSchema = z.enum([
  "active",
  "paused",
  "exhausted",
  "expired",
  "unknown",
]);
export type ClaudeCodeQuotaStatus = z.infer<typeof ClaudeCodeQuotaStatusSchema>;

export const ClaudeCodeQuotaSchema = z.object({
  profileId: z.string().optional(),
  available: z.boolean(),
  unsupported: z.boolean().optional(),
  source: z.string().trim().min(1).max(60).optional(),
  label: z.string().trim().max(80).optional(),
  unit: z.string().trim().max(24).optional(),
  currencySymbol: z.string().trim().max(8).optional(),
  planName: z.string().trim().max(120).optional(),
  limitUsd: z.number().nullable().optional(),
  spentUsd: z.number().nullable().optional(),
  remainingUsd: z.number().nullable().optional(),
  /** Raw remaining for the scoped key before clamping by account credits (OpenRouter). */
  keyRemainingUsd: z.number().nullable().optional(),
  /** Reset interval for the scoped key budget (OpenRouter `limit_reset`, e.g. weekly/daily/monthly). */
  limitReset: z.string().trim().max(40).nullable().optional(),
  /** ISO timestamp of the next key budget reset when the provider reports one. */
  resetsAt: z.string().nullable().optional(),
  remainingPercent: z.number().min(0).max(100).nullable().optional(),
  /** Optional account-wide credits snapshot (e.g. OpenRouter `/credits` alongside a capped key limit). */
  accountCreditsUsd: z.number().nullable().optional(),
  accountUsageUsd: z.number().nullable().optional(),
  accountRemainingUsd: z.number().nullable().optional(),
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

export const ClaudeCodeProfileSummarySchema = z.object({
  id: ClaudeProfileIdSchema,
  label: z.string(),
  providerId: ClaudeProviderIdSchema,
  providerLabel: z.string(),
  baseUrl: z.string(),
  baseUrlSource: z.enum(["config", "env", "none"]).optional(),
  authTokenConfigured: z.boolean(),
  authTokenMasked: z.string().nullable(),
  authTokenSource: z.enum(["config", "env", "none"]).optional(),
  authMode: ClaudeCodeAuthModeSchema,
  resolvedAuthHeader: ClaudeCodeAuthHeaderModeSchema,
  configured: z.boolean(),
  isDefault: z.boolean().default(false),
  models: z.array(ClaudeCodeModelOptionSchema).default([]),
  defaultModel: z.string(),
  enabledModels: z.array(z.string().min(1)).nullable().optional(),
  quota: ClaudeCodeQuotaSchema.nullable().optional(),
  fetchedAt: z.number().optional(),
  error: z.string().optional(),
  capabilities: ClaudeGatewayCapabilitiesSchema,
});
export type ClaudeCodeProfileSummary = z.infer<typeof ClaudeCodeProfileSummarySchema>;

export const ClaudeCodeStatusSchema = z.object({
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  configDir: z.string().optional(),
  configured: z.boolean(),
  providerId: ClaudeProviderIdSchema.optional(),
  profileId: z.string().optional(),
  defaultProfileId: z.string().optional(),
  profiles: z.array(ClaudeCodeProfileSummarySchema).default([]),
  presets: z.array(ClaudeProviderPresetSchema).default([]),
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
  fetchedAt: z.number().optional(),
  error: z.string().optional(),
});
export type ClaudeCodeStatus = z.infer<typeof ClaudeCodeStatusSchema>;

export const UpdateClaudeCodeConfigBodySchema = z.object({
  profileId: ClaudeProfileIdSchema.optional(),
  providerId: ClaudeProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  authToken: z.string().trim().max(2000).optional(),
  clearAuthToken: z.boolean().optional(),
  authMode: ClaudeCodeAuthModeSchema.optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  models: z.array(ClaudeCodeModelOptionInputSchema).max(2000).optional(),
});
export type UpdateClaudeCodeConfigBody = z.infer<typeof UpdateClaudeCodeConfigBodySchema>;

export const CreateClaudeCodeProfileBodySchema = z.object({
  id: ClaudeProfileIdSchema.optional(),
  label: z.string().trim().min(1).max(80),
  providerId: ClaudeProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500),
  authToken: z.string().trim().min(1).max(2000),
  authMode: ClaudeCodeAuthModeSchema.optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  models: z.array(ClaudeCodeModelOptionInputSchema).max(2000).optional(),
  enabledModels: z.array(z.string().min(1).max(200)).max(2000).nullable().optional(),
  setAsDefault: z.boolean().optional(),
});
export type CreateClaudeCodeProfileBody = z.infer<typeof CreateClaudeCodeProfileBodySchema>;

export const UpdateClaudeCodeProfileBodySchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  providerId: ClaudeProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  authToken: z.string().trim().max(2000).optional(),
  clearAuthToken: z.boolean().optional(),
  authMode: ClaudeCodeAuthModeSchema.optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  models: z.array(ClaudeCodeModelOptionInputSchema).max(2000).optional(),
  enabledModels: z.array(z.string().min(1).max(200)).max(2000).nullable().optional(),
});
export type UpdateClaudeCodeProfileBody = z.infer<typeof UpdateClaudeCodeProfileBodySchema>;

export const SetDefaultClaudeCodeProfileBodySchema = z.object({
  profileId: ClaudeProfileIdSchema,
});
export type SetDefaultClaudeCodeProfileBody = z.infer<typeof SetDefaultClaudeCodeProfileBodySchema>;

export const TestClaudeCodeBodySchema = z.object({
  profileId: ClaudeProfileIdSchema.optional(),
  providerId: ClaudeProviderIdSchema.optional(),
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
  pricingSource?: string | null;
  pricingSourceLabel?: string | null;
  pricedModelsCount?: number;
  error?: string;
}

export interface ClaudeCodeSyncModelsResult {
  status: ClaudeCodeStatus;
  fetchedCount: number;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  pricingSource?: string | null;
  pricingSourceLabel?: string | null;
  pricedModelsCount?: number;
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
  opts?: {
    providerId?: ClaudeProviderId;
    effortOverride?: EffortOverride;
    gatewaySupportsEffort?: boolean;
    explicitLevels?: readonly string[];
    preferredDefault?: string;
  },
): ClaudeCodeModelOption {
  const trimmed = id.trim();
  const known = DEFAULT_CLAUDE_CODE_MODELS.find((m) => m.id === trimmed);
  const label = (displayName?.trim() || known?.label || formatClaudeModelLabel(trimmed)) || trimmed;
  const has1m = /\[1m\]|(?:^|[-_.])1m(?:$|\b)/i.test(trimmed);
  const spec = resolveEffortSpec({
    modelId: trimmed,
    engine: "claude-code",
    providerId: opts?.providerId,
    gatewaySupportsEffort: opts?.gatewaySupportsEffort ?? known?.supportsEffort,
    explicitLevels: opts?.explicitLevels,
    preferredDefault: opts?.preferredDefault ?? known?.defaultThinkingLevel,
    effortOverride: opts?.effortOverride,
  });
  return {
    id: trimmed,
    label,
    ...(known?.description ? { description: known.description } : {}),
    contextWindow: has1m ? 1_000_000 : (known?.contextWindow ?? 200_000),
    supportsEffort: spec.supported,
    thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
    ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
    ...(opts?.effortOverride ? { effortOverride: opts.effortOverride } : {}),
  };
}
