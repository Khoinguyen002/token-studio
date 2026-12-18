import {
  mergeLiveTokenPlanModels,
  normalizeClaudeBaseUrl,
  resolveEffortSpec,
  toEffortOptions,
  TOKEN_PLAN_ENDPOINTS,
  TOKEN_PLAN_MODELS,
  type ClaudeCodeFetchModelsResult,
  type ClaudeCodeModelOption,
  type ClaudeCodeQuota,
  type TokenPlanModel,
} from "@studio/protocol";
import {
  buildAuthHeaders,
  CLAUDE_HTTP_TIMEOUT_MS,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  pickDefaultClaudeTitleModel,
} from "./shared.js";
import type { ClaudeGatewayAdapter, ClaudeGatewayContext } from "./types.js";

const ALIBABA_CLAUDE_DOMAINS = [
  "maas.aliyuncs.com",
  "dashscope.aliyuncs.com",
  "dashscope-intl.aliyuncs.com",
  "coding-intl.dashscope.aliyuncs.com",
] as const;

const ALIBABA_FAST_TITLE_PREFERENCE = [
  "deepseek-v4.1-flash",
  "qwen3.8-flash",
  "qwen3.6-flash",
  "qwen3.7-plus",
];

function toAlibabaClaudeModel(m: TokenPlanModel): ClaudeCodeModelOption {
  const spec = resolveEffortSpec({
    modelId: m.id,
    engine: "claude-code",
    providerId: "alibaba",
  });
  return {
    id: m.id,
    label: m.label,
    ...(m.notes ? { description: m.notes } : {}),
    ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
    supportsEffort: spec.supported,
    thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
    ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
  };
}

function extractAlibabaModelIds(payload: unknown): Array<{ id: string; created?: number }> {
  const obj =
    payload && typeof payload === "object"
      ? (payload as { data?: unknown; models?: unknown })
      : null;
  const rawList = Array.isArray(obj?.data)
    ? obj.data
    : Array.isArray(obj?.models)
      ? obj.models
      : [];
  const out: Array<{ id: string; created?: number }> = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    out.push({
      id,
      ...(typeof rec.created === "number" && Number.isFinite(rec.created)
        ? { created: rec.created }
        : {}),
    });
  }
  return out;
}

export const alibabaAdapter: ClaudeGatewayAdapter = {
  id: "alibaba",
  label: "Alibaba Token Plan",
  description: "Alibaba Cloud Model Studio Token Plan (/apps/anthropic, Qwen/GLM/DeepSeek)",
  defaultBaseUrl: TOKEN_PLAN_ENDPOINTS.anthropicBaseUrl,
  defaultAuthMode: "auth-token",
  domains: ALIBABA_CLAUDE_DOMAINS,
  // Keep bare "alibaba", "token-plan", and "dashscope" mapped to OpenAI Compat (`codex`).
  aliases: ["alibaba-anthropic", "alibaba-claude", "dashscope-anthropic"],
  tokenPlaceholder: "sk-sp-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    webPricing: false,
    balanceQuota: false,
    webSearch: false,
    customHeaders: false,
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
      const pathLower = parsed.pathname.toLowerCase();
      if (
        domainMatchesHost(this.domains, host) &&
        (pathLower === "" || pathLower === "/" || pathLower === "/apps" || pathLower === "/apps/")
      ) {
        return `${parsed.origin}/apps/anthropic`;
      }
    } catch {
      // validator handles invalid URLs cleanly
    }
    return base;
  },
  getStarterModels(): ClaudeCodeModelOption[] {
    return [
      ...TOKEN_PLAN_MODELS.filter((m) => m.id !== "auto"),
      ...TOKEN_PLAN_MODELS.filter((m) => m.id === "auto"),
    ].map(toAlibabaClaudeModel);
  },
  async fetchModels(ctx: ClaudeGatewayContext): Promise<ClaudeCodeFetchModelsResult> {
    const startedAt = Date.now();
    const endpoint = `${ctx.baseUrl}/v1/models`;
    const headers = buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders);

    try {
      let res = await fetchNoRedirect(ctx.fetchImpl, endpoint, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(CLAUDE_HTTP_TIMEOUT_MS),
      });

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          models: [],
          latencyMs: Date.now() - startedAt,
          httpStatus: res.status,
          error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Alibaba Token Plan API Key.`,
        };
      }

      // Some Alibaba Token Plan Anthropic endpoints only expose models on the same-origin OpenAI path.
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        let parsedUrl: URL | null = null;
        try {
          parsedUrl = new URL(ctx.baseUrl);
        } catch {
          parsedUrl = null;
        }
        if (
          parsedUrl &&
          domainMatchesHost(ALIBABA_CLAUDE_DOMAINS, parsedUrl.hostname) &&
          parsedUrl.pathname.replace(/\/+$/, "").toLowerCase().endsWith("/apps/anthropic")
        ) {
          const host = parsedUrl.hostname.toLowerCase();
          const openAiModelsUrl =
            host === "coding-intl.dashscope.aliyuncs.com"
              ? `${parsedUrl.origin}/v1/models`
              : `${parsedUrl.origin}/compatible-mode/v1/models`;
          res = await fetchNoRedirect(ctx.fetchImpl, openAiModelsUrl, {
            method: "GET",
            headers: buildAuthHeaders(ctx.authToken, ctx.authHeaderMode, ctx.extraHeaders, {
              includeAnthropicVersion: false,
            }),
            signal: AbortSignal.timeout(CLAUDE_HTTP_TIMEOUT_MS),
          });
          if (res.status === 401 || res.status === 403) {
            return {
              ok: false,
              models: [],
              latencyMs: Date.now() - startedAt,
              httpStatus: res.status,
              error: `Xác thực thất bại (HTTP ${res.status}). Kiểm tra lại Alibaba Token Plan API Key.`,
            };
          }
        }
      }

      const latencyMs = Date.now() - startedAt;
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
      const liveIds = extractAlibabaModelIds(payload);
      const merged = mergeLiveTokenPlanModels(liveIds);
      const models = merged.chatModels.map(toAlibabaClaudeModel);
      if (models.length === 0) {
        return {
          ok: false,
          models: [],
          latencyMs,
          httpStatus: res.status,
          error: "Alibaba Token Plan không trả về chat model khả dụng nào.",
        };
      }

      return {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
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
  async fetchBalance(): Promise<ClaudeCodeQuota> {
    return {
      available: false,
      unsupported: true,
      label:
        "Alibaba Token Plan hiện không mở API đọc số dư — theo dõi tiêu thụ trực tiếp trên Model Studio Console (Night Discount giảm giá theo khung giờ).",
      fetchedAt: Date.now(),
    };
  },
  pickTitleModel(models, sessionModel, fallback = "qwen3.8-flash") {
    for (const id of ALIBABA_FAST_TITLE_PREFERENCE) {
      if (models.some((m) => m.id === id)) return id;
    }
    return pickDefaultClaudeTitleModel(models, sessionModel, fallback);
  },
};
