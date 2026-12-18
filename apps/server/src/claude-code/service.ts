import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findBinary, getBinaryVersion } from "@studio/adapters";
import {
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_CLAUDE_EFFORT_LEVELS,
  getModelContextWindow,
  inferClaudeModelMeta,
  normalizeClaudeBaseUrl,
  resolveClaudeAuthHeaderMode,
  type AttachedContext,
  type ClaudeCodeAuthHeaderMode,
  type ClaudeCodeAuthMode,
  type ClaudeCodeFetchModelsResult,
  type ClaudeCodeModelOption,
  type ClaudeCodeModelPricing,
  type ClaudeCodeQuota,
  type ClaudeCodeQuotaStatus,
  type ClaudeCodeStatus,
  type ClaudeCodeTestResult,
  type ClaudeCodeThinkingOption,
  type UpdateClaudeCodeConfigBody,
} from "@studio/protocol";
import {
  buildCodexTitlePrompt,
  SessionTitleError,
  sanitizeSessionTitle,
  TITLE_SYSTEM_INSTRUCTION,
  validateGeneratedTitle,
} from "../agent/title.js";
import {
  loadStoredConfig,
  saveStoredConfig,
  STUDIO_CLAUDE_HOME_DIR,
  type StudioRuntimeConfig,
} from "../config.js";
import type { LoggerBus } from "../logging/bus.js";
import { maskSecretValue } from "../logging/redact.js";

const BINARY_CACHE_TTL_MS = 30_000;
const QUOTA_CACHE_TTL_MS = 60_000;
const PRICING_CACHE_TTL_MS = 15 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;
const QUOTA_TIMEOUT_MS = 5_000;
const PRICING_TIMEOUT_MS = 8_000;
const TEST_MESSAGE_TIMEOUT_MS = 20_000;
const TITLE_TIMEOUT_MS = 15_000;
// Haiku-class models can spend a small budget on hidden reasoning and emit no text at all,
// so 64 was too tight (empty label). 512 matches the codex title path.
const TITLE_MAX_TOKENS = 512;
const TITLE_LIGHTWEIGHT_RE = /haiku|fast|lite|flash/i;
const GAMIKEY_PRICING_URL = "https://gamikey.com/ai-api/bang-gia";
const STALI_PRICING_URL = "https://api.stali.vn/vi/pricing";

const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

type TitleMessageResult = { rawText: string; stopReason: string | null; blockTypes: string[] };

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

// Keep the session model if it is already a lightweight Claude model; otherwise use the
// newest lightweight Claude model from config (not the first match in list order, which
// used to be claude-haiku-4-5-20251001).
export function pickTitleModel(input: {
  models: Array<{ id: string }>;
  sessionModel: string;
  fallback: string;
}): string {
  const sessionModel = input.sessionModel.trim();
  const isLightweightClaude = (id: string) => /^claude-/i.test(id) && TITLE_LIGHTWEIGHT_RE.test(id);
  if (sessionModel && isLightweightClaude(sessionModel)) return sessionModel;
  const newest = input.models
    .map((m) => m.id.trim())
    .filter(isLightweightClaude)
    .sort((a, b) => compareVersionKeys(titleVersionKey(b), titleVersionKey(a)))[0];
  return newest || sessionModel || input.fallback;
}

function emptyTitleError(res: TitleMessageResult, model: string): SessionTitleError {
  return new SessionTitleError(
    `Title model returned an empty label (model=${model}, stop_reason=${res.stopReason ?? "none"}, blocks=${res.blockTypes.join(",") || "none"}).`,
  );
}

export interface ClaudeCodeServiceOptions {
  config: StudioRuntimeConfig;
  claudeHomeDir?: string;
  loggerBus?: LoggerBus;
  binaryPathOverride?: string;
  pricingPageUrlOverride?: string;
  fetchImpl?: typeof fetch;
}

const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

function roundPrice(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

function finiteNonNegative(val: unknown): number | undefined {
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? roundPrice(val) : undefined;
  }
  if (typeof val === "string") {
    return parseVietnameseDecimal(val);
  }
  return undefined;
}

function finitePerTokenToMillion(val: unknown): number | undefined {
  const n =
    typeof val === "number"
      ? val
      : typeof val === "string"
        ? Number(val.trim())
        : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  return roundPrice(n * 1_000_000);
}

export function sanitizeClaudePricing(
  raw?: Partial<ClaudeCodeModelPricing> | null,
): ClaudeCodeModelPricing | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const inputPerMillion = finiteNonNegative(raw.inputPerMillion);
  const outputPerMillion = finiteNonNegative(raw.outputPerMillion);
  const cacheReadPerMillion = finiteNonNegative(raw.cacheReadPerMillion);
  const cacheWritePerMillion = finiteNonNegative(raw.cacheWritePerMillion);
  const perRequest = finiteNonNegative(raw.perRequest);
  const minChargePerCall = finiteNonNegative(raw.minChargePerCall);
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
    typeof raw.currency === "string" && raw.currency.trim() ? raw.currency.trim() : "USD";
  const source =
    raw.source === "api" ||
    raw.source === "gamikey-web" ||
    raw.source === "stali-web" ||
    raw.source === "manual"
      ? raw.source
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
  };
}

export function parseVietnameseDecimal(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/\s+/g, "").replace(/^\$/, "");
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
  const trimmed = raw.trim();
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
  if (!Number.isFinite(tokens) || tokens < 1_000 || tokens > 10_000_000) return undefined;
  return tokens;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&mdash;/gi, "—")
    .replace(/&ndash;/gi, "-")
    .replace(/&amp;/gi, "&")
    .trim();
}

function extractGamikeyCell(chunk: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`data-l=(["'])${escaped}\\1[^>]*>([^<]*)<`, "i");
  const m = re.exec(chunk);
  return m?.[2] ? decodeHtmlEntities(m[2]) : "";
}

