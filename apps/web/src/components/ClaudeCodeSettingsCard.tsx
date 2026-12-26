import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import {
  DEFAULT_CLAUDE_CODE_MODELS,
  describeClaudePricing,
  describeOpenRouterProviderRouting,
  inferClaudeModelMeta,
  isHardDisabledEffortModel,
  mergeSyncedModelEffort,
  resolveEffortSpec,
  toEffortOptions,
  type ClaudeCodeAuthMode,
  type ClaudeCodeModelOption,
  type ClaudeCodeModelOptionInput,
  type ClaudeCodeProfileSummary,
  type ClaudeCodeQuota,
  type ClaudeCodeStatus,
  type ClaudeCodeSyncModelsResult,
  type ClaudeCodeTestResult,
  type ClaudeProviderId,
  type ClaudeProviderPreset,
  type OpenRouterProviderRouting,
} from "@studio/protocol";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Eye,
  EyeOff,
  Loader2,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useId, useEffect, useMemo, useRef, useState } from "react";
import { InlineConfirm } from "./ui/InlineConfirm";
import { useAccountOrder } from "../hooks/useAccountOrder";
import { sortItemsByAccountOrder } from "../lib/accountOrder";
import { api } from "../lib/api";
import {
  detectClientClaudeProviderId,
  FALLBACK_CLAUDE_PRESETS,
  formatClaudeContextShort,
  formatClaudeQuotaAccountSummary,
  formatClaudeQuotaAmount,
  formatClaudeQuotaExpiry,
  formatClaudeQuotaHeadline,
  formatClaudeQuotaReset,
  getClaudeProviderSolidBadgeStyle,
  tryGetClaudeBaseOrigin,
} from "../lib/claudeCodeUi";
import { cn } from "../lib/cn";
import { OpenRouterProviderPinModal } from "./OpenRouterProviderPinModal";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

interface ClaudeCodeSettingsCardProps {
  status: ClaudeCodeStatus | null;
  loading?: boolean;
  quotaLoading?: boolean;
  onRefresh?: (force?: boolean) => void;
  onRefreshQuota?: (force?: boolean, profileId?: string) => void;
  onStatusChange?: (status: ClaudeCodeStatus) => void;
  onSaved?: () => Promise<void>;
  onToast: NotifyFn;
}

const QUOTA_STATUS_BADGES: Record<string, { cls: string; label: string }> = {
  active: {
    cls: "bg-emerald-400 text-zinc-950",
    label: "Hoạt động",
  },
  paused: {
    cls: "bg-amber-400 text-zinc-950",
    label: "Tạm khoá",
  },
  exhausted: {
    cls: "bg-rose-500 text-white",
    label: "Hết hạn mức",
  },
  expired: {
    cls: "bg-rose-500 text-white",
    label: "Hết hạn",
  },
};

function formatSyncPricingNote(res: {
  pricingSource?: string | null;
  pricingSourceLabel?: string | null;
  pricedModelsCount?: number;
}): string {
  if (typeof res.pricedModelsCount !== "number" || res.pricedModelsCount <= 0) return "";
  const sourceDesc = res.pricingSourceLabel
    ? ` từ ${res.pricingSourceLabel}`
    : res.pricingSource === "web"
      ? " từ web gateway"
      : res.pricingSource === "api"
        ? " từ API"
        : "";
  return ` (${res.pricedModelsCount} model có giá${sourceDesc})`;
}

function formatSyncDeltaSummary(stats: {
  addedCount: number;
  updatedCount: number;
  removedCount: number;
}): string {
  const parts: string[] = [];
  if (stats.addedCount > 0) parts.push(`+${stats.addedCount}`);
  if (stats.updatedCount > 0) parts.push(`cập nhật ${stats.updatedCount}`);
  if (stats.removedCount > 0) parts.push(`xoá ${stats.removedCount} cũ`);
  return parts.join(", ");
}

