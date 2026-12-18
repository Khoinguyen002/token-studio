import type {
  ClaudeCodeAuthHeaderMode,
  ClaudeCodeAuthMode,
  ClaudeCodeFetchModelsResult,
  ClaudeCodeModelOption,
  ClaudeCodeModelPricing,
  ClaudeCodeQuota,
  ClaudeGatewayCapabilities,
  ClaudeProviderId,
} from "@studio/protocol";

export interface ClaudePricingEntry {
  pricing: ClaudeCodeModelPricing;
  contextWindow?: number;
}

export interface ClaudeGatewayContext {
  baseUrl: string;
  authToken: string;
  authHeaderMode: ClaudeCodeAuthHeaderMode;
  extraHeaders: Record<string, string>;
  fetchImpl: typeof fetch;
  pricingPageUrlOverride?: string;
  onRateLimit?: (retryAfterMs: number) => void;
}

export interface ClaudeLoadPricingContext {
  fetchImpl: typeof fetch;
  pricingPageUrlOverride?: string;
  force?: boolean;
}

export interface ClaudeGatewayAdapter {
  readonly id: ClaudeProviderId;
  readonly label: string;
  readonly description?: string;
  readonly defaultBaseUrl: string;
  readonly defaultAuthMode: ClaudeCodeAuthMode;
  readonly domains: readonly string[];
  readonly aliases: readonly string[];
  readonly tokenPlaceholder?: string;
  readonly capabilities: ClaudeGatewayCapabilities;
  matchesHost(hostname: string): boolean;
  normalizeBaseUrl?(raw: string): string;
  getExtraHeaders?(ctx?: { baseUrl?: string }): Record<string, string>;
  getStarterModels?(): ClaudeCodeModelOption[];
  fetchModels?(ctx: ClaudeGatewayContext): Promise<ClaudeCodeFetchModelsResult>;
  loadPricing?(ctx: ClaudeLoadPricingContext): Promise<Map<string, ClaudePricingEntry>>;
  fetchBalance?(ctx: ClaudeGatewayContext): Promise<ClaudeCodeQuota>;
  pickTitleModel?(models: ClaudeCodeModelOption[], sessionModel: string, fallback?: string): string;
}
