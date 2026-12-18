import {
  inferOpenAiCompatModelMeta,
  normalizeOpenAiCompatBaseUrl,
  type OpenAiCompatFetchModelsResult,
  type OpenAiCompatModelOption,
  type OpenAiCompatModelPricing,
  type OpenAiCompatQuota,
  type OpenAiCompatTestResult,
} from "@studio/protocol";
import {
  buildOpenAiAuthHeaders,
  computeRemainingPercent,
  domainMatchesHost,
  extractApiErrorMessage,
  extractRawModelList,
  fetchNoRedirect,
  finiteNumberOrNull,
  OPENAI_COMPAT_HTTP_TIMEOUT_MS,
  OPENAI_COMPAT_QUOTA_TIMEOUT_MS,
  parseRetryAfterMs,
  roundPrice,
  sanitizeExtraHeaders,
} from "./shared.js";
import type { OpenAiCompatGatewayAdapter, OpenAiCompatGatewayContext } from "./types.js";

const OPENROUTER_FAST_TITLE_RE = /(?:mini|nano|haiku|flash|lite)/i;

function isTextOutputModel(rec: Record<string, unknown>): boolean {
  const arch =
    rec.architecture && typeof rec.architecture === "object"
      ? (rec.architecture as Record<string, unknown>)
      : null;
  if (!arch || !Array.isArray(arch.output_modalities) || arch.output_modalities.length === 0) {
    return true;
  }
  return arch.output_modalities.some((m) => String(m).trim().toLowerCase() === "text");
}

function modelHasVision(rec: Record<string, unknown>): boolean {
  const arch =
    rec.architecture && typeof rec.architecture === "object"
      ? (rec.architecture as Record<string, unknown>)
      : null;
  if (!arch || !Array.isArray(arch.input_modalities)) return false;
  return arch.input_modalities.some((m) => String(m).trim().toLowerCase() === "image");
}

function perTokenToPerMillion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const num = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(num) || num < 0) return undefined;
  return roundPrice(num * 1_000_000);
}

function parseOpenRouterPricing(rec: Record<string, unknown>): OpenAiCompatModelPricing | undefined {
  if (!rec.pricing || typeof rec.pricing !== "object") return undefined;
  const p = rec.pricing as Record<string, unknown>;
  const inputPerMillion = perTokenToPerMillion(p.prompt);
  const outputPerMillion = perTokenToPerMillion(p.completion);
  const cacheReadPerMillion = perTokenToPerMillion(p.input_cache_read);
  const cacheWritePerMillion = perTokenToPerMillion(p.input_cache_write);
  if (
    inputPerMillion === undefined &&
    outputPerMillion === undefined &&
    cacheReadPerMillion === undefined &&
    cacheWritePerMillion === undefined
  ) {
    return undefined;
  }
  return {
    ...(inputPerMillion !== undefined ? { inputPerMillion } : {}),
    ...(outputPerMillion !== undefined ? { outputPerMillion } : {}),
    ...(cacheReadPerMillion !== undefined ? { cacheReadPerMillion } : {}),
    ...(cacheWritePerMillion !== undefined ? { cacheWritePerMillion } : {}),
    currency: "USD",
    source: "api",
    sourceLabel: "OpenRouter API",
    providerId: "openrouter",
  };
}

function supportsOpenRouterReasoning(rec: Record<string, unknown>): boolean {
  const params = Array.isArray(rec.supported_parameters)
    ? rec.supported_parameters.map((p) => String(p).trim().toLowerCase())
    : [];
  return params.includes("reasoning") || params.includes("include_reasoning");
}

function vendorFromOpenRouterId(id: string): string | undefined {
  const slash = id.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = id.slice(0, slash).toLowerCase();
  switch (prefix) {
    case "openai":
      return "OpenAI";
    case "anthropic":
      return "Anthropic";
    case "google":
      return "Google";
    case "deepseek":
      return "DeepSeek";
    case "qwen":
      return "Qwen";
    case "x-ai":
      return "xAI";
    case "meta-llama":
      return "Meta";
    default:
      return id.slice(0, slash);
  }
}

function openRouterSortRank(id: string): number {
  const lower = id.toLowerCase();
  if (lower.startsWith("openai/")) return 0;
  if (lower.startsWith("anthropic/")) return 1;
  if (lower.startsWith("google/")) return 2;
  if (lower.startsWith("deepseek/")) return 3;
  if (lower.startsWith("qwen/")) return 4;
  return 5;
}

