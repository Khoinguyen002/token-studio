import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import {
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_CLAUDE_EFFORT_LEVELS,
  describeClaudePricing,
  inferClaudeModelMeta,
  normalizeClaudeBaseUrl,
  type ClaudeCodeAuthMode,
  type ClaudeCodeModelOption,
  type ClaudeCodeModelPricing,
  type ClaudeCodeQuota,
  type ClaudeCodeStatus,
  type ClaudeCodeTestResult,
} from "@studio/protocol";
import {
  Check,
  Eye,
  EyeOff,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Star,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../lib/api";
import { cn } from "../lib/cn";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

interface ClaudeCodeSettingsCardProps {
  status: ClaudeCodeStatus | null;
  loading?: boolean;
  onRefresh?: (force?: boolean) => void;
  onStatusChange?: (status: ClaudeCodeStatus) => void;
  onSaved?: () => Promise<void>;
  onToast: NotifyFn;
}

function formatContextShort(tokens?: number): string {
  if (!tokens) return "200k";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    if (Number.isInteger(m)) return `${m}M`;
    return `${Number(m.toFixed(2))}M`;
  }
  return `${Math.round(tokens / 1_000)}k`;
}

function formatPricingLine(pricing?: ClaudeCodeModelPricing): string | null {
  return describeClaudePricing(pricing)?.full ?? null;
}

const PRICING_SOURCE_LABELS: Record<string, string> = {
  "gamikey-web": " từ Gamikey",
  "stali-web": " từ Stali",
};

function formatQuotaMoney(val?: number | null): string {
  if (typeof val !== "number" || !Number.isFinite(val)) return "—";
  return `$${val.toFixed(2)}`;
}

