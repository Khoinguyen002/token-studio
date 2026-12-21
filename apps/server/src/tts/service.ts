import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  CURATED_GEMINI_TTS_VOICES,
  CURATED_GOOGLE_CLOUD_VI_VOICES,
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_TTS_VOICE,
  DEFAULT_GOOGLE_CLOUD_TTS_VOICE,
  DEFAULT_TTS_MONTHLY_CHAR_LIMIT,
  DEFAULT_TTS_PROVIDER,
  DEFAULT_TTS_SPEAKING_RATE,
  GOOGLE_CLOUD_TTS_FREE_LIMITS,
  inferGoogleCloudVoiceTier,
  type TtsCacheStats,
  type TtsConfigPublic,
  type TtsMonthlyUsage,
  type TtsPlanChunk,
  type TtsPlanResponse,
  type TtsProviderId,
  type TtsStatusResponse,
  type TtsTierUsage,
  type TtsVoiceOption,
  type TtsVoiceTier,
  type UpdateTtsConfigBody,
} from "@studio/protocol";
import {
  loadStoredConfig,
  redactApiKey,
  saveStoredConfig,
  type StoredTtsConfig,
} from "../config.js";
import type { LoggerBus } from "../logging/bus.js";
import {
  cleanMarkdownForSpeech,
  countTtsCharacters,
  splitTextForStreamingPlayback,
  splitTextIntoUtf8Chunks,
} from "./markdown-to-speech.js";

const MAX_CACHE_FILES = 250;
const MAX_CACHE_BYTES = 120 * 1024 * 1024; // 120 MB
const TTS_FETCH_TIMEOUT_MS = 45_000;
const PLAN_TTL_MS = 15 * 60_000;
const MAX_STORED_PLANS = 100;
const DEFAULT_TEST_TEXT =
  "Xin chào! Giọng đọc K Studio đã sẵn sàng để đọc phản hồi của agent cho mày.";

export class TtsServiceError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status = 400, code = "TTS_ERROR") {
    super(message);
    this.name = "TtsServiceError";
    this.status = status;
    this.code = code;
  }
}

export interface SynthesizeResult {
  audio: Buffer;
  contentType: "audio/mpeg" | "audio/wav";
  voice: string;
  provider: TtsProviderId;
  tier: TtsVoiceTier;
  chars: number;
  cached: boolean;
  fallbackFrom?: string;
  latencyMs: number;
}

interface ResolvedTtsConfig {
  enabled: boolean;
  provider: TtsProviderId;
  apiKey: string;
  googleCloudApiKey: string;
  geminiApiKey: string;
  voice: string;
  speakingRate: number;
  geminiModel: string;
  monthlyCharLimit: number | null;
  autoFallbackToNeural2: boolean;
  stripCodeBlocks: boolean;
}

interface StoredPlanChunk {
  text: string;
  chars: number;
  cacheKey: string;
}

interface StoredPlan {
  planId: string;
  configRevision: number;
  provider: TtsProviderId;
  voice: string;
  tier: TtsVoiceTier;
  speakingRate: number;
  geminiModel: string;
  fallbackFrom?: string;
  chunks: StoredPlanChunk[];
  createdAt: number;
}

