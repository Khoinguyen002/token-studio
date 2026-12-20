import {
  inferOpenAiCompatModelMeta,
  isHardDisabledEffortModel,
  normalizeOpenAiCompatBaseUrl,
  sanitizeOpenRouterProviderRouting,
  type EffortOverride,
  type OpenAiCompatFetchModelsResult,
  type OpenAiCompatModelOption,
  type OpenAiCompatModelOptionInput,
  type OpenAiCompatProviderId,
  type OpenAiCompatTestResult,
  type OpenRouterProviderRouting,
} from "@studio/protocol";
import {
  computeRemainingPercent,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  finiteNumberOrNull,
  parseRetryAfterMs,
  roundPrice,
  sanitizeExtraHeaders,
} from "../../claude-code/providers/shared.js";
import type { OpenAiCompatGatewayContext } from "./types.js";

export {
  computeRemainingPercent,
  domainMatchesHost,
  extractApiErrorMessage,
  fetchNoRedirect,
  finiteNumberOrNull,
  parseRetryAfterMs,
  roundPrice,
  sanitizeExtraHeaders,
};

export const OPENAI_COMPAT_HTTP_TIMEOUT_MS = 15_000;
export const OPENAI_COMPAT_QUOTA_TIMEOUT_MS = 5_000;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.goog",
  "100.100.100.200",
]);

const LIGHTWEIGHT_TITLE_RE = /(?:flash|mini|nano|haiku|fast|lite|turbo)/i;

/**
 * Validates and normalizes an OpenAI-compatible Responses API Base URL.
 * Loopback and LAN hosts remain allowed for local/self-hosted proxies, while
 * userinfo, query strings, fragments, and cloud metadata IPs are rejected.
 */