export function parseGamikeyPricingHtml(
  html: string,
): Map<string, { pricing: ClaudeCodeModelPricing; contextWindow?: number }> {
  const out = new Map<string, { pricing: ClaudeCodeModelPricing; contextWindow?: number }>();
  if (!html) return out;
  const parts = html.split(/<div\b[^>]*class=(["'])[^"']*\brt-row\b[^"']*\1[^>]*>/i);
  // split with capturing group emits the quote char in odd indices
  for (let i = 2; i < parts.length; i += 2) {
    const rawChunk = parts[i] ?? "";
    const endIdx = rawChunk.search(/<\/button>|(?:<\/div>\s*){2,}|<footer|<script/i);
    const chunk = endIdx >= 0 ? rawChunk.slice(0, endIdx) : rawChunk;
    const idMatch =
      /<span\b[^>]*class=(["'])mono\1[^>]*>([^<]+)<\/span>/i.exec(chunk) ??
      /<span\b[^>]*class=(["'])[^"']*\bmono\b[^"']*\1[^>]*>([^<]+)<\/span>/i.exec(chunk);
    const id = idMatch?.[2]?.trim();
    if (!id) continue;

    const contextWindow = parseContextLabel(extractGamikeyCell(chunk, "Ngữ cảnh"));
    const pricing = sanitizeClaudePricing({
      inputPerMillion: parseVietnameseDecimal(extractGamikeyCell(chunk, "Vào")),
      outputPerMillion: parseVietnameseDecimal(extractGamikeyCell(chunk, "Ra")),
      cacheReadPerMillion: parseVietnameseDecimal(extractGamikeyCell(chunk, "Đọc cache")),
      cacheWritePerMillion: parseVietnameseDecimal(extractGamikeyCell(chunk, "Ghi cache")),
      currency: "USD",
      source: "gamikey-web",
    });
    if (!pricing) continue;
    out.set(id, {
      pricing,
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  return out;
}

type ClaudePricingEntry = { pricing: ClaudeCodeModelPricing; contextWindow?: number };

function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "));
}

/** Stali amounts use Vietnamese thousands separators: "37.700 ST/1M tok", "1.200 ST/req", "400 ST". */
export function parseStaliAmount(raw: string): number | undefined {
  const m = /\d[\d.,]*/.exec(raw);
  if (!m) return undefined;
  const n = Number(m[0].replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) && n >= 0 ? roundPrice(n) : undefined;
}

/**
 * Parses the server-rendered table on https://api.stali.vn/vi/pricing.
 * Columns: Model ID | Tên hiển thị | Họ model | Đơn vị | Đơn giá (ST) | Sàn tối thiểu | Context | API.
 * Stali charges ONE flat price per 1M tokens (input/output/cache combined), so it is mirrored into
 * all four per-million fields. `req/*` rows are priced per call. 1 ST = 1 VND.
 */
export function parseStaliPricingHtml(html: string): Map<string, ClaudePricingEntry> {
  const out = new Map<string, ClaudePricingEntry>();
  if (!html) return out;
  const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  const cellRe = /<td\b[^>]*>([\s\S]*?)<\/td>/gi;
  for (const row of html.matchAll(rowRe)) {
    const cells = [...(row[1] ?? "").matchAll(cellRe)].map((c) => stripHtmlTags(c[1] ?? ""));
    if (cells.length < 7) continue;
    const [id, , , unit = "", priceRaw = "", minRaw = "", ctxRaw = ""] = cells;
    if (!id || !/^[a-z0-9][\w./:-]*$/i.test(id)) continue;
    const price = parseStaliAmount(priceRaw);
    if (price === undefined) continue;
    const isPerRequest = /lượt|\/\s*req/i.test(`${unit} ${priceRaw}`);
    const minCharge = parseStaliAmount(minRaw);
    const pricing = sanitizeClaudePricing(
      isPerRequest
        ? { perRequest: price, currency: "VND", source: "stali-web" }
        : {
            inputPerMillion: price,
            outputPerMillion: price,
            cacheReadPerMillion: price,
            cacheWritePerMillion: price,
            ...(minCharge !== undefined ? { minChargePerCall: minCharge } : {}),
            currency: "VND",
            source: "stali-web",
          },
    );
    if (!pricing) continue;
    const contextWindow = parseContextLabel(ctxRaw);
    out.set(id, { pricing, ...(contextWindow ? { contextWindow } : {}) });
  }
  return out;
}

export interface ClaudeProviderAdapter {
  id: "gamikey" | "stali";
  label: string;
  /** Root domains; subdomains match too. */
  domains: string[];
  pricingUrl: string;
  parsePricingHtml: (html: string) => Map<string, ClaudePricingEntry>;
  /** "none" = no balance API (Stali only signals HTTP 402 when credit runs out). */
  balance: "gamikey" | "none";
}

export const CLAUDE_PROVIDER_ADAPTERS: readonly ClaudeProviderAdapter[] = [
  {
    id: "gamikey",
    label: "Gamikey",
    domains: ["gamikey.com"],
    pricingUrl: GAMIKEY_PRICING_URL,
    parsePricingHtml: parseGamikeyPricingHtml,
    balance: "gamikey",
  },
  {
    id: "stali",
    label: "Stali",
    domains: ["stali.vn"],
    pricingUrl: STALI_PRICING_URL,
    parsePricingHtml: parseStaliPricingHtml,
    balance: "none",
  },
];

export function resolveClaudeProviderAdapter(baseUrl: string): ClaudeProviderAdapter | undefined {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return CLAUDE_PROVIDER_ADAPTERS.find((a) =>
    a.domains.some((d) => host === d || host.endsWith(`.${d}`)),
  );
}

function expectedWebPricingSource(
  adapter?: ClaudeProviderAdapter,
): "gamikey-web" | "stali-web" | null {
  if (!adapter) return null;
  return adapter.id === "stali" ? "stali-web" : "gamikey-web";
}

function isForeignWebPricing(
  pricing: ClaudeCodeModelPricing | undefined,
  expectedWebSource: "gamikey-web" | "stali-web" | null,
): boolean {
  if (!pricing?.source) return false;
  if (pricing.source !== "gamikey-web" && pricing.source !== "stali-web") return false;
  return pricing.source !== expectedWebSource;
}

function stripForeignWebPricing(
  models: ClaudeCodeModelOption[],
  expectedWebSource: "gamikey-web" | "stali-web" | null,
): { models: ClaudeCodeModelOption[]; strippedCount: number } {
  let strippedCount = 0;
  const next = models.map((m) => {
    if (isForeignWebPricing(m.pricing, expectedWebSource)) {
      strippedCount += 1;
      const copy: ClaudeCodeModelOption = { ...m };
      delete copy.pricing;
      return copy;
    }
    return {
      ...m,
      ...(m.pricing ? { pricing: { ...m.pricing } } : {}),
    };
  });
  return { models: next, strippedCount };
}

function assertValidHttpBaseUrl(raw: string): string {
  const normalized = normalizeClaudeBaseUrl(raw);
  if (!normalized) return "";
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Base URL không hợp lệ: "${raw}". Ví dụ đúng: https://ai.gamikey.com`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL chỉ hỗ trợ http:// hoặc https:// (nhận được ${parsed.protocol}).`);
  }
  return normalized;
}

function normalizeModelList(rawModels: ClaudeCodeModelOption[]): ClaudeCodeModelOption[] {
  const seen = new Set<string>();
  const normalized: ClaudeCodeModelOption[] = [];
  for (const item of rawModels) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const inferred = inferClaudeModelMeta(id, item.label);
    const supportsEffort = item.supportsEffort !== false;
    const thinkingLevels = supportsEffort
      ? item.thinkingLevels && item.thinkingLevels.length > 0
        ? item.thinkingLevels
        : (inferred.thinkingLevels ?? DEFAULT_CLAUDE_EFFORT_LEVELS)
      : [];
    const defaultThinkingLevel =
      supportsEffort && thinkingLevels.length > 0
        ? item.defaultThinkingLevel &&
          thinkingLevels.some((l) => l.value === item.defaultThinkingLevel)
          ? item.defaultThinkingLevel
          : (thinkingLevels.find((l) => l.value === inferred.defaultThinkingLevel)?.value ??
            thinkingLevels[0]?.value)
        : undefined;
    const pricing = sanitizeClaudePricing(item.pricing);

    normalized.push({
      id,
      label: item.label?.trim() || inferred.label,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      contextWindow: item.contextWindow ?? getModelContextWindow(id),
      supportsEffort,
      thinkingLevels,
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
      ...(pricing ? { pricing } : {}),
    });
  }
  return normalized;
}

function buildAuthHeaders(
  authToken: string,
  authHeaderMode: ClaudeCodeAuthHeaderMode,
): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "anthropic-version": "2023-06-01",
  };
  if (authHeaderMode === "x-api-key") {
    headers["x-api-key"] = authToken;
  } else {
    headers.authorization = `Bearer ${authToken}`;
  }
  return headers;
}

function extractApiErrorMessage(rawText: string, status: number): string {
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

function extractPositiveContextWindow(rec: Record<string, unknown>): number | undefined {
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

function parseReasoningEfforts(raw: unknown): ClaudeCodeThinkingOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: ClaudeCodeThinkingOption[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const key = value.toLowerCase();
    const name =
      EFFORT_LABELS[key] ?? value.charAt(0).toUpperCase() + value.slice(1);
    out.push({ value, name });
  }
  return out.length > 0 ? out : undefined;
}

function extractInlineApiPricing(raw: unknown): ClaudeCodeModelPricing | undefined {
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
    });
  }

  return sanitizeClaudePricing({
    inputPerMillion: finitePerTokenToMillion(p.prompt),
    outputPerMillion: finitePerTokenToMillion(p.completion),
    cacheReadPerMillion: finitePerTokenToMillion(p.input_cache_read),
    cacheWritePerMillion: finitePerTokenToMillion(p.input_cache_write),
    currency: typeof p.currency === "string" ? p.currency : "USD",
    source: "api",
  });
}