function currentUtcMonth(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function clampSpeakingRate(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : DEFAULT_TTS_SPEAKING_RATE;
  return Math.round(Math.min(2.0, Math.max(0.5, n)) * 100) / 100;
}

function wrapPcmAsWav(pcm: Buffer, sampleRate = 24_000): Buffer {
  const header = Buffer.alloc(44);
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function pickNeural2FallbackVoice(originalVoice: string): string {
  const curated = CURATED_GOOGLE_CLOUD_VI_VOICES.find((v) => v.id === originalVoice);
  if (curated?.gender === "MALE") {
    return "vi-VN-Neural2-D";
  }
  const maleNames = ["puck", "charon", "fenrir", "orus", "achird", "algenib", "algieba", "alnilam", "enceladus", "iapetus", "rasalgethi", "sadachbia", "sadaltager", "schedar", "umbriel", "zubenelgenubi"];
  const lower = originalVoice.toLowerCase();
  if (maleNames.some((n) => lower.endsWith(`-${n}`))) {
    return "vi-VN-Neural2-D";
  }
  return "vi-VN-Neural2-A";
}

function formatGoogleVoiceLabel(name: string, gender: "FEMALE" | "MALE"): string {
  const genderLabel = gender === "MALE" ? "Nam" : "Nữ";
  const chirpMatch = /^vi-VN-Chirp3-HD-(.+)$/i.exec(name);
  if (chirpMatch) {
    return `${chirpMatch[1]} (Chirp 3 HD · ${genderLabel})`;
  }
  const suffix = name.replace(/^vi-VN-/i, "");
  return `${suffix} (${genderLabel})`;
}

export class TtsService {
  private readonly db: DatabaseSync;
  private readonly cacheDir: string;
  private readonly loggerBus?: LoggerBus;
  private readonly fetchImpl: typeof fetch;
  private readonly inflight = new Map<string, Promise<SynthesizeResult>>();
  private configRevision = 0;
  private readonly reservedChars = new Map<string, number>();
  private readonly plans = new Map<string, StoredPlan>();

  constructor(opts: {
    db: DatabaseSync;
    cacheDir: string;
    loggerBus?: LoggerBus;
    fetchImpl?: typeof fetch;
  }) {
    this.db = opts.db;
    this.cacheDir = opts.cacheDir;
    this.loggerBus = opts.loggerBus;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tts_usage (
        month TEXT NOT NULL,
        provider TEXT NOT NULL,
        tier TEXT NOT NULL,
        chars INTEGER NOT NULL DEFAULT 0,
        requests INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (month, provider, tier)
      );
    `);
    fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Resolve TTS settings exclusively from K Studio Settings (`config.json`).
   * Intentionally does NOT read process.env so credentials are managed solely in Settings.
   */
  private resolveConfig(): ResolvedTtsConfig {
    const stored: StoredTtsConfig = loadStoredConfig().tts ?? {};
    const provider: TtsProviderId =
      stored.provider === "gemini" || stored.provider === "google-cloud"
        ? stored.provider
        : DEFAULT_TTS_PROVIDER;
    const googleCloudApiKey = (stored.googleCloudApiKey ?? "").trim();
    const geminiApiKey = (stored.geminiApiKey ?? "").trim();
    const apiKey = provider === "gemini" ? geminiApiKey : googleCloudApiKey;
    const defaultVoice =
      provider === "gemini" ? DEFAULT_GEMINI_TTS_VOICE : DEFAULT_GOOGLE_CLOUD_TTS_VOICE;
    const voice = stored.voice?.trim() || defaultVoice;
    const speakingRate = clampSpeakingRate(stored.speakingRate);
    const geminiModel = stored.geminiModel?.trim() || DEFAULT_GEMINI_TTS_MODEL;
    const monthlyCharLimit =
      stored.monthlyCharLimit === null || stored.monthlyCharLimit === 0
        ? null
        : typeof stored.monthlyCharLimit === "number" &&
            Number.isFinite(stored.monthlyCharLimit) &&
            stored.monthlyCharLimit > 0
          ? Math.floor(stored.monthlyCharLimit)
          : DEFAULT_TTS_MONTHLY_CHAR_LIMIT;
    const autoFallbackToNeural2 = stored.autoFallbackToNeural2 ?? true;
    const stripCodeBlocks = stored.stripCodeBlocks ?? true;
    const enabled = stored.enabled ?? Boolean(apiKey);

    return {
      enabled,
      provider,
      apiKey,
      googleCloudApiKey,
      geminiApiKey,
      voice,
      speakingRate,
      geminiModel,
      monthlyCharLimit,
      autoFallbackToNeural2,
      stripCodeBlocks,
    };
  }

  getSecretsForRedaction(): string[] {
    const cfg = this.resolveConfig();
    return [cfg.googleCloudApiKey, cfg.geminiApiKey].filter((v) => v.length >= 8);
  }

  getPublicConfig(): TtsConfigPublic {
    const cfg = this.resolveConfig();
    return {
      enabled: cfg.enabled,
      provider: cfg.provider,
      hasApiKey: cfg.apiKey.length > 0,
      apiKeyMasked: redactApiKey(cfg.apiKey) ?? "",
      voice: cfg.voice,
      speakingRate: cfg.speakingRate,
      geminiModel: cfg.geminiModel,
      monthlyCharLimit: cfg.monthlyCharLimit,
      autoFallbackToNeural2: cfg.autoFallbackToNeural2,
      stripCodeBlocks: cfg.stripCodeBlocks,
    };
  }

  updateConfig(body: UpdateTtsConfigBody): TtsStatusResponse {
    const current = loadStoredConfig().tts ?? {};
    const nextProvider: TtsProviderId =
      body.provider ??
      (current.provider === "gemini" || current.provider === "google-cloud"
        ? current.provider
        : DEFAULT_TTS_PROVIDER);

    const next: StoredTtsConfig = { ...current, provider: nextProvider };

    if (body.enabled !== undefined) next.enabled = body.enabled;
    if (body.clearApiKey) {
      if (nextProvider === "gemini") {
        next.geminiApiKey = "";
      } else {
        next.googleCloudApiKey = "";
      }
    } else if (typeof body.apiKey === "string") {
      const trimmed = body.apiKey.trim();
      if (trimmed.length > 0) {
        if (nextProvider === "gemini") {
          next.geminiApiKey = trimmed;
        } else {
          next.googleCloudApiKey = trimmed;
        }
        // Auto-enable when user saves a key for the first time unless explicitly disabled
        if (body.enabled === undefined && current.enabled === undefined) {
          next.enabled = true;
        }
      }
    }

    if (body.voice !== undefined) {
      next.voice = body.voice.trim();
    } else if (body.provider && body.provider !== current.provider) {
      // Switch voice to sensible default if provider changed without explicit voice
      next.voice =
        body.provider === "gemini" ? DEFAULT_GEMINI_TTS_VOICE : DEFAULT_GOOGLE_CLOUD_TTS_VOICE;
    }

    if (body.speakingRate !== undefined) {
      next.speakingRate = clampSpeakingRate(body.speakingRate);
    }
    if (body.geminiModel !== undefined) {
      next.geminiModel = body.geminiModel.trim() || DEFAULT_GEMINI_TTS_MODEL;
    }
    if (body.monthlyCharLimit !== undefined) {
      next.monthlyCharLimit =
        body.monthlyCharLimit === null || body.monthlyCharLimit <= 0
          ? null
          : Math.floor(body.monthlyCharLimit);
    }
    if (body.autoFallbackToNeural2 !== undefined) {
      next.autoFallbackToNeural2 = body.autoFallbackToNeural2;
    }
    if (body.stripCodeBlocks !== undefined) {
      next.stripCodeBlocks = body.stripCodeBlocks;
    }

    const revisionFields: Array<keyof StoredTtsConfig> = [
      "enabled",
      "provider",
      "googleCloudApiKey",
      "geminiApiKey",
      "voice",
      "speakingRate",
      "geminiModel",
      "monthlyCharLimit",
      "autoFallbackToNeural2",
      "stripCodeBlocks",
    ];
    const changed = revisionFields.some((field) => current[field] !== next[field]);
    saveStoredConfig({ tts: next });
    if (changed) {
      this.configRevision += 1;
    }
    return this.getStatus();
  }

  getMonthlyUsage(month = currentUtcMonth()): TtsMonthlyUsage {
    const rows = this.db
      .prepare(
        `SELECT provider, tier, chars, requests
         FROM tts_usage
         WHERE month = ?
         ORDER BY provider ASC, tier ASC`,
      )
      .all(month) as unknown as Array<{
      provider: string;
      tier: string;
      chars: number;
      requests: number;
    }>;

    const map = new Map<string, TtsTierUsage>();
    // Always surface primary Google Cloud tiers so Settings can render clear progress bars
    for (const tier of ["chirp3-hd", "neural2"] as const) {
      map.set(`google-cloud:${tier}`, {
        provider: "google-cloud",
        tier,
        chars: 0,
        requests: 0,
        freeLimit: GOOGLE_CLOUD_TTS_FREE_LIMITS[tier],
      });
    }

    let totalChars = 0;
    let totalRequests = 0;
    for (const r of rows) {
      const provider: TtsProviderId = r.provider === "gemini" ? "gemini" : "google-cloud";
      const tier = r.tier as TtsVoiceTier;
      const chars = Number(r.chars ?? 0);
      const requests = Number(r.requests ?? 0);
      const freeLimit =
        provider === "google-cloud" && tier !== "gemini"
          ? (GOOGLE_CLOUD_TTS_FREE_LIMITS[tier] ?? null)
          : null;
      map.set(`${provider}:${tier}`, { provider, tier, chars, requests, freeLimit });
      totalChars += chars;
      totalRequests += requests;
    }

    return {
      month,
      tiers: Array.from(map.values()),
      totalChars,
      totalRequests,
    };
  }

  private getTierCharsForMonth(
    provider: TtsProviderId,
    tier: TtsVoiceTier,
    month = currentUtcMonth(),
  ): number {
    const row = this.db
      .prepare(
        `SELECT chars FROM tts_usage WHERE month = ? AND provider = ? AND tier = ?`,
      )
      .get(month, provider, tier) as { chars?: number } | undefined;
    return Number(row?.chars ?? 0);
  }

  private recordUsage(
    provider: TtsProviderId,
    tier: TtsVoiceTier,
    chars: number,
    month = currentUtcMonth(),
  ): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tts_usage (month, provider, tier, chars, requests, updated_at)
         VALUES (?, ?, ?, ?, 1, ?)
         ON CONFLICT(month, provider, tier) DO UPDATE SET
           chars = chars + excluded.chars,
           requests = requests + 1,
           updated_at = excluded.updated_at`,
      )
      .run(month, provider, tier, chars, now);
  }

  private reservationKey(month: string, provider: TtsProviderId, tier: TtsVoiceTier): string {
    return `${month}:${provider}:${tier}`;
  }

  private getCommittedPlusReserved(
    month: string,
    provider: TtsProviderId,
    tier: TtsVoiceTier,
  ): number {
    const reserved = this.reservedChars.get(this.reservationKey(month, provider, tier)) ?? 0;
    return this.getTierCharsForMonth(provider, tier, month) + reserved;
  }

  /**
   * Synchronously reserve quota for an in-flight synthesis. Must not contain
   * any `await`; returns an idempotent release callback, or null if over limit.
   */
  private tryReserveQuota(
    month: string,
    provider: TtsProviderId,
    tier: TtsVoiceTier,
    chars: number,
    limit: number,
  ): (() => void) | null {
    const key = this.reservationKey(month, provider, tier);
    const reserved = this.reservedChars.get(key) ?? 0;
    const committed = this.getTierCharsForMonth(provider, tier, month);
    if (committed + reserved + chars > limit) return null;
    this.reservedChars.set(key, reserved + chars);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.reservedChars.get(key) ?? 0) - chars;
      if (remaining > 0) this.reservedChars.set(key, remaining);
      else this.reservedChars.delete(key);
    };
  }

  private prunePlans(now = Date.now()): void {
    for (const [planId, plan] of this.plans) {
      if (now - plan.createdAt > PLAN_TTL_MS) {
        this.plans.delete(planId);
      }
    }
  }

  private storePlan(plan: StoredPlan): void {
    this.prunePlans();
    while (this.plans.size >= MAX_STORED_PLANS) {
      const oldest = this.plans.keys().next().value;
      if (!oldest) break;
      this.plans.delete(oldest);
    }
    this.plans.set(plan.planId, plan);
  }

  private getStoredPlan(planId: string): StoredPlan | undefined {
    const now = Date.now();
    this.prunePlans(now);
    const plan = this.plans.get(planId);
    if (!plan) return undefined;
    if (now - plan.createdAt > PLAN_TTL_MS) {
      this.plans.delete(planId);
      return undefined;
    }
    return plan;
  }

  private readCachedAudio(
    cachePath: string,
    meta: {
      contentType: "audio/mpeg" | "audio/wav";
      voice: string;
      provider: TtsProviderId;
      tier: TtsVoiceTier;
      chars: number;
      fallbackFrom?: string;
    },
  ): SynthesizeResult | null {
    try {
      const st = fs.statSync(cachePath);
      if (!st.isFile() || st.size <= 0) return null;
      const t0 = Date.now();
      const audio = fs.readFileSync(cachePath);
      if (audio.length === 0) return null;
      const now = new Date();
      try {
        fs.utimesSync(cachePath, now, now);
      } catch {
        // ignore
      }
      return {
        audio,
        contentType: meta.contentType,
        voice: meta.voice,
        provider: meta.provider,
        tier: meta.tier,
        chars: meta.chars,
        cached: true,
        ...(meta.fallbackFrom ? { fallbackFrom: meta.fallbackFrom } : {}),
        latencyMs: Date.now() - t0,
      };
    } catch {
      return null;
    }
  }

  private writeCachedAudio(cachePath: string, audio: Buffer): void {
    try {
      const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, audio, { mode: 0o600 });
      fs.renameSync(tmpPath, cachePath);
      this.pruneCache();
    } catch {
      // non-fatal cache write error
    }
  }

  getCacheStats(): TtsCacheStats {
    try {
      const entries = fs.readdirSync(this.cacheDir);
      let files = 0;
      let bytes = 0;
      for (const name of entries) {
        if (!name.endsWith(".mp3") && !name.endsWith(".wav")) continue;
        try {
          const st = fs.statSync(path.join(this.cacheDir, name));
          if (st.isFile()) {
            files += 1;
            bytes += st.size;
          }
        } catch {
          // ignore race
        }
      }
      return { files, bytes };
    } catch {
      return { files: 0, bytes: 0 };
    }
  }

  clearCache(): TtsCacheStats {
    try {
      for (const name of fs.readdirSync(this.cacheDir)) {
        if (!name.endsWith(".mp3") && !name.endsWith(".wav")) continue;
        try {
          fs.unlinkSync(path.join(this.cacheDir, name));
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    return this.getCacheStats();
  }

  private pruneCache(): void {
    try {
      const entries: Array<{ filePath: string; size: number; mtimeMs: number }> = [];
      let totalBytes = 0;
      for (const name of fs.readdirSync(this.cacheDir)) {
        if (!name.endsWith(".mp3") && !name.endsWith(".wav")) continue;
        const filePath = path.join(this.cacheDir, name);
        try {
          const st = fs.statSync(filePath);
          if (st.isFile()) {
            entries.push({ filePath, size: st.size, mtimeMs: st.mtimeMs });
            totalBytes += st.size;
          }
        } catch {
          // ignore
        }
      }
      if (entries.length <= MAX_CACHE_FILES && totalBytes <= MAX_CACHE_BYTES) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      while (
        entries.length > 0 &&
        (entries.length > MAX_CACHE_FILES || totalBytes > MAX_CACHE_BYTES)
      ) {
        const oldest = entries.shift()!;
        try {
          fs.unlinkSync(oldest.filePath);
          totalBytes -= oldest.size;
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  getStatus(): TtsStatusResponse {
    return {
      config: this.getPublicConfig(),
      usage: this.getMonthlyUsage(),
      cache: this.getCacheStats(),
    };
  }

  async listVoices(providerOverride?: TtsProviderId): Promise<TtsVoiceOption[]> {
    const cfg = this.resolveConfig();
    const provider = providerOverride ?? cfg.provider;
    if (provider === "gemini") {
      return [...CURATED_GEMINI_TTS_VOICES];
    }

    const apiKey = cfg.googleCloudApiKey;
    if (!apiKey) {
      return [...CURATED_GOOGLE_CLOUD_VI_VOICES];
    }

    try {
      const res = await this.fetchImpl(
        "https://texttospeech.googleapis.com/v1/voices?languageCode=vi-VN",
        {
          method: "GET",
          headers: { "X-Goog-Api-Key": apiKey },
          signal: AbortSignal.timeout(12_000),
        },
      );
      if (!res.ok) {
        return [...CURATED_GOOGLE_CLOUD_VI_VOICES];
      }
      const data = (await res.json()) as {
        voices?: Array<{ name?: string; ssmlGender?: string; languageCodes?: string[] }>;
      };
      const rawVoices = Array.isArray(data.voices) ? data.voices : [];
      if (rawVoices.length === 0) {
        return [...CURATED_GOOGLE_CLOUD_VI_VOICES];
      }
      const mapped: TtsVoiceOption[] = rawVoices
        .filter((v) => typeof v.name === "string" && v.name.length > 0)
        .map((v) => {
          const id = v.name!;
          const gender: "FEMALE" | "MALE" =
            v.ssmlGender === "MALE" ? "MALE" : "FEMALE";
          const tier = inferGoogleCloudVoiceTier(id);
          return {
            id,
            label: formatGoogleVoiceLabel(id, gender),
            gender,
            tier,
            languageCode: v.languageCodes?.[0] ?? "vi-VN",
          };
        });

      const tierOrder: Record<TtsVoiceTier, number> = {
        "chirp3-hd": 0,
        neural2: 1,
        wavenet: 2,
        standard: 3,
        gemini: 4,
      };
      // Put curated favorites first inside chirp3-hd, then alphabetical
      const curatedIdx = new Map(CURATED_GOOGLE_CLOUD_VI_VOICES.map((v, i) => [v.id, i]));
      mapped.sort((a, b) => {
        const td = tierOrder[a.tier] - tierOrder[b.tier];
        if (td !== 0) return td;
        const ca = curatedIdx.get(a.id) ?? 999;
        const cb = curatedIdx.get(b.id) ?? 999;
        if (ca !== cb) return ca - cb;
        return a.id.localeCompare(b.id);
      });
      return mapped;
    } catch {
      return [...CURATED_GOOGLE_CLOUD_VI_VOICES];
    }
  }

  private cacheKeyFor(
    provider: TtsProviderId,
    modelKey: string,
    voice: string,
    speakingRate: number,
    text: string,
  ): string {
    return crypto
      .createHash("sha256")
      .update(`${provider}|${modelKey}|${voice}|${speakingRate}|${text}`)
      .digest("hex");
  }

  private cachePathFor(key: string, ext: string): string {
    return path.join(this.cacheDir, `${key}.${ext}`);
  }

  private cacheFileHasAudio(filePath: string): boolean {
    try {
      const st = fs.statSync(filePath);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  planPlayback(opts: {
    rawText: string;
    voice?: string;
    speakingRate?: number;
  }): TtsPlanResponse {
    const cfg = this.resolveConfig();
    if (!cfg.enabled) {
      throw new TtsServiceError(
        "TTS đang tắt. Bật trong Settings → Voice / TTS.",
        412,
        "TTS_DISABLED",
      );
    }
    if (!cfg.apiKey) {
      throw new TtsServiceError(
        "Chưa cấu hình API key TTS. Vào Settings → Voice / TTS để nhập key.",
        412,
        "TTS_NOT_CONFIGURED",
      );
    }

    const cleaned = cleanMarkdownForSpeech(opts.rawText, {
      stripCodeBlocks: cfg.stripCodeBlocks,
    });
    if (!cleaned) {
      throw new TtsServiceError(
        "Nội dung không có chữ để đọc (chỉ có code hoặc ký tự định dạng).",
        422,
        "TTS_EMPTY_TEXT",
      );
    }

    const requestedVoice = opts.voice?.trim() || cfg.voice;
    const speakingRate =
      opts.speakingRate !== undefined ? clampSpeakingRate(opts.speakingRate) : cfg.speakingRate;
    const ext = cfg.provider === "gemini" ? "wav" : "mp3";
    const modelKey = cfg.provider === "gemini" ? cfg.geminiModel : "";

    // Gemini stays a single chunk to avoid burning AI Studio RPM/RPD.
    const chunkTexts =
      cfg.provider === "gemini" ? [cleaned] : splitTextForStreamingPlayback(cleaned);
    if (chunkTexts.length === 0) {
      throw new TtsServiceError(
        "Nội dung không có chữ để đọc (chỉ có code hoặc ký tự định dạng).",
        422,
        "TTS_EMPTY_TEXT",
      );
    }

    const chunkChars = chunkTexts.map((t) => countTtsCharacters(t));
    const totalChars = chunkChars.reduce((sum, n) => sum + n, 0);
    const month = currentUtcMonth();

    // Resolve effective voice / fallback consistently for ALL chunks up front.
    let effectiveVoice = requestedVoice;
    let effectiveTier: TtsVoiceTier =
      cfg.provider === "gemini" ? "gemini" : inferGoogleCloudVoiceTier(effectiveVoice);
    let fallbackFrom: string | undefined;

    const requestedKeys = chunkTexts.map((text) =>
      this.cacheKeyFor(cfg.provider, modelKey, requestedVoice, speakingRate, text),
    );
    const requestedPaths = requestedKeys.map((key) => this.cachePathFor(key, ext));

    if (cfg.provider === "google-cloud" && cfg.monthlyCharLimit !== null) {
      // Identical chunks share a cache key and will only be synthesized once.
      const seenUncached = new Set<string>();
      let uncachedChars = 0;
      chunkTexts.forEach((_text, idx) => {
        if (this.cacheFileHasAudio(requestedPaths[idx]!)) return;
        const key = requestedKeys[idx]!;
        // In-flight chunks are already counted via reservedChars.
        if (this.inflight.has(key)) return;
        if (seenUncached.has(key)) return;
        seenUncached.add(key);
        uncachedChars += chunkChars[idx]!;
      });
      const used = this.getCommittedPlusReserved(month, "google-cloud", effectiveTier);
      // Cached chunks never consume quota, so replaying a fully cached turn works at cap.
      const exceedsCap = uncachedChars > 0 && used + uncachedChars > cfg.monthlyCharLimit;
      if (exceedsCap) {
        if (effectiveTier === "chirp3-hd" && cfg.autoFallbackToNeural2) {
          const neuralVoice = pickNeural2FallbackVoice(effectiveVoice);
          const neuralKeys = chunkTexts.map((text) =>
            this.cacheKeyFor(cfg.provider, modelKey, neuralVoice, speakingRate, text),
          );
          const seenNeuralUncached = new Set<string>();
          let neuralUncachedChars = 0;
          chunkTexts.forEach((_text, idx) => {
            const key = neuralKeys[idx]!;
            if (this.cacheFileHasAudio(this.cachePathFor(key, ext))) return;
            // In-flight chunks are already counted via reservedChars.
            if (this.inflight.has(key)) return;
            if (seenNeuralUncached.has(key)) return;
            seenNeuralUncached.add(key);
            neuralUncachedChars += chunkChars[idx]!;
          });
          const neuralUsed = this.getCommittedPlusReserved(month, "google-cloud", "neural2");
          const neuralExceedsCap =
            neuralUncachedChars > 0 && neuralUsed + neuralUncachedChars > cfg.monthlyCharLimit;
          if (!neuralExceedsCap) {
            fallbackFrom = effectiveVoice;
            effectiveVoice = neuralVoice;
            effectiveTier = "neural2";
          } else {
            throw new TtsServiceError(
              `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho cả Chirp 3 HD và Neural2. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
              429,
              "TTS_MONTHLY_LIMIT",
            );
          }
        } else {
          throw new TtsServiceError(
            `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho tier ${effectiveTier}. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
            429,
            "TTS_MONTHLY_LIMIT",
          );
        }
      }
    }

    const effectiveKeys =
      fallbackFrom !== undefined
        ? chunkTexts.map((text) =>
            this.cacheKeyFor(cfg.provider, modelKey, effectiveVoice, speakingRate, text),
          )
        : requestedKeys;

    const chunks: TtsPlanChunk[] = chunkTexts.map((text, index) => ({
      index,
      text,
      chars: chunkChars[index]!,
      cached: this.cacheFileHasAudio(this.cachePathFor(effectiveKeys[index]!, ext)),
    }));

    const planId = crypto.randomUUID();
    this.storePlan({
      planId,
      configRevision: this.configRevision,
      provider: cfg.provider,
      voice: effectiveVoice,
      tier: effectiveTier,
      speakingRate,
      geminiModel: cfg.geminiModel,
      fallbackFrom,
      chunks: chunkTexts.map((text, index) => ({
        text,
        chars: chunkChars[index]!,
        cacheKey: effectiveKeys[index]!,
      })),
      createdAt: Date.now(),
    });

    return {
      planId,
      provider: cfg.provider,
      voice: effectiveVoice,
      tier: effectiveTier,
      speakingRate,
      totalChars,
      ...(fallbackFrom ? { fallbackFrom } : {}),
      chunks,
    };
  }

  async synthesize(opts: {
    rawText: string;
    voice?: string;
    speakingRate?: number;
    skipCache?: boolean;
  }): Promise<SynthesizeResult> {
    const cfg = this.resolveConfig();
    if (!cfg.enabled) {
      throw new TtsServiceError(
        "TTS đang tắt. Bật trong Settings → Voice / TTS.",
        412,
        "TTS_DISABLED",
      );
    }
    if (!cfg.apiKey) {
      throw new TtsServiceError(
        "Chưa cấu hình API key TTS. Vào Settings → Voice / TTS để nhập key.",
        412,
        "TTS_NOT_CONFIGURED",
      );
    }

    const cleaned = cleanMarkdownForSpeech(opts.rawText, {
      stripCodeBlocks: cfg.stripCodeBlocks,
    });
    if (!cleaned) {
      throw new TtsServiceError(
        "Nội dung không có chữ để đọc (chỉ có code hoặc ký tự định dạng).",
        422,
        "TTS_EMPTY_TEXT",
      );
    }

    const requestedVoice = opts.voice?.trim() || cfg.voice;
    const speakingRate =
      opts.speakingRate !== undefined ? clampSpeakingRate(opts.speakingRate) : cfg.speakingRate;
    const chars = countTtsCharacters(cleaned);

    // Resolve effective voice & enforce local monthly free-tier safety cap
    let effectiveVoice = requestedVoice;
    let fallbackFrom: string | undefined;
    let effectiveTier: TtsVoiceTier =
      cfg.provider === "gemini" ? "gemini" : inferGoogleCloudVoiceTier(effectiveVoice);

    // Check cache BEFORE quota check so replaying cached turns works even at cap!
    const ext = cfg.provider === "gemini" ? "wav" : "mp3";
    const contentType: "audio/mpeg" | "audio/wav" =
      cfg.provider === "gemini" ? "audio/wav" : "audio/mpeg";
    const modelKey = cfg.provider === "gemini" ? cfg.geminiModel : "";
    const cacheKey = this.cacheKeyFor(
      cfg.provider,
      modelKey,
      effectiveVoice,
      speakingRate,
      cleaned,
    );
    const cachePath = this.cachePathFor(cacheKey, ext);

    if (!opts.skipCache && fs.existsSync(cachePath)) {
      const cached = this.readCachedAudio(cachePath, {
        contentType,
        voice: effectiveVoice,
        provider: cfg.provider,
        tier: effectiveTier,
        chars,
      });
      if (cached) return cached;
    }

    // Deduplicate concurrent identical synthesis requests (requested voice fast path).
    const inflightExisting = this.inflight.get(cacheKey);
    if (inflightExisting && !opts.skipCache) {
      return inflightExisting;
    }

    // Resolve fallback first, then dedupe against the effective voice's cache key.
    const month = currentUtcMonth();
    if (cfg.provider === "google-cloud" && cfg.monthlyCharLimit !== null) {
      const used = this.getCommittedPlusReserved(month, "google-cloud", effectiveTier);
      if (used + chars > cfg.monthlyCharLimit) {
        if (effectiveTier === "chirp3-hd" && cfg.autoFallbackToNeural2) {
          const neural2Voice = pickNeural2FallbackVoice(effectiveVoice);
          const fbKey = this.cacheKeyFor(
            cfg.provider,
            modelKey,
            neural2Voice,
            speakingRate,
            cleaned,
          );
          const fbPath = this.cachePathFor(fbKey, ext);
          if (!opts.skipCache) {
            const fbCached = this.readCachedAudio(fbPath, {
              contentType,
              voice: neural2Voice,
              provider: cfg.provider,
              tier: "neural2",
              chars,
              fallbackFrom: effectiveVoice,
            });
            if (fbCached) return fbCached;
            const fbInflight = this.inflight.get(fbKey);
            if (fbInflight) {
              return fbInflight;
            }
          }
          const neural2Used = this.getCommittedPlusReserved(month, "google-cloud", "neural2");
          if (neural2Used + chars <= cfg.monthlyCharLimit) {
            fallbackFrom = effectiveVoice;
            effectiveVoice = neural2Voice;
            effectiveTier = "neural2";
          } else {
            throw new TtsServiceError(
              `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho cả Chirp 3 HD và Neural2. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
              429,
              "TTS_MONTHLY_LIMIT",
            );
          }
        } else {
          throw new TtsServiceError(
            `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho tier ${effectiveTier}. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
            429,
            "TTS_MONTHLY_LIMIT",
          );
        }
      }
    }

    const effectiveCacheKey = this.cacheKeyFor(
      cfg.provider,
      modelKey,
      effectiveVoice,
      speakingRate,
      cleaned,
    );
    const effectiveInflight = this.inflight.get(effectiveCacheKey);
    if (effectiveInflight && !opts.skipCache) {
      return effectiveInflight;
    }

    let releaseReservation: (() => void) | null = null;
    if (cfg.provider === "google-cloud" && cfg.monthlyCharLimit !== null) {
      releaseReservation = this.tryReserveQuota(
        month,
        "google-cloud",
        effectiveTier,
        chars,
        cfg.monthlyCharLimit,
      );
      if (!releaseReservation) {
        throw new TtsServiceError(
          `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho tier ${effectiveTier}. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
          429,
          "TTS_MONTHLY_LIMIT",
        );
      }
    }

    const work = (async (): Promise<SynthesizeResult> => {
      try {
        const t0 = Date.now();
        const audio =
          cfg.provider === "gemini"
            ? await this.callGeminiTts({
                apiKey: cfg.apiKey,
                model: cfg.geminiModel,
                voice: effectiveVoice,
                text: cleaned,
              })
            : await this.callGoogleCloudTts({
                apiKey: cfg.apiKey,
                voice: effectiveVoice,
                speakingRate,
                text: cleaned,
              });
        const latencyMs = Date.now() - t0;

        // Commit usage and release the reservation synchronously in the same tick.
        this.recordUsage(cfg.provider, effectiveTier, chars, month);
        releaseReservation?.();

        // Write cache atomically under the effective voice's key.
        this.writeCachedAudio(this.cachePathFor(effectiveCacheKey, ext), audio);

        this.loggerBus?.log({
          level: "info",
          subsystem: "http",
          event: "tts.synthesized",
          durationMs: latencyMs,
          summary: `TTS ${cfg.provider}/${effectiveVoice} (${chars} chars, ${audio.length}B, ${latencyMs}ms)`,
          data: {
            provider: cfg.provider,
            voice: effectiveVoice,
            tier: effectiveTier,
            chars,
            bytes: audio.length,
            ...(fallbackFrom ? { fallbackFrom } : {}),
          },
        });

        return {
          audio,
          contentType,
          voice: effectiveVoice,
          provider: cfg.provider,
          tier: effectiveTier,
          chars,
          cached: false,
          fallbackFrom,
          latencyMs,
        };
      } finally {
        releaseReservation?.();
      }
    })();

    this.inflight.set(effectiveCacheKey, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(effectiveCacheKey);
    }
  }

  async synthesizePlanChunk(opts: { planId: string; chunkIndex: number }): Promise<SynthesizeResult> {
    const cfg = this.resolveConfig();
    if (!cfg.enabled) {
      throw new TtsServiceError(
        "TTS đang tắt. Bật trong Settings → Voice / TTS.",
        412,
        "TTS_DISABLED",
      );
    }
    if (!cfg.apiKey) {
      throw new TtsServiceError(
        "Chưa cấu hình API key TTS. Vào Settings → Voice / TTS để nhập key.",
        412,
        "TTS_NOT_CONFIGURED",
      );
    }

    const plan = this.getStoredPlan(opts.planId);
    if (!plan) {
      throw new TtsServiceError(
        "Kế hoạch đọc đã hết hạn hoặc không tồn tại. Hãy tạo lại kế hoạch.",
        409,
        "TTS_PLAN_STALE",
      );
    }
    if (plan.configRevision !== this.configRevision || plan.provider !== cfg.provider) {
      throw new TtsServiceError(
        "Cấu hình TTS đã thay đổi sau khi tạo kế hoạch. Hãy tạo lại kế hoạch.",
        409,
        "TTS_PLAN_STALE",
      );
    }

    const chunkIndex = opts.chunkIndex;
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= plan.chunks.length) {
      throw new TtsServiceError("Chỉ số đoạn TTS không hợp lệ.", 400, "TTS_INVALID_CHUNK");
    }
    const chunk = plan.chunks[chunkIndex]!;

    // Everything below is locked by the plan: provider, voice, tier, rate, model, text.
    const provider = plan.provider;
    const voice = plan.voice;
    const tier = plan.tier;
    const speakingRate = plan.speakingRate;
    const geminiModel = plan.geminiModel;
    const fallbackFrom = plan.fallbackFrom;
    const ext = provider === "gemini" ? "wav" : "mp3";
    const contentType: "audio/mpeg" | "audio/wav" =
      provider === "gemini" ? "audio/wav" : "audio/mpeg";
    const cachePath = this.cachePathFor(chunk.cacheKey, ext);

    // Cache hits bypass quota and never switch voice mid-plan.
    if (fs.existsSync(cachePath)) {
      const cached = this.readCachedAudio(cachePath, {
        contentType,
        voice,
        provider,
        tier,
        chars: chunk.chars,
        fallbackFrom,
      });
      if (cached) return cached;
    }

    const inflightExisting = this.inflight.get(chunk.cacheKey);
    if (inflightExisting) {
      return inflightExisting;
    }

    const month = currentUtcMonth();
    let releaseReservation: (() => void) | null = null;
    if (provider === "google-cloud" && cfg.monthlyCharLimit !== null) {
      releaseReservation = this.tryReserveQuota(
        month,
        provider,
        tier,
        chunk.chars,
        cfg.monthlyCharLimit,
      );
      if (!releaseReservation) {
        throw new TtsServiceError(
          `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho tier ${tier}. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
          429,
          "TTS_MONTHLY_LIMIT",
        );
      }
    }

    const work = (async (): Promise<SynthesizeResult> => {
      try {
        const t0 = Date.now();
        const audio =
          provider === "gemini"
            ? await this.callGeminiTts({
                apiKey: cfg.apiKey,
                model: geminiModel,
                voice,
                text: chunk.text,
              })
            : await this.callGoogleCloudTts({
                apiKey: cfg.apiKey,
                voice,
                speakingRate,
                text: chunk.text,
              });
        const latencyMs = Date.now() - t0;

        // Commit usage and release the reservation synchronously in the same tick.
        this.recordUsage(provider, tier, chunk.chars, month);
        releaseReservation?.();

        this.writeCachedAudio(cachePath, audio);

        this.loggerBus?.log({
          level: "info",
          subsystem: "http",
          event: "tts.synthesized",
          durationMs: latencyMs,
          summary: `TTS ${provider}/${voice} (${chunk.chars} chars, ${audio.length}B, ${latencyMs}ms)`,
          data: {
            provider,
            voice,
            tier,
            chars: chunk.chars,
            bytes: audio.length,
            planId: plan.planId,
            chunkIndex,
            ...(fallbackFrom ? { fallbackFrom } : {}),
          },
        });

        return {
          audio,
          contentType,
          voice,
          provider,
          tier,
          chars: chunk.chars,
          cached: false,
          fallbackFrom,
          latencyMs,
        };
      } finally {
        releaseReservation?.();
      }
    })();

    this.inflight.set(chunk.cacheKey, work);
    try {
      return await work;
    } finally {
      this.inflight.delete(chunk.cacheKey);
    }
  }

  async testVoice(opts: {
    provider?: TtsProviderId;
    apiKey?: string;
    voice?: string;
    speakingRate?: number;
    geminiModel?: string;
    text?: string;
  }): Promise<SynthesizeResult> {
    const cfg = this.resolveConfig();
    const provider = opts.provider ?? cfg.provider;
    const savedKeyForProvider =
      provider === "gemini" ? cfg.geminiApiKey : cfg.googleCloudApiKey;
    const apiKey = opts.apiKey?.trim() || savedKeyForProvider;
    if (!apiKey) {
      throw new TtsServiceError(
        "Nhập API key trước khi test giọng.",
        400,
        "TTS_NOT_CONFIGURED",
      );
    }
    const voice =
      opts.voice?.trim() ||
      (provider === "gemini" ? DEFAULT_GEMINI_TTS_VOICE : DEFAULT_GOOGLE_CLOUD_TTS_VOICE);
    const speakingRate =
      opts.speakingRate !== undefined ? clampSpeakingRate(opts.speakingRate) : cfg.speakingRate;
    const geminiModel = opts.geminiModel?.trim() || cfg.geminiModel;
    const text = (opts.text?.trim() || DEFAULT_TEST_TEXT).slice(0, 500);
    const chars = countTtsCharacters(text);
    const tier: TtsVoiceTier =
      provider === "gemini" ? "gemini" : inferGoogleCloudVoiceTier(voice);

    const month = currentUtcMonth();
    let releaseReservation: (() => void) | null = null;
    if (provider === "google-cloud" && cfg.monthlyCharLimit !== null) {
      releaseReservation = this.tryReserveQuota(
        month,
        provider,
        tier,
        chars,
        cfg.monthlyCharLimit,
      );
      if (!releaseReservation) {
        throw new TtsServiceError(
          `Đã chạm ngưỡng an toàn tháng (${cfg.monthlyCharLimit.toLocaleString("en-US")} ký tự) cho tier ${tier}. Điều chỉnh giới hạn trong Settings → Voice / TTS nếu muốn tiếp tục.`,
          429,
          "TTS_MONTHLY_LIMIT",
        );
      }
    }

    try {
      const t0 = Date.now();
      const audio =
        provider === "gemini"
          ? await this.callGeminiTts({ apiKey, model: geminiModel, voice, text })
          : await this.callGoogleCloudTts({ apiKey, voice, speakingRate, text });
      const latencyMs = Date.now() - t0;

      this.recordUsage(provider, tier, chars, month);
      releaseReservation?.();

      return {
        audio,
        contentType: provider === "gemini" ? "audio/wav" : "audio/mpeg",
        voice,
        provider,
        tier,
        chars,
        cached: false,
        latencyMs,
      };
    } finally {
      releaseReservation?.();
    }
  }

  private async callGoogleCloudTts(params: {
    apiKey: string;
    voice: string;
    speakingRate: number;
    text: string;
  }): Promise<Buffer> {
    const chunks = splitTextIntoUtf8Chunks(params.text, 3_200);
    if (chunks.length === 0) {
      throw new TtsServiceError("Nội dung trống.", 422, "TTS_EMPTY_TEXT");
    }

    const langMatch = /^([a-z]{2,3}-[A-Z]{2})\b/.exec(params.voice);
    const languageCode = langMatch ? langMatch[1]! : "vi-VN";
    const buffers: Buffer[] = [];

    for (const chunk of chunks) {
      const res = await this.fetchImpl(
        "https://texttospeech.googleapis.com/v1/text:synthesize",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Goog-Api-Key": params.apiKey,
          },
          body: JSON.stringify({
            input: { text: chunk },
            voice: {
              languageCode,
              name: params.voice,
            },
            audioConfig: {
              audioEncoding: "MP3",
              speakingRate: params.speakingRate,
            },
          }),
          signal: AbortSignal.timeout(TTS_FETCH_TIMEOUT_MS),
        },
      );

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        let detail = `HTTP ${res.status}`;
        try {
          const parsed = JSON.parse(errBody) as { error?: { message?: string } };
          if (parsed?.error?.message) detail = parsed.error.message;
        } catch {
          if (errBody) detail = errBody.slice(0, 240);
        }
        throw new TtsServiceError(
          `Google Cloud TTS lỗi (${res.status}): ${detail}`,
          res.status === 401 || res.status === 403 ? 401 : res.status === 429 ? 429 : 502,
          "TTS_UPSTREAM_ERROR",
        );
      }

      const payload = (await res.json()) as { audioContent?: string };
      if (!payload.audioContent) {
        throw new TtsServiceError(
          "Google Cloud TTS không trả về dữ liệu audio.",
          502,
          "TTS_UPSTREAM_ERROR",
        );
      }
      buffers.push(Buffer.from(payload.audioContent, "base64"));
    }

    return buffers.length === 1 ? buffers[0]! : Buffer.concat(buffers);
  }

  private async callGeminiTts(params: {
    apiKey: string;
    model: string;
    voice: string;
    text: string;
  }): Promise<Buffer> {
    const safeModel = encodeURIComponent(params.model);
    const res = await this.fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${safeModel}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": params.apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: params.text }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: params.voice },
              },
            },
          },
        }),
        signal: AbortSignal.timeout(TTS_FETCH_TIMEOUT_MS),
      },
    );

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      let detail = `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(errBody) as { error?: { message?: string } };
        if (parsed?.error?.message) detail = parsed.error.message;
      } catch {
        if (errBody) detail = errBody.slice(0, 240);
      }
      throw new TtsServiceError(
        `Gemini TTS lỗi (${res.status}): ${detail}`,
        res.status === 401 || res.status === 403 ? 401 : res.status === 429 ? 429 : 502,
        "TTS_UPSTREAM_ERROR",
      );
    }

    const payload = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { mimeType?: string; data?: string };
          }>;
        };
      }>;
    };
    const inline = payload.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    if (!inline?.data) {
      throw new TtsServiceError(
        "Gemini TTS không trả về dữ liệu audio.",
        502,
        "TTS_UPSTREAM_ERROR",
      );
    }

    const raw = Buffer.from(inline.data, "base64");
    // Gemini 3.8 returns complete RIFF WAV; Gemini 2.5 returns raw L16 PCM
    if (raw.length >= 4 && raw.subarray(0, 4).toString("ascii") === "RIFF") {
      return raw;
    }
    const rateMatch = /rate=(\d+)/.exec(inline.mimeType ?? "");
    const sampleRate = rateMatch ? Number(rateMatch[1]) : 24_000;
    return wrapPcmAsWav(raw, sampleRate);
  }
}
