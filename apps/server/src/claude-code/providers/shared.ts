import {
  EFFORT_LEVEL_META,
  getModelContextWindow,
  inferClaudeModelMeta,
  isHardDisabledEffortModel,
  normalizeClaudeBaseUrl,
  resolveEffortSpec,
  sanitizeOpenRouterProviderRouting,
  toEffortOptions,
  type ClaudeCodeAuthHeaderMode,
  type ClaudeCodeFetchModelsResult,
  type ClaudeCodeModelOption,
  type ClaudeCodeModelOptionInput,
  type ClaudeCodeModelPricing,
  type ClaudeCodeQuota,
  type ClaudeCodeQuotaStatus,
  type ClaudeCodeThinkingOption,
  type ClaudeProviderId,
  type EffortOverride,
  type OpenRouterProviderRouting,
} from "@studio/protocol";
import type { ClaudeGatewayContext, ClaudePricingEntry } from "./types.js";

export const CLAUDE_HTTP_TIMEOUT_MS = 15_000;
export const CLAUDE_QUOTA_TIMEOUT_MS = 5_000;
export const CLAUDE_PRICING_CACHE_TTL_MS = 15 * 60_000;
export const CLAUDE_PRICING_TIMEOUT_MS = 8_000;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

const FORBIDDEN_EXTRA_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "cookie",
  "set-cookie",
]);

const SAFE_HEADER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HEADER_CONTROL_RE = /[\r\n\0]/;

const TITLE_LIGHTWEIGHT_RE = /haiku|fast|lite|flash/i;

export function domainMatchesHost(domains: readonly string[], hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return false;
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

export function sanitizeExtraHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    if (!SAFE_HEADER_NAME_RE.test(key) || FORBIDDEN_EXTRA_HEADERS.has(key)) {
      throw new Error(`Invalid or forbidden gateway header "${rawKey}".`);
    }
    const val = String(rawVal ?? "").trim();
    if (HEADER_CONTROL_RE.test(val) || HEADER_CONTROL_RE.test(rawKey)) {
      throw new Error(`Header "${rawKey}" contains forbidden control characters.`);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Validates and normalizes a Claude gateway Base URL.
 * Loopback and LAN hosts remain allowed for local/self-hosted proxies, while
 * userinfo, query strings, fragments, and cloud metadata IPs are rejected.
 */
export function validateClaudeGatewayUrl(rawBaseUrl: string): {
  baseUrl: string;
  origin: string;
  hostname: string;
} {
  const normalized = normalizeClaudeBaseUrl(rawBaseUrl);
  if (!normalized) {
    return { baseUrl: "", origin: "", hostname: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Base URL không hợp lệ: "${rawBaseUrl}". Ví dụ đúng: https://api.anthropic.com`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL chỉ hỗ trợ http:// hoặc https:// (nhận được ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Base URL không được chứa username hoặc password.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Base URL không được chứa query string (?) hoặc fragment (#).");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new Error(`Base URL host "${hostname}" bị chặn vì lý do bảo mật.`);
  }
  const cleanUrl = normalizeClaudeBaseUrl(`${parsed.origin}${parsed.pathname}`);
  return {
    baseUrl: cleanUrl,
    origin: parsed.origin,
    hostname,
  };
}

export function tryGetUrlOrigin(rawBaseUrl: string): string | null {
  try {
    const validated = validateClaudeGatewayUrl(rawBaseUrl);
    return validated.origin || null;
  } catch {
    return null;
  }
}

export function buildAuthHeaders(
  authToken: string,
  authHeaderMode: ClaudeCodeAuthHeaderMode,
  extraHeaders?: Record<string, string>,
  opts?: { includeAnthropicVersion?: boolean },
): Record<string, string> {
  const safeExtra = sanitizeExtraHeaders(extraHeaders);
  const headers: Record<string, string> = {
    ...safeExtra,
    accept: "application/json",
    ...(opts?.includeAnthropicVersion !== false ? { "anthropic-version": "2023-06-01" } : {}),
  };
  if (authHeaderMode === "x-api-key") {
    headers["x-api-key"] = authToken;
  } else {
    headers.authorization = `Bearer ${authToken}`;
  }
  return headers;
}

export async function fetchNoRedirect(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  return fetchImpl(url, {
    ...init,
    redirect: "error",
  });
}

export function extractApiErrorMessage(rawText: string, status: number): string {
  const trimmed = rawText.trim();
  if (!trimmed) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(trimmed) as {
      error?: { message?: unknown; type?: unknown } | unknown;
      message?: unknown;
    };
    if (
      parsed?.error &&
      typeof parsed.error === "object" &&
      typeof (parsed.error as { message?: unknown }).message === "string"
    ) {
      return `HTTP ${status}: ${(parsed.error as { message: string }).message}`;
    }
    if (typeof parsed?.message === "string" && parsed.message.trim()) {
      return `HTTP ${status}: ${parsed.message.trim()}`;
    }
  } catch {
    // Plain text error body
  }
  return `HTTP ${status}: ${trimmed.slice(0, 240)}`;
}

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "-")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .trim();
}