interface ParsedApiModels {
  models: ClaudeCodeModelOption[];
  explicitContextIds: Set<string>;
}

function parseModelsPayloadDetailed(payload: unknown): ParsedApiModels {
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
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const displayName =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : undefined;
    const base = inferClaudeModelMeta(id, displayName);
    const explicitCtx = extractPositiveContextWindow(rec);
    if (explicitCtx !== undefined) {
      explicitContextIds.add(id);
    }
    const efforts = parseReasoningEfforts(rec.reasoning_efforts);
    const thinkingLevels = efforts ?? base.thinkingLevels;
    const defaultThinkingLevel =
      efforts && efforts.length > 0
        ? base.defaultThinkingLevel && efforts.some((l) => l.value === base.defaultThinkingLevel)
          ? base.defaultThinkingLevel
          : (efforts.find((l) => l.value === "medium")?.value ??
            efforts.find((l) => l.value === "high")?.value ??
            efforts[0]!.value)
        : base.defaultThinkingLevel;
    const pricing = extractInlineApiPricing(rec.pricing);

    models.push({
      ...base,
      ...(explicitCtx !== undefined ? { contextWindow: explicitCtx } : {}),
      ...(efforts ? { supportsEffort: true, thinkingLevels, defaultThinkingLevel } : {}),
      ...(pricing ? { pricing } : {}),
    });
  }
  return { models, explicitContextIds };
}

export function parseModelsPayload(payload: unknown): ClaudeCodeModelOption[] {
  return parseModelsPayloadDetailed(payload).models;
}

function parseQuotaStatus(raw: unknown): ClaudeCodeQuotaStatus | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (s === "active" || s === "paused" || s === "exhausted" || s === "expired") {
    return s;
  }
  return s ? "unknown" : undefined;
}

