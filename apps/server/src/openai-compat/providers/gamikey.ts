import {
  inferOpenAiCompatModelMeta,
  normalizeClaudeBaseUrl,
  normalizeOpenAiCompatBaseUrl,
  type OpenAiCompatFetchModelsResult,
  type OpenAiCompatModelOption,
  type OpenAiCompatModelPricing,
  type OpenAiCompatQuota,
  type OpenAiCompatTestResult,
} from "@studio/protocol";
import {
  loadGamikeyPricing,
  probeGamikeyNativeBalance,
} from "../../claude-code/providers/gamikey.js";
import {
  extractPositiveContextWindow,
  probeOpenAiBillingQuota,
  truncateDescription,
} from "../../claude-code/providers/shared.js";
import {
  buildOpenAiAuthHeaders,
  domainMatchesHost,
  extractApiErrorMessage,
  extractRawModelList,
  fetchNoRedirect,
  OPENAI_COMPAT_HTTP_TIMEOUT_MS,
  OPENAI_COMPAT_QUOTA_TIMEOUT_MS,
  pickDefaultOpenAiCompatTitleModel,
  probeStandardOpenAiModelsEndpoint,
} from "./shared.js";
import type { OpenAiCompatGatewayAdapter, OpenAiCompatGatewayContext } from "./types.js";

const GAMIKEY_NON_CHAT_MODEL_RE =
  /^(?:whisper|tts|dall-e|sora|kling|text-embedding|embedding|omni-moderation|moderation)|(?:[-_](?:realtime|transcribe|audio|image|imagine|stt|tts|voice|embedding))(?:$|-)/i;

const GAMIKEY_FAST_TIER_RE = /(?:flash|mini|nano|haiku|fast|lite)/i;

function inferGamikeyVendor(id: string): string | undefined {
  const lower = id.trim().toLowerCase();
  if (/^(?:gpt-|o1|o3|o4)/.test(lower)) return "OpenAI";
  if (lower.startsWith("claude-")) return "Anthropic";
  if (lower.startsWith("gemini-")) return "Google";
  if (lower.startsWith("deepseek-")) return "DeepSeek";
  if (lower.startsWith("qwen")) return "Qwen";
  if (lower.startsWith("glm-")) return "Zhipu";
  if (lower.startsWith("grok-")) return "xAI";
  if (lower.startsWith("kimi-")) return "Moonshot";
  if (lower.startsWith("minimax-")) return "MiniMax";
  return undefined;
}

function isSupportedGamikeyItem(rec: Record<string, unknown>, id: string): boolean {
  const arch =
    rec.architecture && typeof rec.architecture === "object"
      ? (rec.architecture as Record<string, unknown>)
      : null;
  if (arch && Array.isArray(arch.output_modalities) && arch.output_modalities.length > 0) {
    if (!arch.output_modalities.some((m) => String(m).trim().toLowerCase() === "text")) {
      return false;
    }
  }
  return !GAMIKEY_NON_CHAT_MODEL_RE.test(id);
}

function gamikeySortRank(id: string): number {
  const lower = id.toLowerCase();
  if (/^(?:gpt-|o1|o3|o4)/.test(lower)) return 0;
  if (lower.startsWith("claude-")) return 1;
  if (lower.startsWith("gemini-")) return 2;
  if (lower.startsWith("deepseek-")) return 3;
  if (lower.startsWith("glm-")) return 4;
  if (lower.startsWith("qwen")) return 5;
  return 6;
}

