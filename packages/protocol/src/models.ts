import { isGlmStrictModelId, type ReasoningEffortLevel } from "./effort.js";

export const TOKEN_PLAN_ENDPOINTS = {
  region: "ap-southeast-1",
  openaiBaseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  anthropicBaseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  multimodalImageUrl:
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation",
  multimodalVideoUrl:
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis",
  realtimeVoiceWsUrl:
    "wss://token-plan.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen-audio-3.0-realtime-plus",
} as const;

export type TokenPlanVendor =
  | "Alibaba"
  | "Qwen"
  | "DeepSeek"
  | "Zhipu"
  | "Moonshot"
  | "MiniMax"
  | "Other";

export type TokenPlanModality = "chat" | "image" | "video" | "audio";

export interface TokenPlanModel {
  id: string;
  label: string;
  vendor: TokenPlanVendor;
  tier: "auto" | "flagship" | "fast";
  capabilities: ("text" | "reasoning" | "vision")[];
  modality?: TokenPlanModality;
  contextWindow?: number;
  nightDiscountPercent?: number;
  notes?: string;
  source?: "live" | "fallback";
  created?: number;
}

export const TOKEN_PLAN_MODELS: readonly TokenPlanModel[] = [
  {
    id: "auto",
    label: "Auto (Platform Router)",
    vendor: "Alibaba",
    tier: "auto",
    capabilities: ["text", "reasoning"],
    modality: "chat",
    contextWindow: 262_144,
    notes: "Tự động chọn model cân bằng chất lượng & Credits",
  },
  {
    id: "qwen4-max-preview",
    label: "Qwen4 Max Preview",
    vendor: "Qwen",
    tier: "flagship",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 1_000_000,
    nightDiscountPercent: 60,
    notes: "Flagship reasoning & coding mạnh nhất trong gói Token Plan",
  },
  {
    id: "qwen4-max",
    label: "Qwen4 Max",
    vendor: "Qwen",
    tier: "flagship",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 1_000_000,
  },
  {
    id: "qwen3.8-max",
    label: "Qwen3.8 Max",
    vendor: "Qwen",
    tier: "flagship",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 1_000_000,
    nightDiscountPercent: 60,
  },
  {
    id: "qwen3.7-max",
    label: "Qwen3.7 Max",
    vendor: "Qwen",
    tier: "flagship",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 262_144,
  },
  {
    id: "glm-5.4",
    label: "GLM 5.4",
    vendor: "Zhipu",
    tier: "flagship",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 1_000_000,
  },
  {
    id: "glm-5.3",
    label: "GLM 5.3",
    vendor: "Zhipu",
    tier: "flagship",
    capabilities: ["text", "reasoning"],
    modality: "chat",
    contextWindow: 1_000_000,
  },
  {
    id: "glm-5.2",
    label: "GLM 5.2",
    vendor: "Zhipu",
    tier: "flagship",
    capabilities: ["text", "reasoning"],
    modality: "chat",
    contextWindow: 262_144,
  },
  {
    id: "deepseek-v4-pro",
    label: "DeepSeek V4 Pro",
    vendor: "DeepSeek",
    tier: "flagship",
    capabilities: ["text", "reasoning"],
    modality: "chat",
    contextWindow: 262_144,
    nightDiscountPercent: 50,
  },
  {
    id: "qwen3.8-flash",
    label: "Qwen3.8 Flash",
    vendor: "Qwen",
    tier: "fast",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 1_000_000,
    nightDiscountPercent: 60,
    notes: "Nhanh, tiết kiệm Credits cho tác vụ nhẹ",
  },
  {
    id: "qwen3.7-plus",
    label: "Qwen3.7 Plus",
    vendor: "Qwen",
    tier: "fast",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 262_144,
  },
  {
    id: "qwen3.6-flash",
    label: "Qwen3.6 Flash",
    vendor: "Qwen",
    tier: "fast",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 262_144,
  },
  {
    id: "deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash",
    vendor: "DeepSeek",
    tier: "fast",
    capabilities: ["text", "reasoning", "vision"],
    modality: "chat",
    contextWindow: 1_000_000,
    nightDiscountPercent: 50,
  },
];

