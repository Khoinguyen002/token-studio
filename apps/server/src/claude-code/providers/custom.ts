import { loadGamikeyPricing, probeGamikeyNativeBalance } from "./gamikey.js";
import {
  fetchStandardModels,
  pickDefaultClaudeTitleModel,
  probeOpenAiBillingQuota,
} from "./shared.js";
import type { ClaudeGatewayAdapter } from "./types.js";

export const customAdapter: ClaudeGatewayAdapter = {
  id: "custom",
  label: "Custom Proxy",
  description: "Proxy Anthropic-compatible tùy chỉnh (/v1/messages & /v1/models)",
  defaultBaseUrl: "",
  defaultAuthMode: "auto",
  domains: [],
  aliases: [],
  tokenPlaceholder: "sk-...",
  capabilities: {
    modelsApi: true,
    inlinePricing: true,
    webPricing: false,
    balanceQuota: true,
    webSearch: false,
    customHeaders: false,
  },
  matchesHost() {
    return false;
  },
  async fetchModels(ctx) {
    return fetchStandardModels(ctx, {
      providerId: "custom",
      loadPricing: ctx.pricingPageUrlOverride
        ? () =>
            loadGamikeyPricing({
              fetchImpl: ctx.fetchImpl,
              pricingPageUrlOverride: ctx.pricingPageUrlOverride,
            })
        : undefined,
    });
  },
  async fetchBalance(ctx) {
    const native = await probeGamikeyNativeBalance(ctx);
    if (native.quota) return native.quota;
    return probeOpenAiBillingQuota(ctx, "Gateway Balance");
  },
  pickTitleModel(models, sessionModel, fallback) {
    return pickDefaultClaudeTitleModel(models, sessionModel, fallback);
  },
};
