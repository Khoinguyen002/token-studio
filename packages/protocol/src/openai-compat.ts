import { z } from "zod";
import {
  ClaudeCodeModelPricingSchema,
  ClaudeCodeQuotaSchema,
  ClaudeCodeQuotaStatusSchema,
  ClaudeCodeThinkingOptionSchema,
  EffortOverrideSchema,
  OpenRouterProviderRoutingSchema,
  describeClaudePricing,
  formatClaudePriceAmount,
  type ClaudeCodeModelPricing,
  type ClaudeCodeQuota,
  type ClaudeCodeThinkingOption,
  type OpenRouterProviderRouting,
} from "./claude-code.js";
import {
  resolveEffortSpec,
  toEffortOptions,
  type EffortOverride,
} from "./effort.js";
import {
  getModelContextWindow,
  TOKEN_PLAN_ENDPOINTS,
  TOKEN_PLAN_MODELS,
  type TokenPlanModel,
} from "./models.js";

export const OpenAiCompatProviderIdSchema = z.enum([
  "alibaba",
  "openrouter",
  "openai",
  "stali",
  "gamikey",
  "custom",
]);
export type OpenAiCompatProviderId = z.infer<typeof OpenAiCompatProviderIdSchema>;

export const OpenAiCompatProfileIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);

export const OpenAiCompatCapabilitiesSchema = z.object({
  modelsApi: z.boolean(),
  inlinePricing: z.boolean(),
  balanceQuota: z.boolean(),
  nightDiscount: z.boolean(),
  webSearch: z.boolean(),
  customHeaders: z.boolean(),
});
export type OpenAiCompatCapabilities = z.infer<typeof OpenAiCompatCapabilitiesSchema>;

export const OpenAiCompatPresetSchema = z.object({
  id: OpenAiCompatProviderIdSchema,
  label: z.string(),
  description: z.string().optional(),
  defaultBaseUrl: z.string(),
  tokenPlaceholder: z.string().optional(),
  capabilities: OpenAiCompatCapabilitiesSchema,
});
export type OpenAiCompatPreset = z.infer<typeof OpenAiCompatPresetSchema>;

export const OpenAiCompatThinkingOptionSchema = ClaudeCodeThinkingOptionSchema;
export type OpenAiCompatThinkingOption = ClaudeCodeThinkingOption;

export const OpenAiCompatModelPricingSchema = ClaudeCodeModelPricingSchema.extend({
  providerId: z.string().trim().min(1).max(40).optional(),
});
export type OpenAiCompatModelPricing = z.infer<typeof OpenAiCompatModelPricingSchema>;

export const formatOpenAiCompatPriceAmount = formatClaudePriceAmount;
export function describeOpenAiCompatPricing(
  pricing?: OpenAiCompatModelPricing | null,
): { full: string; short: string | null } | null {
  return describeClaudePricing(pricing as ClaudeCodeModelPricing | null | undefined);
}

export const OpenAiCompatModelOptionSchema = z.object({
  id: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(200),
  vendor: z.string().trim().max(80).optional(),
  tier: z.enum(["auto", "flagship", "fast"]).optional(),
  description: z.string().max(500).optional(),
  contextWindow: z.number().int().min(1_000).max(10_000_000).optional(),
  supportsVision: z.boolean().default(true),
  supportsReasoningEffort: z.boolean().default(true),
  thinkingLevels: z.array(OpenAiCompatThinkingOptionSchema).optional(),
  defaultThinkingLevel: z.string().trim().min(1).max(60).optional(),
  effortOverride: EffortOverrideSchema.optional(),
  nightDiscountPercent: z.number().min(0).max(100).optional(),
  pricing: OpenAiCompatModelPricingSchema.optional(),
  providerRouting: OpenRouterProviderRoutingSchema.optional(),
  source: z.enum(["live", "fallback"]).optional(),
});
export type OpenAiCompatModelOption = z.infer<typeof OpenAiCompatModelOptionSchema>;

/**
 * Mutation input schema preserves omitted `supportsReasoningEffort` (`undefined`) vs explicit boolean
 * and accepts `effortOverride: null` / `providerRouting: null` to clear manual overrides.
 */
export const OpenAiCompatModelOptionInputSchema = OpenAiCompatModelOptionSchema.extend({
  supportsVision: z.boolean().optional(),
  supportsReasoningEffort: z.boolean().optional(),
  effortOverride: EffortOverrideSchema.nullable().optional(),
  providerRouting: OpenRouterProviderRoutingSchema.nullable().optional(),
});
export type OpenAiCompatModelOptionInput = z.infer<typeof OpenAiCompatModelOptionInputSchema>;

export const OpenAiCompatQuotaStatusSchema = ClaudeCodeQuotaStatusSchema;
export type OpenAiCompatQuotaStatus = z.infer<typeof OpenAiCompatQuotaStatusSchema>;