function formatQuotaExpiry(iso?: string | null): string | null {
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

function QuotaBanner({ quota }: { quota: ClaudeCodeQuota }) {
  if (quota.unsupported) return null;
  if (!quota.available) {
    if (!quota.error) return null;
    return (
      <div className="px-3 py-2 rounded-lg bg-agy-code/60 border border-white/[0.07] text-[10.5px] text-zinc-400 break-words">
        Không đọc được số dư API: {quota.error}
      </div>
    );
  }

  const pct =
    typeof quota.remainingPercent === "number" && Number.isFinite(quota.remainingPercent)
      ? Math.max(0, Math.min(100, Math.round(quota.remainingPercent)))
      : null;
  const barTone =
    pct === null
      ? "bg-zinc-600"
      : pct >= 50
        ? "bg-emerald-400"
        : pct >= 15
          ? "bg-amber-400"
          : "bg-rose-400";
  const pctTone =
    pct === null
      ? "text-zinc-400"
      : pct >= 50
        ? "text-emerald-300"
        : pct >= 15
          ? "text-amber-300"
          : "text-rose-300";

  const statusMeta: Record<string, { cls: string; label: string }> = {
    active: {
      cls: "bg-emerald-500/12 border-emerald-400/25 text-emerald-300",
      label: "Hoạt động",
    },
    paused: {
      cls: "bg-amber-500/12 border-amber-400/25 text-amber-300",
      label: "Tạm khoá",
    },
    exhausted: {
      cls: "bg-rose-500/12 border-rose-400/25 text-rose-300",
      label: "Hết hạn mức",
    },
    expired: {
      cls: "bg-rose-500/12 border-rose-400/25 text-rose-300",
      label: "Hết hạn",
    },
  };
  const badge = quota.status ? statusMeta[quota.status] : undefined;
  const expiryText = formatQuotaExpiry(quota.expiresAt);

  return (
    <div className="px-3 py-2.5 rounded-lg bg-agy-code/60 border border-white/[0.07] space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-zinc-400 font-medium">Số dư API</span>
          <span className="font-mono font-medium text-zinc-100 tabular-nums">
            {formatQuotaMoney(quota.remainingUsd)} / {formatQuotaMoney(quota.limitUsd)}
          </span>
          {typeof quota.spentUsd === "number" && (
            <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
              (đã dùng {formatQuotaMoney(quota.spentUsd)})
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {badge && (
            <span className={cn("text-[10px] font-mono px-1.5 py-px rounded border", badge.cls)}>
              {badge.label}
            </span>
          )}
          {pct !== null && (
            <span className={cn("font-mono font-medium tabular-nums text-[10.5px]", pctTone)}>
              {pct}%
            </span>
          )}
        </div>
      </div>

      {pct !== null && (
        <div className="h-1 w-full rounded-full bg-white/[0.07] overflow-hidden">
          <div
            className={cn("h-full rounded-full transition-all duration-300", barTone)}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}

      {expiryText && <div className="text-[10px] font-mono text-zinc-500">{expiryText}</div>}
    </div>
  );
}

export function ClaudeCodeSettingsCard({
  status,
  loading = false,
  onRefresh,
  onStatusChange,
  onSaved,
  onToast,
}: ClaudeCodeSettingsCardProps) {
  const [baseUrl, setBaseUrl] = useState(status?.baseUrl ?? "");
  const [authTokenInput, setAuthTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [authMode, setAuthMode] = useState<ClaudeCodeAuthMode>(status?.authMode ?? "auto");
  const [models, setModels] = useState<ClaudeCodeModelOption[]>(
    status?.models && status.models.length > 0 ? status.models : DEFAULT_CLAUDE_CODE_MODELS,
  );
  const [defaultModel, setDefaultModel] = useState(
    status?.defaultModel ?? "claude-sonnet-4-6",
  );
  const [dirty, setDirty] = useState(false);

  const [newModelId, setNewModelId] = useState("");
  const [newModelLabel, setNewModelLabel] = useState("");
  const [newModelCtx, setNewModelCtx] = useState<"200k" | "1m">("200k");
  const [newModelEffort, setNewModelEffort] = useState(true);
  const [modelFilter, setModelFilter] = useState("");

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
    );
  }, [models, modelFilter]);

  const [busy, setBusy] = useState<"test" | "fetch" | "save" | "clear" | null>(null);
  const [testResult, setTestResult] = useState<ClaudeCodeTestResult | null>(null);

  useEffect(() => {
    if (!status || dirty) return;
    setBaseUrl(status.baseUrl ?? "");
    setAuthMode(status.authMode ?? "auto");
    setModels(status.models.length > 0 ? status.models : DEFAULT_CLAUDE_CODE_MODELS);
    setDefaultModel(status.defaultModel || status.models[0]?.id || "claude-sonnet-4-6");
  }, [status, dirty]);

  const applyPreset = (preset: "gamikey" | "stali" | "anthropic") => {
    setDirty(true);
    setTestResult(null);
    if (preset === "gamikey") {
      setBaseUrl("https://ai.gamikey.com");
      setAuthMode("auth-token");
    } else if (preset === "stali") {
      setBaseUrl("https://api.stali.vn");
      setAuthMode("auth-token");
    } else {
      setBaseUrl("https://api.anthropic.com");
      setAuthMode("api-key");
    }
  };

  const handleAddCustomModel = () => {
    const trimmedId = newModelId.trim();
    if (!trimmedId) {
      onToast("Nhập Model ID trước khi thêm.", "warning");
      return;
    }
    if (models.some((m) => m.id.toLowerCase() === trimmedId.toLowerCase())) {
      onToast(`Model "${trimmedId}" đã có trong danh sách.`, "warning");
      return;
    }
    const inferred = inferClaudeModelMeta(trimmedId, newModelLabel.trim() || undefined);
    const contextWindow = newModelCtx === "1m" ? 1_000_000 : (inferred.contextWindow ?? 200_000);
    const nextModel: ClaudeCodeModelOption = {
      ...inferred,
      id: trimmedId,
      label: newModelLabel.trim() || inferred.label,
      contextWindow,
      supportsEffort: newModelEffort,
      thinkingLevels: newModelEffort ? (inferred.thinkingLevels ?? DEFAULT_CLAUDE_EFFORT_LEVELS) : [],
      ...(newModelEffort && inferred.defaultThinkingLevel
        ? { defaultThinkingLevel: inferred.defaultThinkingLevel }
        : {}),
    };
    setModels((prev) => [...prev, nextModel]);
    setNewModelId("");
    setNewModelLabel("");
    setDirty(true);
  };

  const handleRemoveModel = (id: string) => {
    if (models.length <= 1) {
      onToast("Cần giữ ít nhất 1 model trong danh sách.", "warning");
      return;
    }
    const remaining = models.filter((m) => m.id !== id);
    setModels(remaining);
    if (defaultModel === id && remaining[0]) {
      setDefaultModel(remaining[0].id);
    }
    setDirty(true);
  };

  const handleToggleModelEffort = (id: string) => {
    setModels((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        const nextEffort = m.supportsEffort === false;
        const inferred = inferClaudeModelMeta(m.id, m.label);
        return {
          ...m,
          supportsEffort: nextEffort,
          thinkingLevels: nextEffort
            ? (m.thinkingLevels && m.thinkingLevels.length > 0
                ? m.thinkingLevels
                : inferred.thinkingLevels ?? DEFAULT_CLAUDE_EFFORT_LEVELS)
            : [],
          defaultThinkingLevel: nextEffort
            ? (m.defaultThinkingLevel ?? inferred.defaultThinkingLevel ?? "medium")
            : undefined,
        };
      }),
    );
    setDirty(true);
  };

  const handleTest = async () => {
    setBusy("test");
    setTestResult(null);
    try {
      const res = await api.testClaudeCodeConnection({
        baseUrl: baseUrl.trim() || undefined,
        authToken: authTokenInput.trim() || undefined,
        authMode,
        model: defaultModel || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        resolvedAuthHeader: authMode === "api-key" ? "x-api-key" : "bearer",
        error: err instanceof Error ? err.message : "Test connection failed",
      });
    } finally {
      setBusy(null);
    }
  };

  const handleFetchModels = async () => {
    setBusy("fetch");
    try {
      const res = await api.fetchClaudeCodeModels({
        baseUrl: baseUrl.trim() || undefined,
        authToken: authTokenInput.trim() || undefined,
        authMode,
      });
      if (!res.ok) {
        onToast(res.error || "Không lấy được danh sách model từ API.", "error");
        return;
      }
      const prevByLowerId = new Map<string, ClaudeCodeModelOption>();
      for (const existing of models) {
        prevByLowerId.set(existing.id.toLowerCase(), existing);
      }
      const fetchedIds = new Set(res.models.map((m) => m.id.toLowerCase()));
      const sameProvider = Boolean(
        status?.baseUrl &&
          baseUrl.trim() &&
          normalizeClaudeBaseUrl(baseUrl) === normalizeClaudeBaseUrl(status.baseUrl),
      );

      let addedCount = 0;
      let updatedCount = 0;
      const nextModels: ClaudeCodeModelOption[] = res.models.map((fetched) => {
        const existing = prevByLowerId.get(fetched.id.toLowerCase());
        if (!existing) {
          addedCount += 1;
          return fetched;
        }
        const next: ClaudeCodeModelOption = { ...fetched };
        if (sameProvider) {
          if (existing.supportsEffort === false) {
            next.supportsEffort = false;
            next.thinkingLevels = [];
            delete next.defaultThinkingLevel;
          } else if (
            existing.defaultThinkingLevel &&
            next.thinkingLevels?.some((l) => l.value === existing.defaultThinkingLevel)
          ) {
            next.defaultThinkingLevel = existing.defaultThinkingLevel;
          }
        }
        if (JSON.stringify(next) !== JSON.stringify(existing)) {
          updatedCount += 1;
        }
        return next;
      });

      const removedCount = models.filter((m) => !fetchedIds.has(m.id.toLowerCase())).length;
      const nextDefaultModel = nextModels.some((m) => m.id === defaultModel)
        ? defaultModel
        : (nextModels.find((m) => /claude-sonnet/i.test(m.id))?.id ??
          nextModels[0]?.id ??
          defaultModel);

      const deltaParts: string[] = [];
      if (addedCount > 0) deltaParts.push(`+${addedCount}`);
      if (updatedCount > 0) deltaParts.push(`cập nhật ${updatedCount}`);
      if (removedCount > 0) deltaParts.push(`xoá ${removedCount} cũ`);
      const deltaSummary = deltaParts.join(", ");

      const pricedNote =
        typeof res.pricedModelsCount === "number" && res.pricedModelsCount > 0
          ? ` (${res.pricedModelsCount} model có giá${(res.pricingSource && PRICING_SOURCE_LABELS[res.pricingSource]) || ""})`
          : "";

      const isSavedCredsUnchanged = Boolean(
        status?.configured &&
          !authTokenInput.trim() &&
          sameProvider &&
          authMode === status.authMode,
      );
      const hasModelChanges =
        addedCount > 0 ||
        updatedCount > 0 ||
        removedCount > 0 ||
        nextDefaultModel !== defaultModel;

      if (isSavedCredsUnchanged) {
        if (hasModelChanges) {
          const saved = await api.updateClaudeCodeConfig({
            models: nextModels,
            defaultModel: nextDefaultModel,
          });
          setModels(saved.status.models);
          setDefaultModel(saved.status.defaultModel);
          setDirty(false);
          onStatusChange?.(saved.status);
          await onSaved?.();
          onToast(
            `Đã đồng bộ & lưu ${saved.status.models.length} model (${deltaSummary || "cập nhật"}${pricedNote}).`,
            "success",
          );
        } else {
          onToast(`Đã khớp ${res.models.length} model trên endpoint${pricedNote}.`, "success");
        }
      } else {
        setModels(nextModels);
        setDefaultModel(nextDefaultModel);
        setDirty(true);
        onToast(
          `Đã tải ${nextModels.length} model từ API (${deltaSummary || "mới"}${pricedNote}) — bấm Lưu Claude Code để áp dụng.`,
          "success",
        );
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi khi fetch /v1/models", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async () => {
    setBusy("save");
    try {
      const res = await api.updateClaudeCodeConfig({
        baseUrl: baseUrl.trim(),
        ...(authTokenInput.trim() ? { authToken: authTokenInput.trim() } : {}),
        authMode,
        defaultModel,
        models,
      });
      setAuthTokenInput("");
      setDirty(false);
      setBaseUrl(res.status.baseUrl);
      setAuthMode(res.status.authMode);
      setModels(res.status.models);
      setDefaultModel(res.status.defaultModel);
      onStatusChange?.(res.status);
      await onSaved?.();
      if (res.status.configured) {
        void api
          .getClaudeCodeQuota(true)
          .then((qRes) => {
            onStatusChange?.({ ...res.status, quota: qRes.quota });
          })
          .catch(() => {
            // ignore transient quota refresh error after save
          });
      }
      onToast("Đã lưu cấu hình Claude Code.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không lưu được cấu hình Claude Code.", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleClearToken = async () => {
    setBusy("clear");
    try {
      const res = await api.updateClaudeCodeConfig({ clearAuthToken: true });
      setAuthTokenInput("");
      onStatusChange?.(res.status);
      await onSaved?.();
      onToast("Đã xoá Auth Token đã lưu của Claude Code.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không xoá được token.", "error");
    } finally {
      setBusy(null);
    }
  };

  const toneClass = !status
    ? "bg-white/[0.04] border-white/[0.08] text-zinc-400"
    : !status.installed
      ? "bg-rose-500/12 border-rose-400/25 text-rose-300"
      : status.configured
        ? "bg-emerald-500/12 border-emerald-400/25 text-emerald-300"
        : "bg-white/[0.04] border-white/[0.08] text-zinc-400";

  const dotClass = !status
    ? "bg-zinc-500"
    : !status.installed
      ? "bg-rose-400"
      : status.configured
        ? "bg-emerald-400"
        : "bg-zinc-500";

  const statusText = !status
    ? "Đang kiểm tra"
    : !status.installed
      ? "CLI chưa cài"
      : status.configured
        ? "Đã cấu hình"
        : "Chưa cấu hình";

  return (
    <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] overflow-hidden">
      {/* Header */}
      <div className="px-3.5 py-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <img src={claudeLogo} alt="" className="w-4 h-4 shrink-0" />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-zinc-100">Claude Code</span>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-full border shrink-0",
                  toneClass,
                )}
              >
                <span className={cn("w-1.5 h-1.5 rounded-full", dotClass)} />
                {statusText}
              </span>
              {status?.version && (
                <span className="text-[10.5px] font-mono text-zinc-500 truncate">
                  {status.version}
                </span>
              )}
              {dirty && (
                <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/25 text-[10px] font-medium text-amber-200">
                  Chưa lưu
                </span>
              )}
            </div>
            <p className="text-[10.5px] text-zinc-500 mt-0.5">
              Claude Code CLI + Anthropic / Gamikey / Stali API token + Hub MCP &amp; Log Inspector
            </p>
          </div>
        </div>

        <Button
          variant="subtle"
          size="sm"
          disabled={loading || busy !== null}
          onClick={() => onRefresh?.(true)}
          className="h-7 px-2.5 gap-1.5 text-[11px]"
        >
          <RefreshCw className={cn("w-3 h-3", loading && "animate-spin")} />
          <span>Kiểm tra</span>
        </Button>
      </div>

      {/* Body */}
      <div className="border-t border-white/[0.06] px-3.5 py-3 space-y-3">
        {status && !status.installed && (
          <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-200 space-y-1">
            <div>Binary <code className="font-mono">claude</code> chưa có trên Hub host.</div>
            <div className="font-mono text-[10.5px] text-rose-300/90">
              npm install -g --prefix ~/.local @anthropic-ai/claude-code
            </div>
          </div>
        )}

        {/* Presets */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-zinc-500">Preset nhanh:</span>
          <button
            type="button"
            onClick={() => applyPreset("gamikey")}
            className="px-2 py-0.5 rounded-full bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.08] text-amber-200 transition-colors"
          >
            Gamikey (ai.gamikey.com)
          </button>
          <button
            type="button"
            onClick={() => applyPreset("stali")}
            className="px-2 py-0.5 rounded-full bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.08] text-emerald-200 transition-colors"
          >
            Stali (api.stali.vn)
          </button>
          <button
            type="button"
            onClick={() => applyPreset("anthropic")}
            className="px-2 py-0.5 rounded-full bg-white/[0.05] hover:bg-white/[0.09] border border-white/[0.08] text-zinc-300 transition-colors"
          >
            Anthropic (api.anthropic.com)
          </button>
        </div>

        {/* Base URL + Auth Header */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
          <div className="sm:col-span-2 space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="claude-base-url" className="text-[11px] font-medium text-zinc-300">
                Base URL
              </label>
              <span className="text-[10px] text-zinc-500">Không cần /v1 (tự chuẩn hoá)</span>
            </div>
            <input
              id="claude-base-url"
              type="text"
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setDirty(true);
                setTestResult(null);
              }}
              placeholder="https://api.stali.vn"
              autoComplete="off"
              className="w-full bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="claude-auth-mode" className="text-[11px] font-medium text-zinc-300">
              Auth Header
            </label>
            <select
              id="claude-auth-mode"
              value={authMode}
              onChange={(e) => {
                setAuthMode(e.target.value as ClaudeCodeAuthMode);
                setDirty(true);
                setTestResult(null);
              }}
              className="w-full bg-agy-code border border-white/[0.09] rounded-xl px-2.5 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50 [color-scheme:dark]"
            >
              <option value="auto" className="bg-agy-surface">
                Auto (Host-based)
              </option>
              <option value="auth-token" className="bg-agy-surface">
                Bearer (AUTH_TOKEN)
              </option>
              <option value="api-key" className="bg-agy-surface">
                x-api-key (API_KEY)
              </option>
            </select>
          </div>
        </div>

        {/* Auth Token */}
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="claude-auth-token" className="text-[11px] font-medium text-zinc-300">
              Auth Token
            </label>
            <div className="flex items-center gap-2 text-[10.5px]">
              {status?.authTokenConfigured && status.authTokenMasked && (
                <span className="font-mono text-emerald-300/90 bg-emerald-500/10 border border-emerald-400/20 px-1.5 py-px rounded">
                  {status.authTokenSource === "env" ? "env: " : ""}
                  {status.authTokenMasked}
                </span>
              )}
              {status?.authTokenSource === "config" && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleClearToken()}
                  className="text-rose-300 hover:text-rose-200 underline underline-offset-2 disabled:opacity-50"
                >
                  Xoá token
                </button>
              )}
            </div>
          </div>

          <div className="relative flex items-center">
            <input
              id="claude-auth-token"
              type={showToken ? "text" : "password"}
              value={authTokenInput}
              onChange={(e) => {
                setAuthTokenInput(e.target.value);
                setDirty(true);
                setTestResult(null);
              }}
              placeholder={
                status?.authTokenConfigured
                  ? "Để trống để giữ nguyên token hiện tại, hoặc dán token mới..."
                  : "sk-..."
              }
              autoComplete="new-password"
              className="w-full bg-agy-code border border-white/[0.09] rounded-xl pl-3 pr-9 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50"
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              aria-label={showToken ? "Ẩn token" : "Hiện token"}
              className="absolute right-2.5 text-zinc-400 hover:text-zinc-200"
            >
              {showToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>

        {/* Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="coastal"
              size="sm"
              disabled={busy !== null}
              onClick={() => void handleTest()}
              className="gap-1.5"
            >
              {busy === "test" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>Kiểm tra kết nối</span>
            </Button>

            <Button
              variant="secondary"
              size="sm"
              disabled={busy !== null}
              onClick={() => void handleFetchModels()}
              className="gap-1.5"
            >
              {busy === "fetch" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              <span>Lấy model từ API</span>
            </Button>
          </div>

          <Button
            variant="primary"
            size="sm"
            disabled={busy !== null}
            onClick={() => void handleSave()}
            className="gap-1.5"
          >
            {busy === "save" ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Save className="w-3.5 h-3.5" />
            )}
            <span>Lưu Claude Code</span>
          </Button>
        </div>

        {testResult && (
          <div
            className={cn(
              "px-3 py-2 rounded-lg border text-[11px] font-mono break-words",
              testResult.ok
                ? "bg-emerald-500/10 border-emerald-400/25 text-emerald-300"
                : "bg-rose-500/10 border-rose-400/25 text-rose-300",
            )}
          >
            {testResult.ok ? (
              <span>
                {testResult.message || "Kết nối thành công"} · header:{testResult.resolvedAuthHeader} ·{" "}
                {testResult.latencyMs}ms
              </span>
            ) : (
              <span>{testResult.error || "Kết nối thất bại"}</span>
            )}
          </div>
        )}

        {status?.configured && status.quota && <QuotaBanner quota={status.quota} />}

        {/* Flexible Model List */}
        <div className="pt-2.5 border-t border-white/[0.06] space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-zinc-300">
              Danh sách Model (
              {modelFilter.trim() ? `${filteredModels.length}/${models.length}` : models.length})
            </span>
            <button
              type="button"
              onClick={() => {
                setModels(DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })));
                setDefaultModel("claude-sonnet-4-6");
                setDirty(true);
              }}
              className="inline-flex items-center gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-200 transition-colors"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Khôi phục mặc định</span>
            </button>
          </div>

          {models.length > 8 && (
            <div className="relative flex items-center">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 pointer-events-none" />
              <input
                type="text"
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                placeholder="Tìm model theo ID hoặc tên..."
                className="w-full bg-agy-code border border-white/[0.08] rounded-lg pl-8 pr-3 py-1.5 sm:py-1 text-base sm:text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50"
              />
            </div>
          )}

          <div className="rounded-lg bg-agy-code/60 border border-white/[0.07] divide-y divide-white/[0.06] max-h-60 overflow-y-auto">
            {filteredModels.length === 0 ? (
              <div className="px-3 py-4 text-center text-[11px] text-zinc-500">
                Không có model khớp bộ lọc.
              </div>
            ) : (
            filteredModels.map((m) => {
              const isDefault = m.id === defaultModel;
              const effortOn = m.supportsEffort !== false;
              const pricingLine = formatPricingLine(m.pricing);
              return (
                <div
                  key={m.id}
                  className="px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-medium text-zinc-100 truncate">{m.label}</span>
                      <span className="font-mono text-[10px] text-zinc-400 bg-white/[0.04] px-1.5 py-px rounded">
                        {m.id}
                      </span>
                      <span className="font-mono text-[10px] text-zinc-500">
                        {formatContextShort(m.contextWindow)}
                      </span>
                    </div>
                    {pricingLine && (
                      <div className="font-mono text-[10px] text-zinc-400 truncate">
                        {pricingLine}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleToggleModelEffort(m.id)}
                      title="Bật/tắt thanh chỉnh Effort (--effort)"
                      className={cn(
                        "px-1.5 py-0.5 rounded text-[10px] font-mono border transition-colors",
                        effortOn
                          ? "bg-coastal-900/80 border-coastal-400/25 text-coastal-200"
                          : "bg-white/[0.03] border-white/[0.08] text-zinc-500",
                      )}
                    >
                      {effortOn ? "Effort" : "No effort"}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setDefaultModel(m.id);
                        setDirty(true);
                      }}
                      title={isDefault ? "Model mặc định của Claude Code" : "Đặt làm mặc định"}
                      className={cn(
                        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border transition-colors",
                        isDefault
                          ? "bg-amber-950/60 border-amber-400/30 text-amber-200"
                          : "bg-white/[0.03] border-white/[0.08] text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      {isDefault ? (
                        <Check className="w-2.5 h-2.5 text-amber-300" />
                      ) : (
                        <Star className="w-2.5 h-2.5" />
                      )}
                      <span>{isDefault ? "Mặc định" : "Chọn"}</span>
                    </button>

                    <button
                      type="button"
                      disabled={models.length <= 1}
                      onClick={() => handleRemoveModel(m.id)}
                      title="Xoá model khỏi danh sách"
                      aria-label={`Xoá model ${m.id}`}
                      className="p-1 rounded text-zinc-500 hover:text-rose-300 disabled:opacity-30"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            }))}
          </div>

          {/* Add custom model row */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 p-2 rounded-lg bg-agy-code/40 border border-white/[0.06] items-center">
            <input
              type="text"
              value={newModelId}
              onChange={(e) => setNewModelId(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddCustomModel();
                }
              }}
              placeholder="Model ID (vd: claude-opus-4-6)"
              className="sm:col-span-5 bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-base sm:text-[11px] font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50"
            />
            <input
              type="text"
              value={newModelLabel}
              onChange={(e) => setNewModelLabel(e.target.value)}
              placeholder="Tên hiển thị (tuỳ chọn)"
              className="sm:col-span-3 bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-base sm:text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50"
            />
            <select
              aria-label="Context window"
              value={newModelCtx}
              onChange={(e) => setNewModelCtx(e.target.value as "200k" | "1m")}
              className="sm:col-span-2 bg-agy-code border border-white/[0.09] rounded-lg px-2 py-1.5 text-base sm:text-[11px] font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50 [color-scheme:dark]"
            >
              <option value="200k" className="bg-agy-surface">200k</option>
              <option value="1m" className="bg-agy-surface">1M</option>
            </select>
            <div className="sm:col-span-2 flex items-center justify-between gap-2">
              <label className="inline-flex items-center gap-1 text-[10.5px] text-zinc-400 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={newModelEffort}
                  onChange={(e) => setNewModelEffort(e.target.checked)}
                  className="accent-agy-accent"
                />
                <span>Effort</span>
              </label>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleAddCustomModel}
                className="gap-1 h-7 px-2.5 shrink-0"
              >
                <Plus className="w-3 h-3" />
                <span>Thêm</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