export const gamikeyAdapter: OpenAiCompatGatewayAdapter = {
  id: "gamikey",
  label: "Gamikey",
  description: "Gamikey AI Gateway (OpenAI Responses API, giá & balance USD)",
  defaultBaseUrl: "https://ai.gamikey.com/v1",
  domains: ["gamikey.com"],
  // Keep bare "gamikey" mapped to claude-code in SubagentManager for backward compatibility.
  aliases: ["gamikey-openai", "gamikey-codex"],
  tokenPlaceholder: "sk-gk-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    balanceQuota: true,
    nightDiscount: false,
    webSearch: true,
    customHeaders: false,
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
      if (
        domainMatchesHost(this.domains, host) &&
        (parsed.pathname === "" || parsed.pathname === "/")
      ) {
        return `${parsed.origin}/v1`;
      }
    } catch {
      // validator handles malformed URL
    }
    return base;
  },
  getStarterModels(): OpenAiCompatModelOption[] {
    return [
      inferOpenAiCompatModelMeta("gpt-5.5", "GPT-5.5", { providerId: "gamikey", vendor: "OpenAI" }),
      inferOpenAiCompatModelMeta("gpt-6.3-astra", "GPT-6.3 Astra", {
        providerId: "gamikey",
        vendor: "OpenAI",
      }),
      inferOpenAiCompatModelMeta("claude-sonnet-5-5", "Claude Sonnet 5.5", {
        providerId: "gamikey",
        vendor: "Anthropic",
      }),
      inferOpenAiCompatModelMeta("gemini-4-argon", "Gemini 4 Argon", {
        providerId: "gamikey",
        vendor: "Google",
      }),
      inferOpenAiCompatModelMeta("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
        providerId: "gamikey",
        vendor: "DeepSeek",
        tier: "fast",
      }),
    ];
  },
  async testConnection(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatTestResult> {
    const startedAt = Date.now();
    // Gamikey `/v1/models` is public; validate the key against `/v1/gamikey/balance` (or billing subscription fallback).
    const rootBaseUrl = normalizeClaudeBaseUrl(ctx.baseUrl);
    const headers = buildOpenAiAuthHeaders(ctx.apiKey, ctx.extraHeaders);

    try {
      const balRes = await fetchNoRedirect(ctx.fetchImpl, `${rootBaseUrl}/v1/gamikey/balance`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(OPENAI_COMPAT_QUOTA_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;

      if (balRes.status === 401 || balRes.status === 403) {
        const errBody = await balRes.text().catch(() => "");
        return {
          ok: false,
          latencyMs,
          httpStatus: balRes.status,
          error: `Xác thực thất bại (HTTP ${balRes.status}). Kiểm tra lại Gamikey API Key. ${extractApiErrorMessage(errBody, balRes.status)}`,
        };
      }
      if (balRes.ok) {
        return {
          ok: true,
          latencyMs,
          httpStatus: balRes.status,
          message: "Xác thực Gamikey thành công.",
        };
      }

      if (balRes.status === 404 || balRes.status === 405 || balRes.status === 501) {
        const subRes = await fetchNoRedirect(
          ctx.fetchImpl,
          `${rootBaseUrl}/v1/dashboard/billing/subscription`,
          {
            method: "GET",
            headers,
            signal: AbortSignal.timeout(OPENAI_COMPAT_QUOTA_TIMEOUT_MS),
          },
        );
        const subLatencyMs = Date.now() - startedAt;
        if (subRes.status === 401 || subRes.status === 403) {
          const errBody = await subRes.text().catch(() => "");
          return {
            ok: false,
            latencyMs: subLatencyMs,
            httpStatus: subRes.status,
            error: `Xác thực thất bại (HTTP ${subRes.status}). Kiểm tra lại Gamikey API Key. ${extractApiErrorMessage(errBody, subRes.status)}`,
          };
        }
        if (subRes.ok) {
          return {
            ok: true,
            latencyMs: subLatencyMs,
            httpStatus: subRes.status,
            message: "Xác thực Gamikey thành công.",
          };
        }
        if (subRes.status === 404 || subRes.status === 405 || subRes.status === 501) {
          const { testResult } = await probeStandardOpenAiModelsEndpoint(ctx);
          return testResult;
        }
        const errBody = await subRes.text().catch(() => "");
        return {
          ok: false,
          latencyMs: subLatencyMs,
          httpStatus: subRes.status,
          error: extractApiErrorMessage(errBody, subRes.status),
        };
      }

      const errBody = await balRes.text().catch(() => "");
      return {
        ok: false,
        latencyMs,
        httpStatus: balRes.status,
        error: extractApiErrorMessage(errBody, balRes.status),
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
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Gamikey API Key.`,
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
      const explicitContextIds = new Set<string>();

      for (const rec of rawItems) {
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        if (!id || seen.has(id) || !isSupportedGamikeyItem(rec, id)) continue;
        seen.add(id);

        const label =
          typeof rec.name === "string" && rec.name.trim()
            ? rec.name.trim()
            : typeof rec.display_name === "string" && rec.display_name.trim()
              ? rec.display_name.trim()
              : id;
        const explicitCtx = extractPositiveContextWindow(rec);
        if (explicitCtx !== undefined) {
          explicitContextIds.add(id);
        }

        const caps =
          rec.capabilities && typeof rec.capabilities === "object"
            ? (rec.capabilities as Record<string, unknown>)
            : null;
        const arch =
          rec.architecture && typeof rec.architecture === "object"
            ? (rec.architecture as Record<string, unknown>)
            : null;

        let supportsVision: boolean | undefined;
        if (typeof caps?.vision === "boolean") {
          supportsVision = caps.vision;
        } else if (arch && Array.isArray(arch.input_modalities)) {
          supportsVision = arch.input_modalities.some(
            (m) => String(m).trim().toLowerCase() === "image",
          );
        }

        // Gamikey omits "reasoning" from `supported_parameters` even on GPT-5/6; keep enabled unless explicitly false.
        const supportsReasoningEffort = caps?.reasoning === false ? false : true;
        const vendor =
          typeof rec.vendor === "string" && rec.vendor.trim()
            ? rec.vendor.trim()
            : inferGamikeyVendor(id);
        const description = truncateDescription(rec.description);

        parsed.push(
          inferOpenAiCompatModelMeta(id, label, {
            providerId: "gamikey",
            ...(vendor ? { vendor } : {}),
            tier: GAMIKEY_FAST_TIER_RE.test(id) ? "fast" : "flagship",
            ...(description ? { description } : {}),
            ...(explicitCtx !== undefined ? { contextWindow: explicitCtx } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
            supportsReasoningEffort,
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
          error: "Gamikey /v1/models không trả về chat model khả dụng nào.",
        };
      }

      const webPricing = await loadGamikeyPricing({
        fetchImpl: ctx.fetchImpl,
        pricingPageUrlOverride: ctx.pricingPageUrlOverride,
      });
      if (webPricing.size > 0) {
        for (const model of parsed) {
          const match = webPricing.get(model.id.toLowerCase());
          if (!match) continue;
          model.pricing = { ...match.pricing } as OpenAiCompatModelPricing;
          if (!explicitContextIds.has(model.id) && match.contextWindow) {
            model.contextWindow = match.contextWindow;
          }
        }
      }

      parsed.sort((a, b) => gamikeySortRank(a.id) - gamikeySortRank(b.id));
      const pricedModelsCount = parsed.filter((m) => Boolean(m.pricing)).length;

      return {
        ok: true,
        models: parsed,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        pricingSource: pricedModelsCount > 0 ? "web" : null,
        pricingSourceLabel: pricedModelsCount > 0 ? "Gamikey" : null,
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
    const claudeCtx = {
      baseUrl: normalizeClaudeBaseUrl(ctx.baseUrl),
      authToken: ctx.apiKey,
      authHeaderMode: "bearer" as const,
      extraHeaders: ctx.extraHeaders,
      fetchImpl: ctx.fetchImpl,
      onRateLimit: ctx.onRateLimit,
    };
    const native = await probeGamikeyNativeBalance(claudeCtx);
    if (native.quota) return native.quota;
    return probeOpenAiBillingQuota(claudeCtx, "Gamikey Subscription");
  },
  pickTitleModel(models, sessionModel, fallback = "deepseek-v4.1-flash") {
    return pickDefaultOpenAiCompatTitleModel(models, sessionModel, fallback);
  },
};
