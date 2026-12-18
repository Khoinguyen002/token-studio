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
  extractPositiveContextWindow,
  finiteNonNegative,
  probeOpenAiBillingQuota,
  sanitizeClaudePricing,
  truncateDescription,
} from "../../claude-code/providers/shared.js";
import { loadStaliPricing } from "../../claude-code/providers/stali.js";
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

const STALI_NON_CHAT_MODEL_RE =
  /^(?:whisper|tts|dall-e|sora|kling|text-embedding|embedding|omni-moderation|moderation)|(?:^|\/)(?:st1|st2|video)\/|(?:[-_](?:realtime|transcribe|audio|image|stt|tts|voice|embedding))(?:$|-)/i;

const STALI_FAST_TIER_RE = /(?:flash|mini|nano|haiku|fast|lite)/i;

function inferVendorFromModelId(id: string): string | undefined {
  const unprefixed = id.replace(/^(?:free|req|stali|unc)\//i, "").trim().toLowerCase();
  if (/^(?:gpt-|o1|o3|o4)/.test(unprefixed)) return "OpenAI";
  if (unprefixed.startsWith("claude-")) return "Anthropic";
  if (unprefixed.startsWith("gemini-")) return "Google";
  if (unprefixed.startsWith("deepseek-")) return "DeepSeek";
  if (unprefixed.startsWith("qwen")) return "Qwen";
  if (unprefixed.startsWith("glm-")) return "Zhipu";
  if (unprefixed.startsWith("grok-")) return "xAI";
  if (unprefixed.startsWith("kimi-")) return "Moonshot";
  if (unprefixed.startsWith("minimax-")) return "MiniMax";
  return undefined;
}

function parseStaliInlinePricing(rec: Record<string, unknown>): OpenAiCompatModelPricing | undefined {
  if (!rec.pricing_vnd || typeof rec.pricing_vnd !== "object") return undefined;
  const pv = rec.pricing_vnd as Record<string, unknown>;
  const perMtok = finiteNonNegative(pv.per_mtok);
  const minPerRequest = finiteNonNegative(pv.min_per_request);
  if (perMtok !== undefined) {
    return sanitizeClaudePricing({
      inputPerMillion: perMtok,
      outputPerMillion: perMtok,
      cacheReadPerMillion: perMtok,
      cacheWritePerMillion: perMtok,
      ...(minPerRequest !== undefined ? { minChargePerCall: minPerRequest } : {}),
      currency: "VND",
      source: "api",
      sourceLabel: "Stali",
      providerId: "stali",
    }) as OpenAiCompatModelPricing | undefined;
  }
  const perRequest = finiteNonNegative(pv.per_request);
  if (perRequest !== undefined) {
    return sanitizeClaudePricing({
      perRequest,
      currency: "VND",
      source: "api",
      sourceLabel: "Stali",
      providerId: "stali",
    }) as OpenAiCompatModelPricing | undefined;
  }
  return undefined;
}

function isSupportedStaliItem(rec: Record<string, unknown>, id: string): boolean {
  const hasEndpoints =
    Array.isArray(rec.supported_endpoint_types) && rec.supported_endpoint_types.length > 0;
  if (hasEndpoints) {
    const eps = (rec.supported_endpoint_types as unknown[]).map((e) =>
      String(e).trim().toLowerCase(),
    );
    if (!eps.includes("openai-response") && !eps.includes("openai")) {
      return false;
    }
  }
  const arch =
    rec.architecture && typeof rec.architecture === "object"
      ? (rec.architecture as Record<string, unknown>)
      : null;
  if (arch && Array.isArray(arch.output_modalities) && arch.output_modalities.length > 0) {
    if (!arch.output_modalities.some((m) => String(m).trim().toLowerCase() === "text")) {
      return false;
    }
  }
  if (!hasEndpoints && STALI_NON_CHAT_MODEL_RE.test(id)) {
    return false;
  }
  return true;
}

function staliSortRank(id: string): [number, number] {
  const lower = id.toLowerCase();
  const slashIdx = lower.indexOf("/");
  if (slashIdx === -1) {
    if (/^(?:gpt-|o1|o3|o4)/.test(lower)) return [0, 0];
    if (lower.startsWith("claude-")) return [1, 0];
    if (lower.startsWith("gemini-")) return [1, 1];
    if (lower.startsWith("deepseek-")) return [1, 2];
    if (lower.startsWith("glm-")) return [1, 3];
    if (lower.startsWith("qwen")) return [1, 4];
    if (lower.startsWith("grok-")) return [1, 5];
    if (lower.startsWith("kimi-")) return [1, 6];
    if (lower.startsWith("minimax-")) return [1, 7];
    return [1, 8];
  }
  if (lower.startsWith("free/")) return [2, 0];
  if (lower.startsWith("req/")) return [3, 0];
  if (lower.startsWith("stali/")) return [3, 1];
  if (lower.startsWith("unc/")) return [3, 2];
  return [3, 3];
}

export const staliAdapter: OpenAiCompatGatewayAdapter = {
  id: "stali",
  label: "Stali",
  description: "Stali AI Gateway (OpenAI Responses API, bảng giá ST / VND)",
  defaultBaseUrl: "https://api.stali.vn/v1",
  domains: ["stali.vn"],
  // Keep bare "stali" mapped to claude-code in SubagentManager for backward compatibility.
  aliases: ["stali-openai", "stali-codex"],
  tokenPlaceholder: "sk-stali-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: true,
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
      inferOpenAiCompatModelMeta("gpt-5.4", "GPT-5.4", { providerId: "stali", vendor: "OpenAI" }),
      inferOpenAiCompatModelMeta("gpt-6.3-astra", "GPT 6.3 Astra", {
        providerId: "stali",
        vendor: "OpenAI",
      }),
      inferOpenAiCompatModelMeta("claude-sonnet-5-5", "Claude Sonnet 5.5", {
        providerId: "stali",
        vendor: "Anthropic",
      }),
      inferOpenAiCompatModelMeta("deepseek-v4.1-flash", "DeepSeek V4.1 Flash", {
        providerId: "stali",
        vendor: "DeepSeek",
        tier: "fast",
      }),
      inferOpenAiCompatModelMeta("glm-5.4", "GLM-5.4", { providerId: "stali", vendor: "Zhipu" }),
    ];
  },
  async testConnection(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatTestResult> {
    const startedAt = Date.now();
    // Stali `/v1/models` is public; validate the key against `/v1/dashboard/billing/subscription`.
    const rootBaseUrl = normalizeClaudeBaseUrl(ctx.baseUrl);
    const endpoint = `${rootBaseUrl}/v1/dashboard/billing/subscription`;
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
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Stali API Key. ${extractApiErrorMessage(errBody, res.status)}`,
        };
      }

      if (res.ok) {
        return {
          ok: true,
          latencyMs,
          httpStatus: res.status,
          message: "Xác thực Stali thành công.",
        };
      }

      if (res.status === 404 || res.status === 405 || res.status === 501) {
        const { testResult } = await probeStandardOpenAiModelsEndpoint(ctx);
        return testResult;
      }

      const errBody = await res.text().catch(() => "");
      return {
        ok: false,
        latencyMs,
        httpStatus: res.status,
        error: extractApiErrorMessage(errBody, res.status),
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
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Stali API Key.`,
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
        if (!id || seen.has(id) || !isSupportedStaliItem(rec, id)) continue;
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

        let supportsReasoningEffort: boolean | undefined;
        if (typeof caps?.reasoning === "boolean") {
          supportsReasoningEffort = caps.reasoning;
        } else if (Array.isArray(rec.supported_parameters) && rec.supported_parameters.length > 0) {
          const params = rec.supported_parameters.map((p) => String(p).trim().toLowerCase());
          supportsReasoningEffort =
            params.includes("reasoning") ||
            params.includes("include_reasoning") ||
            params.includes("reasoning_effort");
        }

        const vendor =
          typeof rec.vendor === "string" && rec.vendor.trim()
            ? rec.vendor.trim()
            : inferVendorFromModelId(id);
        const description = truncateDescription(rec.description);
        const pricing = parseStaliInlinePricing(rec);

        parsed.push(
          inferOpenAiCompatModelMeta(id, label, {
            providerId: "stali",
            ...(vendor ? { vendor } : {}),
            tier: STALI_FAST_TIER_RE.test(id) ? "fast" : "flagship",
            ...(description ? { description } : {}),
            ...(explicitCtx !== undefined ? { contextWindow: explicitCtx } : {}),
            ...(supportsVision !== undefined ? { supportsVision } : {}),
            ...(supportsReasoningEffort !== undefined ? { supportsReasoningEffort } : {}),
            ...(pricing ? { pricing } : {}),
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
          error: "Stali /v1/models không trả về OpenAI Responses model khả dụng nào.",
        };
      }

      if (parsed.some((m) => !m.pricing)) {
        const webPricing = await loadStaliPricing({
          fetchImpl: ctx.fetchImpl,
          pricingPageUrlOverride: ctx.pricingPageUrlOverride,
        });
        if (webPricing.size > 0) {
          for (const model of parsed) {
            const match = webPricing.get(model.id.toLowerCase());
            if (!match) continue;
            if (!model.pricing) {
              model.pricing = { ...match.pricing } as OpenAiCompatModelPricing;
            }
            if (!explicitContextIds.has(model.id) && match.contextWindow) {
              model.contextWindow = match.contextWindow;
            }
          }
        }
      }

      parsed.sort((a, b) => {
        const [aGroup, aSub] = staliSortRank(a.id);
        const [bGroup, bSub] = staliSortRank(b.id);
        return aGroup - bGroup || aSub - bSub;
      });

      let hasApi = false;
      let hasWeb = false;
      let pricedModelsCount = 0;
      for (const m of parsed) {
        if (!m.pricing) continue;
        pricedModelsCount += 1;
        if (m.pricing.source === "api") hasApi = true;
        else if (
          m.pricing.source === "web" ||
          m.pricing.source === "stali-web" ||
          m.pricing.source === "gamikey-web"
        ) {
          hasWeb = true;
        }
      }
      const pricingSource = hasApi && hasWeb ? "mixed" : hasApi ? "api" : hasWeb ? "web" : null;

      return {
        ok: true,
        models: parsed,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        pricingSource,
        pricingSourceLabel: pricedModelsCount > 0 ? "Stali" : null,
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
    return probeOpenAiBillingQuota(
      {
        baseUrl: normalizeClaudeBaseUrl(ctx.baseUrl),
        authToken: ctx.apiKey,
        authHeaderMode: "bearer",
        extraHeaders: ctx.extraHeaders,
        fetchImpl: ctx.fetchImpl,
        onRateLimit: ctx.onRateLimit,
      },
      "Stali Subscription",
    );
  },
  pickTitleModel(models, sessionModel, fallback = "deepseek-v4.1-flash") {
    return pickDefaultOpenAiCompatTitleModel(models, sessionModel, fallback);
  },
};