export function validateOpenAiCompatGatewayUrl(rawBaseUrl: string): {
  baseUrl: string;
  origin: string;
  hostname: string;
} {
  const normalized = normalizeOpenAiCompatBaseUrl(rawBaseUrl);
  if (!normalized) {
    return { baseUrl: "", origin: "", hostname: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(
      `Base URL không hợp lệ: "${rawBaseUrl}". Ví dụ đúng: https://api.openai.com/v1`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Base URL chỉ hỗ trợ http:// hoặc https:// (nhận được ${parsed.protocol}).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Base URL không được chứa username hoặc password.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Base URL không được chứa query string (?) hoặc fragment (#).");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new Error(`Base URL host "${hostname}" bị chặn vì lý do bảo mật.`);
  }
  const cleanUrl = normalizeOpenAiCompatBaseUrl(`${parsed.origin}${parsed.pathname}`);
  return {
    baseUrl: cleanUrl,
    origin: parsed.origin,
    hostname,
  };
}

export function tryGetOpenAiCompatUrlOrigin(rawBaseUrl: string): string | null {
  try {
    const validated = validateOpenAiCompatGatewayUrl(rawBaseUrl);
    return validated.origin || null;
  } catch {
    return null;
  }
}

export function buildOpenAiAuthHeaders(
  apiKey: string,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const safeExtra = sanitizeExtraHeaders(extraHeaders);
  return {
    ...safeExtra,
    accept: "application/json",
    authorization: `Bearer ${apiKey.trim()}`,
  };
}

export function normalizeOpenAiCompatModelList(
  rawModels: ReadonlyArray<OpenAiCompatModelOptionInput | unknown>,
  opts?: {
    providerId?: OpenAiCompatProviderId;
    existingByLowerId?: Map<string, OpenAiCompatModelOption>;
    originChanged?: boolean;
  },
): OpenAiCompatModelOption[] {
  const seen = new Set<string>();
  const out: OpenAiCompatModelOption[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Partial<OpenAiCompatModelOptionInput>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const existing = opts?.existingByLowerId?.get(id.toLowerCase());
    const resetOverride = rec.effortOverride === null;

    let effortOverride: EffortOverride | undefined;
    if (resetOverride) {
      effortOverride = undefined;
    } else if (rec.effortOverride === "enabled" || rec.effortOverride === "disabled") {
      effortOverride = rec.effortOverride;
    } else if (
      !opts?.originChanged &&
      existing?.effortOverride &&
      (rec.supportsReasoningEffort === undefined ||
        rec.supportsReasoningEffort === existing.supportsReasoningEffort)
    ) {
      effortOverride = existing.effortOverride;
    }

    const legacyPreservedDisable =
      !resetOverride &&
      effortOverride === undefined &&
      !opts?.originChanged &&
      existing?.supportsReasoningEffort === false &&
      rec.supportsReasoningEffort === undefined;

    const effectiveSupportsReasoning = resetOverride
      ? undefined
      : legacyPreservedDisable
        ? false
        : rec.supportsReasoningEffort;

    const explicitThinkingLevels =
      !resetOverride &&
      effortOverride !== "disabled" &&
      rec.thinkingLevels &&
      rec.thinkingLevels.length > 0
        ? rec.thinkingLevels
        : undefined;

    const hardDisabled = isHardDisabledEffortModel(id, opts?.providerId);
    const effectiveOverride = hardDisabled ? undefined : effortOverride;
    let providerRouting: OpenRouterProviderRouting | undefined;
    if (!opts?.providerId || opts.providerId === "openrouter") {
      if (rec.providerRouting === null) {
        providerRouting = undefined;
      } else if (rec.providerRouting !== undefined) {
        providerRouting = sanitizeOpenRouterProviderRouting(rec.providerRouting);
      } else if (!opts?.originChanged && existing?.providerRouting) {
        providerRouting = sanitizeOpenRouterProviderRouting(existing.providerRouting);
      }
    }

    out.push(
      inferOpenAiCompatModelMeta(id, rec.label, {
        providerId: opts?.providerId,
        vendor: rec.vendor,
        tier: rec.tier,
        description: rec.description,
        contextWindow: rec.contextWindow,
        supportsVision: rec.supportsVision ?? existing?.supportsVision,
        supportsReasoningEffort: effectiveSupportsReasoning,
        thinkingLevels: explicitThinkingLevels,
        defaultThinkingLevel: resetOverride ? undefined : rec.defaultThinkingLevel,
        effortOverride: effectiveOverride,
        nightDiscountPercent: rec.nightDiscountPercent,
        pricing: rec.pricing,
        providerRouting,
        source: rec.source,
      }),
    );
  }
  return out;
}

export function extractRawModelList(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload.filter(
      (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
    );
  }
  if (payload && typeof payload === "object") {
    const rec = payload as { data?: unknown; models?: unknown };
    if (Array.isArray(rec.data)) {
      return rec.data.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
    }
    if (Array.isArray(rec.models)) {
      return rec.models.filter(
        (item): item is Record<string, unknown> => Boolean(item && typeof item === "object"),
      );
    }
  }
  return [];
}

export async function probeStandardOpenAiModelsEndpoint(
  ctx: OpenAiCompatGatewayContext,
  opts?: {
    providerId?: OpenAiCompatProviderId;
    filterItem?: (rec: Record<string, unknown>, id: string) => boolean;
    mapItem?: (rec: Record<string, unknown>, id: string) => OpenAiCompatModelOption;
  },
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

    if (res.status === 401 || res.status === 403) {
      const errBody = await res.text().catch(() => "");
      const error = extractApiErrorMessage(errBody, res.status);
      return {
        fetchResult: { ok: false, models: [], latencyMs, httpStatus: res.status, error },
        testResult: { ok: false, latencyMs, httpStatus: res.status, error },
      };
    }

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
    const models: OpenAiCompatModelOption[] = [];
    const seen = new Set<string>();

    for (const rec of rawItems) {
      const id = typeof rec.id === "string" ? rec.id.trim() : "";
      if (!id || seen.has(id)) continue;
      if (opts?.filterItem && !opts.filterItem(rec, id)) continue;
      seen.add(id);
      if (opts?.mapItem) {
        models.push(opts.mapItem(rec, id));
      } else {
        const displayName =
          typeof rec.display_name === "string" && rec.display_name.trim()
            ? rec.display_name.trim()
            : typeof rec.name === "string" && rec.name.trim()
              ? rec.name.trim()
              : id;
        const contextLen =
          typeof rec.context_length === "number" && Number.isFinite(rec.context_length)
            ? Math.round(rec.context_length)
            : typeof rec.context_window === "number" && Number.isFinite(rec.context_window)
              ? Math.round(rec.context_window)
              : undefined;
        models.push(
          inferOpenAiCompatModelMeta(id, displayName, {
            ...(opts?.providerId ? { providerId: opts.providerId } : {}),
            ...(contextLen && contextLen >= 1_000 ? { contextWindow: contextLen } : {}),
            source: "live",
          }),
        );
      }
    }

    const pricedModelsCount = models.filter((m) => Boolean(m.pricing)).length;
    return {
      fetchResult: {
        ok: true,
        models,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        ...(pricedModelsCount > 0 ? { pricedModelsCount } : {}),
      },
      testResult: {
        ok: true,
        latencyMs: Date.now() - startedAt,
        httpStatus: res.status,
        modelCount: models.length,
        discoveredModelsCount: models.length,
        message: `Kết nối thành công (${models.length} models).`,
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

export function pickDefaultOpenAiCompatTitleModel(
  models: OpenAiCompatModelOption[],
  sessionModel: string,
  fallback = "qwen3.8-flash",
): string {
  const current = sessionModel.trim();
  if (current && LIGHTWEIGHT_TITLE_RE.test(current)) return current;
  const lightweight = models.find((m) => LIGHTWEIGHT_TITLE_RE.test(m.id));
  return lightweight?.id || current || models[0]?.id || fallback;
}
