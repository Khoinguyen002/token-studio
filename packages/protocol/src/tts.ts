import { z } from "zod";

export const TtsProviderIdSchema = z.enum(["google-cloud", "gemini"]);
export type TtsProviderId = z.infer<typeof TtsProviderIdSchema>;

export const TtsVoiceTierSchema = z.enum([
  "chirp3-hd",
  "neural2",
  "wavenet",
  "standard",
  "gemini",
]);
export type TtsVoiceTier = z.infer<typeof TtsVoiceTierSchema>;

export const DEFAULT_TTS_PROVIDER: TtsProviderId = "google-cloud";
export const DEFAULT_GOOGLE_CLOUD_TTS_VOICE = "vi-VN-Chirp3-HD-Kore";
export const DEFAULT_GEMINI_TTS_VOICE = "Kore";
export const DEFAULT_GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const DEFAULT_TTS_SPEAKING_RATE = 1.0;
export const DEFAULT_TTS_MONTHLY_CHAR_LIMIT = 950_000;

export const GOOGLE_CLOUD_TTS_FREE_LIMITS: Record<
  Exclude<TtsVoiceTier, "gemini">,
  number
> = {
  "chirp3-hd": 1_000_000,
  neural2: 1_000_000,
  wavenet: 1_000_000,
  standard: 4_000_000,
};

export interface TtsVoiceOption {
  id: string;
  label: string;
  gender: "FEMALE" | "MALE";
  tier: TtsVoiceTier;
  languageCode: string;
}

export const CURATED_GOOGLE_CLOUD_VI_VOICES: readonly TtsVoiceOption[] = [
  { id: "vi-VN-Chirp3-HD-Kore", label: "Kore (Chirp 3 HD · Nữ)", gender: "FEMALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Aoede", label: "Aoede (Chirp 3 HD · Nữ)", gender: "FEMALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Zephyr", label: "Zephyr (Chirp 3 HD · Nữ)", gender: "FEMALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Leda", label: "Leda (Chirp 3 HD · Nữ)", gender: "FEMALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Puck", label: "Puck (Chirp 3 HD · Nam)", gender: "MALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Charon", label: "Charon (Chirp 3 HD · Nam)", gender: "MALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Fenrir", label: "Fenrir (Chirp 3 HD · Nam)", gender: "MALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Chirp3-HD-Orus", label: "Orus (Chirp 3 HD · Nam)", gender: "MALE", tier: "chirp3-hd", languageCode: "vi-VN" },
  { id: "vi-VN-Neural2-A", label: "Neural2-A (Nữ · nhanh)", gender: "FEMALE", tier: "neural2", languageCode: "vi-VN" },
  { id: "vi-VN-Neural2-D", label: "Neural2-D (Nam · nhanh)", gender: "MALE", tier: "neural2", languageCode: "vi-VN" },
  { id: "vi-VN-Wavenet-A", label: "WaveNet-A (Nữ)", gender: "FEMALE", tier: "wavenet", languageCode: "vi-VN" },
  { id: "vi-VN-Wavenet-B", label: "WaveNet-B (Nam)", gender: "MALE", tier: "wavenet", languageCode: "vi-VN" },
  { id: "vi-VN-Wavenet-C", label: "WaveNet-C (Nữ)", gender: "FEMALE", tier: "wavenet", languageCode: "vi-VN" },
  { id: "vi-VN-Wavenet-D", label: "WaveNet-D (Nam)", gender: "MALE", tier: "wavenet", languageCode: "vi-VN" },
  { id: "vi-VN-Standard-A", label: "Standard-A (Nữ · 4M free)", gender: "FEMALE", tier: "standard", languageCode: "vi-VN" },
  { id: "vi-VN-Standard-B", label: "Standard-B (Nam · 4M free)", gender: "MALE", tier: "standard", languageCode: "vi-VN" },
];

export const CURATED_GEMINI_TTS_VOICES: readonly TtsVoiceOption[] = [
  { id: "Kore", label: "Kore (Nữ · rõ ràng)", gender: "FEMALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Aoede", label: "Aoede (Nữ · tự nhiên)", gender: "FEMALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Zephyr", label: "Zephyr (Nữ · sáng)", gender: "FEMALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Leda", label: "Leda (Nữ · nhẹ nhàng)", gender: "FEMALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Puck", label: "Puck (Nam · năng động)", gender: "MALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Charon", label: "Charon (Nam · điềm tĩnh)", gender: "MALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Fenrir", label: "Fenrir (Nam · trầm)", gender: "MALE", tier: "gemini", languageCode: "vi-VN" },
  { id: "Orus", label: "Orus (Nam · chắc)", gender: "MALE", tier: "gemini", languageCode: "vi-VN" },
];

