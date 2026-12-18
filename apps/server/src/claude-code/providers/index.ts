import type { ClaudeProviderId, ClaudeProviderPreset } from "@studio/protocol";
import { alibabaAdapter } from "./alibaba.js";
import { anthropicAdapter } from "./anthropic.js";
import { customAdapter } from "./custom.js";
import { gamikeyAdapter, parseGamikeyPricingHtml } from "./gamikey.js";
import { openrouterAdapter } from "./openrouter.js";
import {
  buildAuthHeaders,
  CLAUDE_HTTP_TIMEOUT_MS,
  CLAUDE_QUOTA_TIMEOUT_MS,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  normalizeClaudeModelList,
  parseModelsPayloadDetailed,
  parseVietnameseDecimal,
  parseContextLabel,
  pickDefaultClaudeTitleModel,
  sanitizeClaudePricing,
  sanitizeExtraHeaders,
  tryGetUrlOrigin,
  validateClaudeGatewayUrl,
} from "./shared.js";
import { parseStaliAmount, parseStaliPricingHtml, staliAdapter } from "./stali.js";
import type { ClaudeGatewayAdapter } from "./types.js";

export * from "./types.js";
export {
  buildAuthHeaders,
  CLAUDE_HTTP_TIMEOUT_MS,
  CLAUDE_QUOTA_TIMEOUT_MS,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  normalizeClaudeModelList,
  parseContextLabel,
  parseGamikeyPricingHtml,
  parseModelsPayloadDetailed,
  parseStaliAmount,
  parseStaliPricingHtml,
  parseVietnameseDecimal,
  pickDefaultClaudeTitleModel,
  sanitizeClaudePricing,
  sanitizeExtraHeaders,
  tryGetUrlOrigin,
  validateClaudeGatewayUrl,
};

export const CLAUDE_GATEWAY_ADAPTERS: readonly ClaudeGatewayAdapter[] = [
  anthropicAdapter,
  alibabaAdapter,
  openrouterAdapter,
  staliAdapter,
  gamikeyAdapter,
  customAdapter,
];

const ADAPTER_BY_ID = new Map<ClaudeProviderId, ClaudeGatewayAdapter>(
  CLAUDE_GATEWAY_ADAPTERS.map((a) => [a.id, a]),
);

export function getClaudeGatewayAdapterById(id?: string | null): ClaudeGatewayAdapter {
  if (id && ADAPTER_BY_ID.has(id as ClaudeProviderId)) {
    return ADAPTER_BY_ID.get(id as ClaudeProviderId)!;
  }
  return customAdapter;
}

export function detectClaudeProviderId(baseUrl: string): ClaudeProviderId {
  let host = "";
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "custom";
  }
  for (const adapter of CLAUDE_GATEWAY_ADAPTERS) {
    if (adapter.id === "custom") continue;
    if (adapter.matchesHost(host)) return adapter.id;
  }
  return "custom";
}

/**
 * Resolves gateway adapter for a profile / base URL:
 * - Host match ALWAYS wins when `baseUrl` identifies a known gateway (prevents e.g. Stali URL
 *   accidentally running with `providerId: "gamikey"` after an edit),
 * - Otherwise uses `explicitProviderId` if given (e.g. `"custom"` or localhost test fixtures),
 * - Otherwise falls back to `"custom"`.
 */
export function resolveClaudeGatewayAdapter(
  baseUrl: string,
  explicitProviderId?: ClaudeProviderId,
): ClaudeGatewayAdapter {
  const detected = detectClaudeProviderId(baseUrl);
  if (detected !== "custom") {
    return getClaudeGatewayAdapterById(detected);
  }
  if (explicitProviderId) {
    return getClaudeGatewayAdapterById(explicitProviderId);
  }
  return customAdapter;
}

export function getClaudeProviderPresets(): ClaudeProviderPreset[] {
  return CLAUDE_GATEWAY_ADAPTERS.map((a) => ({
    id: a.id,
    label: a.label,
    ...(a.description ? { description: a.description } : {}),
    defaultBaseUrl: a.defaultBaseUrl,
    defaultAuthMode: a.defaultAuthMode,
    ...(a.tokenPlaceholder ? { tokenPlaceholder: a.tokenPlaceholder } : {}),
    capabilities: { ...a.capabilities },
  }));
}

export function getClaudeProviderAliases(): Map<string, ClaudeProviderId> {
  const map = new Map<string, ClaudeProviderId>();
  for (const adapter of CLAUDE_GATEWAY_ADAPTERS) {
    for (const alias of adapter.aliases) {
      map.set(alias.trim().toLowerCase(), adapter.id);
    }
  }
  return map;
}
