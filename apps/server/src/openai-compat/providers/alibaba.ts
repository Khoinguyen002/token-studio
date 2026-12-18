import {
  getDefaultAlibabaCompatModels,
  inferOpenAiCompatModelMeta,
  mergeLiveTokenPlanModels,
  normalizeOpenAiCompatBaseUrl,
  TOKEN_PLAN_ENDPOINTS,
  type OpenAiCompatFetchModelsResult,
  type OpenAiCompatModelOption,
  type OpenAiCompatQuota,
  type OpenAiCompatTestResult,
} from "@studio/protocol";
import {
  buildOpenAiAuthHeaders,
  domainMatchesHost,
  extractApiErrorMessage,
  extractRawModelList,
  fetchNoRedirect,
  OPENAI_COMPAT_HTTP_TIMEOUT_MS,
  pickDefaultOpenAiCompatTitleModel,
} from "./shared.js";
import type { OpenAiCompatGatewayAdapter, OpenAiCompatGatewayContext } from "./types.js";

function toAlibabaCompatOption(m: ReturnType<typeof mergeLiveTokenPlanModels>["chatModels"][number]): OpenAiCompatModelOption {
  return inferOpenAiCompatModelMeta(m.id, m.label, {
    vendor: m.vendor,
    tier: m.tier,
    description: m.notes,
    contextWindow: m.contextWindow,
    supportsVision: m.capabilities.includes("vision"),
    supportsReasoningEffort: m.capabilities.includes("reasoning"),
    nightDiscountPercent: m.nightDiscountPercent,
    source: m.source ?? "live",
  });
}

async function fetchAlibabaModelsInternal(
  ctx: OpenAiCompatGatewayContext,
): Promise<{
  fetchResult: OpenAiCompatFetchModelsResult;
  testResult: OpenAiCompatTestResult;
}> {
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

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      const error = extractApiErrorMessage(errBody, res.status);
      return {
        fetchResult: { ok: false, models: [], latencyMs, httpStatus: res.status, error },
        testResult: { ok: false, latencyMs, httpStatus: res.status, error },
      };
    }

    const payload = (await res.json().catch(() => null)) as unknown;
    const rawItems = extractRawModelList(payload);
    const liveIds = rawItems
      .map((rec) => ({
        id: typeof rec.id === "string" ? rec.id.trim() : "",
        created:
          typeof rec.created === "number" && Number.isFinite(rec.created)
            ? rec.created
            : undefined,
      }))
      .filter((item) => Boolean(item.id));

    const merged = mergeLiveTokenPlanModels(liveIds);
    const models = merged.chatModels.map(toAlibabaCompatOption);
    return {
      fetchResult: {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
      },
      testResult: {
        ok: true,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        modelCount: models.length,
        discoveredModelsCount: models.length,
        message: `Kết nối Alibaba Token Plan thành công (${models.length} models).`,
      },
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const error = `Lỗi kết nối ${ctx.baseUrl}: ${err instanceof Error ? err.message : String(err)}`;
    return {
      fetchResult: { ok: false, models: [], latencyMs, error },
      testResult: { ok: false, latencyMs, error },
    };
  }
}

export const alibabaAdapter: OpenAiCompatGatewayAdapter = {
  id: "alibaba",
  label: "Alibaba Token Plan",
  description: "Alibaba Cloud Model Studio Coding Plan (Responses API + Night Discount)",
  defaultBaseUrl: TOKEN_PLAN_ENDPOINTS.openaiBaseUrl,
  domains: [
    "maas.aliyuncs.com",
    "dashscope.aliyuncs.com",
    "dashscope-intl.aliyuncs.com",
    "coding-intl.dashscope.aliyuncs.com",
  ],
  aliases: ["alibaba", "token-plan", "token_plan", "dashscope"],
  tokenPlaceholder: "sk-sp-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    balanceQuota: false,
    nightDiscount: true,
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
      if (domainMatchesHost(this.domains, host) && (parsed.pathname === "" || parsed.pathname === "/")) {
        return domainMatchesHost(["maas.aliyuncs.com"], host)
          ? `${parsed.origin}/compatible-mode/v1`
          : `${parsed.origin}/v1`;
      }
    } catch {
      // validator handles invalid URL
    }
    return base;
  },
  getStarterModels() {
    return getDefaultAlibabaCompatModels();
  },
  async testConnection(ctx) {
    const { testResult } = await fetchAlibabaModelsInternal(ctx);
    return testResult;
  },
  async fetchModels(ctx) {
    const { fetchResult } = await fetchAlibabaModelsInternal(ctx);
    return fetchResult;
  },
  async fetchBalance(): Promise<OpenAiCompatQuota> {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  },
  pickTitleModel(models, sessionModel) {
    const preferred = ["deepseek-v4.1-flash", "qwen3.8-flash", "qwen3.6-plus"];
    for (const id of preferred) {
      if (models.some((m) => m.id === id)) return id;
    }
    return pickDefaultOpenAiCompatTitleModel(models, sessionModel, "qwen3.8-flash");
  },
};
