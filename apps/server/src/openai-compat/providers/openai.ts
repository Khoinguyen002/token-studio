import {
  inferOpenAiCompatModelMeta,
  normalizeOpenAiCompatBaseUrl,
  type OpenAiCompatModelOption,
  type OpenAiCompatQuota,
} from "@studio/protocol";
import {
  domainMatchesHost,
  pickDefaultOpenAiCompatTitleModel,
  probeStandardOpenAiModelsEndpoint,
} from "./shared.js";
import type { OpenAiCompatGatewayAdapter } from "./types.js";

const NON_RESPONSES_MODEL_RE =
  /^(?:whisper|tts|dall-e|sora|text-embedding|embedding|omni-moderation|moderation|babbage|davinci|chatgpt-image)|(?:[-_](?:realtime|transcribe|audio|image|search|tts|embedding))$/i;

const REASONING_MODEL_RE = /^(?:gpt-5|gpt-6|o1|o3|o4)(?:$|[-_.])/i;

function openaiSortRank(id: string): number {
  const lower = id.toLowerCase();
  if (lower.startsWith("gpt-6")) return 0;
  if (lower.startsWith("gpt-5")) return 1;
  if (lower.startsWith("o4") || lower.startsWith("o3")) return 2;
  if (lower.startsWith("gpt-4.1")) return 3;
  if (lower.startsWith("gpt-4")) return 4;
  return 5;
}

export const openaiAdapter: OpenAiCompatGatewayAdapter = {
  id: "openai",
  label: "OpenAI Official",
  description: "API chính chủ OpenAI Responses API (api.openai.com/v1)",
  defaultBaseUrl: "https://api.openai.com/v1",
  domains: ["api.openai.com"],
  // Keep bare "openai" mapped to codex-openai in SubagentManager for backward compatibility.
  aliases: ["openai-api"],
  tokenPlaceholder: "sk-proj-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    balanceQuota: false,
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
      if (host === "api.openai.com" && (parsed.pathname === "" || parsed.pathname === "/")) {
        return `${parsed.origin}/v1`;
      }
    } catch {
      // validator handles malformed URL
    }
    return base;
  },
  getStarterModels(): OpenAiCompatModelOption[] {
    return [
      inferOpenAiCompatModelMeta("gpt-5.4", "GPT-5.4", { providerId: "openai", vendor: "OpenAI" }),
      inferOpenAiCompatModelMeta("gpt-5.4-mini", "GPT-5.4 Mini", {
        providerId: "openai",
        vendor: "OpenAI",
        tier: "fast",
      }),
      inferOpenAiCompatModelMeta("o3", "o3", { providerId: "openai", vendor: "OpenAI" }),
      inferOpenAiCompatModelMeta("o4-mini", "o4-mini", {
        providerId: "openai",
        vendor: "OpenAI",
        tier: "fast",
      }),
      inferOpenAiCompatModelMeta("gpt-4.1", "GPT-4.1", {
        providerId: "openai",
        vendor: "OpenAI",
        supportsReasoningEffort: false,
      }),
    ];
  },
  async testConnection(ctx) {
    const { testResult } = await probeStandardOpenAiModelsEndpoint(ctx, {
      filterItem: (_rec, id) => !NON_RESPONSES_MODEL_RE.test(id),
    });
    return testResult;
  },
  async fetchModels(ctx) {
    const { fetchResult } = await probeStandardOpenAiModelsEndpoint(ctx, {
      filterItem: (_rec, id) => !NON_RESPONSES_MODEL_RE.test(id),
      mapItem: (_rec, id) =>
        inferOpenAiCompatModelMeta(id, id, {
          providerId: "openai",
          vendor: "OpenAI",
          tier: /(?:mini|nano|fast)/i.test(id) ? "fast" : "flagship",
          supportsReasoningEffort: REASONING_MODEL_RE.test(id),
          source: "live",
        }),
    });
    if (fetchResult.ok) {
      fetchResult.models.sort((a, b) => openaiSortRank(a.id) - openaiSortRank(b.id));
    }
    return fetchResult;
  },
  async fetchBalance(): Promise<OpenAiCompatQuota> {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  },
  pickTitleModel(models, sessionModel, fallback = "gpt-4.1-mini") {
    return pickDefaultOpenAiCompatTitleModel(models, sessionModel, fallback);
  },
};