export function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
}

export function parseVietnameseDecimal(raw: string): number | undefined {
  const cleaned = stripHtmlTags(raw).replace(/\s+/g, "").replace(/^\$/, "");
  if (!cleaned || cleaned === "—" || cleaned === "-" || cleaned === "--" || /^n\/?a$/i.test(cleaned)) {
    return undefined;
  }
  let normalized = cleaned;
  if (/^\d{1,3}(?:\.\d{3})+,\d+$/.test(cleaned)) {
    normalized = cleaned.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(?:,\d{3})+\.\d+$/.test(cleaned)) {
    normalized = cleaned.replace(/,/g, "");
  } else if (cleaned.includes(",") && !cleaned.includes(".")) {
    normalized = cleaned.replace(",", ".");
  }
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? roundPrice(n) : undefined;
}

export function parseContextLabel(raw: string): number | undefined {
  const trimmed = stripHtmlTags(raw);
  if (!trimmed || trimmed === "—" || trimmed === "-" || trimmed === "--") return undefined;
  const m = /^([0-9]+(?:[.,][0-9]+)?)\s*(m|k)?$/i.exec(trimmed);
  if (!m) return undefined;
  const base = parseVietnameseDecimal(m[1]!);
  if (base === undefined || base <= 0) return undefined;
  const unit = m[2]?.toLowerCase();
  const tokens =
    unit === "m"
      ? Math.round(base * 1_000_000)
      : unit === "k"
        ? Math.round(base * 1_000)
        : Math.round(base);
  return Number.isFinite(tokens) && tokens >= 1_000 && tokens <= 10_000_000 ? tokens : undefined;
}

export function roundPrice(val: number): number {
  return Math.round(val * 1_000_000) / 1_000_000;
}

