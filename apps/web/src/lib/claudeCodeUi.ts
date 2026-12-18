import {
  normalizeClaudeBaseUrl,
  TOKEN_PLAN_ENDPOINTS,
  type ClaudeCodeQuota,
  type ClaudeProviderId,
  type ClaudeProviderPreset,
} from "@studio/protocol";

export const FALLBACK_CLAUDE_PRESETS: ClaudeProviderPreset[] = [
  {
    id: "anthropic",
    label: "Anthropic Official",
    description: "API chính chủ Anthropic (api.anthropic.com)",
    defaultBaseUrl: "https://api.anthropic.com",
    defaultAuthMode: "api-key",
    tokenPlaceholder: "sk-ant-api03-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      webPricing: false,
      balanceQuota: false,
      webSearch: true,
      customHeaders: false,
    },
  },
  {
    id: "alibaba",
    label: "Alibaba Token Plan",
    description: "Alibaba Cloud Model Studio Token Plan (/apps/anthropic, Qwen/GLM/DeepSeek)",
    defaultBaseUrl: TOKEN_PLAN_ENDPOINTS.anthropicBaseUrl,
    defaultAuthMode: "auth-token",
    tokenPlaceholder: "sk-sp-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      webPricing: false,
      balanceQuota: false,
      webSearch: false,
      customHeaders: false,
    },
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "OpenRouter Anthropic-compatible API (/api)",
    defaultBaseUrl: "https://openrouter.ai/api",
    defaultAuthMode: "auth-token",
    tokenPlaceholder: "sk-or-v1-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: true,
      webPricing: false,
      balanceQuota: true,
      webSearch: false,
      customHeaders: true,
    },
  },
  {
    id: "stali",
    label: "Stali",
    description: "Stali AI Gateway (bảng giá ST / VND)",
    defaultBaseUrl: "https://api.stali.vn",
    defaultAuthMode: "auth-token",
    tokenPlaceholder: "sk-stali-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      webPricing: true,
      balanceQuota: true,
      webSearch: false,
      customHeaders: false,
    },
  },
  {
    id: "gamikey",
    label: "Gamikey",
    description: "Gamikey AI Gateway (giá & balance USD)",
    defaultBaseUrl: "https://ai.gamikey.com",
    defaultAuthMode: "auth-token",
    tokenPlaceholder: "sk-gk-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      webPricing: true,
      balanceQuota: true,
      webSearch: true,
      customHeaders: false,
    },
  },
  {
    id: "custom",
    label: "Custom Proxy",
    description: "Gateway Anthropic-compatible tuỳ chỉnh",
    defaultBaseUrl: "",
    defaultAuthMode: "auth-token",
    tokenPlaceholder: "sk-...",
    capabilities: {
      modelsApi: true,
      inlinePricing: false,
      webPricing: false,
      balanceQuota: true,
      webSearch: true,
      customHeaders: false,
    },
  },
];

export function formatClaudeContextShort(tokens?: number): string {
  if (!tokens) return "200k";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    if (Number.isInteger(m)) return `${m}M`;
    return `${Number(m.toFixed(2))}M`;
  }
  return `${Math.round(tokens / 1_000)}k`;
}

export function tryGetClaudeBaseOrigin(rawUrl: string): string | null {
  const normalized = normalizeClaudeBaseUrl(rawUrl);
  if (!normalized) return null;
  try {
    return new URL(normalized).origin.toLowerCase();
  } catch {
    return null;
  }
}

export function detectClientClaudeProviderId(rawUrl: string): ClaudeProviderId | null {
  const origin = tryGetClaudeBaseOrigin(rawUrl);
  if (!origin) return null;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host === "api.anthropic.com" || host.endsWith(".anthropic.com")) return "anthropic";
    if (
      host === "maas.aliyuncs.com" ||
      host.endsWith(".maas.aliyuncs.com") ||
      host === "dashscope.aliyuncs.com" ||
      host.endsWith(".dashscope.aliyuncs.com") ||
      host.endsWith(".dashscope-intl.aliyuncs.com") ||
      host === "dashscope-intl.aliyuncs.com" ||
      host === "coding-intl.dashscope.aliyuncs.com"
    ) {
      return "alibaba";
    }
    if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) return "openrouter";
    if (host === "stali.vn" || host.endsWith(".stali.vn")) return "stali";
    if (host === "gamikey.com" || host.endsWith(".gamikey.com")) return "gamikey";
    return "custom";
  } catch {
    return null;
  }
}