export const openrouterAdapter: OpenAiCompatGatewayAdapter = {
  id: "openrouter",
  label: "OpenRouter",
  description: "OpenRouter OpenAI Responses API (/api/v1/responses + USD pricing & credits)",
  defaultBaseUrl: "https://openrouter.ai/api/v1",
  domains: ["openrouter.ai"],
  // Keep bare "openrouter" mapped to claude-code in SubagentManager for backward compatibility.
  aliases: ["openrouter-openai", "or-openai"],
  tokenPlaceholder: "sk-or-v1-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: true,
    balanceQuota: true,
    nightDiscount: false,
    webSearch: false,
    customHeaders: true,
  },
  matchesHost(hostname: string) {
    return domainMatchesHost(this.domains, hostname);
  },
  normalizeBaseUrl(raw: string): string {
    const base = normalizeOpenAiCompatBaseUrl(raw);
    if (!base) return "";
    try {
      const parsed = new URL(base);
      const host = parsed.hostname.toLowerCase();
      const pathLower = parsed.pathname.toLowerCase();
      if (
        (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) &&
        (pathLower === "" || pathLower === "/" || pathLower === "/api" || pathLower === "/api/")
      ) {
        return `${parsed.origin}/api/v1`;
      }
    } catch {
      // validator handles malformed URL
    }
    return base;
  },
  getExtraHeaders() {
    return sanitizeExtraHeaders({
      "http-referer": "https://token-studio.local",
      "x-title": "K Studio",
    });
  },
  getStarterModels(): OpenAiCompatModelOption[] {
    return [
      inferOpenAiCompatModelMeta("openai/gpt-5.4", "GPT-5.4", {
        providerId: "openrouter",
        vendor: "OpenAI",
      }),
      inferOpenAiCompatModelMeta("openai/gpt-5.4-mini", "GPT-5.4 Mini", {
        providerId: "openrouter",
        vendor: "OpenAI",
        tier: "fast",
      }),
      inferOpenAiCompatModelMeta("anthropic/claude-sonnet-4.6", "Claude Sonnet 4.6", {
        providerId: "openrouter",
        vendor: "Anthropic",
      }),
      inferOpenAiCompatModelMeta("google/gemini-2.5-pro", "Gemini 2.5 Pro", {
        providerId: "openrouter",
        vendor: "Google",
      }),
      inferOpenAiCompatModelMeta("deepseek/deepseek-v3.2", "DeepSeek V3.2", {
        providerId: "openrouter",
        vendor: "DeepSeek",
      }),
    ];
  },
  async testConnection(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatTestResult> {
    const startedAt = Date.now();
    // CRITICAL: OpenRouter `/models` is public and returns 200 even with an invalid API key.
    // Must validate credentials against `/key`.
    const endpoint = `${ctx.baseUrl}/key`;
    const headers = buildOpenAiAuthHeaders(ctx.apiKey, ctx.extraHeaders);

    try {
      const res = await fetchNoRedirect(ctx.fetchImpl, endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(OPENAI_COMPAT_QUOTA_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;

      if (res.status === 401 || res.status === 403) {
        const errBody = await res.text().catch(() => "");
        return {
          ok: false,
          latencyMs,
          httpStatus: res.status,
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại OpenRouter API Key. ${extractApiErrorMessage(errBody, res.status)}`,
        };
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        return {
          ok: false,
          latencyMs,
          httpStatus: res.status,
          error: extractApiErrorMessage(errBody, res.status),
        };
      }

      const raw = (await res.json().catch(() => null)) as { data?: { label?: unknown } } | null;
      const keyLabel =
        raw?.data && typeof raw.data.label === "string" && raw.data.label.trim()
          ? raw.data.label.trim()
          : "";
      return {
        ok: true,
        latencyMs,
        httpStatus: res.status,
        message: keyLabel
          ? `Xác thực OpenRouter thành công (Key: ${keyLabel}).`
          : "Xác thực OpenRouter thành công.",
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: `Lỗi kết nối ${ctx.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
  async fetchModels(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatFetchModelsResult> {
    const startedAt = Date.now();
    const endpoint = `${ctx.baseUrl}/models`;
    const headers = buildOpenAiAuthHeaders(ctx.apiKey, ctx.extraHeaders);

    try {
      const res = await fetchNoRedirect(ctx.fetchImpl, endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(OPENAI_COMPAT_HTTP_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại OpenRouter API Key.`,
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

      const payload = (await res.json().catch(() => null)) as unknown;
      const rawItems = extractRawModelList(payload);
      const parsed: OpenAiCompatModelOption[] = [];
      const seen = new Set<string>();

      for (const rec of rawItems) {
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        if (!id || seen.has(id) || !isTextOutputModel(rec)) continue;
        seen.add(id);

        const label =
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : id;
        const contextWindow =
          typeof rec.context_length === "number" &&
          Number.isFinite(rec.context_length) &&
          rec.context_length >= 1_000
            ? Math.round(rec.context_length)
            : undefined;
        const pricing = parseOpenRouterPricing(rec);
        const supportsReasoningEffort = supportsOpenRouterReasoning(rec);
        const isFast = OPENROUTER_FAST_TITLE_RE.test(id);

        parsed.push(
          inferOpenAiCompatModelMeta(id, label, {
            providerId: "openrouter",
            vendor: vendorFromOpenRouterId(id),
            tier: isFast ? "fast" : "flagship",
            contextWindow,
            supportsVision: modelHasVision(rec),
            supportsReasoningEffort,
            pricing,
            source: "live",
          }),
        );
      }

      if (parsed.length === 0) {
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: "OpenRouter /models không trả về text model khả dụng nào.",
        };
      }

      parsed.sort((a, b) => openRouterSortRank(a.id) - openRouterSortRank(b.id));
      const pricedModelsCount = parsed.filter((m) => Boolean(m.pricing)).length;

      return {
        ok: true,
        models: parsed,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        pricingSource: pricedModelsCount > 0 ? "api" : null,
        pricingSourceLabel: pricedModelsCount > 0 ? "OpenRouter API" : null,
        pricedModelsCount,
      };
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - startedAt,
        error: `Lỗi kết nối ${ctx.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  },
  async fetchBalance(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatQuota> {
    const headers = buildOpenAiAuthHeaders(ctx.apiKey, ctx.extraHeaders);

    const [keyResult, creditsResult] = await Promise.allSettled([
      fetchNoRedirect(ctx.fetchImpl, `${ctx.baseUrl}/key`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(OPENAI_COMPAT_QUOTA_TIMEOUT_MS),
      }),
      fetchNoRedirect(ctx.fetchImpl, `${ctx.baseUrl}/credits`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(OPENAI_COMPAT_QUOTA_TIMEOUT_MS),
      }),
    ]);

    const keyRes = keyResult.status === "fulfilled" ? keyResult.value : null;
    const creditsRes = creditsResult.status === "fulfilled" ? creditsResult.value : null;

    if (keyRes?.status === 429 || creditsRes?.status === 429) {
      const rateRes = keyRes?.status === 429 ? keyRes : creditsRes!;
      ctx.onRateLimit?.(parseRetryAfterMs(rateRes.headers.get("retry-after")));
      const errBody = await rateRes.text().catch(() => "");
      return {
        available: false,
        fetchedAt: Date.now(),
        error: extractApiErrorMessage(errBody, 429),
      };
    }

    if (keyRes && (keyRes.status === 401 || keyRes.status === 403)) {
      const errBody = await keyRes.text().catch(() => "");
      return {
        available: false,
        fetchedAt: Date.now(),
        error: extractApiErrorMessage(errBody, keyRes.status),
      };
    }

    let keyData: Record<string, unknown> | null = null;
    if (keyRes?.ok) {
      const raw = (await keyRes.json().catch(() => null)) as { data?: unknown } | null;
      if (raw?.data && typeof raw.data === "object") {
        keyData = raw.data as Record<string, unknown>;
      }
    }

    let creditsData: Record<string, unknown> | null = null;
    if (creditsRes?.ok) {
      const raw = (await creditsRes.json().catch(() => null)) as { data?: unknown } | null;
      if (raw?.data && typeof raw.data === "object") {
        creditsData = raw.data as Record<string, unknown>;
      }
    }

    const keyLimit = keyData ? finiteNumberOrNull(keyData.limit) : null;
    const keyUsage = keyData ? (finiteNumberOrNull(keyData.usage) ?? 0) : null;
    const keyRemainingExplicit = keyData ? finiteNumberOrNull(keyData.limit_remaining) : null;
    const usageDaily = keyData ? finiteNumberOrNull(keyData.usage_daily) : null;
    const usageWeekly = keyData ? finiteNumberOrNull(keyData.usage_weekly) : null;
    const usageMonthly = keyData ? finiteNumberOrNull(keyData.usage_monthly) : null;
    const keyLabel = keyData && typeof keyData.label === "string" ? keyData.label.trim() : "";
    const isFreeTier = Boolean(keyData?.is_free_tier);
    const rawLimitReset =
      keyData && typeof keyData.limit_reset === "string" ? keyData.limit_reset.trim() : "";
    const effectiveBudget =
      keyData?.effective_budget && typeof keyData.effective_budget === "object"
        ? (keyData.effective_budget as Record<string, unknown>)
        : null;
    const keyLimitBudget =
      keyData && Array.isArray(keyData.budgets)
        ? ((keyData.budgets as unknown[]).find(
            (b) =>
              b && typeof b === "object" && (b as Record<string, unknown>).scope === "key_limit",
          ) as Record<string, unknown> | undefined)
        : undefined;
    const rawResetsAt =
      effectiveBudget?.resets_at ?? keyLimitBudget?.resets_at ?? keyData?.resets_at;
    const resetsAtMs = typeof rawResetsAt === "string" ? Date.parse(rawResetsAt) : NaN;
    const resetsAt = Number.isFinite(resetsAtMs) ? new Date(resetsAtMs).toISOString() : null;
    const resetFields = {
      ...(rawLimitReset ? { limitReset: rawLimitReset } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    };

    const totalCredits = creditsData ? finiteNumberOrNull(creditsData.total_credits) : null;
    const totalUsage = creditsData ? finiteNumberOrNull(creditsData.total_usage) : null;
    const accountRemaining =
      totalCredits !== null && totalUsage !== null
        ? Math.max(0, roundPrice(totalCredits - totalUsage))
        : null;
    const accountFields = {
      ...(totalCredits !== null ? { accountCreditsUsd: totalCredits } : {}),
      ...(totalUsage !== null ? { accountUsageUsd: totalUsage } : {}),
      ...(accountRemaining !== null ? { accountRemainingUsd: accountRemaining } : {}),
    };

    const usageBreakdown = {
      ...(usageDaily !== null ? { usageDaily } : {}),
      ...(usageWeekly !== null ? { usageWeekly } : {}),
      ...(usageMonthly !== null ? { usageMonthly } : {}),
      ...(keyData ? { isFreeTier } : {}),
    };

    if (keyLimit !== null) {
      const rawKeyRem =
        keyRemainingExplicit !== null
          ? Math.max(0, roundPrice(keyRemainingExplicit))
          : Math.max(0, roundPrice(keyLimit - (keyUsage ?? 0)));
      const effectiveRem =
        accountRemaining !== null ? Math.min(rawKeyRem, accountRemaining) : rawKeyRem;
      const remainingPercent = computeRemainingPercent(keyLimit, effectiveRem);
      return {
        available: true,
        source: "openrouter-key",
        label: "OpenRouter Key Limit",
        unit: "USD",
        currencySymbol: "$",
        ...(keyLabel ? { planName: keyLabel } : {}),
        limitUsd: keyLimit,
        spentUsd: keyUsage ?? 0,
        remainingUsd: effectiveRem,
        keyRemainingUsd: rawKeyRem,
        remainingPercent,
        status: effectiveRem <= 0 ? "exhausted" : "active",
        ...usageBreakdown,
        ...resetFields,
        ...accountFields,
        fetchedAt: Date.now(),
      };
    }

    if (totalCredits !== null && totalUsage !== null) {
      const spentUsd = totalUsage;
      const remainingUsd = Math.max(0, roundPrice(totalCredits - spentUsd));
      const remainingPercent = computeRemainingPercent(totalCredits, remainingUsd);
      return {
        available: true,
        source: "openrouter-credits",
        label: "OpenRouter Credits",
        unit: "USD",
        currencySymbol: "$",
        ...(isFreeTier ? { planName: "Free Tier" } : keyLabel ? { planName: keyLabel } : {}),
        limitUsd: totalCredits,
        spentUsd,
        remainingUsd,
        remainingPercent,
        status: remainingUsd <= 0 && totalCredits > 0 ? "exhausted" : "active",
        ...usageBreakdown,
        ...resetFields,
        ...accountFields,
        fetchedAt: Date.now(),
      };
    }

    if (keyData) {
      return {
        available: true,
        source: "openrouter-key",
        label: "OpenRouter Usage",
        unit: "USD",
        currencySymbol: "$",
        planName: isFreeTier ? "Free Tier" : keyLabel || "Unlimited key",
        limitUsd: null,
        spentUsd: keyUsage ?? 0,
        remainingUsd: null,
        remainingPercent: null,
        status: "active",
        ...usageBreakdown,
        ...resetFields,
        ...accountFields,
        fetchedAt: Date.now(),
      };
    }

    if (creditsRes && (creditsRes.status === 401 || creditsRes.status === 403)) {
      const errBody = await creditsRes.text().catch(() => "");
      return {
        available: false,
        fetchedAt: Date.now(),
        error: extractApiErrorMessage(errBody, creditsRes.status),
      };
    }

    const firstRejected =
      keyResult.status === "rejected"
        ? keyResult.reason
        : creditsResult.status === "rejected"
          ? creditsResult.reason
          : null;
    return {
      available: false,
      fetchedAt: Date.now(),
      error: firstRejected
        ? `Không lấy được quota từ OpenRouter: ${firstRejected instanceof Error ? firstRejected.message : String(firstRejected)}`
        : "Không lấy được thông tin credits/key từ OpenRouter.",
    };
  },
  pickTitleModel(models, sessionModel, fallback = "openai/gpt-5.4-mini") {
    const current = sessionModel.trim();
    if (current && OPENROUTER_FAST_TITLE_RE.test(current)) return current;
    const candidate = models.find((m) => OPENROUTER_FAST_TITLE_RE.test(m.id));
    return candidate?.id || current || models[0]?.id || fallback;
  },
};