const KNOWN_MODEL_MAP = new Map<string, TokenPlanModel>(
  TOKEN_PLAN_MODELS.map((m) => [m.id, m]),
);
const KNOWN_MODEL_ORDER = new Map<string, number>(
  TOKEN_PLAN_MODELS.map((m, idx) => [m.id, idx]),
);

export function classifyModelModality(modelId: string): TokenPlanModality {
  const lower = modelId.toLowerCase();
  if (/(-image|image-)/.test(lower)) return "image";
  if (/(-video|video-|-t2v|-i2v|-r2v)/.test(lower)) return "video";
  if (/(-audio|-tts|-asr|-realtime)/.test(lower)) return "audio";
  return "chat";
}

function inferVendor(modelId: string): TokenPlanVendor {
  const lower = modelId.toLowerCase();
  if (lower === "auto") return "Alibaba";
  if (lower.startsWith("qwen") || lower.startsWith("wan") || lower.startsWith("happyhorse")) {
    return "Qwen";
  }
  if (lower.startsWith("deepseek")) return "DeepSeek";
  if (lower.startsWith("glm")) return "Zhipu";
  if (lower.startsWith("kimi")) return "Moonshot";
  if (lower.startsWith("minimax")) return "MiniMax";
  return "Other";
}

function formatModelLabel(modelId: string): string {
  if (modelId === "auto") return "Auto (Platform Router)";
  const parts = modelId.split("-");
  return parts
    .map((part) => {
      const lower = part.toLowerCase();
      if (lower === "glm") return "GLM";
      if (lower === "deepseek") return "DeepSeek";
      if (lower === "tts") return "TTS";
      if (lower === "asr") return "ASR";
      if (lower.startsWith("qwen")) return `Qwen${part.slice(4)}`;
      if (lower.startsWith("wan")) return `Wan${part.slice(3)}`;
      if (/^v\d/.test(lower) || /^k\d/.test(lower) || /^m\d/.test(lower)) {
        return part.toUpperCase();
      }
      if (/^\d+(\.\d+)?$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export type CodexReasoningEffort = ReasoningEffortLevel;

export interface CodexReasoningLevelOption {
  effort: CodexReasoningEffort;
  description: string;
}

export interface CodexReasoningConfig {
  defaultLevel: CodexReasoningEffort;
  supportedLevels: readonly CodexReasoningLevelOption[];
}

const DEFAULT_CODEX_REASONING_LEVELS: readonly CodexReasoningLevelOption[] = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "medium", description: "Balances speed and reasoning depth" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
];

// GLM 5.3+ rejects `reasoning_effort: "medium"` on DashScope/Z.ai (only low/high/max allowed).
const GLM_STRICT_CODEX_REASONING_LEVELS: readonly CodexReasoningLevelOption[] = [
  { effort: "low", description: "Fast responses with lighter reasoning" },
  { effort: "high", description: "Greater reasoning depth for complex problems" },
];

/**
 * Returns true for Zhipu GLM 5.3+ / 6+ models that reject `"medium"` and only accept
 * `low` | `high` | `max` for `reasoning_effort`.
 */
export function isGlmStrictReasoningEffortModel(modelId: string): boolean {
  return isGlmStrictModelId(modelId);
}

/**
 * @deprecated Prefer `resolveEffortSpec()` from `@studio/protocol` (`effort.ts`) which accounts for engine & provider policies.
 * Returns the legacy Codex CLI `model-catalog.local.json` reasoning configuration for `modelId`.
 */
export function getCodexReasoningConfig(modelId: string): CodexReasoningConfig {
  if (isGlmStrictReasoningEffortModel(modelId)) {
    return {
      defaultLevel: "high",
      supportedLevels: GLM_STRICT_CODEX_REASONING_LEVELS,
    };
  }
  return {
    defaultLevel: "medium",
    supportedLevels: DEFAULT_CODEX_REASONING_LEVELS,
  };
}

/**
 * @deprecated Prefer `normalizeEffort()` from `@studio/protocol` (`effort.ts`) with an `EffectiveEffortSpec`.
 * Normalizes an OpenAI `reasoning.effort` / `reasoning_effort` value for models with stricter
 * upstream enums (such as GLM 5.3+/5.4). Leaves unsupported/unrecognized models untouched.
 */
export function normalizeReasoningEffortForModel(modelId: string, effort: string): string {
  if (!isGlmStrictReasoningEffortModel(modelId)) {
    return effort;
  }
  const normalized = effort.trim().toLowerCase();
  switch (normalized) {
    case "low":
    case "high":
    case "max":
      return normalized;
    case "medium":
      return "high";
    case "minimal":
    case "none":
      return "low";
    case "xhigh":
      return "max";
    default:
      return effort;
  }
}

export function getModelContextWindow(modelId: string): number {
  const known = KNOWN_MODEL_MAP.get(modelId);
  if (known?.contextWindow) return known.contextWindow;
  const trimmed = modelId.trim();
  if (/^claude-/i.test(trimmed)) {
    return /\[1m\]|[-_.]1m(?:$|\b)/i.test(trimmed) ? 1_000_000 : 200_000;
  }
  if (/^(qwen4|qwen3\.8|deepseek-v4\.1|glm-5\.(?:[3-9]|\d{2,})|glm-[6-9])/i.test(trimmed)) {
    return 1_000_000;
  }
  if (/^gemini-/i.test(trimmed)) {
    return 1_048_576;
  }
  if (/^gpt-6/i.test(trimmed)) {
    return 500_000;
  }
  if (/^gpt-5/i.test(trimmed)) {
    return 272_000;
  }
  return 262_144;
}

export function inferTokenPlanModelMeta(
  id: string,
  created?: number,
  source: "live" | "fallback" = "live",
): TokenPlanModel {
  const known = KNOWN_MODEL_MAP.get(id);
  if (known) {
    return {
      ...known,
      modality: known.modality ?? "chat",
      contextWindow: known.contextWindow ?? getModelContextWindow(id),
      source,
      created,
    };
  }

  const modality = classifyModelModality(id);
  const vendor = inferVendor(id);
  const lower = id.toLowerCase();
  const tier: TokenPlanModel["tier"] =
    lower === "auto"
      ? "auto"
      : /(flash|mini|lite|haiku|plus|turbo|asr|tts)/.test(lower)
        ? "fast"
        : "flagship";

  const capabilities: TokenPlanModel["capabilities"] =
    modality === "chat"
      ? vendor === "Qwen"
        ? ["text", "reasoning", "vision"]
        : ["text", "reasoning"]
      : ["text"];

  return {
    id,
    label: formatModelLabel(id),
    vendor,
    tier,
    capabilities,
    modality,
    contextWindow: modality === "chat" ? getModelContextWindow(id) : undefined,
    source,
    created,
  };
}

export function mergeLiveTokenPlanModels(
  liveItems: ReadonlyArray<{ id: string; created?: number }>,
): { chatModels: TokenPlanModel[]; multimodalModels: TokenPlanModel[] } {
  const seen = new Set<string>();
  const chatModels: TokenPlanModel[] = [];
  const multimodalModels: TokenPlanModel[] = [];

  for (const item of liveItems) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const meta = inferTokenPlanModelMeta(id, item.created, "live");
    if (meta.modality === "chat") {
      chatModels.push(meta);
    } else {
      multimodalModels.push(meta);
    }
  }

  const tierRank = { auto: 0, flagship: 1, fast: 2 } as const;
  chatModels.sort((a, b) => {
    const tierDiff = tierRank[a.tier] - tierRank[b.tier];
    if (tierDiff !== 0) return tierDiff;
    const aKnown = KNOWN_MODEL_ORDER.get(a.id);
    const bKnown = KNOWN_MODEL_ORDER.get(b.id);
    if (aKnown !== undefined && bKnown !== undefined) return aKnown - bKnown;
    if (aKnown !== undefined) return -1;
    if (bKnown !== undefined) return 1;

    const createdDiff = (b.created ?? 0) - (a.created ?? 0);
    if (createdDiff !== 0) return createdDiff;
    return a.id.localeCompare(b.id);
  });

  if (chatModels.length === 0) {
    return {
      chatModels: TOKEN_PLAN_MODELS.map((m) => ({ ...m, source: "fallback" as const })),
      multimodalModels,
    };
  }

  return { chatModels, multimodalModels };
}

/**
 * Alibaba Token Plan Night Discount runs 22:00 - 08:00 UTC+8 (21:00 - 07:00 GMT+7).
 */
export function isNightDiscountActive(now: Date = new Date()): boolean {
  const utc8Hour = (now.getUTCHours() + 8) % 24;
  return utc8Hour >= 22 || utc8Hour < 8;
}
