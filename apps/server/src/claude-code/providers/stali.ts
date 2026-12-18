import {
  CLAUDE_PRICING_CACHE_TTL_MS,
  CLAUDE_PRICING_TIMEOUT_MS,
  domainMatchesHost,
  fetchNoRedirect,
  fetchStandardModels,
  parseContextLabel,
  pickDefaultClaudeTitleModel,
  probeOpenAiBillingQuota,
  roundPrice,
  sanitizeClaudePricing,
  stripHtmlTags,
} from "./shared.js";
import type { ClaudeGatewayAdapter, ClaudeLoadPricingContext, ClaudePricingEntry } from "./types.js";

const STALI_PRICING_URL = "https://api.stali.vn/vi/pricing";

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
 * Stali charges one flat price per 1M tokens (input/output/cache combined); `req/*` rows are per call.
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
        ? {
            perRequest: price,
            currency: "VND",
            source: "web",
            sourceLabel: "Stali",
            providerId: "stali",
          }
        : {
            inputPerMillion: price,
            outputPerMillion: price,
            cacheReadPerMillion: price,
            cacheWritePerMillion: price,
            ...(minCharge !== undefined ? { minChargePerCall: minCharge } : {}),
            currency: "VND",
            source: "web",
            sourceLabel: "Stali",
            providerId: "stali",
          },
    );
    if (!pricing) continue;
    const contextWindow = parseContextLabel(ctxRaw);
    out.set(id, { pricing, ...(contextWindow ? { contextWindow } : {}) });
  }
  return out;
}

let cachedStaliPricing: {
  fetchedAt: number;
  url: string;
  byLowerId: Map<string, ClaudePricingEntry>;
} | null = null;

export async function loadStaliPricing(ctx: ClaudeLoadPricingContext): Promise<Map<string, ClaudePricingEntry>> {
  const url = ctx.pricingPageUrlOverride || STALI_PRICING_URL;
  if (
    !ctx.force &&
    cachedStaliPricing &&
    cachedStaliPricing.url === url &&
    Date.now() - cachedStaliPricing.fetchedAt < CLAUDE_PRICING_CACHE_TTL_MS
  ) {
    return cachedStaliPricing.byLowerId;
  }
  try {
    const res = await fetchNoRedirect(ctx.fetchImpl, url, {
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(CLAUDE_PRICING_TIMEOUT_MS),
    });
    if (!res.ok) {
      return cachedStaliPricing?.url === url ? cachedStaliPricing.byLowerId : new Map();
    }
    const html = await res.text();
    const parsed = parseStaliPricingHtml(html);
    const byLowerId = new Map<string, ClaudePricingEntry>();
    for (const [id, entry] of parsed) {
      byLowerId.set(id.toLowerCase(), entry);
    }
    if (byLowerId.size > 0) {
      cachedStaliPricing = {
        fetchedAt: Date.now(),
        url,
        byLowerId,
      };
    }
    return byLowerId;
  } catch {
    return cachedStaliPricing?.url === url ? cachedStaliPricing.byLowerId : new Map();
  }
}

export const staliAdapter: ClaudeGatewayAdapter = {
  id: "stali",
  label: "Stali",
  description: "Stali AI Gateway (bảng giá ST / VND)",
  defaultBaseUrl: "https://api.stali.vn",
  defaultAuthMode: "auth-token",
  domains: ["stali.vn"],
  aliases: ["stali"],
  tokenPlaceholder: "sk-stali-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    webPricing: true,
    balanceQuota: true,
    webSearch: false,
    customHeaders: false,
  },
  matchesHost(hostname: string) {
    return domainMatchesHost(this.domains, hostname);
  },
  loadPricing(ctx) {
    return loadStaliPricing(ctx);
  },
  async fetchModels(ctx) {
    return fetchStandardModels(ctx, {
      providerId: "stali",
      sourceLabel: "Stali",
      loadPricing: () =>
        loadStaliPricing({
          fetchImpl: ctx.fetchImpl,
          pricingPageUrlOverride: ctx.pricingPageUrlOverride,
        }),
    });
  },
  async fetchBalance(ctx) {
    return probeOpenAiBillingQuota(ctx, "Stali Subscription");
  },
  pickTitleModel(models, sessionModel, fallback) {
    return pickDefaultClaudeTitleModel(models, sessionModel, fallback);
  },
};
