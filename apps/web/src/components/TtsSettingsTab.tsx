import {
  CURATED_GEMINI_TTS_VOICES,
  CURATED_GOOGLE_CLOUD_VI_VOICES,
  DEFAULT_GEMINI_TTS_MODEL,
  DEFAULT_GEMINI_TTS_VOICE,
  DEFAULT_GOOGLE_CLOUD_TTS_VOICE,
  GEMINI_TTS_MODELS,
  type TtsProviderId,
  type TtsStatusResponse,
  type TtsVoiceOption,
} from "@studio/protocol";
import {
  Check,
  Eye,
  EyeOff,
  Loader2,
  Play,
  RefreshCw,
  Save,
  ShieldCheck,
  Square,
  Trash2,
  Volume2,
} from "lucide-react";
import { useId, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { InlineConfirm } from "./ui/InlineConfirm";
import { api } from "../lib/api";
import { ttsPlayer } from "../lib/ttsPlayer";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function tierDisplayLabel(tier: string): string {
  switch (tier) {
    case "chirp3-hd":
      return "Chirp 3 HD";
    case "neural2":
      return "Neural2";
    case "wavenet":
      return "WaveNet";
    case "standard":
      return "Standard";
    case "gemini":
      return "Gemini TTS";
    default:
      return tier;
  }
}

export function TtsSettingsTab({ onToast }: { onToast: NotifyFn }) {
  const formId = useId();
  const [confirmClearKey, setConfirmClearKey] = useState(false);
  const clearKeyTrigger = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<TtsStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [loadingVoices, setLoadingVoices] = useState(false);
  const [voices, setVoices] = useState<TtsVoiceOption[]>([...CURATED_GOOGLE_CLOUD_VI_VOICES]);

  // Form state
  const [enabled, setEnabled] = useState(true);
  const [provider, setProvider] = useState<TtsProviderId>("google-cloud");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [voice, setVoice] = useState(DEFAULT_GOOGLE_CLOUD_TTS_VOICE);
  const [speakingRate, setSpeakingRate] = useState(1.0);
  const [geminiModel, setGeminiModel] = useState(DEFAULT_GEMINI_TTS_MODEL);
  const [monthlyCharLimitInput, setMonthlyCharLimitInput] = useState("950000");
  const [autoFallbackToNeural2, setAutoFallbackToNeural2] = useState(true);
  const [stripCodeBlocks, setStripCodeBlocks] = useState(true);

  // Voice preview state
  const [testing, setTesting] = useState(false);
  const [playingPreview, setPlayingPreview] = useState(false);
  const [lastPreviewMeta, setLastPreviewMeta] = useState<string | null>(null);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const stopPreview = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.currentTime = 0;
    }
    setPlayingPreview(false);
  }, []);

  useEffect(() => {
    return () => {
      if (previewAudioRef.current) {
        previewAudioRef.current.pause();
      }
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  const syncFormFromStatus = useCallback((next: TtsStatusResponse) => {
    setStatus(next);
    setEnabled(next.config.enabled);
    setConfirmClearKey(false);
    setProvider(next.config.provider);
    setVoice(next.config.voice);
    setSpeakingRate(next.config.speakingRate);
    setGeminiModel(next.config.geminiModel);
    setMonthlyCharLimitInput(
      next.config.monthlyCharLimit !== null ? String(next.config.monthlyCharLimit) : "",
    );
    setAutoFallbackToNeural2(next.config.autoFallbackToNeural2);
    setStripCodeBlocks(next.config.stripCodeBlocks);
  }, []);

  const loadVoices = useCallback(async (targetProvider: TtsProviderId) => {
    setLoadingVoices(true);
    try {
      const res = await api.listTtsVoices(targetProvider);
      setVoices(
        res.voices.length > 0
          ? res.voices
          : targetProvider === "gemini"
            ? [...CURATED_GEMINI_TTS_VOICES]
            : [...CURATED_GOOGLE_CLOUD_VI_VOICES],
      );
    } catch {
      setVoices(
        targetProvider === "gemini"
          ? [...CURATED_GEMINI_TTS_VOICES]
          : [...CURATED_GOOGLE_CLOUD_VI_VOICES],
      );
    } finally {
      setLoadingVoices(false);
    }
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.getTtsConfig();
      syncFormFromStatus(res);
      await loadVoices(res.config.provider);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được cấu hình TTS", "error");
    } finally {
      setLoading(false);
    }
  }, [loadVoices, onToast, syncFormFromStatus]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleProviderChange = async (nextProvider: TtsProviderId) => {
    if (nextProvider === provider) return;
    setConfirmClearKey(false);
    stopPreview();
    setProvider(nextProvider);
    setApiKeyInput("");
    setVoice(
      nextProvider === "gemini" ? DEFAULT_GEMINI_TTS_VOICE : DEFAULT_GOOGLE_CLOUD_TTS_VOICE,
    );
    await loadVoices(nextProvider);
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const parsedLimit = monthlyCharLimitInput.trim()
        ? Math.max(0, Math.floor(Number(monthlyCharLimitInput.trim())))
        : null;
      if (parsedLimit !== null && !Number.isFinite(parsedLimit)) {
        onToast("Giới hạn ký tự tháng không hợp lệ", "error");
        return;
      }

      const updated = await api.updateTtsConfig({
        enabled,
        provider,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        voice,
        speakingRate,
        geminiModel,
        monthlyCharLimit: parsedLimit && parsedLimit > 0 ? parsedLimit : null,
        autoFallbackToNeural2,
        stripCodeBlocks,
      });
      setApiKeyInput("");
      syncFormFromStatus(updated);
      ttsPlayer.clearMemoryCache();
      await loadVoices(updated.config.provider);
      onToast("Đã lưu cấu hình Voice / TTS", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lưu cấu hình TTS thất bại", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async () => {
    setSaving(true);
    try {
      const updated = await api.updateTtsConfig({ provider, clearApiKey: true });
      setApiKeyInput("");
      syncFormFromStatus(updated);
      ttsPlayer.clearMemoryCache();
      onToast("Đã xóa API key TTS", "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Xóa API key thất bại", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTestVoice = async () => {
    if (playingPreview) {
      stopPreview();
      return;
    }
    setTesting(true);
    setLastPreviewMeta(null);
    try {
      const res = await api.testTtsVoice({
        provider,
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        voice,
        speakingRate,
        geminiModel,
      });
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
      const url = URL.createObjectURL(res.blob);
      previewUrlRef.current = url;
      const el = previewAudioRef.current ?? new Audio();
      previewAudioRef.current = el;
      el.onended = () => setPlayingPreview(false);
      el.onerror = () => setPlayingPreview(false);
      el.src = url;
      await el.play();
      setPlayingPreview(true);
      setLastPreviewMeta(
        `${res.voice} · ${(res.latencyMs / 1000).toFixed(2)}s · ${formatBytes(res.blob.size)}`,
      );
      // Refresh usage numbers after test
      const nextStatus = await api.getTtsConfig().catch(() => null);
      if (nextStatus) setStatus(nextStatus);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Test giọng thất bại", "error");
    } finally {
      setTesting(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const res = await api.clearTtsCache();
      ttsPlayer.clearMemoryCache();
      setStatus((prev) => (prev ? { ...prev, cache: res.cache } : prev));
      onToast("Đã xóa cache audio TTS", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Xóa cache thất bại", "error");
    } finally {
      setClearingCache(false);
    }
  };

  const groupedVoices = useMemo(() => {
    const groups: Array<{ tier: string; label: string; items: TtsVoiceOption[] }> = [];
    const byTier = new Map<string, TtsVoiceOption[]>();
    for (const v of voices) {
      const arr = byTier.get(v.tier) ?? [];
      arr.push(v);
      byTier.set(v.tier, arr);
    }
    for (const [tier, items] of byTier.entries()) {
      groups.push({ tier, label: tierDisplayLabel(tier), items });
    }
    return groups;
  }, [voices]);

  if (loading) {
    return (
      <div className="py-12 flex items-center justify-center gap-2 text-xs text-zinc-400">
        <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-agy-accent" />
        <span>Đang tải cấu hình Voice / TTS…</span>
      </div>
    );
  }

  const savedMatchesProvider = status?.config.provider === provider;
  const hasSavedKey = Boolean(savedMatchesProvider && status?.config.hasApiKey);
  const maskedKey = savedMatchesProvider ? status?.config.apiKeyMasked : "";

  return (
    <div className="space-y-4">
      {/* Header / Provider + API Key Card */}
      <div className="rounded-xl bg-agy-surface border border-white/[0.08] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Volume2 aria-hidden="true" className="w-4 h-4 text-agy-accent" />
            <div>
              <div className="text-sm font-semibold text-zinc-100">
                Đọc phản hồi Agent (Text-to-Speech)
              </div>
              <div className="text-[11px] text-zinc-400">
                Lưu API key trực tiếp trong Settings (`config.json`), không cần biến môi trường.
              </div>
            </div>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="accent-agy-accent w-4 h-4 rounded"
            />
            <span>Bật TTS</span>
          </label>
        </div>

        {/* Provider segmented selector */}
        <div className="space-y-1.5">
          <div className="text-xs font-medium text-zinc-300">Provider</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <button
              aria-pressed={provider === "google-cloud"}
              type="button"
              onClick={() => void handleProviderChange("google-cloud")}
              className={`text-left rounded-lg border px-3 py-2.5 transition-colors ${
                provider === "google-cloud"
                  ? "bg-agy-elevated border-agy-accent/60 text-zinc-100"
                  : "bg-agy-canvas/50 border-white/[0.08] text-zinc-400 hover:border-white/[0.14] hover:text-zinc-200"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">Google Cloud TTS</span>
                <span className="px-1.5 py-px text-[10px] font-medium rounded-full bg-emerald-400 text-zinc-950">
                  1M free/tháng
                </span>
              </div>
              <div className="text-[11px] text-zinc-400 mt-0.5">
                Chirp 3 HD (30 giọng Việt) + Neural2 · MP3 siêu nhẹ, 6x realtime
              </div>
            </button>

            <button
              aria-pressed={provider === "gemini"}
              type="button"
              onClick={() => void handleProviderChange("gemini")}
              className={`text-left rounded-lg border px-3 py-2.5 transition-colors ${
                provider === "gemini"
                  ? "bg-agy-elevated border-agy-accent/60 text-zinc-100"
                  : "bg-agy-canvas/50 border-white/[0.08] text-zinc-400 hover:border-white/[0.14] hover:text-zinc-200"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">Gemini Flash TTS</span>
                <span className="px-1.5 py-px text-[10px] font-medium rounded-full bg-coastal-500 text-white">
                  AI Studio
                </span>
              </div>
              <div className="text-[11px] text-zinc-400 mt-0.5">
                Gemini 3.8 Flash Lite TTS · Tự nhiên, pha Anh-Việt mượt
              </div>
            </button>
          </div>
        </div>

        {/* API Key */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor={`${formId}-key`} className="text-xs font-medium text-zinc-300">
              {provider === "google-cloud"
                ? "Google Cloud TTS API Key (AIza...)"
                : "Google AI Studio API Key (AQ... / AIza...)"}
            </label>
            {hasSavedKey ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-semibold rounded-full bg-emerald-400 text-zinc-950">
                <Check aria-hidden="true" className="w-3 h-3" />
                Đã lưu ({maskedKey})
              </span>
            ) : (
              <span className="px-2 py-0.5 text-[10px] font-medium rounded-full bg-zinc-700 text-zinc-100">
                Chưa có key
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                id={`${formId}-key`}
                type={showKey ? "text" : "password"}
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  hasSavedKey
                    ? "Để trống để giữ nguyên key hiện tại, hoặc dán key mới…"
                    : provider === "google-cloud"
                      ? "Dán Google Cloud API Key (AIzaSy...)"
                      : "Dán Google AI Studio API Key"
                }
                autoComplete="off"
                spellCheck={false}
                className="w-full rounded-lg bg-agy-canvas border border-white/[0.1] px-3 py-2 pr-9 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                aria-label={showKey ? "Ẩn API key" : "Hiện API key"}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
              >
                {showKey ? <EyeOff aria-hidden="true" className="w-3.5 h-3.5" /> : <Eye aria-hidden="true" className="w-3.5 h-3.5" />}
              </button>
            </div>
            {hasSavedKey && (
              <Button
                ref={clearKeyTrigger}
                variant="danger"
                size="sm"
                disabled={saving}
                onClick={() => setConfirmClearKey(true)}
                title="Xóa API key đã lưu"
              >
                <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                <span>Xóa key</span>
              </Button>
            )}
          </div>
          {hasSavedKey && confirmClearKey && (
            <InlineConfirm
              message="Xóa API key TTS đã lưu?"
              confirmLabel="Xóa key"
              danger
              busy={saving}
              onCancel={() => {
                setConfirmClearKey(false);
                clearKeyTrigger.current?.focus();
              }}
              onConfirm={() => {
                setConfirmClearKey(false);
                void handleClearKey();
              }}
            />
          )}
        </div>
      </div>

      {/* Voice & Playback Settings */}
      <div className="rounded-xl bg-agy-surface border border-white/[0.08] p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-xs font-semibold text-zinc-100">Giọng đọc & Tốc độ</div>
          <div className="flex items-center gap-2">
            <Button
              variant="ghost"
              size="sm"
              disabled={loadingVoices}
              onClick={() => void loadVoices(provider)}
              title="Tải lại danh sách giọng từ Google"
            >
              <RefreshCw aria-hidden="true" className={`w-3.5 h-3.5 ${loadingVoices ? "animate-spin" : ""}`} />
              <span>Làm mới giọng</span>
            </Button>
            <Button
              variant="coastal"
              size="sm"
              disabled={testing || (!hasSavedKey && !apiKeyInput.trim())}
              onClick={() => void handleTestVoice()}
            >
              {testing ? (
                <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
              ) : playingPreview ? (
                <Square aria-hidden="true" className="w-3.5 h-3.5" />
              ) : (
                <Play aria-hidden="true" className="w-3.5 h-3.5" />
              )}
              <span>{testing ? "Đang tạo…" : playingPreview ? "Dừng nghe thử" : "Nghe thử"}</span>
            </Button>
          </div>
        </div>

        {lastPreviewMeta && (
          <div className="text-[11px] font-mono text-coastal-300 bg-agy-secondary-surface/60 border border-agy-secondary/25 rounded-lg px-3 py-1.5">
            Preview OK: {lastPreviewMeta}
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label htmlFor={`${formId}-voice`} className="text-xs text-zinc-300">Giọng mặc định</label>
            <select
              id={`${formId}-voice`}
              value={voice}
              onChange={(e) => setVoice(e.target.value)}
              className="w-full rounded-lg bg-agy-canvas border border-white/[0.1] px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
            >
              {groupedVoices.map((g) => (
                <optgroup key={g.tier} label={g.label}>
                  {g.items.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          {provider === "google-cloud" ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-zinc-300">Tốc độ đọc</span>
                <span className="tabular-nums font-mono text-agy-accent">{speakingRate.toFixed(2)}x</span>
              </div>
              <input
                aria-label="Tốc độ đọc"
                type="range"
                min={0.75}
                max={1.75}
                step={0.05}
                value={speakingRate}
                onChange={(e) => setSpeakingRate(Number(e.target.value))}
                className="w-full accent-agy-accent mt-1.5"
              />
            </div>
          ) : (
            <div className="space-y-1.5">
              <label htmlFor={`${formId}-model`} className="text-xs text-zinc-300">Model Gemini TTS</label>
              <select
                id={`${formId}-model`}
                value={geminiModel}
                onChange={(e) => setGeminiModel(e.target.value)}
                className="w-full rounded-lg bg-agy-canvas border border-white/[0.1] px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
              >
                {GEMINI_TTS_MODELS.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={stripCodeBlocks}
            onChange={(e) => setStripCodeBlocks(e.target.checked)}
            className="accent-agy-accent w-4 h-4 rounded"
          />
          <span>Tự lọc Markdown, URL và bỏ qua code block khi đọc</span>
        </label>
      </div>

      {/* Monthly Usage & Free-Tier Protection Card */}
      <div className="rounded-xl bg-agy-surface border border-white/[0.08] p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck aria-hidden="true" className="w-4 h-4 text-agy-secondary" />
            <div>
              <div className="text-xs font-semibold text-zinc-100">
                Usage tháng {status?.usage.month ?? ""} & Khóa an toàn Free Tier
              </div>
              <div className="text-[11px] text-zinc-400">
                Đếm realtime theo ký tự K Studio gửi đi (Chirp 3 HD & Neural2 mỗi loại có 1.000.000 ký tự/tháng free).
              </div>
            </div>
          </div>
          <span className="tabular-nums px-2 py-0.5 text-[10px] font-mono font-medium rounded-full bg-zinc-700 text-zinc-100">
            {status?.usage.totalRequests ?? 0} req ·{" "}
            {(status?.usage.totalChars ?? 0).toLocaleString("en-US")} chars
          </span>
        </div>

        <div className="space-y-2.5">
          {(status?.usage.tiers ?? []).map((t) => {
            const limit = t.freeLimit ?? null;
            const pct = limit ? Math.min(100, (t.chars / limit) * 100) : 0;
            const barColor =
              pct >= 90 ? "bg-rose-500" : pct >= 70 ? "bg-amber-400" : "bg-agy-secondary";
            return (
              <div key={`${t.provider}:${t.tier}`} className="space-y-1">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-200 font-medium">{tierDisplayLabel(t.tier)}</span>
                  <span className="tabular-nums font-mono text-zinc-400">
                    {t.chars.toLocaleString("en-US")}
                    {limit ? ` / ${limit.toLocaleString("en-US")} chars (${pct.toFixed(1)}%)` : " chars"}
                    {" · "}
                    {t.requests} req
                  </span>
                </div>
                {limit && (
                  <div
                    role="progressbar"
                    aria-label={`Mức sử dụng ${tierDisplayLabel(t.tier)}`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                    className="h-1.5 rounded-full bg-agy-canvas overflow-hidden"
                  >
                    <div
                      className={`h-full rounded-full transition-[width,background-color] duration-300 ease-out ${barColor}`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {provider === "google-cloud" && (
          <div className="pt-2 border-t border-white/[0.06] grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <div className="space-y-1">
              <label htmlFor={`${formId}-limit`} className="text-xs text-zinc-300">
                Giới hạn cứng / tháng mỗi tier (để trống = không khóa)
              </label>
              <input
                id={`${formId}-limit`}
                inputMode="numeric"
                type="number"
                min={0}
                step={50000}
                value={monthlyCharLimitInput}
                onChange={(e) => setMonthlyCharLimitInput(e.target.value)}
                placeholder="950000"
                className="w-full rounded-lg bg-agy-canvas border border-white/[0.1] px-3 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
              />
            </div>

            <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none pb-1.5">
              <input
                type="checkbox"
                checked={autoFallbackToNeural2}
                onChange={(e) => setAutoFallbackToNeural2(e.target.checked)}
                className="accent-agy-accent w-4 h-4 rounded"
              />
              <span>Tự chuyển sang Neural2 khi Chirp 3 HD chạm ngưỡng</span>
            </label>
          </div>
        )}

        {/* Cache row */}
        <div className="pt-2 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-zinc-400">
            Cache audio trên server:{" "}
            <span className="tabular-nums font-mono text-zinc-200">
              {status?.cache.files ?? 0} file ({formatBytes(status?.cache.bytes ?? 0)})
            </span>{" "}
            — phát lại không tốn ký tự.
          </div>
          <Button
            variant="secondary"
            size="sm"
            disabled={clearingCache || (status?.cache.files ?? 0) === 0}
            onClick={() => void handleClearCache()}
          >
            <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
            <span>{clearingCache ? "Đang xóa…" : "Xóa cache"}</span>
          </Button>
        </div>
      </div>

      {/* Action footer inside tab */}
      <div className="flex justify-end">
        <Button
          variant="primary"
          size="md"
          disabled={saving}
          onClick={() => void handleSave()}
          className="font-semibold"
        >
          {saving ? <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" /> : <Save aria-hidden="true" className="w-3.5 h-3.5" />}
          <span>{saving ? "Đang lưu…" : "Lưu cấu hình Voice / TTS"}</span>
        </Button>
      </div>
    </div>
  );
}
