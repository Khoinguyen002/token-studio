import type { OpenAiCompatModelOption, OpenAiCompatQuota } from "@studio/protocol";
import {
  pickDefaultOpenAiCompatTitleModel,
  probeStandardOpenAiModelsEndpoint,
} from "./shared.js";
import type { OpenAiCompatGatewayAdapter } from "./types.js";

export const customAdapter: OpenAiCompatGatewayAdapter = {
  id: "custom",
  label: "Custom OpenAI Compat",
  description: "Gateway OpenAI Responses API tuỳ chỉnh (/v1/responses & /v1/models)",
  defaultBaseUrl: "",
  domains: [],
  aliases: [],
  tokenPlaceholder: "sk-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    balanceQuota: false,
    nightDiscount: false,
    webSearch: false,
    customHeaders: false,
  },
  matchesHost() {
    return false;
  },
  getStarterModels(): OpenAiCompatModelOption[] {
    return [];
  },
  async testConnection(ctx) {
    const { testResult } = await probeStandardOpenAiModelsEndpoint(ctx, {
      providerId: "custom",
    });
    return testResult;
  },
  async fetchModels(ctx) {
    const { fetchResult } = await probeStandardOpenAiModelsEndpoint(ctx, {
      providerId: "custom",
    });
    return fetchResult;
  },
  async fetchBalance(): Promise<OpenAiCompatQuota> {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  },
  pickTitleModel(models, sessionModel, fallback) {
    return pickDefaultOpenAiCompatTitleModel(models, sessionModel, fallback);
  },
};