function parseRawFiniteNonNegative(val: unknown): number | undefined {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? val : undefined;
  }
  if (typeof val === "string" && val.trim()) {
    const n = Number(val.trim());
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

export function finiteNonNegative(val: unknown): number | undefined {
  const n = parseRawFiniteNonNegative(val);
  return n !== undefined ? roundPrice(n) : undefined;
}

export function finitePerTokenToMillion(val: unknown): number | undefined {
  // Parse before rounding so sub-microdollar rates (e.g. "0.0000003" = $0.30/1M) keep precision.
  const perTok = parseRawFiniteNonNegative(val);
  if (perTok === undefined) return undefined;
  return roundPrice(perTok * 1_000_000);
}

export function sanitizeClaudePricing(raw: unknown): ClaudeCodeModelPricing | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const inputPerMillion = finiteNonNegative(r.inputPerMillion);
  const outputPerMillion = finiteNonNegative(r.outputPerMillion);
  const cacheReadPerMillion = finiteNonNegative(r.cacheReadPerMillion);
  const cacheWritePerMillion = finiteNonNegative(r.cacheWritePerMillion);
  const perRequest = finiteNonNegative(r.perRequest);
  const minChargePerCall = finiteNonNegative(r.minChargePerCall);
  if (
    inputPerMillion === undefined &&
    outputPerMillion === undefined &&
    cacheReadPerMillion === undefined &&
    cacheWritePerMillion === undefined &&
    perRequest === undefined
  ) {
    return undefined;
  }
  const currency =
    typeof r.currency === "string" && r.currency.trim() ? r.currency.trim().slice(0, 20) : "USD";
  const source =
    typeof r.source === "string" && r.source.trim()
      ? r.source.trim().slice(0, 40)
      : undefined;
  const sourceLabel =
    typeof r.sourceLabel === "string" && r.sourceLabel.trim()
      ? r.sourceLabel.trim().slice(0, 60)
      : undefined;
  const providerId =
    r.providerId === "anthropic" ||
    r.providerId === "alibaba" ||
    r.providerId === "openrouter" ||
    r.providerId === "stali" ||
    r.providerId === "gamikey" ||
    r.providerId === "custom"
      ? r.providerId
      : undefined;
  return {
    ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
    ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
    ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
    ...(cacheWritePerMillion !== undefined ? { cacheWritePerMillion } : {}),
    ...(perRequest !== undefined ? { perRequest } : {}),
    ...(minChargePerCall !== undefined ? { minChargePerCall } : {}),
    currency,
    ...(source ? { source } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
    ...(providerId ? { providerId } : {}),
  };
}

export function extractInlineApiPricing(
  raw: unknown,
  opts?: { sourceLabel?: string; providerId?: ClaudeProviderId },
): ClaudeCodeModelPricing | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as Record<string, unknown>;
  const hasDirectPerMillion =
    p.inputPerMillion !== undefined ||
    p.input_per_million !== undefined ||
    p.outputPerMillion !== undefined ||
    p.output_per_million !== undefined ||
    p.cacheReadPerMillion !== undefined ||
    p.cache_read_per_million !== undefined ||
    p.cacheWritePerMillion !== undefined ||
    p.cache_write_per_million !== undefined;

  if (hasDirectPerMillion) {
    return sanitizeClaudePricing({
      inputPerMillion: finiteNonNegative(p.inputPerMillion ?? p.input_per_million),
      outputPerMillion: finiteNonNegative(p.outputPerMillion ?? p.output_per_million),
      cacheReadPerMillion: finiteNonNegative(p.cacheReadPerMillion ?? p.cache_read_per_million),
      cacheWritePerMillion: finiteNonNegative(p.cacheWritePerMillion ?? p.cache_write_per_million),
      currency: typeof p.currency === "string" ? p.currency : "USD",
      source: "api",
      ...(opts?.sourceLabel ? { sourceLabel: opts.sourceLabel } : {}),
      ...(opts?.providerId ? { providerId: opts.providerId } : {}),
    });
  }

  return sanitizeClaudePricing({
    inputPerMillion: finitePerTokenToMillion(p.prompt),
    outputPerMillion: finitePerTokenToMillion(p.completion),
    cacheReadPerMillion: finitePerTokenToMillion(p.input_cache_read),
    cacheWritePerMillion: finitePerTokenToMillion(p.input_cache_write),
    currency: typeof p.currency === "string" ? p.currency : "USD",
    source: "api",
    ...(opts?.sourceLabel ? { sourceLabel: opts.sourceLabel } : {}),
    ...(opts?.providerId ? { providerId: opts.providerId } : {}),
  });
}

export function extractPositiveContextWindow(rec: Record<string, unknown>): number | undefined {
  const topProvider =
    rec.top_provider && typeof rec.top_provider === "object"
      ? (rec.top_provider as Record<string, unknown>)
      : null;
  const candidates = [
    rec.context_length,
    topProvider?.context_length,
    rec.max_context_tokens,
    rec.context_window,
  ];
  for (const raw of candidates) {
    if (typeof raw === "number" && Number.isFinite(raw)) {
      const n = Math.round(raw);
      if (n >= 1_000 && n <= 10_000_000) return n;
    }
  }
  return undefined;
}

