import type { ClaudeCodeQuota } from "@studio/protocol";
import {
  buildAuthHeaders,
  CLAUDE_PRICING_CACHE_TTL_MS,
  CLAUDE_PRICING_TIMEOUT_MS,
  CLAUDE_QUOTA_TIMEOUT_MS,
  computeRemainingPercent,
  decodeHtmlEntities,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  fetchStandardModels,
  finiteNumberOrNull,
  parseContextLabel,
  parseQuotaStatus,
  parseRetryAfterMs,
  parseVietnameseDecimal,
  pickDefaultClaudeTitleModel,
  probeOpenAiBillingQuota,
  roundPrice,
  sanitizeClaudePricing,
} from "./shared.js";
import type {
  ClaudeGatewayAdapter,
  ClaudeGatewayContext,
  ClaudeLoadPricingContext,
  ClaudePricingEntry,
} from "./types.js";

const GAMIKEY_PRICING_URL = "https://gamikey.com/ai-api/bang-gia";

function extractGamikeyCell(chunk: string, label: string): string {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`data-l=(["'])${escaped}\\1[^>]*>([^<]*)<`, "i");
  const m = re.exec(chunk);
  return m?.[2] ? decodeHtmlEntities(m[2]) : "";
}

export function parseGamikeyPricingHtml(html: string): Map<string, ClaudePricingEntry> {
  const out = new Map<string, ClaudePricingEntry>();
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
      source: "web",
      sourceLabel: "Gamikey",
      providerId: "gamikey",
    });
    if (!pricing) continue;
    out.set(id, {
      pricing,
      ...(contextWindow ? { contextWindow } : {}),
    });
  }
  return out;
}

let cachedGamikeyPricing: {
  fetchedAt: number;
  url: string;
  byLowerId: Map<string, ClaudePricingEntry>;
} | null = null;

export async function loadGamikeyPricing(
  ctx: ClaudeLoadPricingContext,
): Promise<Map<string, ClaudePricingEntry>> {
  const url = ctx.pricingPageUrlOverride || GAMIKEY_PRICING_URL;
  if (
    !ctx.force &&
    cachedGamikeyPricing &&
    cachedGamikeyPricing.url === url &&
    Date.now() - cachedGamikeyPricing.fetchedAt < CLAUDE_PRICING_CACHE_TTL_MS
  ) {
    return cachedGamikeyPricing.byLowerId;
  }
  try {
    const res = await fetchNoRedirect(ctx.fetchImpl, url, {
      method: "GET",
      headers: { accept: "text/html,application/xhtml+xml" },
      signal: AbortSignal.timeout(CLAUDE_PRICING_TIMEOUT_MS),
    });
    if (!res.ok) {
      return cachedGamikeyPricing?.url === url ? cachedGamikeyPricing.byLowerId : new Map();
    }
    const html = await res.text();
    const parsed = parseGamikeyPricingHtml(html);
    const byLowerId = new Map<string, ClaudePricingEntry>();
    for (const [id, entry] of parsed) {
      byLowerId.set(id.toLowerCase(), entry);
    }
    if (byLowerId.size > 0) {
      cachedGamikeyPricing = {
        fetchedAt: Date.now(),
        url,
        byLowerId,
      };
    }
    return byLowerId;
  } catch {
    return cachedGamikeyPricing?.url === url ? cachedGamikeyPricing.byLowerId : new Map();
  }
}

export async function probeGamikeyNativeBalance(
  ctx: ClaudeGatewayContext,
): Promise<{ quota?: ClaudeCodeQuota; fallback?: boolean }> {
  const headers = buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders);
  const balRes = await fetchNoRedirect(ctx.fetchImpl, `${ctx.baseUrl}/v1/gamikey/balance`, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS),
  });

  if (balRes.status === 429) {
    ctx.onRateLimit?.(parseRetryAfterMs(balRes.headers.get("retry-after")));
    const errBody = await balRes.text().catch(() => "");
    return {
      quota: {
        available: false,
        fetchedAt: Date.now(),
        error: extractApiErrorMessage(errBody, 429),
      },
    };
  }

  if (balRes.status === 401 || balRes.status === 403) {
    const errBody = await balRes.text().catch(() => "");
    return {
      quota: {
        available: false,
        fetchedAt: Date.now(),
        error: extractApiErrorMessage(errBody, balRes.status),
      },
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
        return {
          quota: {
            available: true,
            source: "gamikey-balance",
            label: "Gamikey Balance",
            unit: "USD",
            currencySymbol: "$",
            limitUsd,
            spentUsd,
            remainingUsd,
            remainingPercent,
            status,
            expiresAt,
            updatedAt,
            fetchedAt: Date.now(),
          },
        };
      }
    }
  } else if (balRes.status !== 404 && balRes.status !== 405 && balRes.status !== 501) {
    const errBody = await balRes.text().catch(() => "");
    return {
      quota: {
        available: false,
        fetchedAt: Date.now(),
        error: extractApiErrorMessage(errBody, balRes.status),
      },
    };
  }

  return { fallback: true };
}

export const gamikeyAdapter: ClaudeGatewayAdapter = {
  id: "gamikey",
  label: "Gamikey",
  description: "Gamikey AI Gateway (hỗ trợ WebSearch server-side + balance)",
  defaultBaseUrl: "https://ai.gamikey.com",
  defaultAuthMode: "auth-token",
  domains: ["gamikey.com"],
  aliases: ["gamikey"],
  tokenPlaceholder: "sk-gk-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    webPricing: true,
    balanceQuota: true,
    webSearch: true,
    customHeaders: false,
  },
  matchesHost(hostname: string) {
    return domainMatchesHost(this.domains, hostname);
  },
  loadPricing(ctx) {
    return loadGamikeyPricing(ctx);
  },
  async fetchModels(ctx) {
    return fetchStandardModels(ctx, {
      providerId: "gamikey",
      sourceLabel: "Gamikey",
      loadPricing: () =>
        loadGamikeyPricing({
          fetchImpl: ctx.fetchImpl,
          pricingPageUrlOverride: ctx.pricingPageUrlOverride,
        }),
    });
  },
  async fetchBalance(ctx) {
    const native = await probeGamikeyNativeBalance(ctx);
    if (native.quota) return native.quota;
    return probeOpenAiBillingQuota(ctx, "Gamikey Subscription");
  },
  pickTitleModel(models, sessionModel, fallback) {
    return pickDefaultClaudeTitleModel(models, sessionModel, fallback);
  },
};