function formatHostBadge(baseUrl: string): string {
  return baseUrl.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function formatAuthModeLabel(authMode: ClaudeCodeAuthMode): string {
  if (authMode === "auth-token") return "Bearer (AUTH_TOKEN)";
  if (authMode === "api-key") return "x-api-key (API_KEY)";
  return "Auto (Host-based)";
}

function QuotaBanner({ quota, compact = false }: { quota: ClaudeCodeQuota; compact?: boolean }) {
  if (quota.unsupported) {
    if (compact) return null;
    return (
      <div className="px-3 py-2 rounded-lg bg-agy-code/50 border border-white/[0.06] text-[10.5px] text-zinc-400">
        {quota.label || "Gateway này không cung cấp API kiểm tra số dư."}
      </div>
    );
  }
  if (!quota.available) {
    if (!quota.error) return null;
    return (
      <div
        className={cn(
          "rounded-lg bg-agy-code/60 border border-white/[0.07] text-[10.5px] text-zinc-400 break-words",
          compact ? "px-2.5 py-1.5" : "px-3 py-2",
        )}
      >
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

  const badge = quota.status ? QUOTA_STATUS_BADGES[quota.status] : undefined;
  const accountSummary = formatClaudeQuotaAccountSummary(quota);
  const resetText = formatClaudeQuotaReset(quota);
  const expiryText = formatClaudeQuotaExpiry(quota.expiresAt);
  const showSpentSuffix =
    typeof quota.spentUsd === "number" &&
    Number.isFinite(quota.spentUsd) &&
    typeof quota.remainingUsd === "number" &&
    Number.isFinite(quota.remainingUsd);
  const keyClampedByAccount =
    showSpentSuffix &&
    typeof quota.keyRemainingUsd === "number" &&
    Number.isFinite(quota.keyRemainingUsd) &&
    Math.abs(quota.keyRemainingUsd - (quota.remainingUsd ?? 0)) > 0.005;

  return (
    <div
      className={cn(
        "rounded-lg bg-agy-code/60 border border-white/[0.07] space-y-1.5",
        compact ? "px-2.5 py-2" : "px-3 py-2.5",
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="text-zinc-400 font-medium">{quota.label || "Số dư API"}</span>
          <span className="font-mono font-medium text-zinc-100 tabular-nums">
            {formatClaudeQuotaHeadline(quota)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {badge && (
            <span
              className={cn(
                "text-[10px] font-mono font-medium px-1.5 py-px rounded-full shrink-0",
                badge.cls,
              )}
            >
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

      {(accountSummary || showSpentSuffix || resetText) && (
        <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
          <span className="text-zinc-400 truncate">
            {accountSummary ??
              (showSpentSuffix ? (
                <>
                  đã dùng {formatClaudeQuotaAmount(quota.spentUsd, quota)}
                  {keyClampedByAccount
                    ? ` · key còn ${formatClaudeQuotaAmount(quota.keyRemainingUsd, quota)}`
                    : ""}
                </>
              ) : null)}
          </span>
          {resetText && <span className="text-zinc-500 shrink-0">{resetText}</span>}
        </div>
      )}

      {pct !== null && (
        <div className="h-1 w-full rounded-full bg-white/[0.07] overflow-hidden">
          <div
            className={cn("h-full rounded-full transition-[width,background-color] duration-300 ease-out", barTone)}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}

      {expiryText && <div className="text-[10px] font-mono text-zinc-500">{expiryText}</div>}
    </div>
  );
}

interface ClaudeProfileEditorProps {
  mode: "create" | "edit";
  profile: ClaudeCodeProfileSummary | null;
  presets: ClaudeProviderPreset[];
  hasExistingProfiles: boolean;
  existingIds: Set<string>;
  existingProviderIds: Set<ClaudeProviderId>;
  onStatusChange?: (status: ClaudeCodeStatus) => void;
  onRefreshQuota?: (force?: boolean, profileId?: string) => void;
  onSaved?: () => Promise<void>;
  onCreatedProfile?: (profileId: string) => void;
  onStartCreate?: () => void;
  onClose?: () => void;
  onToast: NotifyFn;
}

function pickInitialCreatePreset(
  presets: ClaudeProviderPreset[],
  existingIds: Set<string>,
  existingProviderIds: Set<ClaudeProviderId>,
): ClaudeProviderPreset {
  const preferredOrder: ClaudeProviderId[] = [
    "openrouter",
    "alibaba",
    "stali",
    "gamikey",
    "anthropic",
    "custom",
  ];
  for (const id of preferredOrder) {
    if (!existingProviderIds.has(id) && !existingIds.has(id)) {
      const found = presets.find((p) => p.id === id);
      if (found) return found;
    }
  }
  for (const id of preferredOrder) {
    if (!existingIds.has(id)) {
      const found = presets.find((p) => p.id === id);
      if (found) return found;
    }
  }
  return presets.find((p) => p.id === "openrouter") ?? presets[0] ?? FALLBACK_CLAUDE_PRESETS[0]!;
}

function ClaudeProfileEditor({
  mode,
  profile,
  presets,
  hasExistingProfiles,
  existingIds,
  existingProviderIds,
  onStatusChange,
  onRefreshQuota,
  onSaved,
  onCreatedProfile,
  onStartCreate,
  onClose,
  onToast,
}: ClaudeProfileEditorProps) {
  const formId = useId();
  const [confirmClearToken, setConfirmClearToken] = useState(false);
  const clearTokenTrigger = useRef<HTMLButtonElement>(null);
  const initialPreset = useMemo(
    () => pickInitialCreatePreset(presets, existingIds, existingProviderIds),
    // Computed once per keyed editor mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const [providerId, setProviderId] = useState<ClaudeProviderId>(
    mode === "edit" && profile ? profile.providerId : initialPreset.id,
  );
  const [label, setLabel] = useState<string>(
    mode === "edit" && profile
      ? profile.label
      : initialPreset.id === "custom"
        ? "Custom Proxy"
        : initialPreset.label,
  );
  const [customId, setCustomId] = useState("");
  const [labelManuallyEdited, setLabelManuallyEdited] = useState(mode === "edit");
  const [setAsDefault, setSetAsDefault] = useState(!hasExistingProfiles);

  const [baseUrl, setBaseUrl] = useState<string>(
    mode === "edit" && profile ? profile.baseUrl : initialPreset.defaultBaseUrl,
  );
  const [authTokenInput, setAuthTokenInput] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [authMode, setAuthMode] = useState<ClaudeCodeAuthMode>(
    mode === "edit" && profile ? profile.authMode : initialPreset.defaultAuthMode,
  );
  const [models, setModels] = useState<ClaudeCodeModelOption[]>(() => {
    if (mode === "edit" && profile && profile.models.length > 0) {
      return profile.models;
    }
    return DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
  });
  const [defaultModel, setDefaultModel] = useState<string>(() => {
    if (mode === "edit" && profile) {
      return profile.defaultModel || profile.models[0]?.id || "claude-sonnet-4-6";
    }
    return DEFAULT_CLAUDE_CODE_MODELS[0]?.id ?? "claude-sonnet-4-6";
  });
  const [modelsCustomized, setModelsCustomized] = useState(false);
  const [dirty, setDirty] = useState(false);

  const [newModelId, setNewModelId] = useState("");
  const [newModelLabel, setNewModelLabel] = useState("");
  const [newModelCtx, setNewModelCtx] = useState<"200k" | "1m">("200k");
  const [newModelEffort, setNewModelEffort] = useState(true);
  const [modelFilter, setModelFilter] = useState("");

  const [busy, setBusy] = useState<"test" | "fetch" | "save" | "clear" | null>(null);
  const [testResult, setTestResult] = useState<ClaudeCodeTestResult | null>(null);
  const [advancedEndpointOpen, setAdvancedEndpointOpen] = useState(
    (mode === "edit" && profile ? profile.providerId : initialPreset.id) === "custom",
  );
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [pinningModel, setPinningModel] = useState<ClaudeCodeModelOption | null>(null);
  const [clearedPinIds, setClearedPinIds] = useState<Set<string>>(() => new Set());
  const tokenInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (mode !== "edit" || !profile || dirty) return;
    setProviderId(profile.providerId);
    setLabel(profile.label);
    setBaseUrl(profile.baseUrl);
    setAuthMode(profile.authMode);
    setModels(profile.models.length > 0 ? profile.models : DEFAULT_CLAUDE_CODE_MODELS);
    setDefaultModel(profile.defaultModel || profile.models[0]?.id || "claude-sonnet-4-6");
  }, [mode, profile, dirty]);

  const activePreset = useMemo(
    () => presets.find((p) => p.id === providerId) ?? FALLBACK_CLAUDE_PRESETS.find((p) => p.id === providerId),
    [presets, providerId],
  );

  const originalOrigin = useMemo(
    () => (mode === "edit" && profile?.baseUrl ? tryGetClaudeBaseOrigin(profile.baseUrl) : null),
    [mode, profile?.baseUrl],
  );
  const currentOrigin = useMemo(() => tryGetClaudeBaseOrigin(baseUrl), [baseUrl]);
  const isOriginChanged = Boolean(
    mode === "edit" &&
      profile?.baseUrl &&
      ((originalOrigin && currentOrigin && originalOrigin !== currentOrigin) ||
        (!originalOrigin && baseUrl.trim() !== profile.baseUrl.trim())),
  );

  const filteredModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
    );
  }, [models, modelFilter]);

  const recomputeModelsForProvider = (
    list: ClaudeCodeModelOption[],
    nextProviderId: ClaudeProviderId,
  ): ClaudeCodeModelOption[] =>
    list.map((m) => {
      const spec = resolveEffortSpec({
        modelId: m.id,
        engine: "claude-code",
        providerId: nextProviderId,
      });
      const copy: ClaudeCodeModelOption = {
        ...m,
        supportsEffort: spec.supported,
        thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
      };
      if (spec.supported) {
        copy.defaultThinkingLevel = spec.defaultLevel;
      } else {
        delete copy.defaultThinkingLevel;
      }
      delete copy.effortOverride;
      if (nextProviderId !== "openrouter") {
        delete copy.providerRouting;
      }
      return copy;
    });

  const applyPreset = (preset: ClaudeProviderPreset) => {
    const prevOrigin = tryGetClaudeBaseOrigin(baseUrl);
    const nextUrl = preset.defaultBaseUrl || (mode === "create" ? "" : baseUrl);
    const nextOrigin = tryGetClaudeBaseOrigin(nextUrl);
    if (prevOrigin && (!nextOrigin || prevOrigin !== nextOrigin)) {
      setAuthTokenInput("");
    }
    setConfirmClearToken(false);
    const switchingProvider = preset.id !== providerId;
    setDirty(true);
    setTestResult(null);
    setProviderId(preset.id);
    setAdvancedEndpointOpen(preset.id === "custom");
    if (preset.defaultBaseUrl) {
      setBaseUrl(preset.defaultBaseUrl);
    } else if (mode === "create") {
      setBaseUrl("");
    }
    setAuthMode(preset.defaultAuthMode);
    if (mode === "create") {
      if (!labelManuallyEdited) {
        setLabel(preset.id === "custom" ? "Custom Proxy" : preset.label);
      }
      setModelsCustomized(false);
      setModels(DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })));
      setDefaultModel(DEFAULT_CLAUDE_CODE_MODELS[0]?.id ?? "claude-sonnet-4-6");
    } else if (switchingProvider) {
      setModelsCustomized(false);
      setModels((prev) => recomputeModelsForProvider(prev, preset.id));
    }
  };

  const requireTokenIfOriginChanged = (): boolean => {
    if (mode === "create") {
      if (!authTokenInput.trim()) {
        onToast("Nhập Auth Token trước khi kiểm tra hoặc lưu profile mới.", "warning");
        tokenInputRef.current?.focus();
        return false;
      }
      return true;
    }
    if (isOriginChanged && !authTokenInput.trim()) {
      onToast(
        "Đã đổi sang gateway/origin mới — vui lòng nhập Auth Token mới cho endpoint này.",
        "warning",
      );
      tokenInputRef.current?.focus();
      return false;
    }
    return true;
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
    const overrideVal = newModelEffort ? "enabled" : "disabled";
    const inferred = inferClaudeModelMeta(trimmedId, newModelLabel.trim() || undefined, {
      providerId,
      effortOverride: overrideVal,
    });
    const contextWindow = newModelCtx === "1m" ? 1_000_000 : (inferred.contextWindow ?? 200_000);
    const hardDisabled = isHardDisabledEffortModel(trimmedId, providerId);
    const nextModel: ClaudeCodeModelOption = {
      ...inferred,
      id: trimmedId,
      label: newModelLabel.trim() || inferred.label,
      contextWindow,
      ...(hardDisabled ? {} : { effortOverride: overrideVal }),
    };
    if (!nextModel.supportsEffort) {
      delete nextModel.defaultThinkingLevel;
    }
    setModels((prev) => [...prev, nextModel]);
    setNewModelId("");
    setNewModelLabel("");
    setModelsCustomized(true);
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
    setModelsCustomized(true);
    setDirty(true);
  };

  const handleToggleModelEffort = (id: string) => {
    setModels((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        if (isHardDisabledEffortModel(m.id, providerId)) {
          return {
            ...m,
            supportsEffort: false,
            thinkingLevels: [],
            defaultThinkingLevel: undefined,
            effortOverride: undefined,
          };
        }
        const nextEffort = m.supportsEffort === false;
        const overrideVal = nextEffort ? "enabled" : "disabled";
        const spec = resolveEffortSpec({
          modelId: m.id,
          engine: "claude-code",
          providerId,
          preferredDefault: m.defaultThinkingLevel,
          effortOverride: overrideVal,
        });
        return {
          ...m,
          supportsEffort: spec.supported,
          thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
          defaultThinkingLevel: spec.supported ? spec.defaultLevel : undefined,
          effortOverride: overrideVal,
        };
      }),
    );
    setModelsCustomized(true);
    setDirty(true);
  };

  const handleTest = async () => {
    if (!baseUrl.trim()) {
      onToast("Nhập Base URL trước khi kiểm tra kết nối.", "warning");
      return;
    }
    if (!requireTokenIfOriginChanged()) return;

    setBusy("test");
    setTestResult(null);
    try {
      const res = await api.testClaudeCodeConnection({
        ...(mode === "edit" && profile ? { profileId: profile.id } : {}),
        providerId,
        baseUrl: baseUrl.trim(),
        ...(authTokenInput.trim() ? { authToken: authTokenInput.trim() } : {}),
        authMode,
        ...(mode === "edit" || modelsCustomized || providerId === "custom"
          ? { model: defaultModel || undefined }
          : {}),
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
    if (!baseUrl.trim()) {
      onToast("Nhập Base URL trước khi lấy model.", "warning");
      return;
    }
    if (!requireTokenIfOriginChanged()) return;

    setBusy("fetch");
    try {
      const isSavedProfileUnchanged = Boolean(
        mode === "edit" &&
          profile &&
          profile.configured &&
          !dirty &&
          !authTokenInput.trim() &&
          !isOriginChanged &&
          authMode === profile.authMode &&
          providerId === profile.providerId &&
          label.trim() === profile.label,
      );

      if (isSavedProfileUnchanged && profile) {
        const synced: ClaudeCodeSyncModelsResult = await api.syncClaudeCodeProfileModels(profile.id);
        const savedProfile = synced.status.profiles.find((p) => p.id === profile.id) ?? null;
        if (savedProfile) {
          setModels(savedProfile.models);
          setDefaultModel(savedProfile.defaultModel);
        }
        setDirty(false);
        setModelsCustomized(false);
        onStatusChange?.(synced.status);
        await onSaved?.();
        const deltaSummary = formatSyncDeltaSummary(synced);
        const pricedNote = formatSyncPricingNote(synced);
        onToast(
          `Đã đồng bộ ${synced.fetchedCount} model (${deltaSummary || "đã khớp mới nhất"}${pricedNote}).`,
          "success",
        );
        return;
      }

      const res = await api.fetchClaudeCodeModels({
        ...(mode === "edit" && profile ? { profileId: profile.id } : {}),
        providerId,
        baseUrl: baseUrl.trim(),
        ...(authTokenInput.trim() ? { authToken: authTokenInput.trim() } : {}),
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
      const sameOrigin = mode === "edit" && !isOriginChanged && providerId === profile?.providerId;

      let addedCount = 0;
      let updatedCount = 0;
      const nextModels: ClaudeCodeModelOption[] = res.models.map((fetched) => {
        const existing = prevByLowerId.get(fetched.id.toLowerCase());
        if (!existing) {
          addedCount += 1;
          return fetched;
        }
        const next: ClaudeCodeModelOption = { ...fetched };
        if (sameOrigin) {
          const merged = mergeSyncedModelEffort({
            engine: "claude-code",
            providerId,
            existing,
            fetched,
            preserveLegacyDisable: providerId !== "alibaba",
          });
          next.supportsEffort = merged.supported;
          next.thinkingLevels = merged.thinkingLevels;
          if (merged.defaultThinkingLevel !== undefined) {
            next.defaultThinkingLevel = merged.defaultThinkingLevel;
          } else {
            delete next.defaultThinkingLevel;
          }
          if (merged.effortOverride !== undefined) {
            next.effortOverride = merged.effortOverride;
          } else {
            delete next.effortOverride;
          }
          if (providerId === "openrouter" && existing.providerRouting) {
            next.providerRouting = existing.providerRouting;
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

      const deltaSummary = formatSyncDeltaSummary({ addedCount, updatedCount, removedCount });
      const pricedNote = formatSyncPricingNote(res);
      setModels(nextModels);
      setDefaultModel(nextDefaultModel);
      setModelsCustomized(true);
      setDirty(true);
      onToast(
        `Đã tải ${nextModels.length} model từ API (${deltaSummary || "mới"}${pricedNote}) — bấm Lưu Profile để áp dụng.`,
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lỗi khi đồng bộ /v1/models", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSave = async () => {
    const trimmedLabel = label.trim();
    const trimmedBaseUrl = baseUrl.trim();
    if (!trimmedLabel) {
      onToast("Nhập tên hiển thị cho profile trước khi lưu.", "warning");
      return;
    }
    if (!trimmedBaseUrl) {
      onToast("Nhập Base URL trước khi lưu.", "warning");
      return;
    }
    if (!requireTokenIfOriginChanged()) return;

    setBusy("save");
    try {
      if (mode === "create") {
        const beforeIds = existingIds;
        const sendManualModels = providerId === "custom" || modelsCustomized;
        const res = await api.createClaudeCodeProfile({
          ...(customId.trim() ? { id: customId.trim() } : {}),
          label: trimmedLabel,
          providerId,
          baseUrl: trimmedBaseUrl,
          authToken: authTokenInput.trim(),
          authMode,
          ...(sendManualModels ? { defaultModel: defaultModel || undefined, models } : {}),
          ...(setAsDefault ? { setAsDefault: true } : {}),
        });
        const createdProfile =
          (customId.trim()
            ? res.status.profiles.find((p) => p.id === customId.trim())
            : undefined) ??
          res.status.profiles.find((p) => !beforeIds.has(p.id)) ??
          res.status.profiles[res.status.profiles.length - 1];
        setAuthTokenInput("");
        setDirty(false);
        setModelsCustomized(false);

        if (createdProfile?.configured && createdProfile.capabilities?.modelsApi) {
          try {
            const synced = await api.syncClaudeCodeProfileModels(createdProfile.id);
            onStatusChange?.(synced.status);
            await onSaved?.();
            onCreatedProfile?.(createdProfile.id);
            onRefreshQuota?.(true, createdProfile.id);
            const pricedNote = formatSyncPricingNote(synced);
            onToast(
              `Đã tạo profile "${trimmedLabel}" và đồng bộ ${synced.fetchedCount} model${pricedNote}.`,
              "success",
            );
            return;
          } catch (syncErr) {
            onStatusChange?.(res.status);
            await onSaved?.();
            onCreatedProfile?.(createdProfile.id);
            onRefreshQuota?.(true, createdProfile.id);
            const errMsg = syncErr instanceof Error ? syncErr.message : String(syncErr);
            onToast(
              `Đã tạo profile "${trimmedLabel}" (chưa đồng bộ được model: ${errMsg}).`,
              "warning",
            );
            return;
          }
        }

        onStatusChange?.(res.status);
        await onSaved?.();
        if (createdProfile) {
          onCreatedProfile?.(createdProfile.id);
          if (createdProfile.configured) {
            onRefreshQuota?.(true, createdProfile.id);
          }
        }
        onToast(`Đã tạo profile "${trimmedLabel}".`, "success");
      } else if (profile) {
        const shouldSendModels =
          modelsCustomized || (!isOriginChanged && providerId === profile.providerId);
        const modelsPayload: ClaudeCodeModelOptionInput[] = models.map((m) =>
          clearedPinIds.has(m.id.toLowerCase()) ? { ...m, providerRouting: null } : m,
        );
        const res = await api.updateClaudeCodeProfile(profile.id, {
          label: trimmedLabel,
          providerId,
          baseUrl: trimmedBaseUrl,
          ...(authTokenInput.trim() ? { authToken: authTokenInput.trim() } : {}),
          authMode,
          defaultModel: defaultModel || undefined,
          ...(shouldSendModels ? { models: modelsPayload } : {}),
        });
        const updatedProfile = res.status.profiles.find((p) => p.id === profile.id);
        setAuthTokenInput("");
        setDirty(false);
        setModelsCustomized(false);
        setClearedPinIds(new Set());
        if (updatedProfile) {
          setProviderId(updatedProfile.providerId);
          setLabel(updatedProfile.label);
          setBaseUrl(updatedProfile.baseUrl);
          setAuthMode(updatedProfile.authMode);
          setModels(updatedProfile.models.length > 0 ? updatedProfile.models : models);
          setDefaultModel(updatedProfile.defaultModel);
        }
        onStatusChange?.(res.status);
        await onSaved?.();
        if (updatedProfile?.configured) {
          onRefreshQuota?.(true, profile.id);
        }
        onToast(`Đã lưu profile "${trimmedLabel}".`, "success");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không lưu được profile Anthropic Compat.", "error");
    } finally {
      setBusy(null);
    }
  };

  const handleSaveProviderPin = async (
    targetModelId: string,
    nextRouting: OpenRouterProviderRouting | null,
  ) => {
    const lowerTarget = targetModelId.toLowerCase();
    const nextModels: ClaudeCodeModelOption[] = models.map((m) => {
      if (m.id.toLowerCase() !== lowerTarget) return m;
      const copy = { ...m };
      if (nextRouting) {
        copy.providerRouting = nextRouting;
      } else {
        delete copy.providerRouting;
      }
      return copy;
    });

    if (mode === "edit" && profile && !isOriginChanged && !dirty && providerId === "openrouter") {
      try {
        const modelsPayload: ClaudeCodeModelOptionInput[] = nextModels.map((m) =>
          m.id.toLowerCase() === lowerTarget && !nextRouting
            ? { ...m, providerRouting: null }
            : m,
        );
        const res = await api.updateClaudeCodeProfile(profile.id, { models: modelsPayload });
        const updatedProfile = res.status.profiles.find((p) => p.id === profile.id);
        if (updatedProfile) {
          setModels(updatedProfile.models.length > 0 ? updatedProfile.models : nextModels);
        } else {
          setModels(nextModels);
        }
        onStatusChange?.(res.status);
        await onSaved?.();
        onToast(
          nextRouting
            ? `Đã lưu pin provider cho ${targetModelId}.`
            : `Đã xoá pin provider cho ${targetModelId} (Auto).`,
          "success",
        );
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không lưu được pin provider OpenRouter.",
          "error",
        );
        throw err;
      }
      return;
    }

    setModels(nextModels);
    setClearedPinIds((prev) => {
      const next = new Set(prev);
      if (nextRouting) {
        next.delete(lowerTarget);
      } else {
        next.add(lowerTarget);
      }
      return next;
    });
    setModelsCustomized(true);
    setDirty(true);
    onToast(
      nextRouting
        ? `Đã chọn pin provider cho ${targetModelId} — bấm Lưu Profile để áp dụng.`
        : `Đã xoá pin provider cho ${targetModelId} — bấm Lưu Profile để áp dụng.`,
      "success",
    );
  };

  const handleClearToken = async () => {
    if (mode !== "edit" || !profile) return;
    setBusy("clear");
    try {
      const res = await api.updateClaudeCodeProfile(profile.id, { clearAuthToken: true });
      setAuthTokenInput("");
      setDirty(false);
      onStatusChange?.(res.status);
      await onSaved?.();
      onToast(`Đã xoá Auth Token đã lưu của "${profile.label}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không xoá được token.", "error");
    } finally {
      setBusy(null);
    }
  };

  const tokenPlaceholder =
    mode === "create"
      ? activePreset?.tokenPlaceholder || "sk-..."
      : isOriginChanged
        ? `Bắt buộc nhập Auth Token mới (${activePreset?.tokenPlaceholder || "sk-..."})`
        : profile?.authTokenConfigured
          ? "Để trống để giữ nguyên token hiện tại, hoặc dán token mới…"
          : activePreset?.tokenPlaceholder || "sk-...";

  return (
    <div className="pt-3 border-t border-white/[0.06] space-y-3">
      {/* Editor Title Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[11px] font-medium text-zinc-400">
            {mode === "create" ? "Thêm profile mới" : `Chỉnh sửa: ${profile?.label ?? ""}`}
          </span>
          <span
            className={cn(
              "px-1.5 py-px rounded-full text-[10px] font-mono font-semibold shrink-0",
              getClaudeProviderSolidBadgeStyle(providerId),
            )}
          >
            {activePreset?.label ?? providerId}
          </span>
          {mode === "edit" && profile && (
            <span className="text-[10px] font-mono text-zinc-500">id: {profile.id}</span>
          )}
          {dirty && (
            <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium">
              Chưa lưu
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {mode === "edit" && onStartCreate && (
            <button
              type="button"
              onClick={onStartCreate}
              className="inline-flex items-center gap-1 text-[11px] text-coastal-300 hover:text-coastal-200 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
            >
              <Plus aria-hidden="true" className="w-3 h-3" />
              <span>Thêm platform khác</span>
            </button>
          )}
          {onClose && (mode === "edit" || hasExistingProfiles) && (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
            >
              <X aria-hidden="true" className="w-3 h-3" />
              <span>{mode === "create" ? "Huỷ" : "Đóng"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Platform selector (create mode only — keeps edit safe from accidental cross-platform overwrites) */}
      {mode === "create" && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-zinc-400 font-medium mr-0.5">Platform:</span>
          {presets.map((preset) => {
            const active = providerId === preset.id;
            const tooltip = [
              preset.defaultBaseUrl ? formatHostBadge(preset.defaultBaseUrl) : null,
              preset.description || null,
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <button
                aria-pressed={active}
                key={preset.id}
                type="button"
                title={tooltip}
                onClick={() => applyPreset(preset)}
                className={cn(
                  "px-2.5 py-0.5 rounded-full active:scale-[0.97] transition-[color,background-color,border-color,transform]",
                  active
                    ? cn("font-semibold", getClaudeProviderSolidBadgeStyle(preset.id))
                    : "border bg-white/[0.04] hover:bg-white/[0.08] border-white/[0.08] text-zinc-300",
                )}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      )}

      {/* Label (+ Optional Custom ID in create mode) */}
      <div className={cn("grid grid-cols-1 gap-2.5", mode === "create" && "sm:grid-cols-3")}>
        <div className={cn("space-y-1", mode === "create" && "sm:col-span-2")}>
          <label htmlFor={`${formId}-profile-label`} className="text-[11px] font-medium text-zinc-300">
            Tên Profile
          </label>
          <input
            id={`${formId}-profile-label`}
            type="text"
            value={label}
            onChange={(e) => {
              setLabel(e.target.value);
              setLabelManuallyEdited(true);
              setDirty(true);
            }}
            placeholder="vd: OpenRouter, Alibaba Token Plan, Stali, Anthropic Official…"
            className="w-full bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
          />
        </div>

        {mode === "create" && (
          <div className="space-y-1">
            <label htmlFor={`${formId}-profile-id`} className="text-[11px] font-medium text-zinc-300">
              Profile ID (tuỳ chọn)
            </label>
            <input
              spellCheck={false}
              autoComplete="off"
              id={`${formId}-profile-id`}
              type="text"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
              placeholder={`tự tạo slug (${providerId})`}
              className="w-full bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
            />
          </div>
        )}
      </div>

      {/* Base URL + Auth Header (expanded for Custom Proxy or when toggled) */}
      {providerId === "custom" || advancedEndpointOpen || isOriginChanged ? (
        <div className="space-y-2">
          {providerId !== "custom" && !isOriginChanged && (
            <div className="flex items-center justify-end">
              <button
                type="button"
                onClick={() => setAdvancedEndpointOpen(false)}
                className="active:scale-[0.97] transition-[color,background-color,border-color,transform] text-[10.5px] text-zinc-400 hover:text-zinc-200 underline underline-offset-2"
              >
                Thu gọn URL / Header
              </button>
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="sm:col-span-2 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor={`${formId}-base-url`} className="text-[11px] font-medium text-zinc-300">
                  Base URL
                </label>
                <span className="text-[10px] text-zinc-500">
                  Tự chuẩn hoá endpoint theo platform
                </span>
              </div>
              <input
                inputMode="url"
                spellCheck={false}
                id={`${formId}-base-url`}
                type="url"
                value={baseUrl}
                onChange={(e) => {
                  const nextUrl = e.target.value;
                  const prevOrigin = tryGetClaudeBaseOrigin(baseUrl);
                  const nextOrigin = tryGetClaudeBaseOrigin(nextUrl);
                  setBaseUrl(nextUrl);
                  const detected = detectClientClaudeProviderId(nextUrl);
                  if (
                    detected &&
                    (detected !== "custom" ||
                      (prevOrigin !== null && nextOrigin !== null && nextOrigin !== prevOrigin))
                  ) {
                    if (detected !== providerId && mode === "edit") {
                      setModelsCustomized(false);
                      setModels((prev) => recomputeModelsForProvider(prev, detected));
                    }
                    setProviderId(detected);
                  }
                  setDirty(true);
                  setTestResult(null);
                }}
                placeholder="https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic hoặc https://openrouter.ai/api"
                autoComplete="off"
                className="w-full bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor={`${formId}-auth-mode`} className="text-[11px] font-medium text-zinc-300">
                Auth Header
              </label>
              <div className="relative">
                <select
                  id={`${formId}-auth-mode`}
                  value={authMode}
                  onChange={(e) => {
                    setAuthMode(e.target.value as ClaudeCodeAuthMode);
                    setDirty(true);
                    setTestResult(null);
                  }}
                  className="w-full appearance-none bg-agy-code border border-white/[0.09] rounded-xl pl-2.5 pr-8 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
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
                <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="px-3 py-2 rounded-xl bg-agy-code/50 border border-white/[0.06] flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0 font-mono text-zinc-300">
            <span className="text-zinc-500 font-sans">Endpoint:</span>
            <span className="truncate">{baseUrl || activePreset?.defaultBaseUrl || "—"}</span>
            <span aria-hidden="true" className="text-zinc-500">·</span>
            <span className="text-zinc-400">{formatAuthModeLabel(authMode)}</span>
          </div>
          <button
            type="button"
            onClick={() => setAdvancedEndpointOpen(true)}
            className="active:scale-[0.97] transition-[color,background-color,border-color,transform] text-[10.5px] text-zinc-400 hover:text-zinc-200 underline underline-offset-2 shrink-0"
          >
            Tuỳ chỉnh URL / Header
          </button>
        </div>
      )}

      {isOriginChanged && (
        <div className="px-3 py-2 rounded-lg bg-amber-500/10 border border-amber-400/30 text-[11px] text-amber-200 flex items-start gap-2 leading-snug">
          <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-300" />
          <span>
            Đổi sang gateway/origin mới (<code className="font-mono">{currentOrigin || baseUrl}</code>):
            cần nhập Auth Token mới cho endpoint này (token cũ không được gửi sang host mới). Khi lưu,
            các session Claude gắn với profile này sẽ chuyển sang ngữ cảnh mới để tránh resume chéo gateway.
          </span>
        </div>
      )}

      {/* Auth Token */}
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={`${formId}-auth-token`} className="text-[11px] font-medium text-zinc-300">
            Auth Token
          </label>
          <div className="flex items-center gap-2 text-[10.5px]">
            {mode === "edit" && profile?.authTokenConfigured && profile.authTokenMasked && (
              <span className="px-1.5 py-px rounded-full bg-emerald-400 text-zinc-950 font-mono text-[10.5px] font-medium">
                {profile.authTokenSource === "env" ? "env: " : ""}
                {profile.authTokenMasked}
              </span>
            )}
            {mode === "edit" && profile?.authTokenSource === "config" && (
              <button
                ref={clearTokenTrigger}
                type="button"
                disabled={busy !== null}
                onClick={() => setConfirmClearToken(true)}
                className="active:scale-[0.97] transition-[color,background-color,border-color,transform] text-rose-300 hover:text-rose-200 underline underline-offset-2 disabled:opacity-50"
              >
                Xoá token
              </button>
            )}
          </div>
        </div>

        {confirmClearToken && mode === "edit" && profile?.authTokenSource === "config" && (
          <InlineConfirm
            message={`Xoá token đã lưu của “${profile.label}”?`}
            confirmLabel="Xoá token"
            danger
            busy={busy !== null}
            onCancel={() => {
              setConfirmClearToken(false);
              clearTokenTrigger.current?.focus();
            }}
            onConfirm={() => {
              setConfirmClearToken(false);
              void handleClearToken();
            }}
          />
        )}

        <div className="relative flex items-center">
          <input
            spellCheck={false}
            ref={tokenInputRef}
            id={`${formId}-auth-token`}
            type={showToken ? "text" : "password"}
            value={authTokenInput}
            onChange={(e) => {
              setAuthTokenInput(e.target.value);
              setDirty(true);
              setTestResult(null);
            }}
            placeholder={tokenPlaceholder}
            autoComplete="new-password"
            className="w-full bg-agy-code border border-white/[0.09] rounded-xl pl-3 pr-9 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
          />
          <button
            type="button"
            onClick={() => setShowToken((v) => !v)}
            aria-label={showToken ? "Ẩn token" : "Hiện token"}
            className="active:scale-[0.97] transition-[color,background-color,border-color,transform] absolute right-2.5 text-zinc-400 hover:text-zinc-200"
          >
            {showToken ? <EyeOff aria-hidden="true" className="w-3.5 h-3.5" /> : <Eye aria-hidden="true" className="w-3.5 h-3.5" />}
          </button>
        </div>

        {mode === "create" && hasExistingProfiles && (
          <label className="inline-flex items-center gap-2 text-[11px] text-zinc-300 cursor-pointer select-none pt-1">
            <input
              type="checkbox"
              checked={setAsDefault}
              onChange={(e) => setSetAsDefault(e.target.checked)}
              className="accent-agy-accent"
            />
            <span>Đưa profile lên đầu</span>
          </label>
        )}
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
              <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sparkles aria-hidden="true" className="w-3.5 h-3.5" />
            )}
            <span>Kiểm tra kết nối</span>
          </Button>

          {mode === "edit" && (
            <Button
              variant="secondary"
              size="sm"
              disabled={busy !== null || activePreset?.capabilities.modelsApi === false}
              onClick={() => void handleFetchModels()}
              className="gap-1.5"
            >
              {busy === "fetch" ? (
                <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw aria-hidden="true" className="w-3.5 h-3.5" />
              )}
              <span>Đồng bộ model từ API</span>
            </Button>
          )}
        </div>

        <Button
          variant="primary"
          size="sm"
          disabled={busy !== null}
          onClick={() => void handleSave()}
          className="gap-1.5"
        >
          {busy === "save" ? (
            <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Save aria-hidden="true" className="w-3.5 h-3.5" />
          )}
          <span>{mode === "create" ? "Tạo Profile" : "Lưu Profile"}</span>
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

      {mode === "edit" && profile?.configured && profile.quota && (
        <QuotaBanner quota={profile.quota} />
      )}

      {/* Collapsible Model List (Edit mode or Custom Proxy) */}
      {(mode === "edit" || providerId === "custom") && (
      <div className="pt-2 border-t border-white/[0.06] space-y-2.5">
        <button
          type="button"
          onClick={() => setModelsExpanded((v) => !v)}
          aria-expanded={modelsExpanded}
          className="w-full flex items-center justify-between gap-2 text-left py-1 rounded-lg hover:bg-white/[0.03] px-1 transition-colors"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "w-3.5 h-3.5 text-zinc-400 transition-transform duration-150 shrink-0",
                modelsExpanded && "rotate-90",
              )}
            />
            <span className="text-[11px] font-medium text-zinc-300 truncate">
              Model mặc định & thêm thủ công ({models.length})
            </span>
          </div>
          <span className="text-[10.5px] font-mono text-zinc-400 truncate max-w-[48%]">
            Mặc định: {defaultModel}
          </span>
        </button>

        {modelsExpanded && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[10.5px] text-zinc-500">
                {modelFilter.trim()
                  ? `Hiển thị ${filteredModels.length}/${models.length} model · Ẩn/hiện ở Runtime → Model hiển thị.`
                  : "Ẩn/hiện và sắp xếp model trong Chat ở tab Runtime → Model hiển thị."}
              </span>
              {mode === "edit" && activePreset?.capabilities.modelsApi !== false && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void handleFetchModels()}
                  className="inline-flex items-center gap-1 text-[10.5px] text-coastal-300 hover:text-coastal-200 active:scale-[0.97] transition-[color,background-color,border-color,transform] shrink-0 disabled:opacity-50"
                >
                  <RefreshCw aria-hidden="true" className={cn("w-3 h-3", busy === "fetch" && "animate-spin")} />
                  <span>Đồng bộ lại từ API</span>
                </button>
              )}
            </div>

        {models.length > 8 && (
          <div className="relative flex items-center">
            <Search aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 pointer-events-none" />
            <input
              spellCheck={false}
              autoComplete="off"
              aria-label="Tìm model"
              type="text"
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              placeholder="Tìm model theo ID hoặc tên…"
              className="w-full bg-agy-code border border-white/[0.08] rounded-lg pl-8 pr-3 py-1.5 sm:py-1 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
            />
          </div>
        )}

        <div className="rounded-lg bg-agy-code/60 border border-white/[0.07] divide-y divide-white/[0.06] max-h-60 overflow-y-auto overscroll-contain">
          {filteredModels.length === 0 ? (
            <div className="px-3 py-4 text-center text-[11px] text-zinc-500">
              Không có model khớp bộ lọc.
            </div>
          ) : (
            filteredModels.map((m) => {
              const isDefault = m.id === defaultModel;
              const effortOn = m.supportsEffort !== false;
              const pricingLine = describeClaudePricing(m.pricing)?.full ?? null;
              const pinSummary =
                providerId === "openrouter"
                  ? describeOpenRouterProviderRouting(m.providerRouting)
                  : null;
              return (
                <div
                  key={m.id}
                  className="px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 text-[11px]"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-medium text-zinc-100 truncate">{m.label}</span>
                      <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 font-mono text-[10px]">
                        {m.id}
                      </span>
                      <span className="font-mono text-[10px] text-zinc-500">
                        {formatClaudeContextShort(m.contextWindow)}
                      </span>
                      {pinSummary && (
                        <span
                          title={`OpenRouter provider pin: ${pinSummary}`}
                          className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-coastal-500 text-white font-mono text-[10px] font-medium"
                        >
                          <Pin aria-hidden="true" className="w-2.5 h-2.5" />
                          <span>{pinSummary}</span>
                        </span>
                      )}
                    </div>
                    {pricingLine && (
                      <div className="font-mono text-[10px] text-zinc-400 truncate">
                        {pricingLine}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0">
                    {providerId === "openrouter" && (
                      <button
                        type="button"
                        onClick={() => setPinningModel(m)}
                        title={
                          pinSummary
                            ? `Đang pin provider: ${pinSummary}`
                            : "Pin provider OpenRouter cho model này"
                        }
                        className={cn(
                          "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border active:scale-[0.97] transition-[color,background-color,border-color,transform]",
                          pinSummary
                            ? "bg-agy-secondary-surface border-agy-secondary/40 text-coastal-200 hover:bg-agy-secondary-deep/30"
                            : "bg-white/[0.03] border-white/[0.08] text-zinc-400 hover:text-zinc-200",
                        )}
                      >
                        <Pin aria-hidden="true" className="w-2.5 h-2.5" />
                        <span>{pinSummary ? "Pinned" : "Pin"}</span>
                      </button>
                    )}

                    <button
                      aria-pressed={effortOn}
                      type="button"
                      disabled={isHardDisabledEffortModel(m.id, providerId)}
                      onClick={() => handleToggleModelEffort(m.id)}
                      title={
                        isHardDisabledEffortModel(m.id, providerId)
                          ? "Model router động không hỗ trợ Effort"
                          : "Bật/tắt thanh chỉnh Effort (--effort)"
                      }
                      className={cn(
                        "px-1.5 py-0.5 rounded text-[10px] font-mono border active:scale-[0.97] transition-[color,background-color,border-color,transform]",
                        isHardDisabledEffortModel(m.id, providerId) && "opacity-50 cursor-not-allowed",
                        effortOn
                          ? "bg-coastal-900/80 border-coastal-400/25 text-coastal-200"
                          : "bg-white/[0.03] border-white/[0.08] text-zinc-500",
                      )}
                    >
                      {effortOn ? "Effort" : "No effort"}
                    </button>

                    <button
                      disabled={isDefault || (profile?.enabledModels != null && !profile.enabledModels.includes(m.id))}
                      aria-pressed={isDefault}
                      type="button"
                      onClick={() => {
                        setModels(prev => [m, ...prev.filter(x => x.id !== m.id)]);
                        setDefaultModel(m.id);
                        setModelsCustomized(true);
                        setDirty(true);
                      }}
                      title={isDefault ? "Model mặc định của Profile" : "Đưa lên đầu"}
                      className={cn(
                        "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] border active:scale-[0.97] transition-[color,background-color,border-color,transform]",
                        isDefault
                          ? "rounded-full bg-amber-400 text-zinc-950 border-none font-medium"
                          : "bg-white/[0.03] border-white/[0.08] text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      {isDefault ? (
                        <Check aria-hidden="true" className="w-2.5 h-2.5 text-current" />
                      ) : (
                        <Star aria-hidden="true" className="w-2.5 h-2.5" />
                      )}
                      <span>{isDefault ? "Mặc định" : "Đưa lên đầu"}</span>
                    </button>

                    <button
                      type="button"
                      disabled={models.length <= 1}
                      onClick={() => handleRemoveModel(m.id)}
                      title="Xoá model khỏi danh sách"
                      aria-label={`Xoá model ${m.id}`}
                      className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded text-zinc-500 hover:text-rose-300 disabled:opacity-30"
                    >
                      <Trash2 aria-hidden="true" className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Add custom model row */}
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-1.5 p-2 rounded-lg bg-agy-code/40 border border-white/[0.06] items-center">
          <input
            spellCheck={false}
            autoComplete="off"
            aria-label="Model ID"
            type="text"
            value={newModelId}
            onChange={(e) => setNewModelId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddCustomModel();
              }
            }}
            placeholder="Model ID (vd: anthropic/claude-sonnet-4 hoặc claude-opus-4-6)"
            className="sm:col-span-5 bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-[11px] font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
          />
          <input
            aria-label="Tên hiển thị model"
            type="text"
            value={newModelLabel}
            onChange={(e) => setNewModelLabel(e.target.value)}
            placeholder="Tên hiển thị (tuỳ chọn)"
            className="sm:col-span-3 bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
          />
          <div className="relative sm:col-span-2">
            <select
              aria-label="Context window"
              value={newModelCtx}
              onChange={(e) => setNewModelCtx(e.target.value as "200k" | "1m")}
              className="w-full appearance-none bg-agy-code border border-white/[0.09] rounded-lg pl-2 pr-7 py-1.5 text-[11px] font-mono text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
            >
              <option value="200k" className="bg-agy-surface">200k</option>
              <option value="1m" className="bg-agy-surface">1M</option>
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
          </div>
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
              <Plus aria-hidden="true" className="w-3 h-3" />
              <span>Thêm</span>
            </Button>
          </div>
        </div>
          </div>
        )}
      </div>
      )}

      <OpenRouterProviderPinModal
        open={Boolean(pinningModel)}
        modelId={pinningModel?.id ?? ""}
        modelLabel={pinningModel?.label}
        initialRouting={pinningModel?.providerRouting}
        fetchEndpoints={(refresh) =>
          api.getClaudeCodeOpenRouterEndpoints(pinningModel?.id ?? "", {
            profileId: profile?.id,
            refresh,
          })
        }
        onSave={(nextRouting) =>
          pinningModel ? handleSaveProviderPin(pinningModel.id, nextRouting) : undefined
        }
        onClose={() => setPinningModel(null)}
      />
    </div>
  );
}

export function ClaudeCodeSettingsCard({
  status,
  loading = false,
  quotaLoading = false,
  onRefresh,
  onRefreshQuota,
  onStatusChange,
  onSaved,
  onToast,
}: ClaudeCodeSettingsCardProps) {
  const { accountOrderByProvider, moveAccount, resetAccountOrder } = useAccountOrder((msg) =>
    onToast(msg, "error"),
  );
  const profiles = useMemo(
    () =>
      sortItemsByAccountOrder(
        status?.profiles ?? [],
        accountOrderByProvider["claude-code"],
        (p) => p.id,
      ),
    [status?.profiles, accountOrderByProvider],
  );
  const profileVisibleIds = useMemo(() => profiles.map((p) => p.id), [profiles]);
  const presets = status?.presets && status.presets.length > 0 ? status.presets : FALLBACK_CLAUDE_PRESETS;
  const existingIds = useMemo(() => new Set(profiles.map((p) => p.id)), [profiles]);
  const existingProviderIds = useMemo(
    () => new Set<ClaudeProviderId>(profiles.map((p) => p.providerId)),
    [profiles],
  );

  const [editingKey, setEditingKey] = useState<string | "new" | null>(() => {
    if (status && status.profiles.length === 0) return "new";
    return null;
  });
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    setConfirmDeleteId(null);
  }, [editingKey]);

  useEffect(() => {
    if (!status) return;
    if (status.profiles.length === 0) {
      if (editingKey !== "new") setEditingKey("new");
      return;
    }
    if (editingKey && editingKey !== "new" && !status.profiles.some((p) => p.id === editingKey)) {
      setEditingKey(null);
    }
  }, [status, editingKey]);

  const editingProfile =
    editingKey === "new" || editingKey === null
      ? null
      : (profiles.find((p) => p.id === editingKey) ?? null);
  const editorMode: "create" | "edit" = editingProfile ? "edit" : "create";
  const editorRenderKey = editingProfile ? `edit:${editingProfile.id}` : "create:new";

  const configuredCount = profiles.filter((p) => p.configured).length;

  const toneClass = !status
    ? "bg-zinc-700 text-zinc-100"
    : !status.installed
      ? "bg-rose-500 text-white"
      : configuredCount > 0
        ? "bg-emerald-400 text-zinc-950"
        : "bg-zinc-700 text-zinc-100";

  const statusText = !status
    ? "Đang kiểm tra"
    : !status.installed
      ? "CLI chưa cài"
      : profiles.length === 0
        ? "Chưa cấu hình"
        : `${configuredCount}/${profiles.length} profile sẵn sàng`;

  const handleSetDefault = async (profile: ClaudeCodeProfileSummary) => {
    setRowBusyId(profile.id);
    try {
      const res = await api.setDefaultClaudeCodeProfile({ profileId: profile.id });
      onStatusChange?.(res.status);
      await onSaved?.();
      onToast(`Đã đặt "${profile.label}" làm profile mặc định cho Anthropic Compat.`, "success");
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : "Không đổi được profile mặc định.",
        "error",
      );
    } finally {
      setRowBusyId(null);
    }
  };

  const handleRefreshProfileRow = async (profile: ClaudeCodeProfileSummary) => {
    if (!profile.configured) return;
    setRowBusyId(profile.id);
    onRefreshQuota?.(true, profile.id);
    try {
      if (profile.capabilities?.modelsApi !== false) {
        const synced = await api.syncClaudeCodeProfileModels(profile.id);
        onStatusChange?.(synced.status);
        await onSaved?.();
        const pricedNote = formatSyncPricingNote(synced);
        onToast(
          `Đã đồng bộ ${synced.fetchedCount} model cho "${profile.label}"${pricedNote}.`,
          "success",
        );
      }
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : `Không đồng bộ được model cho "${profile.label}".`,
        "error",
      );
    } finally {
      setRowBusyId(null);
    }
  };

  const handleDeleteProfile = async (profile: ClaudeCodeProfileSummary) => {
    setRowBusyId(profile.id);
    try {
      const res = await api.deleteClaudeCodeProfile(profile.id);
      setConfirmDeleteId(null);
      onStatusChange?.(res.status);
      await onSaved?.();
      if (editingKey === profile.id) {
        setEditingKey(res.status.profiles.length === 0 ? "new" : null);
      }
      onToast(`Đã xoá profile "${profile.label}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không xoá được profile.", "error");
    } finally {
      setRowBusyId(null);
    }
  };

  return (
    <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] overflow-hidden">
      {/* Header */}
      <div className="px-3.5 py-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5 min-w-0">
          <img src={claudeLogo} alt="" className="w-4 h-4 shrink-0" />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-zinc-100">Anthropic Compat</span>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-[11px] font-mono font-medium px-2 py-0.5 rounded-full shrink-0",
                  toneClass,
                )}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                {statusText}
              </span>
              {status?.version && (
                <span className="text-[10.5px] font-mono text-zinc-500 truncate">
                  {status.version}
                </span>
              )}
            </div>
            <p className="text-[10.5px] text-zinc-500 mt-0.5">
              Claude Code CLI · Đa profile (Anthropic, Alibaba Token Plan, OpenRouter, Stali, Gamikey, Custom Proxy)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            variant="coastal"
            size="sm"
            disabled={loading || rowBusyId !== null}
            onClick={() => {
              setConfirmDeleteId(null);
              setEditingKey("new");
            }}
            className="h-7 px-2.5 gap-1 text-[11px]"
          >
            <Plus aria-hidden="true" className="w-3 h-3" />
            <span>Thêm profile</span>
          </Button>
          <Button
            variant="subtle"
            size="sm"
            disabled={loading || rowBusyId !== null}
            onClick={() => onRefresh?.(true)}
            className="h-7 px-2.5 gap-1.5 text-[11px]"
          >
            <RefreshCw aria-hidden="true" className={cn("w-3 h-3", loading && "animate-spin")} />
            <span>Kiểm tra</span>
          </Button>
        </div>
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

        {/* Multi-profile list */}
        {profiles.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[11px] font-medium text-zinc-400 tabular-nums">
                Profiles đã cấu hình ({profiles.length})
              </div>
              {profiles.length > 1 && accountOrderByProvider["claude-code"].length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => resetAccountOrder("claude-code")}
                  className="h-6 px-2 gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-200"
                >
                  <RotateCcw aria-hidden="true" className="w-3 h-3" />
                  Đặt lại thứ tự
                </Button>
              )}
            </div>
            <div className="rounded-xl bg-agy-code/40 border border-white/[0.07] divide-y divide-white/[0.06]">
              {profiles.map((p, idx) => {
                const isEditing = editingKey === p.id;
                const isBusyRow = rowBusyId === p.id;
                const isConfirmingDelete = confirmDeleteId === p.id;
                return (
                  <div
                    key={p.id}
                    className={cn(
                      "px-3 py-2.5 space-y-2 transition-colors",
                      isEditing && "bg-white/[0.03]",
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        aria-expanded={isEditing}
                        type="button"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          setEditingKey((prev) => (prev === p.id ? null : p.id));
                        }}
                        title={`Bấm để chỉnh sửa ${p.label}`}
                        className="transition-colors flex flex-wrap items-center gap-1.5 min-w-0 text-left group"
                      >
                        <span
                          className={cn(
                            "w-1.5 h-1.5 rounded-full shrink-0",
                            p.configured ? "bg-emerald-400" : "bg-zinc-500",
                          )}
                        />
                        <span className="text-xs font-medium text-zinc-100 group-hover:text-amber-200 transition-colors truncate">
                          {p.label}
                        </span>
                        <span
                          className={cn(
                            "px-1.5 py-px rounded-full text-[10px] font-mono font-semibold shrink-0",
                            getClaudeProviderSolidBadgeStyle(p.providerId),
                          )}
                        >
                          {p.providerLabel}
                        </span>
                        {idx === 0 && (
                          <span className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[10px] font-medium shrink-0">
                            Mặc định
                          </span>
                        )}
                        {isEditing && (
                          <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium shrink-0">
                            Đang sửa
                          </span>
                        )}
                      </button>

                      <div className="flex items-center gap-1 shrink-0">
                        {profiles.length > 1 && (
                          <div className="flex items-center gap-0.5 mr-0.5">
                            <Button
                              variant="ghost"
                              size="icon-2xs"
                              disabled={idx === 0}
                              onClick={() =>
                                moveAccount("claude-code", profileVisibleIds, p.id, -1)
                              }
                              title="Đưa lên trên"
                              aria-label={`Đưa ${p.label} lên trên`}
                            >
                              <ChevronUp aria-hidden="true" className="w-3 h-3" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon-2xs"
                              disabled={idx === profiles.length - 1}
                              onClick={() =>
                                moveAccount("claude-code", profileVisibleIds, p.id, 1)
                              }
                              title="Đưa xuống dưới"
                              aria-label={`Đưa ${p.label} xuống dưới`}
                            >
                              <ChevronDown aria-hidden="true" className="w-3 h-3" />
                            </Button>
                          </div>
                        )}
                        {idx !== 0 && (
                          <Button
                            variant="subtle"
                            size="sm"
                            disabled={rowBusyId !== null}
                            onClick={() => void handleSetDefault(p)}
                            className="h-6 px-2 text-[10.5px]"
                          >
                            Đưa lên đầu
                          </Button>
                        )}
                        {p.configured && (onRefreshQuota || p.capabilities?.modelsApi !== false) && (
                          <Button
                            variant="subtle"
                            size="icon-2xs"
                            disabled={quotaLoading || rowBusyId !== null}
                            onClick={() => void handleRefreshProfileRow(p)}
                            title={
                              p.capabilities?.modelsApi !== false
                                ? `Làm mới số dư & đồng bộ model (${p.label})`
                                : `Làm mới số dư (${p.label})`
                            }
                            aria-label={`Làm mới ${p.label}`}
                          >
                            <RefreshCw
                              aria-hidden="true"
                              className={cn(
                                "w-3 h-3",
                                (isBusyRow || quotaLoading) && "animate-spin",
                              )}
                            />
                          </Button>
                        )}
                        <Button
                          variant="subtle"
                          size="icon-2xs"
                          disabled={rowBusyId !== null}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            setEditingKey((prev) => (prev === p.id ? null : p.id));
                          }}
                          title={`Chỉnh sửa ${p.label}`}
                          aria-label={`Chỉnh sửa ${p.label}`}
                        >
                          <Pencil aria-hidden="true" className="w-3 h-3" />
                        </Button>
                        {isConfirmingDelete ? (
                          <div className="flex items-center gap-1">
                            <Button
                              variant="danger"
                              size="sm"
                              disabled={isBusyRow}
                              onClick={() => void handleDeleteProfile(p)}
                              className="h-6 px-2 text-[10px]"
                            >
                              Xoá thật?
                            </Button>
                            <Button
                              variant="subtle"
                              size="sm"
                              disabled={isBusyRow}
                              onClick={() => setConfirmDeleteId(null)}
                              className="h-6 px-1.5 text-[10px]"
                            >
                              Huỷ
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="danger"
                            size="icon-2xs"
                            disabled={rowBusyId !== null}
                            onClick={() => setConfirmDeleteId(p.id)}
                            title={`Xoá profile ${p.label}`}
                            aria-label={`Xoá profile ${p.label}`}
                          >
                            <Trash2 aria-hidden="true" className="w-3 h-3" />
                          </Button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[10.5px] font-mono text-zinc-500 pl-3">
                      <span className="text-zinc-400">{p.id}</span>
                      {p.baseUrl && <span>{formatHostBadge(p.baseUrl)}</span>}
                      <span className="tabular-nums">{p.models.length} model</span>
                      {p.authTokenMasked && (
                        <span className="text-emerald-300/80">
                          {p.authTokenSource === "env" ? "env:" : ""}
                          {p.authTokenMasked}
                        </span>
                      )}
                    </div>

                    {p.configured && p.quota && !p.quota.unsupported && (
                      <div className="pl-3">
                        <QuotaBanner quota={p.quota} compact />
                      </div>
                    )}

                    {p.error && (
                      <div className="pl-3 text-[10.5px] text-rose-300 break-words">{p.error}</div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Keyed Profile Editor (only shown when creating or editing a specific profile) */}
        {editingKey !== null && (
          <ClaudeProfileEditor
            key={editorRenderKey}
            mode={editorMode}
            profile={editingProfile}
            presets={presets}
            hasExistingProfiles={profiles.length > 0}
            existingIds={existingIds}
            existingProviderIds={existingProviderIds}
            onStatusChange={onStatusChange}
            onRefreshQuota={onRefreshQuota}
            onSaved={onSaved}
            onCreatedProfile={() => setEditingKey(null)}
            onStartCreate={() => setEditingKey("new")}
            onClose={() => setEditingKey(null)}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}