export function parseReasoningEfforts(raw: unknown): ClaudeCodeThinkingOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: ClaudeCodeThinkingOption[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const key = value.toLowerCase();
    const meta = (EFFORT_LEVEL_META as Record<string, { name: string } | undefined>)[key];
    const name = meta?.name ?? value.charAt(0).toUpperCase() + value.slice(1);
    out.push({ value, name });
  }
  return out.length > 0 ? out : raw.length === 0 ? [] : undefined;
}

export function truncateDescription(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > 500 ? `${trimmed.slice(0, 497)}...` : trimmed;
}

export interface ParsedApiModels {
  models: ClaudeCodeModelOption[];
  explicitContextIds: Set<string>;
}

export function parseModelsPayloadDetailed(
  payload: unknown,
  opts?: {
    sourceLabel?: string;
    providerId?: ClaudeProviderId;
    filterItem?: (rec: Record<string, unknown>) => boolean;
  },
): ParsedApiModels {
  if (!payload || typeof payload !== "object") {
    return { models: [], explicitContextIds: new Set() };
  }
  const obj = payload as { data?: unknown; models?: unknown };
  const rawList = Array.isArray(obj.data)
    ? obj.data
    : Array.isArray(obj.models)
      ? obj.models
      : [];
  const seen = new Set<string>();
  const models: ClaudeCodeModelOption[] = [];
  const explicitContextIds = new Set<string>();

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (opts?.filterItem && !opts.filterItem(rec)) continue;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const displayName =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : undefined;
    const base = inferClaudeModelMeta(id, displayName, { providerId: opts?.providerId });
    const description = truncateDescription(rec.description) ?? base.description;
    const explicitCtx = extractPositiveContextWindow(rec);
    if (explicitCtx !== undefined) {
      explicitContextIds.add(id);
    }
    const efforts = parseReasoningEfforts(rec.reasoning_efforts);
    const defaultSpec = resolveEffortSpec({
      modelId: id,
      engine: "claude-code",
      providerId: opts?.providerId,
      explicitLevels: efforts?.map((e) => e.value),
      preferredDefault: base.defaultThinkingLevel,
    });

    const effortMeta = {
      supportsEffort: defaultSpec.supported,
      thinkingLevels: defaultSpec.supported ? toEffortOptions(defaultSpec.levels) : [],
      ...(defaultSpec.supported ? { defaultThinkingLevel: defaultSpec.defaultLevel } : {}),
    };

    const pricing = extractInlineApiPricing(rec.pricing, {
      sourceLabel: opts?.sourceLabel,
      providerId: opts?.providerId,
    });

    models.push({
      ...base,
      ...(description ? { description } : {}),
      ...(explicitCtx !== undefined ? { contextWindow: explicitCtx } : {}),
      supportsEffort: effortMeta.supportsEffort,
      ...(effortMeta.thinkingLevels ? { thinkingLevels: effortMeta.thinkingLevels } : {}),
      ...(effortMeta.supportsEffort && effortMeta.defaultThinkingLevel
        ? { defaultThinkingLevel: effortMeta.defaultThinkingLevel }
        : {}),
      ...(pricing ? { pricing } : {}),
    });
  }
  return { models, explicitContextIds };
}