export const OpenAiCompatQuotaSchema = ClaudeCodeQuotaSchema.extend({
  usageDaily: z.number().nullable().optional(),
  usageWeekly: z.number().nullable().optional(),
  usageMonthly: z.number().nullable().optional(),
  isFreeTier: z.boolean().optional(),
});
export type OpenAiCompatQuota = ClaudeCodeQuota & {
  usageDaily?: number | null;
  usageWeekly?: number | null;
  usageMonthly?: number | null;
  isFreeTier?: boolean;
};

export const OpenAiCompatProfileSummarySchema = z.object({
  id: OpenAiCompatProfileIdSchema,
  label: z.string(),
  providerId: OpenAiCompatProviderIdSchema,
  providerLabel: z.string(),
  baseUrl: z.string(),
  baseUrlSource: z.enum(["config", "env", "none"]).optional(),
  apiKeyConfigured: z.boolean(),
  apiKeyMasked: z.string().nullable(),
  apiKeySource: z.enum(["config", "env", "none"]),
  configured: z.boolean(),
  isDefault: z.boolean().default(false),
  models: z.array(OpenAiCompatModelOptionSchema).default([]),
  defaultModel: z.string(),
  enabledModels: z.array(z.string().min(1)).nullable().optional(),
  quota: OpenAiCompatQuotaSchema.nullable().optional(),
  fetchedAt: z.number().optional(),
  error: z.string().optional(),
  capabilities: OpenAiCompatCapabilitiesSchema,
  codexHome: z.string().optional(),
});
export type OpenAiCompatProfileSummary = z.infer<typeof OpenAiCompatProfileSummarySchema>;

export const OpenAiCompatStatusSchema = z.object({
  installed: z.boolean(),
  binaryPath: z.string().optional(),
  version: z.string().optional(),
  codexHome: z.string().optional(),
  configured: z.boolean(),
  providerId: OpenAiCompatProviderIdSchema.optional(),
  profileId: z.string().optional(),
  defaultProfileId: z.string().optional(),
  label: z.string().optional(),
  profiles: z.array(OpenAiCompatProfileSummarySchema).default([]),
  presets: z.array(OpenAiCompatPresetSchema).default([]),
  baseUrl: z.string(),
  baseUrlSource: z.enum(["config", "env", "none"]).optional(),
  apiKeyConfigured: z.boolean(),
  apiKeyMasked: z.string().nullable(),
  apiKeySource: z.enum(["config", "env", "none"]),
  defaultModel: z.string(),
  models: z.array(OpenAiCompatModelOptionSchema),
  quota: OpenAiCompatQuotaSchema.optional(),
  quotasByProfile: z.record(z.string(), OpenAiCompatQuotaSchema).optional(),
  capabilities: OpenAiCompatCapabilitiesSchema.optional(),
  nightDiscountActive: z.boolean().optional(),
  fetchedAt: z.number().optional(),
  error: z.string().optional(),
});
export type OpenAiCompatStatus = z.infer<typeof OpenAiCompatStatusSchema>;

export const CreateOpenAiCompatProfileBodySchema = z.object({
  id: OpenAiCompatProfileIdSchema.optional(),
  label: z.string().trim().min(1).max(80),
  providerId: OpenAiCompatProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500),
  apiKey: z.string().trim().min(1).max(2000),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  models: z.array(OpenAiCompatModelOptionInputSchema).max(2000).optional(),
  enabledModels: z.array(z.string().min(1).max(200)).max(2000).nullable().optional(),
  makeDefault: z.boolean().optional(),
  setAsDefault: z.boolean().optional(),
});
export type CreateOpenAiCompatProfileBody = z.infer<typeof CreateOpenAiCompatProfileBodySchema>;

export const UpdateOpenAiCompatProfileBodySchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
  providerId: OpenAiCompatProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(2000).optional(),
  clearApiKey: z.boolean().optional(),
  defaultModel: z.string().trim().min(1).max(200).optional(),
  models: z.array(OpenAiCompatModelOptionInputSchema).max(2000).optional(),
  enabledModels: z.array(z.string().min(1).max(200)).max(2000).nullable().optional(),
  makeDefault: z.boolean().optional(),
});
export type UpdateOpenAiCompatProfileBody = z.infer<typeof UpdateOpenAiCompatProfileBodySchema>;

export const SetDefaultOpenAiCompatProfileBodySchema = z.object({
  profileId: OpenAiCompatProfileIdSchema,
});
export type SetDefaultOpenAiCompatProfileBody = z.infer<
  typeof SetDefaultOpenAiCompatProfileBodySchema
>;

export const OpenAiCompatTestBodySchema = z.object({
  profileId: OpenAiCompatProfileIdSchema.optional(),
  providerId: OpenAiCompatProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(2000).optional(),
});
export type OpenAiCompatTestBody = z.infer<typeof OpenAiCompatTestBodySchema>;

export interface OpenAiCompatTestResult {
  ok: boolean;
  latencyMs: number;
  httpStatus?: number;
  modelCount?: number;
  discoveredModelsCount?: number;
  message?: string;
  error?: string;
}