function finiteNumberOrNull(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return roundPrice(val);
  }
  return null;
}

function computeRemainingPercent(limitUsd: number | null, remainingUsd: number | null): number | null {
  if (limitUsd === null || remainingUsd === null || limitUsd <= 0) return null;
  const pct = (remainingUsd / limitUsd) * 100;
  return Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
}

function parseRetryAfterMs(headerVal: string | null): number {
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

export class ClaudeCodeService {
  private readonly config: StudioRuntimeConfig;
  private readonly claudeHomeDir: string;
  private readonly loggerBus?: LoggerBus;
  private readonly binaryPathOverride?: string;
  private readonly pricingPageUrlOverride?: string;
  private readonly fetchImpl: typeof fetch;
  private cachedBinary?: {
    installed: boolean;
    binaryPath?: string;
    version?: string;
    checkedAt: number;
  };
  private cachedProviderPricing?: {
    fetchedAt: number;
    url: string;
    byLowerId: Map<string, { pricing: ClaudeCodeModelPricing; contextWindow?: number }>;
  };
  private cachedQuota?: {
    fingerprint: string;
    quota: ClaudeCodeQuota;
  };
  private quotaRateLimitedUntil = 0;
  private inFlightQuota?: {
    fingerprint: string;
    promise: Promise<ClaudeCodeQuota>;
  };

  constructor(options: ClaudeCodeServiceOptions) {
    this.config = options.config;
    this.claudeHomeDir = options.claudeHomeDir?.trim() || STUDIO_CLAUDE_HOME_DIR;
    this.loggerBus = options.loggerBus;
    this.binaryPathOverride = options.binaryPathOverride?.trim() || undefined;
    this.pricingPageUrlOverride = options.pricingPageUrlOverride?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Host-matched provider; a pricing-page override (tests) falls back to the Gamikey parser. */
  private pricingAdapterFor(baseUrl: string): ClaudeProviderAdapter | undefined {
    const adapter = resolveClaudeProviderAdapter(baseUrl);
    if (adapter) return adapter;
    return this.pricingPageUrlOverride ? CLAUDE_PROVIDER_ADAPTERS[0] : undefined;
  }

  private isAnthropicOfficialHost(baseUrl: string): boolean {
    try {
      const host = new URL(baseUrl).hostname.toLowerCase();
      return host === "api.anthropic.com" || host.endsWith(".anthropic.com");
    } catch {
      return false;
    }
  }

  private computeFingerprint(
    baseUrl: string,
    authToken: string,
    authHeaderMode: ClaudeCodeAuthHeaderMode,
  ): string {
    const hash = crypto.createHash("sha256").update(authToken).digest("hex");
    return `${baseUrl}|${hash}|${authHeaderMode}`;
  }

  private getCurrentFingerprint(): string | null {
    const creds = this.getTurnCredentials();
    if (!creds) return null;
    return this.computeFingerprint(creds.baseUrl, creds.authToken, creds.authHeaderMode);
  }

  private async loadProviderPricingMap(
    adapter: ClaudeProviderAdapter,
    force = false,
  ): Promise<Map<string, ClaudePricingEntry>> {
    const url = this.pricingPageUrlOverride || adapter.pricingUrl;
    if (
      !force &&
      this.cachedProviderPricing &&
      this.cachedProviderPricing.url === url &&
      Date.now() - this.cachedProviderPricing.fetchedAt < PRICING_CACHE_TTL_MS
    ) {
      return this.cachedProviderPricing.byLowerId;
    }
    try {
      const res = await this.fetchImpl(url, {
        method: "GET",
        headers: { accept: "text/html,application/xhtml+xml" },
        signal: AbortSignal.timeout(PRICING_TIMEOUT_MS),
      });
      if (!res.ok) {
        return this.cachedProviderPricing?.url === url ? this.cachedProviderPricing.byLowerId : new Map();
      }
      const html = await res.text();
      const parsed = adapter.parsePricingHtml(html);
      const byLowerId = new Map<string, { pricing: ClaudeCodeModelPricing; contextWindow?: number }>();
      for (const [id, entry] of parsed) {
        byLowerId.set(id.toLowerCase(), entry);
      }
      if (byLowerId.size > 0) {
        this.cachedProviderPricing = {
          fetchedAt: Date.now(),
          url,
          byLowerId,
        };
      }
      return byLowerId;
    } catch {
      return this.cachedProviderPricing?.url === url ? this.cachedProviderPricing.byLowerId : new Map();
    }
  }

  isConfigured(): boolean {
    return Boolean(this.config.claudeCode.baseUrl.trim() && this.config.claudeCode.authToken.trim());
  }

  getDefaultModel(): string {
    return (
      this.config.claudeCode.defaultModel.trim() ||
      this.config.claudeCode.models[0]?.id ||
      "claude-sonnet-4-6"
    );
  }

  getModels(): ClaudeCodeModelOption[] {
    return this.config.claudeCode.models.length > 0
      ? this.config.claudeCode.models
      : DEFAULT_CLAUDE_CODE_MODELS;
  }

  getTurnCredentials(): {
    baseUrl: string;
    authToken: string;
    authHeaderMode: ClaudeCodeAuthHeaderMode;
    configDir: string;
  } | null {
    const baseUrl = normalizeClaudeBaseUrl(this.config.claudeCode.baseUrl);
    const authToken = this.config.claudeCode.authToken.trim();
    if (!baseUrl || !authToken) return null;
    return {
      baseUrl,
      authToken,
      authHeaderMode: resolveClaudeAuthHeaderMode(baseUrl, this.config.claudeCode.authMode),
      configDir: this.claudeHomeDir,
    };
  }

  private async checkBinary(force = false): Promise<{
    installed: boolean;
    binaryPath?: string;
    version?: string;
  }> {
    if (
      !force &&
      this.cachedBinary &&
      Date.now() - this.cachedBinary.checkedAt < BINARY_CACHE_TTL_MS
    ) {
      return {
        installed: this.cachedBinary.installed,
        binaryPath: this.cachedBinary.binaryPath,
        version: this.cachedBinary.version,
      };
    }

    const binaryPath = this.binaryPathOverride
      ? findBinary(this.binaryPathOverride)
      : findBinary("claude");
    if (!binaryPath) {
      this.cachedBinary = { installed: false, checkedAt: Date.now() };
      return { installed: false };
    }

    const version = await getBinaryVersion(binaryPath);
    this.cachedBinary = {
      installed: true,
      binaryPath,
      version,
      checkedAt: Date.now(),
    };
    return {
      installed: true,
      binaryPath,
      version,
    };
  }

  async getStatus(opts?: { force?: boolean }): Promise<ClaudeCodeStatus> {
    const force = Boolean(opts?.force);
    const bin = await this.checkBinary(force);
    const cc = this.config.claudeCode;
    const statusPricingAdapter = this.pricingAdapterFor(cc.baseUrl);
    const expectedWebSource = expectedWebPricingSource(statusPricingAdapter);
    const { models, strippedCount } = stripForeignWebPricing(
      this.getModels(),
      expectedWebSource,
    );
    let mutatedAny = strippedCount > 0;

    if (
      this.isConfigured() &&
      statusPricingAdapter &&
      (force || models.some((m) => !m.pricing))
    ) {
      const pricingMap = await this.loadProviderPricingMap(statusPricingAdapter, force);
      if (pricingMap.size > 0) {
        for (const m of models) {
          const match = pricingMap.get(m.id.toLowerCase());
          if (!match) continue;
          const shouldSetPricing =
            !m.pricing ||
            (force &&
              m.pricing.source === expectedWebSource &&
              JSON.stringify(m.pricing) !== JSON.stringify(match.pricing));
          if (shouldSetPricing) {
            m.pricing = { ...match.pricing };
            mutatedAny = true;
          }
          if (
            match.contextWindow &&
            (!m.contextWindow || m.contextWindow === 200_000) &&
            m.contextWindow !== match.contextWindow
          ) {
            m.contextWindow = match.contextWindow;
            mutatedAny = true;
          }
        }
      }
    }
    if (mutatedAny && this.config.claudeCode.models.length > 0) {
      this.config.claudeCode.models = models.map((m) => ({
        ...m,
        ...(m.pricing ? { pricing: { ...m.pricing } } : {}),
      }));
    }

    const defaultModel = models.some((m) => m.id === cc.defaultModel)
      ? cc.defaultModel
      : (models[0]?.id ?? "claude-sonnet-4-6");
    const resolvedAuthHeader = resolveClaudeAuthHeaderMode(cc.baseUrl, cc.authMode);
    const currentFp = this.getCurrentFingerprint();
    const quota =
      currentFp && this.cachedQuota && this.cachedQuota.fingerprint === currentFp
        ? this.cachedQuota.quota
        : undefined;

    return {
      installed: bin.installed,
      ...(bin.binaryPath ? { binaryPath: bin.binaryPath } : {}),
      ...(bin.version ? { version: bin.version } : {}),
      configured: this.isConfigured(),
      baseUrl: cc.baseUrl,
      baseUrlSource: cc.baseUrlSource,
      authTokenConfigured: Boolean(cc.authToken.trim()),
      authTokenMasked: cc.authToken.trim() ? maskSecretValue(cc.authToken.trim()) : null,
      authTokenSource: cc.authTokenSource,
      authMode: cc.authMode,
      resolvedAuthHeader,
      defaultModel,
      models,
      ...(quota ? { quota } : {}),
      ...(!bin.installed
        ? { error: "Binary `claude` chưa được cài đặt trên Hub host." }
        : {}),
    };
  }

  async updateConfig(patch: UpdateClaudeCodeConfigBody): Promise<ClaudeCodeStatus> {
    const prevFp = this.getCurrentFingerprint();
    const stored = loadStoredConfig();
    const prev = stored.claudeCode ?? {};

    let nextBaseUrl = prev.baseUrl ?? "";
    if (patch.baseUrl !== undefined) {
      nextBaseUrl = assertValidHttpBaseUrl(patch.baseUrl);
    }

    let nextAuthToken = prev.authToken;
    if (patch.clearAuthToken) {
      nextAuthToken = undefined;
    } else if (patch.authToken !== undefined && patch.authToken.trim().length > 0) {
      nextAuthToken = patch.authToken.trim();
    }

    const nextAuthMode: ClaudeCodeAuthMode = patch.authMode ?? prev.authMode ?? "auto";
    const envBase = normalizeClaudeBaseUrl(process.env.STUDIO_CLAUDE_BASE_URL ?? "");
    const resolvedBase = nextBaseUrl || envBase;
    const expectedWebSource = expectedWebPricingSource(this.pricingAdapterFor(resolvedBase));

    let strippedAny = false;
    let nextModels: ClaudeCodeModelOption[] | undefined = prev.models;
    if (patch.models !== undefined) {
      const normalized = normalizeModelList(patch.models);
      nextModels =
        normalized.length > 0 ? normalized : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
    }
    if (nextModels) {
      const strippedNext = stripForeignWebPricing(nextModels, expectedWebSource);
      nextModels = strippedNext.models;
      strippedAny ||= strippedNext.strippedCount > 0;
    }

    const baseEffectiveModels =
      nextModels && nextModels.length > 0 ? nextModels : DEFAULT_CLAUDE_CODE_MODELS;
    const strippedEffective = stripForeignWebPricing(baseEffectiveModels, expectedWebSource);
    const effectiveModels = strippedEffective.models;
    strippedAny ||= strippedEffective.strippedCount > 0;

    let nextDefaultModel = patch.defaultModel?.trim() || prev.defaultModel || effectiveModels[0]!.id;
    if (!effectiveModels.some((m) => m.id === nextDefaultModel)) {
      nextDefaultModel = effectiveModels[0]!.id;
    }

    const storedClaude = {
      ...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
      ...(nextAuthToken ? { authToken: nextAuthToken } : {}),
      authMode: nextAuthMode,
      defaultModel: nextDefaultModel,
      ...(nextModels ? { models: nextModels } : {}),
    };

    saveStoredConfig({ claudeCode: storedClaude });

    const envToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN?.trim() || "";
    const resolvedToken = nextAuthToken?.trim() || envToken;

    this.config.claudeCode = {
      baseUrl: resolvedBase,
      baseUrlSource: nextBaseUrl ? "config" : envBase ? "env" : "none",
      authToken: resolvedToken,
      authTokenSource: nextAuthToken?.trim() ? "config" : envToken ? "env" : "none",
      authMode: nextAuthMode,
      defaultModel: nextDefaultModel,
      models: effectiveModels.map((m) => ({ ...m })),
    };

    const nextFp = this.getCurrentFingerprint();
    if (prevFp !== nextFp || patch.clearAuthToken) {
      this.cachedQuota = undefined;
      this.quotaRateLimitedUntil = 0;
    }

    this.loggerBus?.info(
      "agent",
      "claude_code.config_updated",
      `Updated Claude Code config (baseUrl=${resolvedBase || "(none)"}, authMode=${nextAuthMode}, models=${effectiveModels.length}, defaultModel=${nextDefaultModel})`,
    );

    const status = await this.getStatus();
    if (
      strippedAny &&
      nextModels &&
      status.models.length === effectiveModels.length &&
      expectedWebSource &&
      status.models.some((m) => m.pricing?.source === expectedWebSource)
    ) {
      saveStoredConfig({
        claudeCode: {
          ...storedClaude,
          models: status.models,
        },
      });
    }
    return status;
  }

  private resolveDraftCredentials(opts?: {
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
  }): {
    baseUrl: string;
    authToken: string;
    authMode: ClaudeCodeAuthMode;
    authHeaderMode: ClaudeCodeAuthHeaderMode;
  } {
    const rawBase =
      opts?.baseUrl !== undefined ? opts.baseUrl : this.config.claudeCode.baseUrl;
    const baseUrl = assertValidHttpBaseUrl(rawBase);
    if (!baseUrl) {
      throw new Error("Thiếu Base URL (vd: https://ai.gamikey.com).");
    }
    const authToken = opts?.authToken?.trim() || this.config.claudeCode.authToken.trim();
    if (!authToken) {
      throw new Error("Thiếu Auth Token để xác thực với API endpoint.");
    }
    const authMode = opts?.authMode ?? this.config.claudeCode.authMode;
    const authHeaderMode = resolveClaudeAuthHeaderMode(baseUrl, authMode);
    return { baseUrl, authToken, authMode, authHeaderMode };
  }

  async fetchModels(opts?: {
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
  }): Promise<ClaudeCodeFetchModelsResult> {
    const startedAt = Date.now();
    let creds: ReturnType<ClaudeCodeService["resolveDraftCredentials"]>;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const endpoint = `${creds.baseUrl}/v1/models`;
    const headers = buildAuthHeaders(creds.authToken, creds.authHeaderMode);
    try {
      const res = await this.fetchImpl(endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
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
      const parsed = parseModelsPayloadDetailed(payload);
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

      const pricingAdapter = this.pricingAdapterFor(creds.baseUrl);
      if (pricingAdapter) {
        const pricingMap = await this.loadProviderPricingMap(pricingAdapter);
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

      let hasApiPricing = false;
      const webPricingSources = new Set<"gamikey-web" | "stali-web">();
      let pricedModelsCount = 0;
      for (const model of models) {
        if (!model.pricing) continue;
        pricedModelsCount += 1;
        const src = model.pricing.source;
        if (src === "api") hasApiPricing = true;
        else if (src === "gamikey-web" || src === "stali-web") webPricingSources.add(src);
      }
      const [onlyWebSource] = [...webPricingSources];
      const pricingSource: ClaudeCodeFetchModelsResult["pricingSource"] =
        (hasApiPricing && webPricingSources.size > 0) || webPricingSources.size > 1
          ? "mixed"
          : hasApiPricing
            ? "api"
            : (onlyWebSource ?? null);

      return {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        pricingSource,
        pricedModelsCount,
      };
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - startedAt,
        error: `Lỗi kết nối ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async getQuota(opts?: { force?: boolean }): Promise<ClaudeCodeQuota> {
    const creds = this.getTurnCredentials();
    if (!creds) {
      this.cachedQuota = undefined;
      return {
        available: false,
        fetchedAt: Date.now(),
        error: "Chưa cấu hình Base URL hoặc Auth Token.",
      };
    }

    const fp = this.computeFingerprint(creds.baseUrl, creds.authToken, creds.authHeaderMode);
    if (
      !opts?.force &&
      this.cachedQuota &&
      this.cachedQuota.fingerprint === fp &&
      Date.now() - this.cachedQuota.quota.fetchedAt < QUOTA_CACHE_TTL_MS
    ) {
      return this.cachedQuota.quota;
    }

    if (this.quotaRateLimitedUntil > Date.now()) {
      if (this.cachedQuota && this.cachedQuota.fingerprint === fp) {
        return this.cachedQuota.quota;
      }
      return {
        available: false,
        fetchedAt: Date.now(),
        error: "Gateway đang giới hạn tần suất (HTTP 429). Vui lòng thử lại sau.",
      };
    }

    if (this.inFlightQuota && this.inFlightQuota.fingerprint === fp) {
      return this.inFlightQuota.promise;
    }

    const cacheIfCurrent = (quota: ClaudeCodeQuota) => {
      if (this.getCurrentFingerprint() === fp) {
        this.cachedQuota = { fingerprint: fp, quota };
      }
      return quota;
    };

    const promise = (async (): Promise<ClaudeCodeQuota> => {
      if (this.isAnthropicOfficialHost(creds.baseUrl)) {
        return cacheIfCurrent({
          available: false,
          unsupported: true,
          fetchedAt: Date.now(),
        });
      }

      if (resolveClaudeProviderAdapter(creds.baseUrl)?.balance === "none") {
        // e.g. Stali: no balance API — running out of credit only surfaces as HTTP 402 on requests.
        return cacheIfCurrent({
          available: false,
          unsupported: true,
          fetchedAt: Date.now(),
        });
      }

      const headers = buildAuthHeaders(creds.authToken, creds.authHeaderMode);
      try {
        // Probe 1: Gamikey native balance endpoint
        const balRes = await this.fetchImpl(`${creds.baseUrl}/v1/gamikey/balance`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
        });

        if (balRes.status === 429) {
          this.quotaRateLimitedUntil = Date.now() + parseRetryAfterMs(balRes.headers.get("retry-after"));
          const errBody = await balRes.text().catch(() => "");
          return {
            available: false,
            fetchedAt: Date.now(),
            error: extractApiErrorMessage(errBody, 429),
          };
        }

        if (balRes.status === 401 || balRes.status === 403) {
          const errBody = await balRes.text().catch(() => "");
          return {
            available: false,
            fetchedAt: Date.now(),
            error: extractApiErrorMessage(errBody, balRes.status),
          };
        }

        if (balRes.ok) {
          const balJson = (await balRes.json().catch(() => null)) as Record<string, unknown> | null;
          if (balJson && typeof balJson === "object") {
            const limitUsd = finiteNumberOrNull(balJson.limit_usd);
            let spentUsd = finiteNumberOrNull(balJson.spent_usd);
            let remainingUsd = finiteNumberOrNull(balJson.remaining_usd);
            const looksLikeBalance =
              balJson.object === "gamikey.balance" ||
              limitUsd !== null ||
              spentUsd !== null ||
              remainingUsd !== null;
            if (looksLikeBalance) {
              if (remainingUsd === null && limitUsd !== null && spentUsd !== null) {
                remainingUsd = Math.max(0, roundPrice(limitUsd - spentUsd));
              }
              if (spentUsd === null && limitUsd !== null && remainingUsd !== null) {
                spentUsd = Math.max(0, roundPrice(limitUsd - remainingUsd));
              }
              const remainingPercent = computeRemainingPercent(limitUsd, remainingUsd);
              const status =
                parseQuotaStatus(balJson.status) ??
                (limitUsd !== null && remainingUsd === 0 ? "exhausted" : "active");
              const expiresAt = typeof balJson.expires_at === "string" ? balJson.expires_at : null;
              const updatedAt = typeof balJson.updated_at === "string" ? balJson.updated_at : null;
              return cacheIfCurrent({
                available: true,
                source: "gamikey-balance",
                limitUsd,
                spentUsd,
                remainingUsd,
                remainingPercent,
                status,
                expiresAt,
                updatedAt,
                fetchedAt: Date.now(),
              });
            }
          }
        } else if (balRes.status !== 404 && balRes.status !== 405 && balRes.status !== 501) {
          const errBody = await balRes.text().catch(() => "");
          return {
            available: false,
            fetchedAt: Date.now(),
            error: extractApiErrorMessage(errBody, balRes.status),
          };
        }

        // Probe 2: OpenAI-compatible billing subscription (+ usage fallback)
        const subRes = await this.fetchImpl(`${creds.baseUrl}/v1/dashboard/billing/subscription`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
        });

        if (subRes.status === 429) {
          this.quotaRateLimitedUntil = Date.now() + parseRetryAfterMs(subRes.headers.get("retry-after"));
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
          return cacheIfCurrent({
            available: false,
            unsupported: true,
            fetchedAt: Date.now(),
          });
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
          return cacheIfCurrent({
            available: false,
            unsupported: true,
            fetchedAt: Date.now(),
          });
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
            const usageRes = await this.fetchImpl(
              `${creds.baseUrl}/v1/dashboard/billing/usage?start_date=${startDate}&end_date=${endDate}`,
              {
                method: "GET",
                headers,
                signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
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
            // Optional fallback — subscription limit still usable even without usage breakdown
          }
        }

        if (remainingUsd === null && limitUsd !== null && spentUsd !== null) {
          remainingUsd = Math.max(0, roundPrice(limitUsd - spentUsd));
        }
        if (spentUsd === null && limitUsd !== null && remainingUsd !== null) {
          spentUsd = Math.max(0, roundPrice(limitUsd - remainingUsd));
        }

        if (limitUsd === null && remainingUsd === null && spentUsd === null) {
          return cacheIfCurrent({
            available: false,
            unsupported: true,
            fetchedAt: Date.now(),
          });
        }

        const remainingPercent = computeRemainingPercent(limitUsd, remainingUsd);
        return cacheIfCurrent({
          available: true,
          source: "billing-subscription",
          limitUsd,
          spentUsd,
          remainingUsd,
          remainingPercent,
          status: status ?? (limitUsd !== null && remainingUsd === 0 ? "exhausted" : "active"),
          expiresAt,
          updatedAt,
          fetchedAt: Date.now(),
        });
      } catch (err) {
        return {
          available: false,
          fetchedAt: Date.now(),
          error: `Không lấy được quota từ ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    })();

    this.inFlightQuota = { fingerprint: fp, promise };
    try {
      return await promise;
    } finally {
      if (this.inFlightQuota?.promise === promise) {
        this.inFlightQuota = undefined;
      }
    }
  }

  async testConnection(opts?: {
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
    model?: string;
  }): Promise<ClaudeCodeTestResult> {
    const startedAt = Date.now();
    let creds: ReturnType<ClaudeCodeService["resolveDraftCredentials"]>;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resolvedAuthHeader: resolveClaudeAuthHeaderMode(
          opts?.baseUrl ?? this.config.claudeCode.baseUrl,
          opts?.authMode ?? this.config.claudeCode.authMode,
        ),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const headers = buildAuthHeaders(creds.authToken, creds.authHeaderMode);
    try {
      const modelsRes = await this.fetchImpl(`${creds.baseUrl}/v1/models`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (modelsRes.ok) {
        const payload = (await modelsRes.json().catch(() => null)) as unknown;
        const discovered = parseModelsPayload(payload);
        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          httpStatus: modelsRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          discoveredModelsCount: discovered.length,
          message:
            discovered.length > 0
              ? `Kết nối thành công · Tìm thấy ${discovered.length} model từ /v1/models.`
              : "Kết nối thành công (/v1/models OK).",
        };
      }

      if (modelsRes.status === 401 || modelsRes.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          httpStatus: modelsRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          error: `Xác thực thất bại (HTTP ${modelsRes.status}). Kiểm tra lại Auth Token hoặc Auth Header mode (${creds.authHeaderMode}).`,
        };
      }

      // Some gateways do not expose GET /v1/models and return 404/405/501.
      // Fall back to a minimal non-streaming POST /v1/messages probe.
      if (modelsRes.status === 404 || modelsRes.status === 405 || modelsRes.status === 501) {
        const probeModel = opts?.model?.trim() || this.getDefaultModel();
        const msgRes = await this.fetchImpl(`${creds.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: probeModel,
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
          }),
          signal: AbortSignal.timeout(TEST_MESSAGE_TIMEOUT_MS),
        });
        const latencyMs = Date.now() - startedAt;
        if (msgRes.ok) {
          return {
            ok: true,
            latencyMs,
            httpStatus: msgRes.status,
            resolvedAuthHeader: creds.authHeaderMode,
            message: `Kết nối thành công qua /v1/messages (${probeModel}).`,
          };
        }
        if (msgRes.status === 401 || msgRes.status === 403) {
          return {
            ok: false,
            latencyMs,
            httpStatus: msgRes.status,
            resolvedAuthHeader: creds.authHeaderMode,
            error: `Xác thực thất bại (HTTP ${msgRes.status}). Kiểm tra lại Auth Token hoặc Auth Header mode (${creds.authHeaderMode}).`,
          };
        }
        const errBody = await msgRes.text().catch(() => "");
        return {
          ok: false,
          latencyMs,
          httpStatus: msgRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          error: extractApiErrorMessage(errBody, msgRes.status),
        };
      }

      const errBody = await modelsRes.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: modelsRes.status,
        resolvedAuthHeader: creds.authHeaderMode,
        error: extractApiErrorMessage(errBody, modelsRes.status),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resolvedAuthHeader: creds.authHeaderMode,
        error: `Không kết nối được ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async generateSessionTitle(params: {
    prompt: string;
    attachedContext?: AttachedContext[];
    sessionModel: string;
    signal?: AbortSignal;
  }): Promise<{ title: string; model: string }> {
    const creds = this.getTurnCredentials();
    if (!creds) {
      throw new SessionTitleError("Claude Code is not configured.");
    }
    const prepared = buildCodexTitlePrompt(params.prompt, params.attachedContext);
    if (!prepared) {
      throw new SessionTitleError("No prompt text or readable attachments to title.");
    }

    const model = pickTitleModel({
      models: this.getModels(),
      sessionModel: params.sessionModel,
      fallback: this.getDefaultModel(),
    });

    const content: Array<Record<string, unknown>> = [{ type: "text", text: prepared.text }];
    for (const imgPath of prepared.imagePaths) {
      try {
        const mime = IMAGE_EXT_MIMES[path.extname(imgPath).toLowerCase()];
        if (!mime) continue;
        const data = fs.readFileSync(imgPath).toString("base64");
        content.push({
          type: "image",
          source: { type: "base64", media_type: mime, data },
        });
      } catch {
        // Ignore unreadable image
      }
    }

    const first = await this.postTitleMessage({ creds, model, content, signal: params.signal });
    if (sanitizeSessionTitle(first.rawText)) {
      return { title: validateGeneratedTitle(first.rawText), model };
    }

    // Empty label with max_tokens stop: retry once on the session model if it differs.
    if (first.stopReason === "max_tokens" && params.sessionModel && params.sessionModel !== model) {
      const retry = await this.postTitleMessage({
        creds,
        model: params.sessionModel,
        content,
        signal: params.signal,
      });
      if (sanitizeSessionTitle(retry.rawText)) {
        return { title: validateGeneratedTitle(retry.rawText), model: params.sessionModel };
      }
      throw emptyTitleError(retry, params.sessionModel);
    }
    throw emptyTitleError(first, model);
  }

  private async postTitleMessage(input: {
    creds: { baseUrl: string; authToken: string; authHeaderMode: ClaudeCodeAuthHeaderMode };
    model: string;
    content: Array<Record<string, unknown>>;
    signal?: AbortSignal;
  }): Promise<TitleMessageResult> {
    const timeoutSignal = AbortSignal.timeout(TITLE_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
    const send = (thinkingOff: boolean) =>
      this.fetchImpl(`${input.creds.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          ...buildAuthHeaders(input.creds.authToken, input.creds.authHeaderMode),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: input.model,
          max_tokens: TITLE_MAX_TOKENS,
          temperature: 0.3,
          system: TITLE_SYSTEM_INSTRUCTION,
          messages: [{ role: "user", content: input.content }],
          ...(thinkingOff ? { thinking: { type: "disabled" } } : {}),
        }),
        signal,
      });

    let res = await send(true);
    if (res.status === 400) {
      // Gateway may reject the thinking param; retry once without it.
      res = await send(false);
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new SessionTitleError(extractApiErrorMessage(errBody, res.status));
    }

    const payload = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
      stop_reason?: string | null;
    };
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    return {
      rawText: blocks
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join(""),
      stopReason: payload.stop_reason ?? null,
      blockTypes: blocks.map((b) => b?.type ?? "unknown"),
    };
  }
}