export function normalizeClaudeModelList(
  rawModels: ClaudeCodeModelOptionInput[],
  opts?: {
    providerId?: ClaudeProviderId;
    existingByLowerId?: Map<string, ClaudeCodeModelOption>;
    originChanged?: boolean;
  },
): ClaudeCodeModelOption[] {
  const seen = new Set<string>();
  const normalized: ClaudeCodeModelOption[] = [];
  for (const item of rawModels) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const existing = opts?.existingByLowerId?.get(id.toLowerCase());
    const inferred = inferClaudeModelMeta(id, item.label, { providerId: opts?.providerId });
    const resetOverride = item.effortOverride === null;

    let effortOverride: EffortOverride | undefined;
    if (resetOverride) {
      effortOverride = undefined;
    } else if (item.effortOverride === "enabled" || item.effortOverride === "disabled") {
      effortOverride = item.effortOverride;
    } else if (
      !opts?.originChanged &&
      existing?.effortOverride &&
      (item.supportsEffort === undefined || item.supportsEffort === existing.supportsEffort)
    ) {
      effortOverride = existing.effortOverride;
    }

    const legacyPreservedDisable =
      !resetOverride &&
      effortOverride === undefined &&
      !opts?.originChanged &&
      existing?.supportsEffort === false &&
      item.supportsEffort === undefined &&
      opts?.providerId !== "alibaba";

    const gatewaySupportsEffort = resetOverride
      ? undefined
      : legacyPreservedDisable
        ? false
        : item.supportsEffort;

    const explicitLevels =
      !resetOverride &&
      item.thinkingLevels &&
      item.thinkingLevels.length > 0 &&
      effortOverride !== "disabled"
        ? item.thinkingLevels.map((l) => l.value)
        : undefined;

    const spec = resolveEffortSpec({
      modelId: id,
      engine: "claude-code",
      providerId: opts?.providerId,
      gatewaySupportsEffort,
      explicitLevels,
      preferredDefault: resetOverride ? undefined : item.defaultThinkingLevel,
      effortOverride,
    });

    const hardDisabled = isHardDisabledEffortModel(id, opts?.providerId);
    const effectiveOverride = hardDisabled ? undefined : effortOverride;
    const pricing = sanitizeClaudePricing(item.pricing);
    const description = truncateDescription(item.description);
    let providerRouting: OpenRouterProviderRouting | undefined;
    if (!opts?.providerId || opts.providerId === "openrouter") {
      if (item.providerRouting === null) {
        providerRouting = undefined;
      } else if (item.providerRouting !== undefined) {
        providerRouting = sanitizeOpenRouterProviderRouting(item.providerRouting);
      } else if (!opts?.originChanged && existing?.providerRouting) {
        providerRouting = sanitizeOpenRouterProviderRouting(existing.providerRouting);
      }
    }

    normalized.push({
      id,
      label: item.label?.trim() || inferred.label,
      ...(description ? { description } : {}),
      contextWindow: item.contextWindow ?? getModelContextWindow(id),
      supportsEffort: spec.supported,
      thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
      ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
      ...(effectiveOverride ? { effortOverride: effectiveOverride } : {}),
      ...(pricing ? { pricing } : {}),
      ...(providerRouting ? { providerRouting } : {}),
    });
  }
  return normalized;
}

export function summarizeFetchPricing(models: ClaudeCodeModelOption[]): {
  pricingSource: string | null;
  pricingSourceLabel: string | null;
  pricedModelsCount: number;
} {
  let hasApi = false;
  let hasWeb = false;
  let hasManual = false;
  const legacyWebSources = new Set<string>();
  const labels = new Set<string>();
  let pricedModelsCount = 0;

  for (const model of models) {
    const pricing = model.pricing;
    if (!pricing) continue;
    pricedModelsCount += 1;
    if (pricing.sourceLabel) labels.add(pricing.sourceLabel);
    const src = pricing.source;
    if (src === "api") hasApi = true;
    else if (src === "web") hasWeb = true;
    else if (src === "gamikey-web" || src === "stali-web") {
      hasWeb = true;
      legacyWebSources.add(src);
    } else if (src === "manual") hasManual = true;
  }

  const kinds = Number(hasApi) + Number(hasWeb) + Number(hasManual);
  let pricingSource: string | null = null;
  if (kinds > 1 || legacyWebSources.size > 1) {
    pricingSource = "mixed";
  } else if (hasApi) {
    pricingSource = "api";
  } else if (hasWeb) {
    pricingSource = legacyWebSources.size === 1 ? [...legacyWebSources][0]! : "web";
  } else if (hasManual) {
    pricingSource = "manual";
  }

  const pricingSourceLabel = labels.size === 1 ? [...labels][0]! : null;
  return { pricingSource, pricingSourceLabel, pricedModelsCount };
}

