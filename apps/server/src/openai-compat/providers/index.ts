import type { OpenAiCompatPreset, OpenAiCompatProviderId } from "@studio/protocol";
import { alibabaAdapter } from "./alibaba.js";
import { customAdapter } from "./custom.js";
import { gamikeyAdapter } from "./gamikey.js";
import { openaiAdapter } from "./openai.js";
import { openrouterAdapter } from "./openrouter.js";
import { staliAdapter } from "./stali.js";
import {
  buildOpenAiAuthHeaders,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  normalizeOpenAiCompatModelList,
  OPENAI_COMPAT_HTTP_TIMEOUT_MS,
  OPENAI_COMPAT_QUOTA_TIMEOUT_MS,
  pickDefaultOpenAiCompatTitleModel,
  sanitizeExtraHeaders,
  tryGetOpenAiCompatUrlOrigin,
  validateOpenAiCompatGatewayUrl,
} from "./shared.js";
import type { OpenAiCompatGatewayAdapter } from "./types.js";

export * from "./types.js";
export {
  buildOpenAiAuthHeaders,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  normalizeOpenAiCompatModelList,
  OPENAI_COMPAT_HTTP_TIMEOUT_MS,
  OPENAI_COMPAT_QUOTA_TIMEOUT_MS,
  pickDefaultOpenAiCompatTitleModel,
  sanitizeExtraHeaders,
  tryGetOpenAiCompatUrlOrigin,
  validateOpenAiCompatGatewayUrl,
};

export const OPENAI_COMPAT_GATEWAY_ADAPTERS: readonly OpenAiCompatGatewayAdapter[] = [
  alibabaAdapter,
  openrouterAdapter,
  openaiAdapter,
  staliAdapter,
  gamikeyAdapter,
  customAdapter,
];

const ADAPTER_BY_ID = new Map<OpenAiCompatProviderId, OpenAiCompatGatewayAdapter>(
  OPENAI_COMPAT_GATEWAY_ADAPTERS.map((a) => [a.id, a]),
);

export function getOpenAiCompatGatewayAdapterById(
  id?: string | null,
): OpenAiCompatGatewayAdapter {
  if (id && ADAPTER_BY_ID.has(id as OpenAiCompatProviderId)) {
    return ADAPTER_BY_ID.get(id as OpenAiCompatProviderId)!;
  }
  return customAdapter;
}

export function detectOpenAiCompatProviderId(baseUrl: string): OpenAiCompatProviderId {
  let host = "";
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "custom";
  }
  for (const adapter of OPENAI_COMPAT_GATEWAY_ADAPTERS) {
    if (adapter.id === "custom") continue;
    if (adapter.matchesHost(host)) return adapter.id;
  }
  return "custom";
}

/**
 * Resolves gateway adapter for a profile / base URL:
 * - Host match ALWAYS wins when `baseUrl` identifies a known gateway,
 * - Otherwise uses `explicitProviderId` if given,
 * - Otherwise falls back to `"custom"`.
 */
export function resolveOpenAiCompatGatewayAdapter(
  baseUrl: string,
  explicitProviderId?: OpenAiCompatProviderId,
): OpenAiCompatGatewayAdapter {
  const detected = detectOpenAiCompatProviderId(baseUrl);
  if (detected !== "custom") {
    return getOpenAiCompatGatewayAdapterById(detected);
  }
  if (explicitProviderId) {
    return getOpenAiCompatGatewayAdapterById(explicitProviderId);
  }
  return customAdapter;
}

export function getOpenAiCompatProviderPresets(): OpenAiCompatPreset[] {
  return OPENAI_COMPAT_GATEWAY_ADAPTERS.map((a) => ({
    id: a.id,
    label: a.label,
    ...(a.description ? { description: a.description } : {}),
    defaultBaseUrl: a.defaultBaseUrl,
    ...(a.tokenPlaceholder ? { tokenPlaceholder: a.tokenPlaceholder } : {}),
    capabilities: { ...a.capabilities },
  }));
}

export function getOpenAiCompatProviderAliases(): Map<string, OpenAiCompatProviderId> {
  const map = new Map<string, OpenAiCompatProviderId>();
  for (const adapter of OPENAI_COMPAT_GATEWAY_ADAPTERS) {
    for (const alias of adapter.aliases) {
      map.set(alias.trim().toLowerCase(), adapter.id);
    }
  }
  return map;
}
