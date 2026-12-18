import {
  normalizeOpenAiCompatBaseUrl,
  TOKEN_PLAN_ENDPOINTS,
  type OpenAiCompatPreset,
  type OpenAiCompatProviderId,
  type OpenAiCompatQuota,
} from "@studio/protocol";
import {
  formatClaudeContextShort,
  formatClaudeQuotaAmount,
  formatClaudeQuotaExpiry,
  formatClaudeQuotaHeadline,
} from "./claudeCodeUi";

export const FALLBACK_OPENAI_COMPAT_PRESETS: OpenAiCompatPreset[] = [
  {
    id: "alibaba",
    label: "Alibaba Token Plan",
    description: "Alibaba Cloud Model Studio Coding Plan (Responses API + Night Discount)",
    defaultBaseUrl: TOKEN_PLAN_ENDPOINTS.openaiBaseUrl,
    tokenPlaceholder: "sk-sp-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      balanceQuota: false,
      nightDiscount: true,
      webSearch: true,
      customHeaders: false,
    },
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "OpenRouter OpenAI Responses API (/api/v1/responses + USD pricing & credits)",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    tokenPlaceholder: "sk-or-v1-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: true,
      balanceQuota: true,
      nightDiscount: false,
      webSearch: false,
      customHeaders: true,
    },
  },
  {
    id: "openai",
    label: "OpenAI Official",
    description: "API chính chủ OpenAI Responses API (api.openai.com/v1)",
    defaultBaseUrl: "https://api.openai.com/v1",
    tokenPlaceholder: "sk-proj-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      balanceQuota: false,
      nightDiscount: false,
      webSearch: true,
      customHeaders: false,
    },
  },
  {
    id: "stali",
    label: "Stali",
    description: "Stali AI Gateway (OpenAI Responses API, bảng giá ST / VND)",
    defaultBaseUrl: "https://api.stali.vn/v1",
    tokenPlaceholder: "sk-stali-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: true,
      balanceQuota: true,
      nightDiscount: false,
      webSearch: true,
      customHeaders: false,
    },
  },
  {
    id: "gamikey",
    label: "Gamikey",
    description: "Gamikey AI Gateway (OpenAI Responses API, giá & balance USD)",
    defaultBaseUrl: "https://ai.gamikey.com/v1",
    tokenPlaceholder: "sk-gk-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      balanceQuota: true,
      nightDiscount: false,
      webSearch: true,
      customHeaders: false,
    },
  },
  {
    id: "custom",
    label: "Custom Proxy",
    description: "Gateway OpenAI Responses API tuỳ chỉnh (/v1/responses)",
    defaultBaseUrl: "",
    tokenPlaceholder: "sk-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      balanceQuota: false,
      nightDiscount: false,
      webSearch: false,
      customHeaders: false,
    },
  },
];

export const formatOpenAiCompatContextShort = formatClaudeContextShort;

export function tryGetOpenAiCompatBaseOrigin(rawUrl: string): string | null {
  const normalized = normalizeOpenAiCompatBaseUrl(rawUrl);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function detectClientOpenAiCompatProviderId(
  rawUrl: string,
): OpenAiCompatProviderId | null {
  const origin = tryGetOpenAiCompatBaseOrigin(rawUrl);
  if (!origin) return null;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (
      host === "maas.aliyuncs.com" ||
      host.endsWith(".maas.aliyuncs.com") ||
      host === "dashscope.aliyuncs.com" ||
      host.endsWith(".dashscope.aliyuncs.com") ||
      host === "dashscope-intl.aliyuncs.com" ||
      host.endsWith(".dashscope-intl.aliyuncs.com") ||
      host === "coding-intl.dashscope.aliyuncs.com"
    ) {
      return "alibaba";
    }
    if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return "openrouter";
    if (host === "api.openai.com") return "openai";
    if (host === "stali.vn" || host.endsWith(".stali.vn")) return "stali";
    if (host === "gamikey.com" || host.endsWith(".gamikey.com")) return "gamikey";
    return "custom";
  } catch {
    return null;
  }
}

export function getOpenAiCompatProviderBadgeStyle(
  providerId?: OpenAiCompatProviderId | string,
): string {
  switch (providerId) {
    case "alibaba":
      return "bg-orange-500/12 border-orange-400/25 text-orange-300";
    case "openrouter":
      return "bg-coastal-500/12 border-coastal-400/25 text-coastal-300";
    case "openai":
      return "bg-emerald-500/12 border-emerald-400/25 text-emerald-300";
    case "stali":
      return "bg-emerald-500/12 border-emerald-400/25 text-emerald-300";
    case "gamikey":
      return "bg-amber-500/12 border-amber-400/25 text-amber-300";
    default:
      return "bg-white/[0.06] border-white/[0.12] text-zinc-300";
  }
}

export function getOpenAiCompatProviderTextStyle(
  providerId?: OpenAiCompatProviderId | string,
): string {
  switch (providerId) {
    case "alibaba":
      return "text-orange-300";
    case "openrouter":
      return "text-coastal-300";
    case "openai":
      return "text-emerald-300";
    case "stali":
      return "text-emerald-300";
    case "gamikey":
      return "text-amber-300";
    default:
      return "text-zinc-400";
  }
}

export function getOpenAiCompatProviderSolidBadgeStyle(
  providerId?: OpenAiCompatProviderId | string,
): string {
  switch (providerId) {
    case "alibaba":
      return "bg-orange-500 text-white";
    case "openrouter":
      return "bg-coastal-500 text-white";
    case "openai":
      return "bg-emerald-600 text-white";
    case "stali":
      return "bg-emerald-500 text-zinc-950";
    case "gamikey":
      return "bg-amber-400 text-zinc-950";
    default:
      return "bg-zinc-600 text-zinc-100";
  }
}

export function formatOpenAiCompatQuotaAmount(
  val: number | null | undefined,
  quota?: Pick<OpenAiCompatQuota, "currencySymbol" | "unit"> | null,
): string {
  return formatClaudeQuotaAmount(val, quota);
}

export function formatOpenAiCompatQuotaHeadline(quota: OpenAiCompatQuota): string {
  return formatClaudeQuotaHeadline(quota);
}

export const formatOpenAiCompatQuotaExpiry = formatClaudeQuotaExpiry;