export function getClaudeProviderBadgeStyle(providerId?: ClaudeProviderId | string): string {
  switch (providerId) {
    case "alibaba":
      return "bg-orange-500/12 border-orange-400/25 text-orange-300";
    case "openrouter":
      return "bg-sky-500/12 border-sky-400/25 text-sky-300";
    case "stali":
      return "bg-emerald-500/12 border-emerald-400/25 text-emerald-300";
    case "gamikey":
      return "bg-amber-500/12 border-amber-400/25 text-amber-300";
    case "anthropic":
      return "bg-violet-500/12 border-violet-400/25 text-violet-300";
    default:
      return "bg-white/[0.06] border-white/[0.12] text-zinc-300";
  }
}

export function getClaudeProviderSolidBadgeStyle(
  providerId?: ClaudeProviderId | string,
): string {
  switch (providerId) {
    case "alibaba":
      return "bg-orange-500 text-white";
    case "openrouter":
      return "bg-sky-500 text-zinc-950";
    case "stali":
      return "bg-emerald-500 text-zinc-950";
    case "gamikey":
      return "bg-amber-400 text-zinc-950";
    case "anthropic":
      return "bg-violet-500 text-white";
    default:
      return "bg-zinc-600 text-zinc-100";
  }
}

export function formatClaudeQuotaAmount(
  val: number | null | undefined,
  quota?: Pick<ClaudeCodeQuota, "currencySymbol" | "unit"> | null,
): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "—";
  const sym = quota?.currencySymbol?.trim();
  const unit = quota?.unit?.trim().toUpperCase();
  if (unit === "VND" || unit === "ST" || sym === "ST") {
    return `${Math.round(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".")} ST`;
  }
  const prefix = sym || (unit === "USD" || !unit ? "$" : "");
  const formatted = val.toFixed(2);
  if (prefix) return `${prefix}${formatted}`;
  return unit ? `${formatted} ${unit}` : formatted;
}

export function formatClaudeQuotaHeadline(quota: ClaudeCodeQuota): string {
  const fmt = (v: number | null | undefined) => formatClaudeQuotaAmount(v, quota);
  const hasRemaining = typeof quota.remainingUsd === "number" && Number.isFinite(quota.remainingUsd);
  const hasLimit = typeof quota.limitUsd === "number" && Number.isFinite(quota.limitUsd);
  const hasSpent = typeof quota.spentUsd === "number" && Number.isFinite(quota.spentUsd);

  if (hasRemaining && hasLimit) {
    return `${fmt(quota.remainingUsd)} / ${fmt(quota.limitUsd)}`;
  }
  if (hasRemaining) {
    return `Còn ${fmt(quota.remainingUsd)}`;
  }
  if (hasSpent) {
    return `Đã dùng ${fmt(quota.spentUsd)} · Không giới hạn`;
  }
  return "—";
}

export function formatClaudeQuotaAccountSummary(quota: ClaudeCodeQuota): string | null {
  if (quota.source !== "openrouter-key") return null;
  if (
    typeof quota.accountRemainingUsd !== "number" ||
    !Number.isFinite(quota.accountRemainingUsd) ||
    typeof quota.accountCreditsUsd !== "number" ||
    !Number.isFinite(quota.accountCreditsUsd)
  ) {
    return null;
  }
  const fmt = (v: number | null | undefined) => formatClaudeQuotaAmount(v, quota);
  const used =
    typeof quota.accountUsageUsd === "number" && Number.isFinite(quota.accountUsageUsd)
      ? ` · đã dùng ${fmt(quota.accountUsageUsd)}`
      : "";
  return `Account credits: ${fmt(quota.accountRemainingUsd)} / ${fmt(quota.accountCreditsUsd)}${used}`;
}

export function formatClaudeQuotaReset(
  quota: Pick<ClaudeCodeQuota, "limitReset" | "resetsAt">,
): string | null {
  const interval = (quota.limitReset ?? "").trim().toLowerCase();
  const ms = quota.resetsAt ? Date.parse(quota.resetsAt) : NaN;
  if (!interval && !Number.isFinite(ms)) return null;
  const intervalLabel = interval ? ` ${interval}` : "";
  if (!Number.isFinite(ms)) return `Reset${intervalLabel}`;
  const d = new Date(ms);
  const diffMs = ms - Date.now();
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  const diffMins = Math.ceil(diffMs / 60_000);
  const diffDays = Math.ceil(diffMs / 86_400_000);
  const suffix =
    diffMs > 0
      ? diffDays >= 1
        ? ` (còn ${diffDays} ngày)`
        : ` (còn ${Math.max(1, diffMins)} phút)`
      : " (đã reset)";
  return `Reset${intervalLabel}: ${hh}:${min} ${dd}/${mm}/${yyyy}${suffix}`;
}

export function formatClaudeQuotaExpiry(iso?: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  const diffDays = Math.ceil((ms - Date.now()) / 86_400_000);
  const suffix = diffDays > 0 ? ` (còn ${diffDays} ngày)` : " (hết hạn)";
  return `HSD ${dd}/${mm}/${yyyy}${suffix}`;
}
