import chatGptLogo from "@lobehub/icons-static-svg/icons/openai.svg";
import {
  describeOpenAiCompatPricing,
  describeOpenRouterProviderRouting,
  mergeSyncedModelEffort,
  normalizeOpenAiCompatBaseUrl,
  type OpenAiCompatFetchModelsResult,
  type OpenAiCompatModelOption,
  type OpenAiCompatModelOptionInput,
  type OpenAiCompatPreset,
  type OpenAiCompatProfileSummary,
  type OpenAiCompatProviderId,
  type OpenAiCompatQuota,
  type OpenAiCompatStatus,
  type OpenAiCompatTestResult,
  type OpenRouterProviderRouting,
} from "@studio/protocol";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  Loader2,
  Moon,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Star,
  Trash2,
  X,
} from "lucide-react";
import { useId, useEffect, useMemo, useRef, useState } from "react";
import { useAccountOrder } from "../hooks/useAccountOrder";
import { sortItemsByAccountOrder } from "../lib/accountOrder";
import { api } from "../lib/api";
import { cn } from "../lib/cn";
import {
  FALLBACK_OPENAI_COMPAT_PRESETS,
  detectClientOpenAiCompatProviderId,
  formatOpenAiCompatContextShort,
  formatOpenAiCompatQuotaAmount,
  formatOpenAiCompatQuotaAccountSummary,
  formatOpenAiCompatQuotaExpiry,
  formatOpenAiCompatQuotaHeadline,
  formatOpenAiCompatQuotaReset,
  getOpenAiCompatProviderSolidBadgeStyle,
  tryGetOpenAiCompatBaseOrigin,
} from "../lib/openaiCompatUi";
import { OpenRouterProviderPinModal } from "./OpenRouterProviderPinModal";
import { formatRelativeAgo } from "./chat/formatters";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

export interface OpenAiCompatSettingsCardProps {
  status: OpenAiCompatStatus | null;
  loading?: boolean;
  quotaLoading?: boolean;
  nightDiscountActive?: boolean;
  onRefreshStatus?: (force?: boolean) => void;
  onRefreshQuota?: (force?: boolean, profileId?: string) => void;
  onStatusChange?: (status: OpenAiCompatStatus) => void;
  onSaved?: () => Promise<void> | void;
  onToast: NotifyFn;
}