export const GEMINI_TTS_MODELS = [
  { id: "gemini-3.8-flash-lite-tts", label: "Gemini 3.8 Flash Lite TTS (Nhanh · rẻ nhất)" },
  { id: "gemini-3.8-flash-tts", label: "Gemini 3.8 Flash TTS (Chất lượng cao)" },
  { id: "gemini-2.5-flash-preview-tts", label: "Gemini 2.5 Flash Preview TTS" },
] as const;

export function inferGoogleCloudVoiceTier(voiceId: string): Exclude<TtsVoiceTier, "gemini"> {
  const lower = voiceId.toLowerCase();
  if (lower.includes("chirp3-hd") || lower.includes("chirp-hd")) return "chirp3-hd";
  if (lower.includes("neural2")) return "neural2";
  if (lower.includes("wavenet")) return "wavenet";
  return "standard";
}

export interface TtsConfigPublic {
  enabled: boolean;
  provider: TtsProviderId;
  hasApiKey: boolean;
  apiKeyMasked: string;
  voice: string;
  speakingRate: number;
  geminiModel: string;
  monthlyCharLimit: number | null;
  autoFallbackToNeural2: boolean;
  stripCodeBlocks: boolean;
}

export interface TtsTierUsage {
  provider: TtsProviderId;
  tier: TtsVoiceTier;
  chars: number;
  requests: number;
  freeLimit: number | null;
}

export interface TtsMonthlyUsage {
  month: string;
  tiers: TtsTierUsage[];
  totalChars: number;
  totalRequests: number;
}

export interface TtsCacheStats {
  files: number;
  bytes: number;
}

export interface TtsStatusResponse {
  config: TtsConfigPublic;
  usage: TtsMonthlyUsage;
  cache: TtsCacheStats;
}

export const UpdateTtsConfigBodySchema = z.object({
  enabled: z.boolean().optional(),
  provider: TtsProviderIdSchema.optional(),
  apiKey: z.string().max(512).optional(),
  clearApiKey: z.boolean().optional(),
  voice: z.string().min(1).max(120).optional(),
  speakingRate: z.number().min(0.5).max(2.0).optional(),
  geminiModel: z.string().min(1).max(120).optional(),
  monthlyCharLimit: z.number().int().min(0).max(50_000_000).nullable().optional(),
  autoFallbackToNeural2: z.boolean().optional(),
  stripCodeBlocks: z.boolean().optional(),
});
export type UpdateTtsConfigBody = z.infer<typeof UpdateTtsConfigBodySchema>;

const TtsTextSourceFields = {
  turnId: z.string().min(1).max(120).optional(),
  sessionId: z.string().min(1).max(120).optional(),
  text: z.string().min(1).max(40_000).optional(),
  voice: z.string().min(1).max(120).optional(),
  speakingRate: z.number().min(0.5).max(2.0).optional(),
};

function hasTtsTextSource(v: { text?: string; turnId?: string; sessionId?: string }): boolean {
  return Boolean(v.text || (v.turnId && v.sessionId));
}

export const PlanTtsBodySchema = z.object(TtsTextSourceFields).refine(hasTtsTextSource, {
  message: "Provide either `text` or both `sessionId` and `turnId`.",
});
export type PlanTtsBody = z.infer<typeof PlanTtsBodySchema>;

export const SynthesizeTtsBodySchema = z
  .object({
    ...TtsTextSourceFields,
    planId: z.string().min(1).max(120).optional(),
    chunkIndex: z.number().int().min(0).max(500).optional(),
  })
  .refine(
    (v) => {
      const hasPlanId = v.planId !== undefined;
      const hasChunkIndex = v.chunkIndex !== undefined;
      if (hasPlanId !== hasChunkIndex) return false;
      if (hasPlanId) return true;
      return hasTtsTextSource(v);
    },
    {
      message: "Provide either `planId` + `chunkIndex`, `text`, or both `sessionId` and `turnId`.",
    },
  );
export type SynthesizeTtsBody = z.infer<typeof SynthesizeTtsBodySchema>;

export interface TtsPlanChunk {
  index: number;
  text: string;
  chars: number;
  cached: boolean;
}

export interface TtsPlanResponse {
  planId: string;
  provider: TtsProviderId;
  voice: string;
  tier: TtsVoiceTier;
  speakingRate: number;
  totalChars: number;
  fallbackFrom?: string;
  chunks: TtsPlanChunk[];
}

export const TestTtsBodySchema = z.object({
  provider: TtsProviderIdSchema.optional(),
  apiKey: z.string().max(512).optional(),
  voice: z.string().min(1).max(120).optional(),
  speakingRate: z.number().min(0.5).max(2.0).optional(),
  geminiModel: z.string().min(1).max(120).optional(),
  text: z.string().min(1).max(500).optional(),
});
export type TestTtsBody = z.infer<typeof TestTtsBodySchema>;
