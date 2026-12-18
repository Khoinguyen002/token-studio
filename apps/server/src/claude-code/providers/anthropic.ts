import {
  domainMatchesHost,
  fetchStandardModels,
  pickDefaultClaudeTitleModel,
} from "./shared.js";
import type { ClaudeGatewayAdapter } from "./types.js";

export const anthropicAdapter: ClaudeGatewayAdapter = {
  id: "anthropic",
  label: "Anthropic Official",
  description: "API chính chủ Anthropic (/v1/messages, x-api-key)",
  defaultBaseUrl: "https://api.anthropic.com",
  defaultAuthMode: "api-key",
  domains: ["api.anthropic.com", "anthropic.com"],
  aliases: ["anthropic"],
  tokenPlaceholder: "sk-ant-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: false,
    webPricing: false,
    balanceQuota: false,
    webSearch: true,
    customHeaders: false,
  },
  matchesHost(hostname: string) {
    return domainMatchesHost(this.domains, hostname);
  },
  async fetchModels(ctx) {
    return fetchStandardModels(ctx, {
      providerId: "anthropic",
      sourceLabel: "Anthropic",
    });
  },
  async fetchBalance() {
    return {
      available: false,
      unsupported: true,
      fetchedAt: Date.now(),
    };
  },
  pickTitleModel(models, sessionModel, fallback) {
    return pickDefaultClaudeTitleModel(models, sessionModel, fallback);
  },
};