function OpenAiCompatQuotaBanner({
  profile,
  quota,
  loading,
  nightDiscountActive,
  nowMs,
  onRefresh,
}: {
  profile: OpenAiCompatProfileSummary;
  quota: OpenAiCompatQuota | null | undefined;
  loading?: boolean;
  nightDiscountActive?: boolean;
  nowMs: number;
  onRefresh?: () => void;
}) {
  const showNightDiscount =
    Boolean(nightDiscountActive) && Boolean(profile.capabilities.nightDiscount);
  const pct =
    quota?.available &&
    typeof quota.remainingPercent === "number" &&
    Number.isFinite(quota.remainingPercent)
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
  const expLabel = formatOpenAiCompatQuotaExpiry(quota?.expiresAt);
  const resetText = quota?.available && quota ? formatOpenAiCompatQuotaReset(quota) : null;
  const accountSummary =
    quota?.available && quota ? formatOpenAiCompatQuotaAccountSummary(quota) : null;
  const keyClampedByAccount =
    Boolean(quota?.available) &&
    typeof quota?.spentUsd === "number" &&
    typeof quota?.remainingUsd === "number" &&
    typeof quota?.keyRemainingUsd === "number" &&
    Number.isFinite(quota.keyRemainingUsd) &&
    Math.abs(quota.keyRemainingUsd - quota.remainingUsd) > 0.005;
  const hasUsageWindows =
    typeof quota?.usageDaily === "number" ||
    typeof quota?.usageWeekly === "number" ||
    typeof quota?.usageMonthly === "number";

  return (
    <div className="rounded-xl bg-agy-sidebar/75 border border-white/[0.07] px-3 py-2.5 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
          <span className="text-[11px] font-medium text-zinc-400">
            Số dư / Quota · {profile.label}
          </span>
          <span
            className={cn(
              "px-1.5 py-px rounded-full text-[9.5px] font-semibold shrink-0",
              getOpenAiCompatProviderSolidBadgeStyle(profile.providerId),
            )}
          >
            {profile.providerLabel}
          </span>
          {quota?.planName && (
            <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium truncate">
              {quota.planName}
            </span>
          )}
          {quota?.isFreeTier && (
            <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[9.5px] font-medium shrink-0">
              Free tier
            </span>
          )}
          {showNightDiscount && (
            <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium shrink-0">
              <Moon aria-hidden="true" className="w-2.5 h-2.5" />
              <span>Night Discount đang bật</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {quota?.fetchedAt && (
            <span
              className="text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
              title={`Sync lúc ${new Date(quota.fetchedAt).toLocaleString("vi-VN")}`}
            >
              {formatRelativeAgo(quota.fetchedAt, nowMs)}
            </span>
          )}
          {onRefresh && (
            <button
              aria-label={`Làm mới số dư ${profile.label}`}
              type="button"
              onClick={onRefresh}
              disabled={loading}
              title={`Làm mới số dư (${profile.label})`}
              className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-50"
            >
              <RefreshCw aria-hidden="true" className={cn("w-3 h-3", loading && "animate-spin")} />
            </button>
          )}
        </div>
      </div>

      {!profile.configured ? (
        <div className="text-[11px] text-zinc-500">
          Chưa có API Key cho profile này nên chưa thể kiểm tra số dư.
        </div>
      ) : loading && !quota ? (
        <div className="text-[11px] text-zinc-400 flex items-center gap-1.5">
          <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
          <span>Đang kiểm tra số dư…</span>
        </div>
      ) : quota?.available ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11.5px] font-mono tabular-nums">
            <span className="text-zinc-100 font-medium truncate">
              {formatOpenAiCompatQuotaHeadline(quota)}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {quota.status && quota.status !== "active" && (
                <span className="text-[10px] uppercase text-rose-300">{quota.status}</span>
              )}
              {pct !== null && <span className={pctTone}>{pct}%</span>}
            </div>
          </div>
          {(accountSummary || typeof quota.remainingUsd === "number" || resetText) && (
            <div className="flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums">
              <span className="text-zinc-400 truncate">
                {accountSummary ??
                  (typeof quota.remainingUsd === "number" && typeof quota.spentUsd === "number" ? (
                    <>
                      đã dùng {formatOpenAiCompatQuotaAmount(quota.spentUsd, quota)}
                      {keyClampedByAccount
                        ? ` · key còn ${formatOpenAiCompatQuotaAmount(quota.keyRemainingUsd, quota)}`
                        : ""}
                    </>
                  ) : null)}
              </span>
              {resetText && <span className="text-zinc-500 shrink-0">{resetText}</span>}
            </div>
          )}
          {pct !== null && (
            <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
              <div
                className={cn("h-full rounded-full transition-[width,background-color] duration-300 ease-out", barTone)}
                style={{ width: `${pct}%` }}
              />
            </div>
          )}
          {(hasUsageWindows || expLabel) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] font-mono text-zinc-400">
              {typeof quota.usageDaily === "number" && (
                <span>Hôm nay: {formatOpenAiCompatQuotaAmount(quota.usageDaily, quota)}</span>
              )}
              {typeof quota.usageWeekly === "number" && (
                <span>Tuần: {formatOpenAiCompatQuotaAmount(quota.usageWeekly, quota)}</span>
              )}
              {typeof quota.usageMonthly === "number" && (
                <span>Tháng: {formatOpenAiCompatQuotaAmount(quota.usageMonthly, quota)}</span>
              )}
              {expLabel && <span className="text-zinc-500">{expLabel}</span>}
            </div>
          )}
        </div>
      ) : quota?.unsupported ? (
        <div className="text-[11px] text-zinc-400 leading-snug">
          {quota.label ||
            (profile.providerId === "alibaba"
              ? "Alibaba Token Plan hiện không mở API đọc số dư — theo dõi tiêu thụ trực tiếp trên Model Studio Console (Night Discount giảm giá theo khung giờ)."
              : `${profile.providerLabel} không hỗ trợ API kiểm tra số dư.`)}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
          <span className="truncate">{quota?.error || "Chưa có dữ liệu quota."}</span>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="text-coastal-300 hover:text-coastal-200 shrink-0 font-medium"
            >
              Thử lại
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function OpenAiCompatSettingsCard({
  status,
  loading = false,
  quotaLoading = false,
  nightDiscountActive = false,
  onRefreshStatus,
  onRefreshQuota,
  onStatusChange,
  onSaved,
  onToast,
}: OpenAiCompatSettingsCardProps) {
  const apiKeyId = useId();
  const presets: OpenAiCompatPreset[] = useMemo(
    () =>
      status?.presets && status.presets.length > 0
        ? status.presets
        : FALLBACK_OPENAI_COMPAT_PRESETS,
    [status?.presets],
  );
  const { accountOrderByProvider, moveAccount, resetAccountOrder } = useAccountOrder((msg) =>
    onToast(msg, "error"),
  );
  const profiles: OpenAiCompatProfileSummary[] = useMemo(
    () =>
      sortItemsByAccountOrder(
        status?.profiles ?? [],
        accountOrderByProvider.codex,
        (p) => p.id,
      ),
    [status?.profiles, accountOrderByProvider],
  );
  const profileVisibleIds = useMemo(() => profiles.map((p) => p.id), [profiles]);
  const defaultProfileId = status?.defaultProfileId ?? status?.profileId ?? profiles[0]?.id ?? null;

  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(defaultProfileId);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorMode, setEditorMode] = useState<"create" | "edit">("create");
  const [editingId, setEditingId] = useState<string | null>(null);

  // Draft form state
  const [providerId, setProviderId] = useState<OpenAiCompatProviderId>("openrouter");
  const [label, setLabel] = useState("");
  const [labelEditedManually, setLabelEditedManually] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [apiKeyOrigin, setApiKeyOrigin] = useState<string | null>(null);
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [defaultModel, setDefaultModel] = useState("");
  const [fetchedModels, setFetchedModels] = useState<OpenAiCompatModelOption[] | null>(null);
  const [makeDefault, setMakeDefault] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const fetchSeqRef = useRef(0);
  const testSeqRef = useRef(0);
  const [syncingProfileId, setSyncingProfileId] = useState<string | null>(null);
  const [settingDefaultId, setSettingDefaultId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [testResult, setTestResult] = useState<OpenAiCompatTestResult | null>(null);
  const [fetchResult, setFetchResult] = useState<OpenAiCompatFetchModelsResult | null>(null);
  const [modelsExpanded, setModelsExpanded] = useState(false);
  const [pinningModel, setPinningModel] = useState<OpenAiCompatModelOption | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (profiles.length === 0) {
      setSelectedProfileId(null);
      return;
    }
    if (!selectedProfileId || !profiles.some((p) => p.id === selectedProfileId)) {
      setSelectedProfileId(defaultProfileId ?? profiles[0]!.id);
    }
  }, [profiles, selectedProfileId, defaultProfileId]);

  const selectedProfile = useMemo(
    () =>
      profiles.find((p) => p.id === selectedProfileId) ??
      profiles.find((p) => p.id === defaultProfileId) ??
      profiles[0] ??
      null,
    [profiles, selectedProfileId, defaultProfileId],
  );

  const editingProfile = useMemo(
    () => (editorMode === "edit" && editingId ? profiles.find((p) => p.id === editingId) ?? null : null),
    [editorMode, editingId, profiles],
  );

  const activePreset = useMemo(
    () => presets.find((p) => p.id === providerId) ?? presets[0]!,
    [presets, providerId],
  );

  const originChanged = useMemo(() => {
    if (editorMode !== "edit" || !editingProfile) return false;
    const prevOrigin = tryGetOpenAiCompatBaseOrigin(editingProfile.baseUrl);
    const nextOrigin = tryGetOpenAiCompatBaseOrigin(baseUrl);
    return Boolean(prevOrigin && nextOrigin && prevOrigin !== nextOrigin);
  }, [editorMode, editingProfile, baseUrl]);

  const resetFormFeedback = () => {
    setTestResult(null);
    setFetchResult(null);
  };

  const invalidatePendingDraftRequests = () => {
    fetchSeqRef.current += 1;
    testSeqRef.current += 1;
    setTesting(false);
    setFetchingModels(false);
  };

  const closeEditorDrawer = () => {
    invalidatePendingDraftRequests();
    setConfirmDeleteId(null);
    setEditorOpen(false);
  };

  const openCreateForm = (initialProvider: OpenAiCompatProviderId = "openrouter") => {
    const preset = presets.find((p) => p.id === initialProvider) ?? presets[0]!;
    invalidatePendingDraftRequests();
    setEditorMode("create");
    setEditingId(null);
    setProviderId(preset.id);
    setLabel(preset.label);
    setLabelEditedManually(false);
    setBaseUrl(preset.defaultBaseUrl);
    setApiKeyInput("");
    setApiKeyOrigin(null);
    setShowKey(false);
    setClearKey(false);
    setDefaultModel("");
    setFetchedModels(null);
    setMakeDefault(profiles.length === 0);
    setConfirmDeleteId(null);
    resetFormFeedback();
    setEditorOpen(true);
  };

  const openEditForm = (profile: OpenAiCompatProfileSummary) => {
    invalidatePendingDraftRequests();
    setSelectedProfileId(profile.id);
    setEditorMode("edit");
    setEditingId(profile.id);
    setProviderId(profile.providerId);
    setLabel(profile.label);
    setLabelEditedManually(true);
    setBaseUrl(profile.baseUrl);
    setApiKeyInput("");
    setApiKeyOrigin(null);
    setShowKey(false);
    setClearKey(false);
    setDefaultModel(profile.defaultModel || "");
    setFetchedModels(null);
    setMakeDefault(profile.isDefault);
    setConfirmDeleteId(null);
    resetFormFeedback();
    setEditorOpen(true);
  };

  const handleSelectPlatformInCreate = (nextId: OpenAiCompatProviderId) => {
    const preset = presets.find((p) => p.id === nextId) ?? presets[0]!;
    invalidatePendingDraftRequests();
    setProviderId(preset.id);
    setBaseUrl(preset.defaultBaseUrl);
    setApiKeyInput("");
    setApiKeyOrigin(null);
    setShowKey(false);
    if (!labelEditedManually || presets.some((p) => p.label === label.trim())) {
      setLabel(preset.label);
      setLabelEditedManually(false);
    }
    setDefaultModel("");
    setFetchedModels(null);
    resetFormFeedback();
  };

  const handleBaseUrlChange = (nextUrl: string) => {
    const prevOrigin = tryGetOpenAiCompatBaseOrigin(baseUrl);
    const nextOrigin = tryGetOpenAiCompatBaseOrigin(nextUrl);
    invalidatePendingDraftRequests();
    setBaseUrl(nextUrl);
    setFetchedModels(null);
    resetFormFeedback();
    const boundOrigin = apiKeyOrigin ?? prevOrigin;
    if (apiKeyInput.trim() && boundOrigin && boundOrigin !== nextOrigin) {
      setApiKeyInput("");
      setApiKeyOrigin(null);
      setShowKey(false);
    }
    const detected = detectClientOpenAiCompatProviderId(nextUrl);
    if (detected && editorMode === "create") {
      setProviderId(detected);
    }
  };

  const handleTest = async () => {
    const currentOrigin = tryGetOpenAiCompatBaseOrigin(baseUrl);
    if (apiKeyInput.trim() && apiKeyOrigin && apiKeyOrigin !== currentOrigin) {
      setApiKeyInput("");
      setApiKeyOrigin(null);
      setShowKey(false);
      onToast("Gateway/origin đã đổi — vui lòng nhập lại API Key cho host mới.", "error");
      return;
    }
    const seq = ++testSeqRef.current;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testOpenAiCompat({
        ...(editorMode === "edit" && editingId ? { profileId: editingId } : {}),
        providerId,
        baseUrl: normalizeOpenAiCompatBaseUrl(baseUrl),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      if (testSeqRef.current !== seq) return;
      setTestResult(res);
      if (res.ok) {
        onToast(res.message || "Kết nối OpenAI Compat thành công.", "success");
      } else {
        onToast(res.error || "Test kết nối thất bại.", "error");
      }
    } catch (err) {
      if (testSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : "Test kết nối thất bại.";
      setTestResult({ ok: false, latencyMs: 0, error: msg });
      onToast(msg, "error");
    } finally {
      if (testSeqRef.current === seq) {
        setTesting(false);
      }
    }
  };

  const handleFetchModels = async () => {
    const currentOrigin = tryGetOpenAiCompatBaseOrigin(baseUrl);
    if (apiKeyInput.trim() && apiKeyOrigin && apiKeyOrigin !== currentOrigin) {
      setApiKeyInput("");
      setApiKeyOrigin(null);
      setShowKey(false);
      onToast("Gateway/origin đã đổi — vui lòng nhập lại API Key cho host mới.", "error");
      return;
    }
    const seq = ++fetchSeqRef.current;
    setFetchingModels(true);
    setFetchResult(null);
    try {
      const res = await api.fetchOpenAiCompatModels({
        ...(editorMode === "edit" && editingId ? { profileId: editingId } : {}),
        providerId,
        baseUrl: normalizeOpenAiCompatBaseUrl(baseUrl),
        ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
      });
      if (fetchSeqRef.current !== seq) return;
      setFetchResult(res);
      if (res.ok) {
        let nextModels = res.models;
        if (
          editorMode === "edit" &&
          !originChanged &&
          providerId === editingProfile?.providerId &&
          editingProfile?.models?.length
        ) {
          const prevByLowerId = new Map<string, OpenAiCompatModelOption>();
          for (const existing of editingProfile.models) {
            prevByLowerId.set(existing.id.toLowerCase(), existing);
          }
          nextModels = res.models.map((fetched) => {
            const existing = prevByLowerId.get(fetched.id.toLowerCase());
            if (!existing) return fetched;
            const merged = mergeSyncedModelEffort({
              engine: "codex",
              providerId,
              existing,
              fetched,
              preserveLegacyDisable: true,
            });
            const next: OpenAiCompatModelOption = {
              ...fetched,
              supportsReasoningEffort: merged.supported,
              thinkingLevels: merged.thinkingLevels,
            };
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
            return next;
          });
        }
        setFetchedModels(nextModels);
        if (!defaultModel && nextModels[0]) {
          setDefaultModel(nextModels[0].id);
        }
        onToast(`Đã lấy ${nextModels.length} model từ gateway.`, "success");
      } else {
        onToast(res.error || "Không lấy được danh sách model.", "error");
      }
    } catch (err) {
      if (fetchSeqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : "Không lấy được danh sách model.";
      setFetchResult({ ok: false, models: [], latencyMs: 0, error: msg });
      onToast(msg, "error");
    } finally {
      if (fetchSeqRef.current === seq) {
        setFetchingModels(false);
      }
    }
  };

  const handleSave = async () => {
    const trimmedLabel = label.trim();
    const normalizedUrl = normalizeOpenAiCompatBaseUrl(baseUrl);
    const currentOrigin = tryGetOpenAiCompatBaseOrigin(normalizedUrl);
    if (apiKeyInput.trim() && apiKeyOrigin && apiKeyOrigin !== currentOrigin) {
      setApiKeyInput("");
      setApiKeyOrigin(null);
      setShowKey(false);
      onToast("Gateway/origin đã đổi — vui lòng nhập lại API Key cho host mới.", "error");
      return;
    }
    if (!trimmedLabel) {
      onToast("Nhập tên profile trước khi lưu.", "error");
      return;
    }
    if (!normalizedUrl) {
      onToast("Nhập Base URL hợp lệ trước khi lưu.", "error");
      return;
    }
    if (editorMode === "create" && !apiKeyInput.trim()) {
      onToast("Nhập API Key cho profile mới.", "error");
      return;
    }
    if (originChanged && !apiKeyInput.trim()) {
      onToast("Khi đổi gateway/origin cần nhập API Key mới cho host mới.", "error");
      return;
    }

    setSaving(true);
    try {
      let nextStatus: OpenAiCompatStatus;
      let targetProfileId: string | null = editingId;

      if (editorMode === "create") {
        const res = await api.createOpenAiCompatProfile({
          label: trimmedLabel,
          providerId,
          baseUrl: normalizedUrl,
          apiKey: apiKeyInput.trim(),
          ...(defaultModel.trim() ? { defaultModel: defaultModel.trim() } : {}),
          ...(fetchedModels && fetchedModels.length > 0 ? { models: fetchedModels } : {}),
          ...(makeDefault ? { makeDefault: true } : {}),
        });
        nextStatus = res.status;
        targetProfileId =
          nextStatus.profiles.find(
            (p) => p.label === trimmedLabel && p.baseUrl === normalizedUrl,
          )?.id ??
          nextStatus.profiles[nextStatus.profiles.length - 1]?.id ??
          null;
      } else if (editingId) {
        const res = await api.updateOpenAiCompatProfile(editingId, {
          label: trimmedLabel,
          providerId,
          baseUrl: normalizedUrl,
          ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
          ...(clearKey && !apiKeyInput.trim() ? { clearApiKey: true } : {}),
          ...(defaultModel.trim() ? { defaultModel: defaultModel.trim() } : {}),
          ...(fetchedModels && fetchedModels.length > 0 ? { models: fetchedModels } : {}),
          ...(makeDefault ? { makeDefault: true } : {}),
        });
        nextStatus = res.status;
      } else {
        return;
      }

      onStatusChange?.(nextStatus);
      if (targetProfileId) {
        setSelectedProfileId(targetProfileId);
        // Auto-sync live catalog & quota after saving credentials if models weren't manually fetched yet
        if (!clearKey && (apiKeyInput.trim() || editorMode === "create" || !fetchedModels)) {
          try {
            const synced = await api.syncOpenAiCompatProfileModels(targetProfileId);
            if (synced.status) {
              nextStatus = synced.status;
              onStatusChange?.(synced.status);
            }
          } catch {
            // Best-effort auto-sync; save already succeeded
          }
          onRefreshQuota?.(true, targetProfileId);
        }
      }

      await onSaved?.();
      invalidatePendingDraftRequests();
      setEditorOpen(false);
      setConfirmDeleteId(null);
      setApiKeyInput("");
      setApiKeyOrigin(null);
      setClearKey(false);
      onToast(
        editorMode === "create"
          ? `Đã thêm profile "${trimmedLabel}" cho OpenAI Compat.`
          : `Đã cập nhật profile "${trimmedLabel}".`,
        "success",
      );
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : "Không lưu được profile OpenAI Compat.",
        "error",
      );
    } finally {
      setSaving(false);
    }
  };

  const handleSetDefault = async (profile: OpenAiCompatProfileSummary) => {
    setSettingDefaultId(profile.id);
    try {
      const res = await api.setDefaultOpenAiCompatProfile({ profileId: profile.id });
      onStatusChange?.(res.status);
      setSelectedProfileId(profile.id);
      await onSaved?.();
      onToast(`Đã đặt "${profile.label}" làm profile mặc định cho OpenAI Compat.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không đặt được profile mặc định.", "error");
    } finally {
      setSettingDefaultId(null);
    }
  };

  const handleSyncRow = async (profile: OpenAiCompatProfileSummary) => {
    setSyncingProfileId(profile.id);
    try {
      const res = await api.syncOpenAiCompatProfileModels(profile.id);
      onStatusChange?.(res.status);
      onRefreshQuota?.(true, profile.id);
      await onSaved?.();
      if (res.ok) {
        onToast(`Đã sync ${res.totalCount} model cho "${profile.label}".`, "success");
      } else {
        onToast(res.error || `Không sync được model cho "${profile.label}".`, "warning");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không sync được profile.", "error");
    } finally {
      setSyncingProfileId(null);
    }
  };

  const handleDelete = async (profile: OpenAiCompatProfileSummary) => {
    setDeletingId(profile.id);
    try {
      const res = await api.deleteOpenAiCompatProfile(profile.id);
      onStatusChange?.(res.status);
      if (editingId === profile.id) {
        closeEditorDrawer();
        setEditingId(null);
      }
      setConfirmDeleteId(null);
      await onSaved?.();
      onToast(`Đã xoá profile "${profile.label}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không xoá được profile.", "error");
    } finally {
      setDeletingId(null);
    }
  };

  const handleSaveProviderPin = async (
    targetModelId: string,
    nextRouting: OpenRouterProviderRouting | null,
  ) => {
    if (!selectedProfile || selectedProfile.providerId !== "openrouter") return;
    const lowerTarget = targetModelId.toLowerCase();
    const modelsPayload: OpenAiCompatModelOptionInput[] = selectedProfile.models.map((m) => {
      if (m.id.toLowerCase() !== lowerTarget) return m;
      if (nextRouting) {
        return { ...m, providerRouting: nextRouting };
      }
      return { ...m, providerRouting: null };
    });
    try {
      const res = await api.updateOpenAiCompatProfile(selectedProfile.id, {
        models: modelsPayload,
      });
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
  };

  const configuredCount = profiles.filter((p) => p.configured).length;
  const candidateModels: OpenAiCompatModelOption[] = useMemo(() => {
    if (fetchedModels && fetchedModels.length > 0) return fetchedModels;
    if (editingProfile && editingProfile.models.length > 0) return editingProfile.models;
    if (selectedProfile && selectedProfile.models.length > 0) return selectedProfile.models;
    return status?.models ?? [];
  }, [fetchedModels, editingProfile, selectedProfile, status?.models]);

  const displayedProfileQuota =
    selectedProfile?.quota ??
    (selectedProfile &&
    status?.quotasByProfile &&
    Object.prototype.hasOwnProperty.call(status.quotasByProfile, selectedProfile.id)
      ? status.quotasByProfile[selectedProfile.id]
      : selectedProfile?.id === status?.profileId
        ? status?.quota
        : null);

  return (
    <section className="rounded-xl bg-agy-surface border border-white/[0.08] p-4 space-y-3.5">
      {/* Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-2.5 min-w-0">
          <span
            aria-hidden="true"
            className="inline-block size-5 shrink-0 mt-0.5 bg-agy-secondary"
            style={{ mask: `url("${chatGptLogo}") center / contain no-repeat` }}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-xs font-semibold text-zinc-100">OpenAI Compat</span>
              {status?.installed && status.version && (
                <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono">
                  {status.version}
                </span>
              )}
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-[10px] font-medium px-1.5 py-px rounded-full",
                  configuredCount > 0
                    ? "bg-emerald-400 text-zinc-950"
                    : "bg-amber-400 text-zinc-950",
                )}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                {configuredCount > 0
                  ? `${configuredCount}/${profiles.length} profile`
                  : status?.installed === false
                    ? "CLI chưa cài"
                    : "Chưa cấu hình"}
              </span>
              {nightDiscountActive && (
                <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium">
                  <Moon aria-hidden="true" className="w-2.5 h-2.5" />
                  <span>Night Discount</span>
                </span>
              )}
            </div>
            <p className="text-[10.5px] text-zinc-500 mt-0.5">
              Codex CLI · Đa profile (Alibaba Token Plan, OpenRouter, OpenAI, Stali, Gamikey, Custom)
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {onRefreshStatus && (
            <Button
              size="icon-sm"
              variant="secondary"
              disabled={loading}
              onClick={() => onRefreshStatus(true)}
              title="Làm mới trạng thái OpenAI Compat"
              aria-label="Làm mới OpenAI Compat"
            >
              <RefreshCw aria-hidden="true" className={cn("w-3.5 h-3.5", loading && "animate-spin")} />
            </Button>
          )}
          <Button
            size="sm"
            variant="coastal"
            onClick={() => openCreateForm("openrouter")}
            className="gap-1"
          >
            <Plus aria-hidden="true" className="w-3.5 h-3.5" />
            <span>Thêm</span>
          </Button>
        </div>
      </div>

      {status && !status.installed && (
        <div className="rounded-lg bg-rose-500/10 border border-rose-400/25 px-3 py-2 text-[11px] text-rose-200">
          Không tìm thấy Codex CLI (`codex`) trên Hub server. Cài `@openai/codex` để chạy engine OpenAI Compat.
        </div>
      )}

      {/* Profiles List */}
      {profiles.length === 0 ? (
        <div className="rounded-xl bg-agy-sidebar/65 border border-dashed border-white/[0.1] px-3 py-4 text-center space-y-2">
          <div className="text-xs text-zinc-400">
            Chưa có profile OpenAI Compat nào. Thêm Alibaba Token Plan, OpenRouter, OpenAI, Stali, Gamikey hoặc Custom Proxy để dùng trong Codex CLI.
          </div>
          <Button
            size="sm"
            variant="coastal"
            onClick={() => openCreateForm("alibaba")}
            className="gap-1"
          >
            <Plus aria-hidden="true" className="w-3.5 h-3.5" />
            <span>Tạo profile đầu tiên</span>
          </Button>
        </div>
      ) : (
        <div className="space-y-1.5">
          {profiles.length > 1 && accountOrderByProvider.codex.length > 0 && (
            <div className="flex items-center justify-end px-0.5">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => resetAccountOrder("codex")}
                className="h-6 px-2 gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-200"
              >
                <RotateCcw aria-hidden="true" className="w-3 h-3" />
                Đặt lại thứ tự
              </Button>
            </div>
          )}
          {profiles.map((p, idx) => {
            const isSel = selectedProfile?.id === p.id;
            const isConfirmingDel = confirmDeleteId === p.id;
            const rowSyncedAt = p.quota?.fetchedAt ?? p.fetchedAt;
            const syncAgo = formatRelativeAgo(rowSyncedAt, nowMs);
            return (
              <div
                key={p.id}
                className={cn(
                  "rounded-xl border px-3 py-2 transition-colors",
                  isSel
                    ? "bg-agy-elevated/85 border-amber-400/35"
                    : "bg-agy-sidebar/70 border-white/[0.06] hover:border-white/[0.12]",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    aria-pressed={isSel}
                    onClick={() => {
                      setConfirmDeleteId(null);
                      setSelectedProfileId(p.id);
                    }}
                    className="flex-1 min-w-0 text-left space-y-0.5 rounded-lg cursor-pointer"
                  >
                    <span className="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <span
                        className={cn(
                          "w-2 h-2 rounded-full shrink-0",
                          p.configured ? "bg-emerald-400" : "bg-zinc-600",
                        )}
                      />
                      <span className="text-xs font-semibold text-zinc-100 truncate">
                        {p.label}
                      </span>
                      <span
                        className={cn(
                          "px-1.5 py-px rounded-full text-[9.5px] font-semibold shrink-0",
                          getOpenAiCompatProviderSolidBadgeStyle(p.providerId),
                        )}
                      >
                        {p.providerLabel}
                      </span>
                      {p.isDefault && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium shrink-0">
                          <Star aria-hidden="true" className="w-2.5 h-2.5 fill-zinc-950 text-zinc-950" />
                          <span>Mặc định</span>
                        </span>
                      )}
                    </span>
                    <span className="flex items-center gap-2 text-[10.5px] text-zinc-500 font-mono truncate">
                      <span className="truncate">{p.baseUrl || "Chưa có Base URL"}</span>
                      <span>·</span>
                      <span className="shrink-0">{p.apiKeyMasked || "Chưa có key"}</span>
                      <span>·</span>
                      <span className="tabular-nums shrink-0">{p.models.length} model</span>
                      {syncAgo && (
                        <>
                          <span>·</span>
                          <span className="shrink-0">{syncAgo}</span>
                        </>
                      )}
                    </span>
                  </button>

                  <div className="flex items-center gap-1 shrink-0">
                    {profiles.length > 1 && (
                      <div className="flex items-center gap-0.5 mr-0.5">
                        <Button
                          variant="ghost"
                          size="icon-2xs"
                          disabled={idx === 0}
                          onClick={() => moveAccount("codex", profileVisibleIds, p.id, -1)}
                          title="Đưa lên trên"
                          aria-label={`Đưa ${p.label} lên trên`}
                        >
                          <ChevronUp aria-hidden="true" className="w-3 h-3" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-2xs"
                          disabled={idx === profiles.length - 1}
                          onClick={() => moveAccount("codex", profileVisibleIds, p.id, 1)}
                          title="Đưa xuống dưới"
                          aria-label={`Đưa ${p.label} xuống dưới`}
                        >
                          <ChevronDown aria-hidden="true" className="w-3 h-3" />
                        </Button>
                      </div>
                    )}
                    {!p.isDefault && (
                      <Button
                        size="icon-2xs"
                        variant="ghost"
                        disabled={settingDefaultId === p.id}
                        onClick={() => void handleSetDefault(p)}
                        title="Đặt làm profile mặc định"
                        aria-label={`Đặt ${p.label} làm mặc định`}
                        className="text-zinc-400 hover:text-amber-300"
                      >
                        {settingDefaultId === p.id ? (
                          <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Star aria-hidden="true" className="w-3.5 h-3.5" />
                        )}
                      </Button>
                    )}
                    <Button
                      size="icon-2xs"
                      variant="ghost"
                      disabled={syncingProfileId === p.id || !p.configured}
                      onClick={() => void handleSyncRow(p)}
                      title="Sync model list & quota"
                      aria-label={`Sync ${p.label}`}
                    >
                      <RefreshCw
                        aria-hidden="true"
                        className={cn(
                          "w-3.5 h-3.5",
                          syncingProfileId === p.id && "animate-spin",
                        )}
                      />
                    </Button>
                    <Button
                      size="icon-2xs"
                      variant="ghost"
                      onClick={() => openEditForm(p)}
                      title="Chỉnh sửa profile"
                      aria-label={`Sửa ${p.label}`}
                    >
                      <Pencil aria-hidden="true" className="w-3.5 h-3.5" />
                    </Button>
                    {isConfirmingDel ? (
                      <div className="flex items-center gap-1 pl-1">
                        <Button
                          size="auto"
                          variant="destructive"
                          disabled={deletingId === p.id}
                          onClick={() => void handleDelete(p)}
                          className="h-6 px-2 text-[10px]"
                        >
                          {deletingId === p.id ? "…" : "Xoá"}
                        </Button>
                        <Button
                          aria-label={`Huỷ xoá ${p.label}`}
                          size="icon-2xs"
                          variant="ghost"
                          onClick={() => setConfirmDeleteId(null)}
                          title="Huỷ xoá"
                        >
                          <X aria-hidden="true" className="w-3 h-3" />
                        </Button>
                      </div>
                    ) : (
                      <Button
                        size="icon-2xs"
                        variant="danger"
                        onClick={() => setConfirmDeleteId(p.id)}
                        title="Xoá profile"
                        aria-label={`Xoá ${p.label}`}
                      >
                        <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                    )}
                  </div>
                </div>
                {p.error && (
                  <div className="mt-1.5 text-[10.5px] text-amber-300/90 break-words">
                    {p.error}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Selected Profile Quota / Night Discount Banner */}
      {selectedProfile && (
        <OpenAiCompatQuotaBanner
          profile={selectedProfile}
          quota={displayedProfileQuota}
          loading={quotaLoading}
          nightDiscountActive={nightDiscountActive}
          nowMs={nowMs}
          onRefresh={
            onRefreshQuota ? () => onRefreshQuota(true, selectedProfile.id) : undefined
          }
        />
      )}

      {/* Selected Profile Models Quick Preview */}
      {selectedProfile && selectedProfile.models.length > 0 && (
        <div className="rounded-xl bg-agy-sidebar/55 border border-white/[0.06] overflow-hidden">
          <button
            type="button"
            aria-expanded={modelsExpanded}
            onClick={() => setModelsExpanded((v) => !v)}
            className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03]"
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[11px] font-medium text-zinc-300">
                Catalog của {selectedProfile.label}
              </span>
              <span className="text-[10px] font-mono text-zinc-500">
                ({selectedProfile.models.length} model · mặc định: {selectedProfile.defaultModel})
              </span>
            </div>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "w-3.5 h-3.5 text-zinc-500 transition-transform",
                modelsExpanded && "rotate-180",
              )}
            />
          </button>
          {modelsExpanded && (
            <div className="px-3 pb-2.5 pt-1 border-t border-white/[0.05] max-h-48 overflow-y-auto overscroll-contain space-y-1">
              {selectedProfile.models.map((m) => {
                const pricingDesc = describeOpenAiCompatPricing(m.pricing);
                const ctx = formatOpenAiCompatContextShort(m.contextWindow);
                const pinSummary =
                  selectedProfile.providerId === "openrouter"
                    ? describeOpenRouterProviderRouting(m.providerRouting)
                    : null;
                return (
                  <div
                    key={m.id}
                    className="flex items-center justify-between gap-2 py-1 px-2 rounded-lg bg-agy-surface/65 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-medium text-zinc-200 truncate">{m.label}</span>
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
                      <div className="text-[10px] font-mono text-zinc-500 truncate">{m.id}</div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px] text-zinc-400">
                      {pricingDesc?.short && (
                        <span className="text-coastal-300/90">{pricingDesc.short}</span>
                      )}
                      {nightDiscountActive && m.nightDiscountPercent && (
                        <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium">
                          -{m.nightDiscountPercent}%
                        </span>
                      )}
                      {ctx && <span>{ctx}</span>}
                      {selectedProfile.providerId === "openrouter" && (
                        <button
                          type="button"
                          onClick={() => setPinningModel(m)}
                          title={
                            pinSummary
                              ? `Đang pin provider: ${pinSummary}`
                              : "Pin provider OpenRouter cho model này"
                          }
                          className={cn(
                            "inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono border transition-colors",
                            pinSummary
                              ? "bg-agy-secondary-surface border-agy-secondary/40 text-coastal-200 hover:bg-agy-secondary-deep/30"
                              : "bg-white/[0.03] border-white/[0.08] text-zinc-400 hover:text-zinc-200",
                          )}
                        >
                          <Pin aria-hidden="true" className="w-2.5 h-2.5" />
                          <span>{pinSummary ? "Pinned" : "Pin"}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Collapsible Profile Create / Edit Drawer */}
      {editorOpen && (
        <div className="rounded-xl bg-agy-sidebar border border-white/[0.1] p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <span className="text-[11px] font-medium text-zinc-400">
                {editorMode === "create"
                  ? "Thêm profile OpenAI Compat"
                  : `Chỉnh sửa: ${editingProfile?.label ?? ""}`}
              </span>
              <span
                className={cn(
                  "px-2 py-px rounded-full text-[10px] font-semibold",
                  getOpenAiCompatProviderSolidBadgeStyle(providerId),
                )}
              >
                {activePreset.label}
              </span>
              {editingProfile && (
                <span className="text-[10px] font-mono text-zinc-500">
                  id: {editingProfile.id}
                </span>
              )}
            </div>
            <Button
              size="icon-2xs"
              variant="ghost"
              onClick={closeEditorDrawer}
              aria-label="Đóng trình sửa profile"
            >
              <X aria-hidden="true" className="w-3.5 h-3.5" />
            </Button>
          </div>

          {editorMode === "create" && (
            <div className="space-y-1.5">
              <div className="text-[10.5px] font-medium text-zinc-400">Platform</div>
              <div className="flex flex-wrap gap-1.5">
                {presets.map((preset) => {
                  const selected = providerId === preset.id;
                  return (
                    <button
                      aria-pressed={selected}
                      key={preset.id}
                      type="button"
                      onClick={() => handleSelectPlatformInCreate(preset.id)}
                      className={cn(
                        "px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors",
                        selected
                          ? "bg-amber-500/15 border-amber-400/45 text-amber-200"
                          : "bg-agy-surface border-white/[0.08] text-zinc-400 hover:text-zinc-200 hover:border-white/[0.15]",
                      )}
                    >
                      {preset.label}
                    </button>
                  );
                })}
              </div>
              {activePreset.description && (
                <div className="text-[10.5px] text-zinc-500">{activePreset.description}</div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <label className="space-y-1 block">
              <span className="text-[11px] text-zinc-400">Tên profile</span>
              <input
                spellCheck={false}
                autoComplete="off"
                type="text"
                value={label}
                onChange={(e) => {
                  setLabel(e.target.value);
                  setLabelEditedManually(true);
                }}
                placeholder={activePreset.label}
                className="w-full rounded-lg bg-agy-surface border border-white/[0.09] px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </label>

            <label className="space-y-1 block">
              <span className="text-[11px] text-zinc-400">Base URL (Responses API)</span>
              <input
                spellCheck={false}
                autoComplete="off"
                type="url"
                value={baseUrl}
                onChange={(e) => handleBaseUrlChange(e.target.value)}
                placeholder={activePreset.defaultBaseUrl || "https://example.com/v1"}
                className="w-full rounded-lg bg-agy-surface border border-white/[0.09] px-2.5 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </label>
          </div>

          {originChanged && (
            <div className="rounded-lg bg-amber-500/10 border border-amber-400/30 px-2.5 py-2 flex items-start gap-2 text-[11px] text-amber-200 leading-snug">
              <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-300" />
              <span>
                Đổi sang gateway/origin mới ({tryGetOpenAiCompatBaseOrigin(baseUrl)}): bắt buộc nhập API Key mới cho host mới (key cũ không gửi sang gateway khác). Khi lưu, các phiên Codex gắn profile này sẽ chuyển tiếp ngữ cảnh sang luồng mới.
              </span>
            </div>
          )}

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor={apiKeyId} className="text-[11px] text-zinc-400">API Key</label>
              {editorMode === "edit" && editingProfile?.apiKeyMasked && (
                <div className="flex items-center gap-2 text-[10.5px]">
                  <span className="px-1.5 py-px rounded-full bg-emerald-400 text-zinc-950 font-mono text-[10.5px] font-medium">
                    {clearKey ? "Sẽ xoá key" : editingProfile.apiKeyMasked}
                  </span>
                  {editingProfile.apiKeyConfigured && !originChanged && (
                    <button
                      type="button"
                      onClick={() => {
                        setClearKey((prev) => !prev);
                        setApiKeyInput("");
                        setApiKeyOrigin(null);
                        resetFormFeedback();
                      }}
                      className="text-rose-300 hover:text-rose-200 underline underline-offset-2"
                    >
                      {clearKey ? "Hoàn tác" : "Xoá key"}
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="relative flex items-center">
              <input
                id={apiKeyId}
                spellCheck={false}
                autoComplete="new-password"
                type={showKey ? "text" : "password"}
                value={apiKeyInput}
                onChange={(e) => {
                  const val = e.target.value;
                  setApiKeyInput(val);
                  setApiKeyOrigin(val.trim() ? tryGetOpenAiCompatBaseOrigin(baseUrl) : null);
                  if (val) setClearKey(false);
                  resetFormFeedback();
                }}
                placeholder={
                  originChanged
                    ? `Bắt buộc nhập API Key mới (${activePreset.tokenPlaceholder ?? "sk-..."})`
                    : editorMode === "edit" && editingProfile?.apiKeyConfigured
                      ? "Để trống nếu giữ key hiện tại"
                      : (activePreset.tokenPlaceholder ?? "sk-...")
                }
                className="w-full rounded-lg bg-agy-surface border border-white/[0.09] pl-2.5 pr-9 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
              <button
                type="button"
                onClick={() => setShowKey((s) => !s)}
                aria-label={showKey ? "Ẩn API Key" : "Hiện API Key"}
                className="absolute right-2 p-1 text-zinc-400 hover:text-zinc-200"
              >
                {showKey ? <EyeOff aria-hidden="true" className="w-3.5 h-3.5" /> : <Eye aria-hidden="true" className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          {/* Optional default model picker from fetched or current models */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
            <label className="space-y-1 block">
              <span className="text-[11px] text-zinc-400">Default Model (tuỳ chọn)</span>
              {candidateModels.length > 0 ? (
                <div className="relative">
                  <select
                    value={defaultModel}
                    onChange={(e) => setDefaultModel(e.target.value)}
                    className="w-full appearance-none rounded-lg bg-agy-surface border border-white/[0.09] pl-2.5 pr-8 py-1.5 text-xs font-mono text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
                  >
                    <option value="">Tự động theo catalog</option>
                    {candidateModels.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label} ({m.id})
                      </option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                </div>
              ) : (
                <input
                  spellCheck={false}
                  autoComplete="off"
                  type="text"
                  value={defaultModel}
                  onChange={(e) => setDefaultModel(e.target.value)}
                  placeholder="vd: gpt-4.1 hoặc openai/gpt-5"
                  className="w-full rounded-lg bg-agy-surface border border-white/[0.09] px-2.5 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                />
              )}
            </label>

            <label className="inline-flex items-center gap-2 pb-1.5 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={makeDefault}
                onChange={(e) => setMakeDefault(e.target.checked)}
                className="rounded border-white/20 bg-agy-surface accent-agy-accent focus:ring-2 focus:ring-agy-accent/40"
              />
              <span className="text-xs text-zinc-300">Đặt làm profile mặc định</span>
            </label>
          </div>

          {testResult && (
            <div
              className={cn(
                "rounded-lg px-2.5 py-1.5 text-[11px] border flex items-center justify-between gap-2",
                testResult.ok
                  ? "bg-emerald-500/10 border-emerald-400/25 text-emerald-200"
                  : "bg-rose-500/10 border-rose-400/25 text-rose-200",
              )}
            >
              <span className="truncate">
                {testResult.ok
                  ? testResult.message ||
                    `OK (${testResult.latencyMs}ms${typeof testResult.discoveredModelsCount === "number" ? ` · ${testResult.discoveredModelsCount} model` : ""})`
                  : testResult.error || "Test kết nối thất bại"}
              </span>
              {testResult.ok && <Check aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />}
            </div>
          )}

          {fetchResult && (
            <div
              className={cn(
                "rounded-lg px-2.5 py-1.5 text-[11px] border",
                fetchResult.ok
                  ? "bg-coastal-500/10 border-coastal-400/25 text-coastal-200"
                  : "bg-rose-500/10 border-rose-400/25 text-rose-200",
              )}
            >
              {fetchResult.ok
                ? `Đã fetch ${fetchResult.models.length} model${fetchResult.pricingSourceLabel ? ` (${fetchResult.pricingSourceLabel})` : ""} trong ${fetchResult.latencyMs}ms.`
                : fetchResult.error || "Không fetch được model list."}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={testing || saving}
                onClick={() => void handleTest()}
                className="gap-1.5"
              >
                {testing && <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />}
                <span>Test kết nối</span>
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={fetchingModels || saving}
                onClick={() => void handleFetchModels()}
                className="gap-1.5"
              >
                {fetchingModels && <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />}
                <span>Lấy danh sách model</span>
              </Button>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                disabled={saving}
                onClick={closeEditorDrawer}
              >
                Huỷ
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={saving || (originChanged && !apiKeyInput.trim())}
                onClick={() => void handleSave()}
                className="gap-1.5"
              >
                {saving && <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />}
                <span>{editorMode === "create" ? "Lưu & Sync" : "Lưu thay đổi"}</span>
              </Button>
            </div>
          </div>
        </div>
      )}

      <OpenRouterProviderPinModal
        open={Boolean(pinningModel)}
        modelId={pinningModel?.id ?? ""}
        modelLabel={pinningModel?.label}
        initialRouting={pinningModel?.providerRouting}
        fetchEndpoints={(refresh) =>
          api.getOpenAiCompatOpenRouterEndpoints(pinningModel?.id ?? "", {
            profileId: selectedProfile?.id,
            refresh,
          })
        }
        onSave={(nextRouting) =>
          pinningModel ? handleSaveProviderPin(pinningModel.id, nextRouting) : undefined
        }
        onClose={() => setPinningModel(null)}
      />
    </section>
  );
}
