import type {
  OpenAiCompatCapabilities,
  OpenAiCompatFetchModelsResult,
  OpenAiCompatModelOption,
  OpenAiCompatProviderId,
  OpenAiCompatQuota,
  OpenAiCompatTestResult,
} from "@studio/protocol";

export interface OpenAiCompatGatewayContext {
  profileId?: string;
  baseUrl: string;
  apiKey: string;
  extraHeaders: Record<string, string>;
  fetchImpl: typeof fetch;
  pricingPageUrlOverride?: string;
  onRateLimit?: (retryAfterMs: number) => void;
}

export interface OpenAiCompatGatewayAdapter {
  readonly id: OpenAiCompatProviderId;
  readonly label: string;
  readonly description?: string;
  readonly defaultBaseUrl: string;
  readonly domains: readonly string[];
  readonly aliases: readonly string[];
  readonly tokenPlaceholder?: string;
  readonly capabilities: OpenAiCompatCapabilities;
  matchesHost(hostname: string): boolean;
  normalizeBaseUrl?(raw: string): string;
  getExtraHeaders?(ctx?: { baseUrl?: string }): Record<string, string>;
  getStarterModels?(): OpenAiCompatModelOption[];
  testConnection(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatTestResult>;
  fetchModels(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatFetchModelsResult>;
  fetchBalance?(ctx: OpenAiCompatGatewayContext): Promise<OpenAiCompatQuota>;
  pickTitleModel?(models: OpenAiCompatModelOption[], sessionModel: string, fallback?: string): string;
}