export async function fetchStandardModels(
  ctx: ClaudeGatewayContext,
  opts?: {
    sourceLabel?: string;
    providerId?: ClaudeProviderId;
    loadPricing?: () => Promise<Map<string, ClaudePricingEntry>>;
  },
): Promise<ClaudeCodeFetchModelsResult> {
  const startedAt = Date.now();
  const endpoint = `${ctx.baseUrl}/v1/models`;
  const headers = buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders);

  try {
    const res = await fetchNoRedirect(ctx.fetchImpl, endpoint, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CLAUDE_HTTP_TIMEOUT_MS),
    });
    const latencyMs = Date.now() - startedAt;
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        models: [],
        latencyMs,
        httpStatus: res.status,
        error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Auth Token hoặc Auth Header mode.`,
      };
    }
    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      return {
        ok: false,
        models: [],
        latencyMs,
        httpStatus: res.status,
        error: extractApiErrorMessage(errBody, res.status),
      };
    }

    const payload = (await res.json()) as unknown;
    const parsed = parseModelsPayloadDetailed(payload, {
      sourceLabel: opts?.sourceLabel,
      providerId: opts?.providerId,
    });
    const models = parsed.models;
    if (models.length === 0) {
      return {
        ok: false,
        models: [],
        latencyMs,
        httpStatus: res.status,
        error: "Endpoint /v1/models trả về danh sách rỗng — hãy thêm model thủ công bên dưới.",
      };
    }

    if (opts?.loadPricing) {
      const pricingMap = await opts.loadPricing();
      if (pricingMap.size > 0) {
        for (const model of models) {
          const match = pricingMap.get(model.id.toLowerCase());
          if (!match) continue;
          if (!model.pricing) {
            model.pricing = { ...match.pricing };
          }
          if (!parsed.explicitContextIds.has(model.id) && match.contextWindow) {
            model.contextWindow = match.contextWindow;
          }
        }
      }
    }

    const summary = summarizeFetchPricing(models);
    return {
      ok: true,
      models,
      latencyMs: Date.now() - startedAt,
      httpStatus: res.status,
      ...summary,
    };
  } catch (err) {
    return {
      ok: false,
      models: [],
      latencyMs: Date.now() - startedAt,
      error: `Lỗi kết nối ${ctx.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function parseQuotaStatus(raw: unknown): ClaudeCodeQuotaStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "active" || s === "paused" || s === "exhausted" || s === "expired") {
    return s;
  }
  return s ? "unknown" : undefined;
}

export function finiteNumberOrNull(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return roundPrice(val);
  }
  return null;
}

export function computeRemainingPercent(
  limitUsd: number | null,
  remainingUsd: number | null,
): number | null {
  if (limitUsd === null || remainingUsd === null || limitUsd <= 0) return null;
  const pct = (remainingUsd / limitUsd) * 100;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

export function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return 60_000;
  const num = Number(headerVal.trim());
  if (Number.isFinite(num) && num > 0) {
    return Math.max(1_000, Math.min(120_000, Math.round(num * 1_000)));
  }
  const ts = Date.parse(headerVal);
  if (Number.isFinite(ts)) {
    return Math.max(1_000, Math.min(120_000, ts - Date.now()));
  }
  return 60_000;
}