export const OpenAiCompatFetchModelsBodySchema = z.object({
  profileId: OpenAiCompatProfileIdSchema.optional(),
  providerId: OpenAiCompatProviderIdSchema.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  apiKey: z.string().trim().max(2000).optional(),
});
export type OpenAiCompatFetchModelsBody = z.infer<typeof OpenAiCompatFetchModelsBodySchema>;

export interface OpenAiCompatFetchModelsResult {
  ok: boolean;
  models: OpenAiCompatModelOption[];
  latencyMs: number;
  httpStatus?: number;
  pricingSource?: string | null;
  pricingSourceLabel?: string | null;
  pricedModelsCount?: number;
  error?: string;
}

export interface OpenAiCompatSyncModelsResult {
  ok: boolean;
  status: OpenAiCompatStatus;
  profileId: string;
  fetchedCount: number;
  totalCount: number;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  pricingSource?: string | null;
  pricingSourceLabel?: string | null;
  pricedModelsCount?: number;
  latencyMs: number;
  httpStatus?: number;
  error?: string;
}

/**
 * Normalizes an OpenAI-compatible Responses API base URL.
 * Trims whitespace and trailing slashes, and strips accidental endpoint suffixes
 * (`/responses`, `/chat/completions`, `/models`), while STRICTLY preserving `/v1`,
 * `/api/v1`, or `/compatible-mode/v1` path segments required by Codex CLI.
 */
export function normalizeOpenAiCompatBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed
    .replace(/\/+$/, "")
    .replace(/(?:\/responses|\/chat\/completions|\/models)$/i, "")
    .replace(/\/+$/, "");
}

export function getDefaultAlibabaCompatModels(): OpenAiCompatModelOption[] {
  return TOKEN_PLAN_MODELS.map((m) => {
    const spec = resolveEffortSpec({
      modelId: m.id,
      engine: "codex",
      providerId: "alibaba",
    });
    return {
      id: m.id,
      label: m.label,
      vendor: m.vendor,
      tier: m.tier,
      description: m.notes,
      contextWindow: m.contextWindow ?? getModelContextWindow(m.id),
      supportsVision: m.capabilities.includes("vision"),
      supportsReasoningEffort: spec.supported,
      thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
      ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
      ...(m.nightDiscountPercent !== undefined
        ? { nightDiscountPercent: m.nightDiscountPercent }
        : {}),
      source: m.source ?? "fallback",
    };
  });
}

export function inferOpenAiCompatModelMeta(
  id: string,
  displayName?: string,
  opts?: {
    providerId?: OpenAiCompatProviderId;
    vendor?: string;
    tier?: TokenPlanModel["tier"];
    description?: string;
    contextWindow?: number;
    supportsVision?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingLevels?: OpenAiCompatThinkingOption[];
    defaultThinkingLevel?: string;
    effortOverride?: EffortOverride;
    nightDiscountPercent?: number;
    pricing?: OpenAiCompatModelPricing;
    providerRouting?: OpenRouterProviderRouting;
    source?: "live" | "fallback";
  },
): OpenAiCompatModelOption {
  const trimmed = id.trim();
  const known = TOKEN_PLAN_MODELS.find((m) => m.id === trimmed);
  const explicitLevels =
    opts?.thinkingLevels && opts.thinkingLevels.length > 0
      ? opts.thinkingLevels.map((l) => l.value)
      : undefined;
  const spec = resolveEffortSpec({
    modelId: trimmed,
    engine: "codex",
    providerId: opts?.providerId,
    gatewaySupportsEffort: opts?.supportsReasoningEffort,
    explicitLevels,
    preferredDefault: opts?.defaultThinkingLevel,
    effortOverride: opts?.effortOverride,
  });
  return {
    id: trimmed,
    label: displayName?.trim() || known?.label || trimmed,
    ...(opts?.vendor ?? known?.vendor ? { vendor: opts?.vendor ?? known?.vendor } : {}),
    ...(opts?.tier ?? known?.tier ? { tier: opts?.tier ?? known?.tier } : {}),
    ...(opts?.description ?? known?.notes
      ? { description: opts?.description ?? known?.notes }
      : {}),
    contextWindow: opts?.contextWindow ?? known?.contextWindow ?? getModelContextWindow(trimmed),
    supportsVision: opts?.supportsVision ?? (known ? known.capabilities.includes("vision") : true),
    supportsReasoningEffort: spec.supported,
    thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
    ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
    ...(opts?.effortOverride ? { effortOverride: opts.effortOverride } : {}),
    ...(opts?.nightDiscountPercent !== undefined
      ? { nightDiscountPercent: opts.nightDiscountPercent }
      : known?.nightDiscountPercent !== undefined
        ? { nightDiscountPercent: known.nightDiscountPercent }
        : {}),
    ...(opts?.pricing ? { pricing: opts.pricing } : {}),
    ...(opts?.providerRouting ? { providerRouting: opts.providerRouting } : {}),
    ...(opts?.source ? { source: opts.source } : {}),
  };
}

export const DEFAULT_OPENAI_COMPAT_BASE_URL = TOKEN_PLAN_ENDPOINTS.openaiBaseUrl;
