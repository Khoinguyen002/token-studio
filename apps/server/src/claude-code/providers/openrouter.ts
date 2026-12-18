import {
  inferClaudeModelMeta,
  normalizeClaudeBaseUrl,
  type ClaudeCodeFetchModelsResult,
  type ClaudeCodeModelOption,
  type ClaudeCodeQuota,
} from "@studio/protocol";
import {
  buildAuthHeaders,
  CLAUDE_HTTP_TIMEOUT_MS,
  CLAUDE_QUOTA_TIMEOUT_MS,
  computeRemainingPercent,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  finiteNumberOrNull,
  parseModelsPayloadDetailed,
  parseRetryAfterMs,
  roundPrice,
  sanitizeExtraHeaders,
  summarizeFetchPricing,
} from "./shared.js";
import type { ClaudeGatewayAdapter, ClaudeGatewayContext } from "./types.js";

const OPENROUTER_CLAUDE_ID_RE = /^(?:anthropic\/)?claude-/i;
const OPENROUTER_HAIKU_RE = /^(?:anthropic\/)?claude[-_.\s\d]*haiku/i;
const VERSION_RE = /(\d+)[._-](\d+)/;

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

function haikuRank(id: string): number {
  const m = VERSION_RE.exec(id);
  if (!m) return 0;
  return Number(m[1]) * 100 + Number(m[2]);
}

export const openrouterAdapter: ClaudeGatewayAdapter = {
  id: "openrouter",
  label: "OpenRouter",
  description: "OpenRouter Anthropic-compatible API (/api/v1, credits + scoped keys)",
  defaultBaseUrl: "https://openrouter.ai/api",
  defaultAuthMode: "auth-token",
  domains: ["openrouter.ai"],
  aliases: ["openrouter"],
  tokenPlaceholder: "sk-or-v1-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: true,
    webPricing: false,
    balanceQuota: true,
    webSearch: false,
    customHeaders: true,
  },
  matchesHost(hostname: string) {
    return domainMatchesHost(this.domains, hostname);
  },
  normalizeBaseUrl(raw: string): string {
    const base = normalizeClaudeBaseUrl(raw);
    if (!base) return "";
    try {
      const parsed = new URL(base);
      const host = parsed.hostname.toLowerCase();
      if (
        (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) &&
        (parsed.pathname === "" || parsed.pathname === "/")
      ) {
        return `${parsed.origin}/api`;
      }
    } catch {
      // ignore invalid URL; validator handles it cleanly
    }
    return base;
  },
  getExtraHeaders() {
    return sanitizeExtraHeaders({
      "http-referer": "https://token-studio.local",
      "x-title": "K Studio",
    });
  },
  getStarterModels() {
    return [
      inferClaudeModelMeta("anthropic/claude-sonnet-4", "Claude Sonnet 4"),
      inferClaudeModelMeta("anthropic/claude-opus-4", "Claude Opus 4"),
      inferClaudeModelMeta("anthropic/claude-haiku-4.5", "Claude Haiku 4.5"),
    ];
  },
  async fetchModels(ctx: ClaudeGatewayContext): Promise<ClaudeCodeFetchModelsResult> {
    const startedAt = Date.now();
    const endpoint = `${ctx.baseUrl}/v1/models`;
    const headers = buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders, {
      includeAnthropicVersion: false,
    });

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

      const payload = (await res.json()) as unknown;
      const parsed = parseModelsPayloadDetailed(payload, {
        sourceLabel: "OpenRouter",
        providerId: "openrouter",
        filterItem: isTextOutputModel,
        // Conservative effort support: only enable CLI `--effort` for Claude models
        // or explicit reasoning_efforts; never infer CLI effort directly from OpenRouter `reasoning`.
        resolveEffort: (_rec, base, explicitEfforts) => {
          if (explicitEfforts && explicitEfforts.length > 0) {
            return {
              supportsEffort: true,
              thinkingLevels: explicitEfforts,
              defaultThinkingLevel:
                base.defaultThinkingLevel &&
                explicitEfforts.some((l) => l.value === base.defaultThinkingLevel)
                  ? base.defaultThinkingLevel
                  : (explicitEfforts.find((l) => l.value === "medium")?.value ??
                    explicitEfforts[0]!.value),
            };
          }
          if (OPENROUTER_CLAUDE_ID_RE.test(base.id)) {
            return {
              supportsEffort: base.supportsEffort,
              thinkingLevels: base.thinkingLevels,
              defaultThinkingLevel: base.defaultThinkingLevel,
            };
          }
          return {
            supportsEffort: false,
            thinkingLevels: [],
            defaultThinkingLevel: undefined,
          };
        },
      });

      if (parsed.models.length === 0) {
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: "OpenRouter /v1/models không trả về text model khả dụng nào.",
        };
      }

      const claudeFirst: ClaudeCodeModelOption[] = [];
      const others: ClaudeCodeModelOption[] = [];
      for (const m of parsed.models) {
        if (OPENROUTER_CLAUDE_ID_RE.test(m.id)) claudeFirst.push(m);
        else others.push(m);
      }
      const models = [...claudeFirst, ...others];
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
  },
  async fetchBalance(ctx: ClaudeGatewayContext): Promise<ClaudeCodeQuota> {
    const headers = buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders, {
      includeAnthropicVersion: false,
    });

    const [keyResult, creditsResult] = await Promise.allSettled([
      fetchNoRedirect(ctx.fetchImpl, `${ctx.baseUrl}/v1/key`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS),
      }),
      fetchNoRedirect(ctx.fetchImpl, `${ctx.baseUrl}/v1/credits`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(CLAUDE_QUOTA_TIMEOUT_MS),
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

    // Priority 1: Scoped key has an explicit numeric limit (note: 0 is distinct from null!).
    const keyLimit = keyData ? finiteNumberOrNull(keyData.limit) : null;
    const keyUsage = keyData ? (finiteNumberOrNull(keyData.usage) ?? 0) : null;
    const keyRemainingExplicit = keyData ? finiteNumberOrNull(keyData.limit_remaining) : null;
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

    // Optional account-credit cap check: if account credits exist and are even smaller than key remaining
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
        ...resetFields,
        ...accountFields,
        fetchedAt: Date.now(),
      };
    }

    // Priority 2: Unlimited/un-capped key (`limit === null`) -> show account credits if readable.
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
        ...resetFields,
        ...accountFields,
        fetchedAt: Date.now(),
      };
    }

    // Priority 3: `/v1/key` succeeded with `limit === null`, `/v1/credits` unavailable (e.g. 403 non-management key).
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
  pickTitleModel(models, sessionModel, fallback = "anthropic/claude-sonnet-4.6") {
    const current = sessionModel.trim();
    if (current && OPENROUTER_HAIKU_RE.test(current)) return current;
    const candidates = models
      .filter((m) => OPENROUTER_HAIKU_RE.test(m.id))
      .sort((a, b) => haikuRank(b.id) - haikuRank(a.id));
    return candidates[0]?.id || current || fallback;
  },
};