function formatUtcYmd(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export async function probeOpenAiBillingQuota(
  ctx: ClaudeGatewayContext,
  label = "Subscription",
): Promise<ClaudeCodeQuota> {
  const headers = buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders);
  const subRes = await fetchNoRedirect(
    ctx.fetchImpl,
    `${ctx.baseUrl}/v1/dashboard/billing/subscription`,
    {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS),
    },
  );

  if (subRes.status === 429) {
    ctx.onRateLimit?.(parseRetryAfterMs(subRes.headers.get("retry-after")));
    const errBody = await subRes.text().catch(() => "");
    return {
      available: false,
      fetchedAt: Date.now(),
      error: extractApiErrorMessage(errBody, 429),
    };
  }

  if (subRes.status === 401 || subRes.status === 403) {
    const errBody = await subRes.text().catch(() => "");
    return {
      available: false,
      fetchedAt: Date.now(),
      error: extractApiErrorMessage(errBody, subRes.status),
    };
  }

  if (subRes.status === 404 || subRes.status === 405 || subRes.status === 501) {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  }

  if (!subRes.ok) {
    const errBody = await subRes.text().catch(() => "");
    return {
      available: false,
      fetchedAt: Date.now(),
      error: extractApiErrorMessage(errBody, subRes.status),
    };
  }

  const subJson = (await subRes.json().catch(() => null)) as Record<string, unknown> | null;
  if (!subJson || typeof subJson !== "object") {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  }

  const limitUsd =
    finiteNumberOrNull(subJson.hard_limit_usd) ??
    finiteNumberOrNull(subJson.soft_limit_usd) ??
    finiteNumberOrNull(subJson.system_hard_limit_usd);
  const expiresAt =
    typeof subJson.access_until === "number" &&
    Number.isFinite(subJson.access_until) &&
    subJson.access_until > 0
      ? new Date(subJson.access_until * 1_000).toISOString()
      : null;
  const gk =
    subJson.gamikey && typeof subJson.gamikey === "object"
      ? (subJson.gamikey as Record<string, unknown>)
      : null;
  let spentUsd = gk ? finiteNumberOrNull(gk.spent_usd) : null;
  let remainingUsd = gk ? finiteNumberOrNull(gk.remaining_usd) : null;
  const status = gk ? parseQuotaStatus(gk.status) : undefined;
  const updatedAt = gk && typeof gk.updated_at === "string" ? gk.updated_at : null;

  if (spentUsd === null && limitUsd !== null) {
    try {
      const nowMs = Date.now();
      const startDate = formatUtcYmd(nowMs - 89 * 86_400_000);
      const endDate = formatUtcYmd(nowMs + 86_400_000);
      const usageRes = await fetchNoRedirect(
        ctx.fetchImpl,
        `${ctx.baseUrl}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS),
        },
      );
      if (usageRes.ok) {
        const usageJson = (await usageRes.json().catch(() => null)) as Record<string, unknown> | null;
        if (
          usageJson &&
          typeof usageJson.total_usage === "number" &&
          Number.isFinite(usageJson.total_usage) &&
          usageJson.total_usage >= 0
        ) {
          spentUsd = roundPrice(usageJson.total_usage / 100);
        }
      }
    } catch {
      // Optional fallback
    }
  }

  if (remainingUsd === null && limitUsd !== null && spentUsd !== null) {
    remainingUsd = Math.max(0, roundPrice(limitUsd - spentUsd));
  }
  if (spentUsd === null && limitUsd !== null && remainingUsd !== null) {
    spentUsd = Math.max(0, roundPrice(limitUsd - remainingUsd));
  }

  if (limitUsd === null && remainingUsd === null && spentUsd === null) {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  }

  const remainingPercent = computeRemainingPercent(limitUsd, remainingUsd);
  return {
    available: true,
    source: "billing-subscription",
    label,
    unit: "USD",
    currencySymbol: "$",
    limitUsd,
    spentUsd,
    remainingUsd,
    remainingPercent,
    status: status ?? (limitUsd !== null && remainingUsd === 0 ? "exhausted" : "active"),
    expiresAt,
    updatedAt,
    fetchedAt: Date.now(),
  };
}

function titleVersionKey(id: string): number[] {
  return (id.match(/\d+/g) ?? []).map(Number);
}

function compareVersionKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? -1) - (b[i] ?? -1);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function pickDefaultClaudeTitleModel(
  models: ClaudeCodeModelOption[],
  sessionModel: string,
  fallback = "claude-sonnet-4-6",
): string {
  const current = sessionModel.trim();
  const isLightweightClaude = (id: string) =>
    /^(?:anthropic\/)?claude-/i.test(id) && TITLE_LIGHTWEIGHT_RE.test(id);
  if (current && isLightweightClaude(current)) return current;
  const newest = models
    .map((m) => m.id.trim())
    .filter(isLightweightClaude)
    .sort((a, b) => compareVersionKeys(titleVersionKey(b), titleVersionKey(a)))[0];
  return newest || current || fallback;
}
