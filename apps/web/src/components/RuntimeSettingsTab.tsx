import antigravityLogo from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import museLogo from "@lobehub/icons-static-svg/icons/muse-color.svg";
import chatGptLogo from "@lobehub/icons-static-svg/icons/openai.svg";
import type {
  AdapterStatus,
  AgyAccountSummary,
  AgyHubLoginState,
  AgyNodeQuota,
  AgyNodeStatus,
  AgyOrchestratorConfig,
  AgyOrchestratorUpdateBody,
  ClaudeCodeStatus,
  CodexOpenAiAccountSummary,
  CodexOpenAiStatus,
  OpenAiCompatStatus,
  TokenPlanModel,
} from "@studio/protocol";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  Cpu,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  LogOut,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  XCircle,
} from "lucide-react";
import { useId, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { InlineConfirm } from "./ui/InlineConfirm";
import { useAccountOrder } from "../hooks/useAccountOrder";
import { useProviderOrder } from "../hooks/useProviderOrder";
import { sortItemsByAccountOrder } from "../lib/accountOrder";
import { api, type EgressProxyProbeResponse, type SettingsResponse } from "../lib/api";
import { mergeAgyModels } from "../lib/agy-orchestrator";
import { mergeAgyAccountQuotas, mergeAgyQuota } from "../lib/agy-quota-merge";
import { cn } from "../lib/cn";
import {
  DEFAULT_PROVIDER_ORDER,
  getProviderOrderSnapshot,
  isDefaultProviderOrder,
  moveProviderInOrder,
  setProviderOrderLocal,
  sortItemsByProviderOrder,
  syncProviderOrderFromServer,
  type ProviderOrderId,
} from "../lib/providerOrder";
import { AgyOrchestratorConfigPanel } from "./AgyOrchestratorConfigPanel";
import { ClaudeCodeSettingsCard } from "./ClaudeCodeSettingsCard";
import { MuseSettingsCard, type MuseStatusPayload } from "./chat/MusePanel";
import { OpenAiCompatSettingsCard } from "./OpenAiCompatSettingsCard";
import { ProviderModelsPickerSection } from "./ProviderModelsPickerSection";
import type { RuntimeProviderTab } from "./SettingsModal";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

export interface RuntimeSettingsTabProps {
  view?: "providers" | "runtime";
  activeProvider?: RuntimeProviderTab;
  onActiveProviderChange?: (next: RuntimeProviderTab) => void;
  settings: SettingsResponse | null;
  onSettingsChange: (updater: (prev: SettingsResponse | null) => SettingsResponse | null) => void;
  adapters: AdapterStatus[];
  models: TokenPlanModel[];
  nightDiscountActive: boolean;
  onRefreshModels?: () => Promise<void>;
  codexOpenAiStatus?: CodexOpenAiStatus | null;
  codexOpenAiStatusLoading?: boolean;
  onRefreshCodexOpenAiStatus?: (force?: boolean) => void;
  codexOpenAiQuotaLoading?: boolean;
  onRefreshCodexOpenAiQuota?: (force?: boolean, accountId?: string) => void;
  onCodexOpenAiStatusChange?: (status: CodexOpenAiStatus | null) => void;
  agyStatus?: AgyNodeStatus | null;
  agyStatusLoading?: boolean;
  onAgyHubChanged?: () => void;
  onAgyOrchestratorChanged?: (orchestrator: AgyOrchestratorConfig, status?: AgyNodeStatus) => void;
  claudeCodeStatus?: ClaudeCodeStatus | null;
  claudeCodeLoading?: boolean;
  onRefreshClaudeCode?: (force?: boolean) => void;
  claudeCodeQuotaLoading?: boolean;
  onRefreshClaudeCodeQuota?: (force?: boolean, profileId?: string) => void;
  onClaudeCodeStatusChange?: (status: ClaudeCodeStatus) => void;
  openAiCompatStatus?: OpenAiCompatStatus | null;
  openAiCompatLoading?: boolean;
  onRefreshOpenAiCompat?: (force?: boolean) => void;
  openAiCompatQuotaLoading?: boolean;
  onRefreshOpenAiCompatQuota?: (force?: boolean, profileId?: string) => void;
  onOpenAiCompatStatusChange?: (status: OpenAiCompatStatus) => void;
  onSaved: () => Promise<void>;
  onToast: NotifyFn;
}

type StatusTone = "emerald" | "amber" | "rose" | "neutral";

function ProviderLogo({ src, className }: { src: string; className?: string }) {
  if (src === chatGptLogo) {
    const hasCustomTextColor = Boolean(className && /\btext-/.test(className));
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block bg-current", !hasCustomTextColor && "text-zinc-100", className)}
        style={{
          mask: `url("${src}") center / contain no-repeat`,
          WebkitMask: `url("${src}") center / contain no-repeat`,
        }}
      />
    );
  }
  return <img src={src} alt="" className={className} />;
}

function StatusPill({
  tone,
  label,
  pulse = false,
}: {
  tone: StatusTone;
  label: string;
  pulse?: boolean;
}) {
  const pillStyle: Record<StatusTone, string> = {
    emerald: "bg-emerald-400 text-zinc-950",
    amber: "bg-amber-400 text-zinc-950",
    rose: "bg-rose-500 text-white",
    neutral: "bg-zinc-700 text-zinc-100",
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums font-medium px-2 py-0.5 rounded-full shrink-0",
        pillStyle[tone],
      )}
    >
      <span className={cn("w-1.5 h-1.5 rounded-full bg-current opacity-80", pulse && "animate-pulse")} />
      {label}
    </span>
  );
}

function SectionLabel({ children }: { children: string }) {
  return (
    <div className="text-[11px] font-medium text-zinc-400 px-0.5">
      {children}
    </div>
  );
}

function QuotaMeter({
  label,
  remainingPercent,
  resetText,
  disabled = false,
}: {
  label: string;
  remainingPercent: number | null;
  resetText?: string | null;
  disabled?: boolean;
}) {
  const pct =
    remainingPercent !== null && Number.isFinite(remainingPercent)
      ? Math.max(0, Math.min(100, Math.round(remainingPercent)))
      : null;
  const barWidth = disabled ? 0 : (pct ?? 0);
  const barTone =
    disabled || pct === null
      ? "bg-zinc-600"
      : pct >= 50
        ? "bg-gradient-to-r from-emerald-500 to-emerald-300"
        : pct >= 15
          ? "bg-gradient-to-r from-amber-500 to-amber-300"
          : "bg-gradient-to-r from-rose-500 to-rose-300";
  const badgeTone =
    disabled || pct === null
      ? "bg-zinc-700 text-zinc-100"
      : pct >= 50
        ? "bg-emerald-400 text-zinc-950"
        : pct >= 15
          ? "bg-amber-400 text-zinc-950"
          : "bg-rose-500 text-white";

  const valueText = disabled
    ? "Disabled"
    : pct !== null
      ? `${pct === 0 && (remainingPercent ?? 0) > 0 ? "<1" : pct}%`
      : "—";

  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-zinc-200 truncate" title={label}>
          {label}
        </span>
        <span className="flex items-center gap-1.5 shrink-0 font-mono tabular-nums text-[10.5px]">
          {resetText && !disabled && (
            <span className="text-zinc-500" title={`Reset sau ${resetText}`}>
              {resetText}
            </span>
          )}
          <span
            className={cn(
              "inline-flex items-center justify-center min-w-[46px] px-1.5 py-0.5 rounded-full text-[10px] font-semibold",
              badgeTone,
            )}
          >
            {valueText}
          </span>
        </span>
      </div>
      <div
        className="h-1.5 w-full rounded-full bg-white/[0.06] overflow-hidden ring-1 ring-inset ring-white/[0.03]"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={disabled ? 0 : (pct ?? 0)}
        aria-label={label}
      >
        <div
          className={cn("h-full rounded-full transition-[width,background-color] duration-300 ease-out", barTone)}
          style={{ width: `${barWidth}%` }}
        />
      </div>
    </div>
  );
}

function formatResetFromMs(resetsAt?: number | null): string | null {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return null;
  const diffMs = resetsAt - Date.now();
  if (diffMs <= 0) return "soon";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hrs = Math.floor(diffMs / 3_600_000);
  const remMins = Math.floor((diffMs % 3_600_000) / 60_000);
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(diffMs / 86_400_000);
  const remHours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function formatResetFromIso(resetTime?: string): string | null {
  if (!resetTime) return null;
  const ms = Date.parse(resetTime);
  if (!Number.isFinite(ms)) return null;
  return formatResetFromMs(ms);
}

function shortAgyBucketLabel(bucket: { id: string; name: string; window?: string }): string {
  const win = (bucket.window ?? "").toLowerCase();
  const combined = `${bucket.id} ${bucket.name}`.toLowerCase();
  if (win === "5h" || combined.includes("5h") || combined.includes("five hour")) return "5h";
  if (win === "weekly" || combined.includes("weekly")) return "Weekly";
  return bucket.window || bucket.name;
}

export function RuntimeSettingsTab({
  view = "providers",
  activeProvider,
  onActiveProviderChange,
  settings,
  onSettingsChange,
  adapters,
  models,
  nightDiscountActive,
  onRefreshModels,
  codexOpenAiStatus = null,
  codexOpenAiStatusLoading = false,
  onRefreshCodexOpenAiStatus,
  codexOpenAiQuotaLoading = false,
  onRefreshCodexOpenAiQuota,
  onCodexOpenAiStatusChange,
  agyStatus = null,
  agyStatusLoading = false,
  onAgyHubChanged,
  onAgyOrchestratorChanged,
  claudeCodeStatus = null,
  claudeCodeLoading = false,
  onRefreshClaudeCode,
  claudeCodeQuotaLoading = false,
  onRefreshClaudeCodeQuota,
  onClaudeCodeStatusChange,
  openAiCompatStatus = null,
  openAiCompatLoading = false,
  onRefreshOpenAiCompat,
  openAiCompatQuotaLoading = false,
  onRefreshOpenAiCompatQuota,
  onOpenAiCompatStatusChange,
  onSaved,
  onToast,
}: RuntimeSettingsTabProps) {
  const formId = useId();
  const [localProvider, setLocalProvider] = useState<RuntimeProviderTab>("agy-acp");
  const selectedProvider = activeProvider ?? localProvider;
  const selectProvider = onActiveProviderChange ?? setLocalProvider;

  // Shared provider display order (Settings > Providers tiles + ChatComposer tabs)
  const providerOrder = useProviderOrder();
  const isDefaultOrder = isDefaultProviderOrder(providerOrder);
  const [savingProviderOrder, setSavingProviderOrder] = useState(false);
  const providerOrderQueueRef = useRef<{
    inFlight: boolean;
    pending: ProviderOrderId[] | null | undefined;
  }>({ inFlight: false, pending: undefined });

  const flushProviderOrderSaves = useCallback(async () => {
    const q = providerOrderQueueRef.current;
    if (q.inFlight) return;
    q.inFlight = true;
    setSavingProviderOrder(true);
    try {
      while (q.pending !== undefined) {
        const payload = q.pending;
        q.pending = undefined;
        const updated = await api.updateSettings({ providerOrder: payload });
        if (q.pending === undefined && Array.isArray(updated.providerOrder)) {
          const confirmed = syncProviderOrderFromServer(updated.providerOrder);
          onSettingsChange((prev) => (prev ? { ...prev, providerOrder: confirmed } : prev));
        }
      }
    } catch (err) {
      onToast(
        err instanceof Error
          ? err.message
          : "Không lưu được thứ tự provider lên server (đã giữ cục bộ trên trình duyệt).",
        "error",
      );
    } finally {
      q.inFlight = false;
      setSavingProviderOrder(false);
    }
  }, [onSettingsChange, onToast]);

  const queueProviderOrderSave = useCallback(
    (payload: ProviderOrderId[] | null) => {
      providerOrderQueueRef.current.pending = payload;
      void flushProviderOrderSaves();
    },
    [flushProviderOrderSaves],
  );

  const handleMoveProvider = useCallback(
    (id: ProviderOrderId, delta: -1 | 1) => {
      const current = getProviderOrderSnapshot();
      const next = moveProviderInOrder(current, id, delta);
      if (next.every((item, idx) => item === current[idx])) return;
      const committed = setProviderOrderLocal(next);
      onSettingsChange((prev) => (prev ? { ...prev, providerOrder: committed } : prev));
      queueProviderOrderSave(isDefaultProviderOrder(committed) ? null : committed);
    },
    [onSettingsChange, queueProviderOrderSave],
  );

  const handleAccountOrderError = useCallback(
    (msg: string) => {
      onToast(msg, "error");
    },
    [onToast],
  );
  const { accountOrderByProvider, moveAccount, resetAccountOrder } =
    useAccountOrder(handleAccountOrderError);

  const handleResetProviderOrder = useCallback(() => {
    const committed = setProviderOrderLocal(null);
    onSettingsChange((prev) => (prev ? { ...prev, providerOrder: [...DEFAULT_PROVIDER_ORDER] } : prev));
    queueProviderOrderSave(null);
    if (committed.length > 0) {
      onToast("Đã đặt lại thứ tự provider mặc định (Muse đầu tiên).", "success");
    }
  }, [onSettingsChange, onToast, queueProviderOrderSave]);

  // Muse status (lightweight tile summary)
  const [museStatus, setMuseStatus] = useState<MuseStatusPayload | null>(null);
  useEffect(() => {
    if (view !== "providers") return;
    let cancelled = false;
    api
      .museStatus()
      .then((res) => {
        if (!cancelled) setMuseStatus(res);
      })
      .catch(() => {
        // leave tile in default state
      });
    return () => {
      cancelled = true;
    };
  }, [view]);

  // Antigravity Hub state
  const [agyHubStatus, setAgyHubStatus] = useState<AgyNodeStatus | null>(null);
  const [agyHubQuota, setAgyHubQuota] = useState<AgyNodeQuota | null>(null);
  const [agyHubLogin, setAgyHubLogin] = useState<AgyHubLoginState>({ status: "idle" });
  const [agyHubCodeInput, setAgyHubCodeInput] = useState("");
  const [agyHubBusy, setAgyHubBusy] = useState<
    "refresh" | "login-start" | "login-complete" | "cancel" | "logout" | null
  >(null);

  // Codex Official state
  const [codexBusy, setCodexBusy] = useState<
    "refresh" | "login-device" | "login-key" | "cancel" | "logout" | null
  >(null);
  const [codexKeyOpen, setCodexKeyOpen] = useState(false);
  const [codexKeyInput, setCodexKeyInput] = useState("");
  const [codexCodeCopied, setCodexCodeCopied] = useState(false);
  const codexStatusRef = useRef(codexOpenAiStatus);
  codexStatusRef.current = codexOpenAiStatus;
  const onAgyHubChangedRef = useRef(onAgyHubChanged);
  onAgyHubChangedRef.current = onAgyHubChanged;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const didInitAgyRef = useRef(false);
  const mountedRef = useRef(true);
  const pendingQuotaPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingQuotaPollTicksRef = useRef(0);
  const applyAgyQuotaResponseRef = useRef<
    (q: {
      quota: Awaited<ReturnType<typeof api.getAgyHubQuota>>["quota"] | null;
      quotas?: Record<string, Awaited<ReturnType<typeof api.getAgyHubQuota>>["quota"]>;
      pendingRefreshCount?: number;
    }) => void
  >(() => {});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingQuotaPollTimerRef.current) {
        clearTimeout(pendingQuotaPollTimerRef.current);
        pendingQuotaPollTimerRef.current = null;
      }
    };
  }, []);

  // Egress proxy state
  const [egressProxyInput, setEgressProxyInput] = useState("");
  const [egressProxyRequired, setEgressProxyRequired] = useState(
    Boolean(settings?.egressProxyRequired),
  );
  const [egressProxyBusy, setEgressProxyBusy] = useState<"save" | "clear" | "test" | null>(null);
  const [egressProxyProbe, setEgressProxyProbe] = useState<EgressProxyProbeResponse | null>(null);
  const [confirmClearProxy, setConfirmClearProxy] = useState(false);
  const clearProxyTrigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setConfirmClearProxy(false);
  }, [
    view, selectedProvider, settings?.egressProxyConfigured, settings?.egressProxySource,
    settings?.egressProxyMaskedUrl, egressProxyInput, egressProxyRequired,
  ]);

  // Infisical state
  const [infisicalReloading, setInfisicalReloading] = useState(false);

  // Diagnostics & legacy endpoints (collapsed by default)
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [openCodeUrl, setOpenCodeUrl] = useState(
    settings?.openCodeServerUrl ?? "http://127.0.0.1:4096",
  );
  const [acpCommand, setAcpCommand] = useState(settings?.acpCommand ?? "qwen");
  const [acpArgs, setAcpArgs] = useState(settings?.acpArgs ?? "--acp");
  const [savingLegacy, setSavingLegacy] = useState(false);

  // Keep draft fields hydrated when settings load from parent
  useEffect(() => {
    if (!settings) return;
    setEgressProxyRequired(Boolean(settings.egressProxyRequired));
    setOpenCodeUrl(settings.openCodeServerUrl);
    setAcpCommand(settings.acpCommand);
    setAcpArgs(settings.acpArgs);
  }, [
    settings?.egressProxyRequired,
    settings?.openCodeServerUrl,
    settings?.acpCommand,
    settings?.acpArgs,
  ]);

  const applyAgyQuotaResponse = useCallback(
    (q: {
      quota: Awaited<ReturnType<typeof api.getAgyHubQuota>>["quota"] | null;
      quotas?: Record<string, Awaited<ReturnType<typeof api.getAgyHubQuota>>["quota"]>;
      pendingRefreshCount?: number;
    }) => {
      if (q.quota) {
        setAgyHubQuota((prev) => mergeAgyQuota(prev, q.quota) ?? prev);
      }
      if (q.quotas) {
        const quotasMap = q.quotas;
        setAgyHubStatus((prev) => {
          if (!prev?.accounts) return prev;
          const { accounts, changed } = mergeAgyAccountQuotas(prev.accounts, quotasMap, {
            allowErrorOverwrite: false,
          });
          return changed ? { ...prev, accounts } : prev;
        });
      }
      if ((q.pendingRefreshCount ?? 0) > 0) {
        if (!pendingQuotaPollTimerRef.current && pendingQuotaPollTicksRef.current < 30) {
          pendingQuotaPollTimerRef.current = setTimeout(() => {
            pendingQuotaPollTimerRef.current = null;
            if (!mountedRef.current) return;
            pendingQuotaPollTicksRef.current += 1;
            void api
              .getAgyHubCachedQuotas()
              .then((cached) => {
                if (!mountedRef.current) return;
                applyAgyQuotaResponseRef.current(cached);
              })
              .catch(() => {});
          }, 5_000);
        }
      } else {
        pendingQuotaPollTicksRef.current = 0;
        if (pendingQuotaPollTimerRef.current) {
          clearTimeout(pendingQuotaPollTimerRef.current);
          pendingQuotaPollTimerRef.current = null;
        }
      }
    },
    [],
  );
  applyAgyQuotaResponseRef.current = applyAgyQuotaResponse;

  const refreshAgyHubStatus = useCallback(
    async (force = false) => {
      setAgyHubBusy("refresh");
      try {
        const res = await api.getAgyHubStatus(force);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        if (res.status.authenticated || (res.status.accounts?.length ?? 0) > 0) {
          pendingQuotaPollTicksRef.current = 0;
          void api
            .getAgyHubQuota(force, { all: true })
            .then(applyAgyQuotaResponse)
            .catch(() => {});
        } else {
          setAgyHubQuota(null);
        }
        if (force) onAgyHubChangedRef.current?.();
      } catch (err) {
        onToastRef.current(
          err instanceof Error ? err.message : "Không kiểm tra được trạng thái Antigravity Hub.",
          "error",
        );
      } finally {
        setAgyHubBusy(null);
      }
    },
    [applyAgyQuotaResponse],
  );

  useEffect(() => {
    if (didInitAgyRef.current) return;
    didInitAgyRef.current = true;
    void refreshAgyHubStatus(false);
  }, [refreshAgyHubStatus]);

  const handleStartAgyHubLogin = useCallback(
    async (opts?: { addNew?: boolean; accountId?: string }) => {
      setAgyHubBusy("login-start");
      try {
        const res = await api.startAgyHubLogin(opts);
        setAgyHubLogin(res.login);
        setAgyHubCodeInput("");
        if (res.login.authUrl) {
          window.open(res.login.authUrl, "_blank", "noopener,noreferrer");
        }
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không khởi tạo được đăng nhập Antigravity.",
          "error",
        );
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onToast],
  );

  const handleCompleteAgyHubLogin = useCallback(async () => {
    const code = agyHubCodeInput.trim();
    if (!code) {
      onToast("Dán mã xác nhận (hoặc callback URL) từ Google trước.", "warning");
      return;
    }
    setAgyHubBusy("login-complete");
    try {
      const res = await api.completeAgyHubLogin(code);
      setAgyHubLogin(res.login);
      setAgyHubStatus(res.status);
      setAgyHubCodeInput("");
      onAgyHubChanged?.();
      onToast("Đã đăng nhập Antigravity (Hub) thành công.", "success");
      pendingQuotaPollTicksRef.current = 0;
      void api
        .getAgyHubQuota(false, { all: true })
        .then(applyAgyQuotaResponse)
        .catch(() => {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Đăng nhập Antigravity thất bại.", "error");
    } finally {
      setAgyHubBusy(null);
    }
  }, [agyHubCodeInput, applyAgyQuotaResponse, onAgyHubChanged, onToast]);

  const handleCancelAgyHubLogin = useCallback(async () => {
    setAgyHubBusy("cancel");
    try {
      const res = await api.cancelAgyHubLogin();
      setAgyHubLogin(res.login);
      setAgyHubCodeInput("");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không huỷ được đăng nhập Antigravity.", "error");
    } finally {
      setAgyHubBusy(null);
    }
  }, [onToast]);

  const handleSetDefaultAgyHubAccount = useCallback(
    async (accountId: string) => {
      setAgyHubBusy("refresh");
      try {
        const res = await api.setDefaultAgyHubAccount(accountId);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        onAgyHubChanged?.();
        onToast("Đã đổi tài khoản mặc định cho Antigravity.", "success");
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể đổi tài khoản mặc định.",
          "error",
        );
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onAgyHubChanged, onToast],
  );

  const handleLogoutAgyHub = useCallback(
    async (accountId?: string) => {
      setAgyHubBusy("logout");
      try {
        const res = await api.logoutAgyHub(accountId);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        setAgyHubQuota(null);
        onAgyHubChanged?.();
        onToast("Đã đăng xuất tài khoản Antigravity trên Hub.", "success");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không đăng xuất được Antigravity.", "error");
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onAgyHubChanged, onToast],
  );

  const handleUpdateAgyOrchestrator = useCallback(
    async (patch: AgyOrchestratorUpdateBody) => {
      try {
        const res = await api.updateAgyOrchestrator(patch);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        onAgyOrchestratorChanged?.(res.orchestrator, res.status);
        onToast("Đã cập nhật cấu hình Orchestrator cho toàn Hub.", "success");
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể cập nhật cấu hình Orchestrator.",
          "error",
        );
        throw err;
      }
    },
    [onAgyOrchestratorChanged, onToast],
  );

  const handleRefreshCodexAll = useCallback(() => {
    onRefreshCodexOpenAiStatus?.(true);
    if (
      codexStatusRef.current?.authenticated ||
      (codexStatusRef.current?.accounts?.length ?? 0) > 0
    ) {
      onRefreshCodexOpenAiQuota?.(true);
    }
  }, [onRefreshCodexOpenAiQuota, onRefreshCodexOpenAiStatus]);

  const handleStartCodexDeviceLogin = useCallback(
    async (opts?: { addNew?: boolean; accountId?: string }) => {
      setCodexBusy("login-device");
      try {
        const res = await api.startCodexOpenAiLogin({
          mode: "chatgptDeviceCode",
          ...(opts?.addNew ? { addNew: true } : {}),
          ...(opts?.accountId ? { accountId: opts.accountId } : {}),
        });
        if (res.status) {
          onCodexOpenAiStatusChange?.(res.status);
        } else if (codexStatusRef.current) {
          onCodexOpenAiStatusChange?.({
            ...codexStatusRef.current,
            login: res.login,
          });
        } else {
          const fresh = await api.getCodexOpenAiStatus(false);
          onCodexOpenAiStatusChange?.(fresh.status);
        }
        if (res.login.verificationUrl) {
          window.open(res.login.verificationUrl, "_blank", "noopener,noreferrer");
        }
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể khởi tạo Device Code login.",
          "error",
        );
      } finally {
        setCodexBusy(null);
      }
    },
    [onCodexOpenAiStatusChange, onToast],
  );

  const handleStartCodexApiKeyLogin = useCallback(async () => {
    const key = codexKeyInput.trim();
    if (!key) {
      onToast("Nhập OpenAI API Key trước.", "warning");
      return;
    }
    setCodexBusy("login-key");
    try {
      const hasExisting = Boolean((codexStatusRef.current?.accounts?.length ?? 0) > 0);
      const res = await api.startCodexOpenAiLogin({
        mode: "apiKey",
        apiKey: key,
        ...(hasExisting ? { addNew: true } : {}),
      });
      if (res.status) {
        onCodexOpenAiStatusChange?.(res.status);
      } else {
        const fresh = await api.getCodexOpenAiStatus(true);
        onCodexOpenAiStatusChange?.(fresh.status);
      }
      setCodexKeyInput("");
      setCodexKeyOpen(false);
      onToast("Đã cấu hình OpenAI API Key cho Codex.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể đăng nhập bằng API Key.", "error");
    } finally {
      setCodexBusy(null);
    }
  }, [codexKeyInput, onCodexOpenAiStatusChange, onToast]);

  const handleCancelCodexLogin = useCallback(async () => {
    setCodexBusy("cancel");
    try {
      const res = await api.cancelCodexOpenAiLogin();
      if (codexStatusRef.current) {
        onCodexOpenAiStatusChange?.({
          ...codexStatusRef.current,
          login: res.login,
        });
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không huỷ được phiên đăng nhập.", "error");
    } finally {
      setCodexBusy(null);
    }
  }, [onCodexOpenAiStatusChange, onToast]);

  const handleSetDefaultCodexAccount = useCallback(
    async (accountId: string) => {
      setCodexBusy("refresh");
      try {
        const res = await api.setDefaultCodexOpenAiAccount(accountId);
        onCodexOpenAiStatusChange?.(res.status);
        onToast("Đã đổi tài khoản mặc định cho Codex.", "success");
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể đổi tài khoản mặc định.",
          "error",
        );
      } finally {
        setCodexBusy(null);
      }
    },
    [onCodexOpenAiStatusChange, onToast],
  );

  const handleLogoutCodexOpenAi = useCallback(
    async (accountId?: string) => {
      setCodexBusy("logout");
      try {
        const res = await api.logoutCodexOpenAi(accountId);
        onCodexOpenAiStatusChange?.(res.status);
        onToast("Đã đăng xuất tài khoản Codex.", "success");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thể đăng xuất Codex.", "error");
      } finally {
        setCodexBusy(null);
      }
    },
    [onCodexOpenAiStatusChange, onToast],
  );

  const handleSaveEgressProxy = useCallback(async () => {
    setEgressProxyBusy("save");
    try {
      const payload: { egressProxyUrl?: string | null; egressProxyRequired: boolean } = {
        egressProxyRequired,
      };
      if (settings?.egressProxySource !== "env" && egressProxyInput.trim()) {
        payload.egressProxyUrl = egressProxyInput.trim();
      }
      const res = await api.updateSettings(payload);
      onSettingsChange((prev) =>
        prev
          ? {
              ...prev,
              egressProxyConfigured: res.egressProxyConfigured ?? prev.egressProxyConfigured,
              egressProxyMaskedUrl:
                res.egressProxyMaskedUrl !== undefined
                  ? res.egressProxyMaskedUrl
                  : prev.egressProxyMaskedUrl,
              egressProxySource: res.egressProxySource ?? prev.egressProxySource,
              egressProxyRequired: res.egressProxyRequired ?? prev.egressProxyRequired,
            }
          : prev,
      );
      setEgressProxyInput("");
      setEgressProxyProbe(null);
      onToast("Đã lưu cấu hình Egress Proxy (VPN Gate).", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể lưu Egress Proxy.", "error");
    } finally {
      setEgressProxyBusy(null);
    }
  }, [egressProxyInput, egressProxyRequired, onSettingsChange, onToast, settings?.egressProxySource]);

  const handleClearEgressProxy = useCallback(async () => {
    setEgressProxyBusy("clear");
    try {
      const res = await api.updateSettings({
        egressProxyUrl: "",
        egressProxyRequired: false,
      });
      onSettingsChange((prev) =>
        prev
          ? {
              ...prev,
              egressProxyConfigured: Boolean(res.egressProxyConfigured),
              egressProxyMaskedUrl: res.egressProxyMaskedUrl ?? null,
              egressProxySource: res.egressProxySource ?? "none",
              egressProxyRequired: Boolean(res.egressProxyRequired),
            }
          : prev,
      );
      setEgressProxyInput("");
      setEgressProxyRequired(false);
      setEgressProxyProbe(null);
      onToast("Đã tắt Egress Proxy (VPN Gate).", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể tắt Egress Proxy.", "error");
    } finally {
      setEgressProxyBusy(null);
    }
  }, [onSettingsChange, onToast]);

  const handleTestEgressProxy = useCallback(async () => {
    setEgressProxyBusy("test");
    setEgressProxyProbe(null);
    try {
      const res = await api.testEgressProxy(egressProxyInput.trim() || undefined);
      setEgressProxyProbe(res);
      if (res.ok) {
        onToast(
          `VPN Gate OK${res.egressIp ? ` · IP ra: ${res.egressIp}` : ""} (${res.latencyMs}ms)`,
          "success",
        );
      } else {
        onToast(res.error || "Kiểm tra VPN Gate thất bại.", "error");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Không thể kiểm tra VPN Gate.";
      setEgressProxyProbe({ ok: false, maskedUrl: null, latencyMs: 0, error: msg });
      onToast(msg, "error");
    } finally {
      setEgressProxyBusy(null);
    }
  }, [egressProxyInput, onToast]);

  const handleReloadInfisical = useCallback(async () => {
    setInfisicalReloading(true);
    try {
      const res = await api.reloadInfisicalSecrets();
      onSettingsChange((prev) =>
        prev
          ? {
              ...prev,
              ...(res.infisical ? { infisical: res.infisical } : {}),
              egressProxyConfigured: res.egressProxyConfigured ?? prev.egressProxyConfigured,
              egressProxyMaskedUrl:
                res.egressProxyMaskedUrl !== undefined
                  ? res.egressProxyMaskedUrl
                  : prev.egressProxyMaskedUrl,
              egressProxySource: res.egressProxySource ?? prev.egressProxySource,
              egressProxyRequired: res.egressProxyRequired ?? prev.egressProxyRequired,
            }
          : prev,
      );
      if (res.egressProxyRequired !== undefined) {
        setEgressProxyRequired(res.egressProxyRequired);
      }
      onToast(
        `Đã đồng bộ ${res.infisical?.loadedCount ?? 0} secret từ Infisical Cloud.`,
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Đồng bộ Infisical thất bại.", "error");
    } finally {
      setInfisicalReloading(false);
    }
  }, [onSettingsChange, onToast]);

  const legacyDirty = Boolean(
    settings &&
      (openCodeUrl.trim() !== settings.openCodeServerUrl ||
        acpCommand.trim() !== settings.acpCommand ||
        acpArgs.trim() !== settings.acpArgs),
  );

  const handleSaveLegacy = useCallback(async () => {
    setSavingLegacy(true);
    try {
      const nextOpenCode = openCodeUrl.trim();
      const nextAcpCmd = acpCommand.trim();
      const nextAcpArgs = acpArgs.trim();
      await api.updateSettings({
        openCodeServerUrl: nextOpenCode,
        acpCommand: nextAcpCmd,
        acpArgs: nextAcpArgs,
      });
      onSettingsChange((prev) =>
        prev
          ? {
              ...prev,
              openCodeServerUrl: nextOpenCode,
              acpCommand: nextAcpCmd,
              acpArgs: nextAcpArgs,
            }
          : prev,
      );
      await onSaved();
      onToast("Đã lưu cấu hình legacy endpoints.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể lưu cấu hình legacy.", "error");
    } finally {
      setSavingLegacy(false);
    }
  }, [acpArgs, acpCommand, onSaved, onSettingsChange, onToast, openCodeUrl]);

  // Normalize AGY accounts (multi-account or legacy single-account) into 1 list
  const agyAccountRows = useMemo<
    Array<{
      key: string;
      accountId?: string;
      label: string;
      authenticated: boolean;
      isDefault: boolean;
      tierName?: string;
      quota: AgyNodeQuota | null;
      isLegacySingle: boolean;
    }>
  >(() => {
    if (!agyHubStatus) return [];
    if (agyHubStatus.accounts && agyHubStatus.accounts.length > 0) {
      return sortItemsByAccountOrder(
        agyHubStatus.accounts.map((acc: AgyAccountSummary) => ({
          key: acc.id,
          accountId: acc.id,
          label: acc.email || acc.label || (acc.id === "default" ? "Default" : acc.id),
          authenticated: acc.authenticated,
          isDefault: acc.isDefault,
          tierName: acc.tier?.name,
          quota: acc.quota ?? (acc.isDefault && agyHubQuota?.available ? agyHubQuota : null),
          isLegacySingle: false,
        })),
        accountOrderByProvider["agy-acp"],
        (row) => row.key,
      );
    }
    if (agyHubStatus.authenticated) {
      return [
        {
          key: "__single__",
          accountId: undefined,
          label: agyHubStatus.accountEmail || "Default",
          authenticated: true,
          isDefault: true,
          tierName: agyHubStatus.tier?.name,
          quota: agyHubQuota,
          isLegacySingle: true,
        },
      ];
    }
    return [];
  }, [accountOrderByProvider, agyHubQuota, agyHubStatus]);

  const agyOrchestratorModels = useMemo(() => {
    if (!agyHubStatus) return [];
    return mergeAgyModels(
      agyHubStatus.models,
      ...(agyHubStatus.accounts?.map((a) => a.models) ?? []),
    );
  }, [agyHubStatus]);

  // Normalize Codex accounts (multi-account or legacy single-account) into 1 list
  const codexAccountRows = useMemo<
    Array<{
      key: string;
      accountId?: string;
      label: string;
      authenticated: boolean;
      isDefault: boolean;
      planType?: string | null;
      quota: CodexOpenAiStatus["quota"] | null;
      isLegacySingle: boolean;
    }>
  >(() => {
    if (!codexOpenAiStatus) return [];
    if (codexOpenAiStatus.accounts && codexOpenAiStatus.accounts.length > 0) {
      return sortItemsByAccountOrder(
        codexOpenAiStatus.accounts.map((acc: CodexOpenAiAccountSummary) => ({
          key: acc.id,
          accountId: acc.id,
          label:
            acc.account?.email ||
            acc.label ||
            (acc.account?.type === "apiKey"
              ? `API Key (${acc.id})`
              : acc.id === "default"
                ? "Default"
                : acc.id),
          authenticated: acc.authenticated,
          isDefault: acc.isDefault,
          planType: acc.account?.planType,
          quota:
            acc.quota ??
            (acc.isDefault && codexOpenAiStatus.quota?.available ? codexOpenAiStatus.quota : null),
          isLegacySingle: false,
        })),
        accountOrderByProvider["codex-openai"],
        (row) => row.key,
      );
    }
    if (codexOpenAiStatus.authenticated) {
      return [
        {
          key: "__single__",
          accountId: undefined,
          label:
            codexOpenAiStatus.account?.email ||
            (codexOpenAiStatus.account?.type === "apiKey" ? "OpenAI API Key" : "Default"),
          authenticated: true,
          isDefault: true,
          planType: codexOpenAiStatus.account?.planType,
          quota: codexOpenAiStatus.quota ?? null,
          isLegacySingle: true,
        },
      ];
    }
    return [];
  }, [accountOrderByProvider, codexOpenAiStatus]);

  const pureHubAdapters = useMemo(
    () =>
      adapters.filter(
        (a) =>
          a.id === "codex" ||
          a.id === "codex-openai" ||
          a.id === "agy-acp" ||
          a.id === "claude-code" ||
          a.id === "muse",
      ),
    [adapters],
  );
  const legacyAdapters = useMemo(
    () =>
      adapters.filter(
        (a) =>
          a.id !== "codex" &&
          a.id !== "codex-openai" &&
          a.id !== "agy-acp" &&
          a.id !== "claude-code" &&
          a.id !== "muse",
      ),
    [adapters],
  );
  const activePureHubCount = useMemo(
    () => pureHubAdapters.filter((a) => a.available).length,
    [pureHubAdapters],
  );

  const agyStatusMeta: { tone: StatusTone; label: string; pulse?: boolean } | null = agyHubStatus
    ? !agyHubStatus.installed
      ? { tone: "rose", label: "CLI chưa cài" }
      : agyHubLogin.status === "pending"
        ? { tone: "amber", label: "Chờ dán mã", pulse: true }
        : agyHubStatus.authenticated
          ? {
              tone: "emerald",
              label:
                agyAccountRows.length > 1
                  ? `${agyAccountRows.length} tài khoản`
                  : "Đã kết nối",
            }
          : { tone: "neutral", label: "Chưa đăng nhập" }
    : null;

  const codexStatusMeta: { tone: StatusTone; label: string; pulse?: boolean } | null =
    codexOpenAiStatus
      ? !codexOpenAiStatus.installed
        ? { tone: "rose", label: "CLI chưa cài" }
        : codexOpenAiStatus.login.status === "pending"
          ? { tone: "amber", label: "Chờ xác nhận", pulse: true }
          : codexOpenAiStatus.authenticated
            ? {
                tone: "emerald",
                label:
                  codexAccountRows.length > 1
                    ? `${codexAccountRows.length} tài khoản`
                    : "Đã kết nối",
              }
            : { tone: "neutral", label: "Chưa đăng nhập" }
      : null;

  const codexRefreshing = codexOpenAiStatusLoading || codexOpenAiQuotaLoading;

  const claudeProfiles = claudeCodeStatus?.profiles ?? [];
  const configuredClaudeCount = claudeProfiles.filter((p) => p.configured).length;
  const openAiCompatProfiles = openAiCompatStatus?.profiles ?? [];
  const configuredOpenAiCompatCount = openAiCompatProfiles.filter((p) => p.configured).length;
  const rawProviderTiles: Array<{
    id: RuntimeProviderTab;
    label: string;
    logo: string;
    logoClassName?: string;
    ready: boolean;
    subtext: string;
  }> = [
    {
      id: "agy-acp",
      label: "Antigravity",
      logo: antigravityLogo,
      ready: Boolean(agyHubStatus?.authenticated || agyAccountRows.length > 0),
      subtext:
        agyAccountRows.length > 0
          ? `${agyAccountRows.length} tài khoản`
          : agyHubStatus?.installed === false
            ? "CLI chưa cài"
            : "Chưa đăng nhập",
    },
    {
      id: "codex-openai",
      label: "Codex",
      logo: chatGptLogo,
      ready: Boolean(codexOpenAiStatus?.authenticated || codexAccountRows.length > 0),
      subtext:
        codexAccountRows.length > 0
          ? `${codexAccountRows.length} tài khoản`
          : codexOpenAiStatus?.installed === false
            ? "CLI chưa cài"
            : "Chưa đăng nhập",
    },
    {
      id: "claude-code",
      label: "Anthropic Compat",
      logo: claudeLogo,
      ready: configuredClaudeCount > 0,
      subtext:
        claudeProfiles.length > 0
          ? `${configuredClaudeCount}/${claudeProfiles.length} profile`
          : claudeCodeStatus?.installed === false
            ? "CLI chưa cài"
            : "Chưa cấu hình",
    },
    {
      id: "codex",
      label: "OpenAI Compat",
      logo: chatGptLogo,
      logoClassName: "text-emerald-300",
      ready: configuredOpenAiCompatCount > 0,
      subtext:
        openAiCompatProfiles.length > 0
          ? `${configuredOpenAiCompatCount}/${openAiCompatProfiles.length} profile`
          : openAiCompatStatus?.installed === false
            ? "CLI chưa cài"
            : "Chưa cấu hình",
    },
    {
      id: "muse",
      label: "Muse",
      logo: museLogo,
      ready: Boolean(
        museStatus?.accounts?.some((a) => a.authConfigured) ?? museStatus?.authConfigured,
      ),
      subtext: museStatus
        ? (() => {
            const count = museStatus.accounts?.length ?? (museStatus.authConfigured ? 1 : 0);
            if (count === 0) return "Chưa cấu hình";
            const anyReady =
              museStatus.accounts?.some((a) => a.authConfigured) ?? museStatus.authConfigured;
            if (!anyReady) return `${count} tài khoản · Chưa có Cookie`;
            const anyOnline =
              museStatus.accounts?.some((a) => a.workerConnected) ?? museStatus.workerConnected;
            return anyOnline ? `${count} tài khoản · WS Online` : `${count} tài khoản`;
          })()
        : "Noise-XX · MCP",
    },
  ];
  const providerTiles = sortItemsByProviderOrder(rawProviderTiles, providerOrder, (t) => t.id);

  return (
    <div className="space-y-5">
      {/* SECTION 1: PROVIDERS & ACCOUNTS */}
      {view === "providers" && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[11px] font-medium text-zinc-400">
                Thứ tự provider
              </span>
              <span className="text-[11px] text-zinc-500 hidden sm:inline">
                Mũi tên: đổi thứ tự trong thanh chọn model
              </span>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {savingProviderOrder && (
                <span className="inline-flex items-center gap-1 text-[10.5px] font-mono text-zinc-500">
                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                  Đang lưu…
                </span>
              )}
              <Button
                variant="ghost"
                size="sm"
                disabled={isDefaultOrder}
                onClick={handleResetProviderOrder}
                title="Đặt lại thứ tự mặc định (Muse đầu tiên)"
                className="h-7 px-2.5 text-[11px] gap-1.5"
              >
                <RotateCcw aria-hidden="true" className="w-3 h-3" />
                <span>Mặc định</span>
              </Button>
            </div>
          </div>

          <div
            role="group"
            aria-label="Providers"
            className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2"
          >
            {providerTiles.map((tile, idx) => {
              const active = selectedProvider === tile.id;
              return (
                <div
                  key={tile.id}
                  className={cn(
                    "rounded-xl border transition-[background-color,border-color,box-shadow,color] flex flex-col min-w-0 overflow-hidden",
                    active
                      ? "bg-agy-surface border-amber-400/40 ring-1 ring-amber-400/20 text-zinc-100"
                      : "bg-agy-surface/40 border-white/[0.07] hover:bg-agy-surface/70 text-zinc-400 hover:text-zinc-200",
                  )}
                >
                  <button
                    type="button"
                    aria-pressed={active}
                    onClick={() => selectProvider(tile.id)}
                    className="px-3 pt-2.5 pb-2 text-left flex items-center gap-2.5 min-w-0 w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40"
                  >
                    <ProviderLogo src={tile.logo} className={cn("w-4 h-4 shrink-0", tile.logoClassName)} />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold truncate">{tile.label}</span>
                        <span
                          className={cn(
                            "w-1.5 h-1.5 rounded-full shrink-0",
                            tile.ready ? "bg-emerald-400" : "bg-zinc-500",
                          )}
                        />
                      </div>
                      <div className="tabular-nums text-[10.5px] font-mono text-zinc-500 truncate mt-0.5">
                        {idx === 0 ? <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[10px] font-medium text-white">Mặc định</span> : tile.subtext}
                      </div>
                    </div>
                  </button>
                  <div className="px-2.5 py-1 border-t border-white/[0.05] bg-black/15 flex items-center justify-between gap-1">
                    <span className="text-[10px] font-mono tabular-nums text-zinc-500 select-none">
                      #{idx + 1}
                    </span>
                    <div className="flex items-center gap-0.5">
                      <Button
                        variant="bare"
                        size="icon-xs"
                        disabled={idx === 0}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMoveProvider(tile.id, -1);
                        }}
                        title={`Đưa ${tile.label} lên trước`}
                        aria-label={`Đưa ${tile.label} lên trước`}
                        className="text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                      >
                        <ChevronLeft aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        variant="bare"
                        size="icon-xs"
                        disabled={idx === providerTiles.length - 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMoveProvider(tile.id, 1);
                        }}
                        title={`Đưa ${tile.label} ra sau`}
                        aria-label={`Đưa ${tile.label} ra sau`}
                        className="text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                      >
                        <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 1A. Antigravity (Hub) */}
          {selectedProvider === "agy-acp" && (
            <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] overflow-hidden">
          <div className="px-3.5 py-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <ProviderLogo src={antigravityLogo} className="w-4 h-4 shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-zinc-100">Antigravity</span>
                  {agyStatusMeta && (
                    <StatusPill
                      tone={agyStatusMeta.tone}
                      label={agyStatusMeta.label}
                      pulse={agyStatusMeta.pulse}
                    />
                  )}
                </div>
                {agyHubStatus && (agyHubStatus.version || agyHubStatus.models.length > 0) && (
                  <div
                    className="text-[10.5px] font-mono text-zinc-500 truncate mt-0.5"
                    title={agyHubStatus.agyHome ? `AGY_HOME: ${agyHubStatus.agyHome}` : undefined}
                  >
                    {[
                      agyHubStatus.version ? `v${agyHubStatus.version.replace(/^v/, "")}` : null,
                      agyHubStatus.models.length > 0
                        ? `${agyHubStatus.models.length} models`
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={agyHubBusy !== null}
                onClick={() => void refreshAgyHubStatus(true)}
                title="Làm mới trạng thái & quota Antigravity"
                aria-label="Làm mới Antigravity"
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn("w-3.5 h-3.5", agyHubBusy === "refresh" && "animate-spin")}
                />
              </Button>
              <Button
                variant={agyAccountRows.length > 0 ? "secondary" : "primary"}
                size="sm"
                disabled={!agyHubStatus?.installed || agyHubBusy !== null}
                onClick={() =>
                  void handleStartAgyHubLogin(
                    agyAccountRows.length > 0 ? { addNew: true } : undefined,
                  )
                }
                className="gap-1.5"
              >
                {agyHubBusy === "login-start" ? (
                  <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus aria-hidden="true" className="w-3.5 h-3.5" />
                )}
                <span>{agyAccountRows.length > 0 ? "Thêm tài khoản" : "Đăng nhập Google"}</span>
              </Button>
            </div>
          </div>

          {/* Alerts & OAuth pending */}
          {agyHubStatus && !agyHubStatus.installed && (
            <div className="px-3.5 pb-3">
              <div className="px-3 py-2 rounded-lg bg-agy-code border border-amber-400/20 text-[11px] text-amber-200/90">
                {agyHubStatus.authHint || "Chưa tìm thấy binary `agy` trên Hub server."}
              </div>
            </div>
          )}

          {agyHubStatus?.error && agyHubStatus.installed && !agyHubStatus.authenticated && (
            <div className="px-3.5 pb-3">
              <div className="px-3 py-2 rounded-lg bg-agy-code border border-white/[0.08] text-[11px] text-zinc-400 break-words">
                {agyHubStatus.authHint || agyHubStatus.error}
              </div>
            </div>
          )}

          {agyHubLogin.status === "pending" && (
            <div className="px-3.5 pb-3">
              <div className="p-3 rounded-xl bg-agy-code border border-amber-400/25 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-medium text-amber-200">
                    <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-amber-300 shrink-0" />
                    <span>Đăng nhập Google trên trình duyệt rồi dán mã xác nhận vào đây</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {agyHubLogin.authUrl && (
                      <a
                        href={agyHubLogin.authUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-medium bg-coastal-900 border border-coastal-400/30 text-coastal-200 hover:text-coastal-100"
                      >
                        <span>Mở Google</span>
                        <ExternalLink aria-hidden="true" className="w-3 h-3" />
                      </a>
                    )}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={agyHubBusy === "cancel"}
                      onClick={() => void handleCancelAgyHubLogin()}
                    >
                      Huỷ
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    aria-label="Authorization code hoặc callback URL"
                    spellCheck={false}
                    type="text"
                    value={agyHubCodeInput}
                    onChange={(e) => setAgyHubCodeInput(e.target.value)}
                    placeholder="Dán authorization code hoặc callback URL…"
                    autoComplete="off"
                    className="flex-1 bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={agyHubBusy === "login-complete" || !agyHubCodeInput.trim()}
                    onClick={() => void handleCompleteAgyHubLogin()}
                    className="gap-1.5"
                  >
                    {agyHubBusy === "login-complete" && (
                      <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                    )}
                    <span>Xác nhận</span>
                  </Button>
                </div>
              </div>
            </div>
          )}

          {agyHubLogin.status === "failed" && agyHubLogin.error && (
            <div className="px-3.5 pb-3">
              <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-300 break-words">
                {agyHubLogin.error}
              </div>
            </div>
          )}

          {/* Account rows with grouped quota cards */}
          {agyAccountRows.length > 0 && (
            <div className="border-t border-white/[0.06] p-3 space-y-2.5">
              {agyAccountRows.length > 1 && (
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <span className="text-[11px] font-medium text-zinc-400 tabular-nums">
                    Thứ tự tài khoản ({agyAccountRows.length})
                  </span>
                  {accountOrderByProvider["agy-acp"].length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => resetAccountOrder("agy-acp")}
                      className="h-6 px-2 gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-200"
                    >
                      <RotateCcw aria-hidden="true" className="w-3 h-3" />
                      Đặt lại thứ tự
                    </Button>
                  )}
                </div>
              )}
              {agyAccountRows.map((row, idx) => (
                <div
                  key={row.key}
                  className="rounded-xl bg-agy-code/50 border border-white/[0.07] p-3 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 flex-1 basis-64">
                      <span
                        className={cn(
                          "w-1.5 h-1.5 rounded-full shrink-0",
                          row.authenticated ? "bg-emerald-400" : "bg-zinc-600",
                        )}
                      />
                      <span className="text-xs font-medium text-zinc-100 truncate" title={row.label}>
                        {row.label}
                      </span>
                      {idx === 0 && (
                        <span className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[10px] font-medium shrink-0">
                          Mặc định
                        </span>
                      )}
                      {row.tierName && (
                        <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium shrink-0">
                          {row.tierName}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {agyAccountRows.length > 1 && row.accountId && !row.isLegacySingle && (
                        <div className="flex items-center gap-0.5 mr-0.5">
                          <Button
                            variant="ghost"
                            size="icon-2xs"
                            disabled={idx === 0}
                            onClick={() =>
                              moveAccount(
                                "agy-acp",
                                agyAccountRows
                                  .filter((r) => r.accountId && !r.isLegacySingle)
                                  .map((r) => r.accountId!),
                                row.accountId!,
                                -1,
                              )
                            }
                            title="Đưa lên trên"
                            aria-label={`Đưa ${row.label} lên trên`}
                          >
                            <ChevronUp aria-hidden="true" className="w-3 h-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-2xs"
                            disabled={idx === agyAccountRows.length - 1}
                            onClick={() =>
                              moveAccount(
                                "agy-acp",
                                agyAccountRows
                                  .filter((r) => r.accountId && !r.isLegacySingle)
                                  .map((r) => r.accountId!),
                                row.accountId!,
                                1,
                              )
                            }
                            title="Đưa xuống dưới"
                            aria-label={`Đưa ${row.label} xuống dưới`}
                          >
                            <ChevronDown aria-hidden="true" className="w-3 h-3" />
                          </Button>
                        </div>
                      )}
                      {idx !== 0 && row.accountId && (
                        <Button
                          variant="subtle"
                          size="sm"
                          disabled={agyHubBusy !== null}
                          onClick={() => void handleSetDefaultAgyHubAccount(row.accountId!)}
                          className="h-7 px-2.5 text-[11px]"
                        >
                          Đưa lên đầu
                        </Button>
                      )}
                      <Button
                        variant="danger"
                        size="icon-2xs"
                        disabled={agyHubBusy !== null}
                        onClick={() => void handleLogoutAgyHub(row.accountId)}
                        title="Đăng xuất tài khoản này"
                        aria-label={`Đăng xuất ${row.label}`}
                      >
                        <LogOut aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>

                  {row.quota?.available && row.quota.groups.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {row.quota.groups.map((g) => (
                        <div
                          key={`${row.key}:${g.name}`}
                          className="rounded-lg bg-white/[0.025] border border-white/[0.06] px-3 py-2.5 space-y-2.5 min-w-0"
                        >
                          <div
                            className="text-[11px] font-medium text-zinc-400 truncate"
                            title={g.name}
                          >
                            {g.name}
                          </div>
                          <div className="space-y-2.5">
                            {g.buckets.map((b) => {
                              const rem =
                                typeof b.remainingFraction === "number" &&
                                Number.isFinite(b.remainingFraction)
                                  ? b.remainingFraction * 100
                                  : null;
                              return (
                                <QuotaMeter
                                  key={`${row.key}:${g.name}:${b.id}`}
                                  label={shortAgyBucketLabel(b)}
                                  remainingPercent={rem}
                                  resetText={formatResetFromIso(b.resetTime)}
                                  disabled={Boolean(b.disabled)}
                                />
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-lg bg-white/[0.02] border border-dashed border-white/[0.08] px-3 py-2 text-[11px] text-zinc-500">
                      {row.quota?.error || "Chưa có dữ liệu quota — bấm Làm mới."}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {agyHubStatus?.installed &&
            (agyHubStatus.authenticated || agyAccountRows.length > 0) && (
              <AgyOrchestratorConfigPanel
                variant="settings"
                config={agyHubStatus.orchestrator}
                models={agyOrchestratorModels}
                busy={agyHubBusy === "refresh"}
                onUpdate={handleUpdateAgyOrchestrator}
              />
            )}
            </div>
          )}

          {/* 1B. Codex (ChatGPT) */}
          {selectedProvider === "codex-openai" && (
            <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] overflow-hidden">
          <div className="px-3.5 py-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <ProviderLogo src={chatGptLogo} className="w-4 h-4 shrink-0" />
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-xs font-semibold text-zinc-100">Codex</span>
                  {codexStatusMeta && (
                    <StatusPill
                      tone={codexStatusMeta.tone}
                      label={codexStatusMeta.label}
                      pulse={codexStatusMeta.pulse}
                    />
                  )}
                </div>
                {codexOpenAiStatus &&
                  (codexOpenAiStatus.version || codexOpenAiStatus.models.length > 0) && (
                    <div
                      className="text-[10.5px] font-mono text-zinc-500 truncate mt-0.5"
                      title={`CODEX_HOME: ${codexOpenAiStatus.codexHome}`}
                    >
                      {[
                        codexOpenAiStatus.version
                          ? `v${codexOpenAiStatus.version.replace(/^v/, "")}`
                          : null,
                        codexOpenAiStatus.models.length > 0
                          ? `${codexOpenAiStatus.models.length} models`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  )}
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={codexRefreshing}
                onClick={handleRefreshCodexAll}
                title="Làm mới trạng thái & quota ChatGPT"
                aria-label="Làm mới Codex"
              >
                <RefreshCw aria-hidden="true" className={cn("w-3.5 h-3.5", codexRefreshing && "animate-spin")} />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!codexOpenAiStatus?.installed || codexBusy !== null}
                onClick={() => setCodexKeyOpen((v) => !v)}
                className={cn("gap-1.5", codexKeyOpen && "bg-white/[0.07] text-zinc-100")}
              >
                <KeyRound aria-hidden="true" className="w-3.5 h-3.5" />
                <span>API Key</span>
              </Button>
              <Button
                variant={codexAccountRows.length > 0 ? "secondary" : "primary"}
                size="sm"
                disabled={!codexOpenAiStatus?.installed || codexBusy !== null}
                onClick={() =>
                  void handleStartCodexDeviceLogin(
                    codexAccountRows.length > 0 ? { addNew: true } : undefined,
                  )
                }
                className="gap-1.5"
              >
                {codexBusy === "login-device" ? (
                  <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Plus aria-hidden="true" className="w-3.5 h-3.5" />
                )}
                <span>{codexAccountRows.length > 0 ? "Thêm ChatGPT" : "Đăng nhập ChatGPT"}</span>
              </Button>
            </div>
          </div>

          {/* Alerts, Device Code login, API key drawer */}
          {codexOpenAiStatus && !codexOpenAiStatus.installed && (
            <div className="px-3.5 pb-3">
              <div className="px-3 py-2 rounded-lg bg-agy-code border border-amber-400/20 text-[11px] text-amber-200/90 flex flex-wrap items-center gap-1.5">
                <span>Chưa tìm thấy binary `codex` trên Hub. Cài bằng:</span>
                <code className="font-mono text-[10.5px] text-amber-100 select-all">
                  npm install -g @openai/codex
                </code>
              </div>
            </div>
          )}

          {codexOpenAiStatus?.error && (
            <div className="px-3.5 pb-3">
              <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-300 break-words">
                {codexOpenAiStatus.error}
              </div>
            </div>
          )}

          {codexOpenAiStatus?.login.status === "pending" && (
            <div className="px-3.5 pb-3">
              <div className="p-3 rounded-xl bg-agy-code border border-amber-400/25 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-medium text-amber-200">
                    <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-amber-300 shrink-0" />
                    <span>Đang chờ xác nhận Device Code trên trình duyệt</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={codexBusy === "cancel"}
                    onClick={() => void handleCancelCodexLogin()}
                  >
                    Huỷ
                  </Button>
                </div>

                {codexOpenAiStatus.login.userCode && (
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="px-3 py-1 rounded-lg bg-agy-surface border border-white/[0.1] font-mono text-base font-semibold tracking-[0.18em] text-amber-200 select-all">
                      {codexOpenAiStatus.login.userCode}
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        const code = codexOpenAiStatus.login.userCode ?? "";
                        void navigator.clipboard.writeText(code).then(
                          () => {
                            setCodexCodeCopied(true);
                            window.setTimeout(() => setCodexCodeCopied(false), 1800);
                          },
                          () => onToast("Không copy được mã — hãy bôi đen copy tay.", "error"),
                        );
                      }}
                      className="gap-1.5"
                    >
                      {codexCodeCopied ? (
                        <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400" />
                      ) : (
                        <Copy aria-hidden="true" className="w-3.5 h-3.5" />
                      )}
                      <span>{codexCodeCopied ? "Đã copy" : "Copy mã"}</span>
                    </Button>
                    {codexOpenAiStatus.login.verificationUrl && (
                      <a
                        href={codexOpenAiStatus.login.verificationUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-[11px] font-medium bg-coastal-900 border border-coastal-400/30 text-coastal-200 hover:text-coastal-100"
                      >
                        <span>Mở OpenAI</span>
                        <ExternalLink aria-hidden="true" className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                )}

                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  Nếu bị chặn Device code, bật{" "}
                  <strong className="text-zinc-200 font-medium">
                    ChatGPT Settings → Security → Device code login
                  </strong>
                  . Tự kiểm tra mỗi 2.5s.
                </p>
              </div>
            </div>
          )}

          {codexOpenAiStatus?.login.status === "failed" && codexOpenAiStatus.login.error && (
            <div className="px-3.5 pb-3">
              <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-300">
                {codexOpenAiStatus.login.error}
              </div>
            </div>
          )}

          {codexKeyOpen && (
            <div className="px-3.5 pb-3">
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 p-2.5 rounded-xl bg-agy-code border border-white/[0.07]">
                <input
                  aria-label="OpenAI API Key"
                  spellCheck={false}
                  type="password"
                  value={codexKeyInput}
                  onChange={(e) => setCodexKeyInput(e.target.value)}
                  placeholder="Nhập OpenAI API Key (sk-...)"
                  autoComplete="off"
                  className="flex-1 bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                />
                <Button
                  variant="coastal"
                  size="sm"
                  disabled={codexBusy === "login-key" || !codexKeyInput.trim()}
                  onClick={() => void handleStartCodexApiKeyLogin()}
                  className="gap-1.5"
                >
                  {codexBusy === "login-key" && <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />}
                  <span>Lưu API Key</span>
                </Button>
              </div>
            </div>
          )}

          {/* Account rows with grouped quota cards */}
          {codexAccountRows.length > 0 && (
            <div className="border-t border-white/[0.06] p-3 space-y-2.5">
              {codexAccountRows.length > 1 && (
                <div className="flex items-center justify-between gap-2 px-0.5">
                  <span className="text-[11px] font-medium text-zinc-400 tabular-nums">
                    Thứ tự tài khoản ({codexAccountRows.length})
                  </span>
                  {accountOrderByProvider["codex-openai"].length > 0 && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => resetAccountOrder("codex-openai")}
                      className="h-6 px-2 gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-200"
                    >
                      <RotateCcw aria-hidden="true" className="w-3 h-3" />
                      Đặt lại thứ tự
                    </Button>
                  )}
                </div>
              )}
              {codexAccountRows.map((row, idx) => (
                <div
                  key={row.key}
                  className="rounded-xl bg-agy-code/50 border border-white/[0.07] p-3 space-y-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 flex-1 basis-64">
                      <span
                        className={cn(
                          "w-1.5 h-1.5 rounded-full shrink-0",
                          row.authenticated ? "bg-emerald-400" : "bg-zinc-600",
                        )}
                      />
                      <span className="text-xs font-medium text-zinc-100 truncate" title={row.label}>
                        {row.label}
                      </span>
                      {idx === 0 && (
                        <span className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[10px] font-medium shrink-0">
                          Mặc định
                        </span>
                      )}
                      {row.planType && (
                        <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium shrink-0">
                          {row.planType}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      {codexAccountRows.length > 1 && row.accountId && !row.isLegacySingle && (
                        <div className="flex items-center gap-0.5 mr-0.5">
                          <Button
                            variant="ghost"
                            size="icon-2xs"
                            disabled={idx === 0}
                            onClick={() =>
                              moveAccount(
                                "codex-openai",
                                codexAccountRows
                                  .filter((r) => r.accountId && !r.isLegacySingle)
                                  .map((r) => r.accountId!),
                                row.accountId!,
                                -1,
                              )
                            }
                            title="Đưa lên trên"
                            aria-label={`Đưa ${row.label} lên trên`}
                          >
                            <ChevronUp aria-hidden="true" className="w-3 h-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-2xs"
                            disabled={idx === codexAccountRows.length - 1}
                            onClick={() =>
                              moveAccount(
                                "codex-openai",
                                codexAccountRows
                                  .filter((r) => r.accountId && !r.isLegacySingle)
                                  .map((r) => r.accountId!),
                                row.accountId!,
                                1,
                              )
                            }
                            title="Đưa xuống dưới"
                            aria-label={`Đưa ${row.label} xuống dưới`}
                          >
                            <ChevronDown aria-hidden="true" className="w-3 h-3" />
                          </Button>
                        </div>
                      )}
                      {idx !== 0 && row.accountId && (
                        <Button
                          variant="subtle"
                          size="sm"
                          disabled={codexBusy !== null}
                          onClick={() => void handleSetDefaultCodexAccount(row.accountId!)}
                          className="h-7 px-2.5 text-[11px]"
                        >
                          Đưa lên đầu
                        </Button>
                      )}
                      <Button
                        variant="danger"
                        size="icon-2xs"
                        disabled={codexBusy !== null}
                        onClick={() => void handleLogoutCodexOpenAi(row.accountId)}
                        title="Đăng xuất tài khoản này"
                        aria-label={`Đăng xuất ${row.label}`}
                      >
                        <LogOut aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                    </div>
                  </div>

                  {row.quota?.available && row.quota.buckets.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {row.quota.buckets.map((bucket) =>
                        bucket.windows.map((w) => (
                          <div
                            key={`${row.key}:${bucket.limitId}:${w.id}`}
                            className="rounded-lg bg-white/[0.025] border border-white/[0.06] px-3 py-2.5 min-w-0"
                          >
                            <QuotaMeter
                              label={
                                row.quota!.buckets.length > 1
                                  ? `${bucket.limitName} · ${w.label}`
                                  : w.label
                              }
                              remainingPercent={w.remainingPercent}
                              resetText={formatResetFromMs(w.resetsAt)}
                            />
                          </div>
                        )),
                      )}
                    </div>
                  ) : (
                    <div className="rounded-lg bg-white/[0.02] border border-dashed border-white/[0.08] px-3 py-2 text-[11px] text-zinc-500">
                      {row.quota?.error || "Chưa có dữ liệu quota — bấm Làm mới."}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
            </div>
          )}

          {/* 1C. Claude Code (Anthropic / Gateway Profiles) */}
          {selectedProvider === "claude-code" && (
            <ClaudeCodeSettingsCard
              status={claudeCodeStatus}
              loading={claudeCodeLoading}
              quotaLoading={claudeCodeQuotaLoading}
              onRefresh={onRefreshClaudeCode}
              onRefreshQuota={onRefreshClaudeCodeQuota}
              onStatusChange={onClaudeCodeStatusChange}
              onSaved={onSaved}
              onToast={onToast}
            />
          )}

          {/* 1D. OpenAI Compat (Codex CLI · Đa profile) */}
          {selectedProvider === "codex" && (
            <OpenAiCompatSettingsCard
              status={openAiCompatStatus ?? null}
              loading={openAiCompatLoading}
              quotaLoading={openAiCompatQuotaLoading}
              nightDiscountActive={nightDiscountActive}
              onRefreshStatus={onRefreshOpenAiCompat}
              onRefreshQuota={onRefreshOpenAiCompatQuota}
              onStatusChange={onOpenAiCompatStatusChange}
              onSaved={onSaved}
              onToast={onToast}
            />
          )}

          {/* 1E. Muse (Noise-XX WS + Remote MCP) */}
          {selectedProvider === "muse" && (
            <MuseSettingsCard
              embedded
              onNotify={onToast}
              onStatusChange={setMuseStatus}
            />
          )}
        </div>
      )}

      {view === "runtime" && (
        <>
          {/* SECTION 1: VISIBLE MODELS IN CHAT & SUBAGENTS (ALL 4 PROVIDERS) */}
          <ProviderModelsPickerSection
        settings={settings}
        onSettingsChange={onSettingsChange}
        models={models}
        nightDiscountActive={nightDiscountActive}
        onRefreshModels={onRefreshModels}
        claudeCodeStatus={claudeCodeStatus}
        claudeCodeLoading={claudeCodeLoading}
        onRefreshClaudeCode={onRefreshClaudeCode}
        onClaudeCodeStatusChange={onClaudeCodeStatusChange}
        openAiCompatStatus={openAiCompatStatus}
        openAiCompatLoading={openAiCompatLoading}
        onRefreshOpenAiCompat={onRefreshOpenAiCompat}
        onOpenAiCompatStatusChange={onOpenAiCompatStatusChange}
        agyStatus={agyHubStatus ?? agyStatus}
        agyStatusLoading={agyStatusLoading || agyHubBusy === "refresh"}
        onRefreshAgyStatus={(force) => {
          void refreshAgyHubStatus(force ?? true);
        }}
        codexOpenAiStatus={codexOpenAiStatus}
        codexOpenAiStatusLoading={codexOpenAiStatusLoading}
        onRefreshCodexOpenAiStatus={onRefreshCodexOpenAiStatus}
        onSaved={onSaved}
        onToast={onToast}
      />

      {/* SECTION 3: NETWORK & SECRETS */}
      <div className="space-y-2.5">
        <SectionLabel>Mạng & Secrets</SectionLabel>

        {/* 2A. Egress Proxy / VPN Gate */}
        <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <Globe aria-hidden="true" className="w-4 h-4 text-coastal-300 shrink-0" />
              <span className="text-xs font-semibold text-zinc-100">VPN Gate (Egress Proxy)</span>
              {settings?.egressProxySource === "env" && (
                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                  ENV
                </span>
              )}
              {settings?.egressProxyMaskedUrl && (
                <span className="font-mono text-[10.5px] text-zinc-300 bg-agy-code px-2 py-0.5 rounded border border-white/[0.07] truncate max-w-60">
                  {settings.egressProxyMaskedUrl}
                </span>
              )}
            </div>

            {settings && (
              <StatusPill
                tone={
                  settings.egressProxyConfigured
                    ? "emerald"
                    : egressProxyRequired
                      ? "amber"
                      : "neutral"
                }
                label={
                  settings.egressProxyConfigured
                    ? "Qua Gate"
                    : egressProxyRequired
                      ? "Thiếu Gate"
                      : "Trực tiếp"
                }
              />
            )}
          </div>

          <p className="text-[11px] text-zinc-400 leading-relaxed">
            Định tuyến outbound của <span className="font-mono text-zinc-300">codex-openai</span> /{" "}
            <span className="font-mono text-zinc-300">agy-acp</span> qua proxy residential (MCP{" "}
            <span className="font-mono text-zinc-300">127.0.0.1</span> luôn đi local).
          </p>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <input
              aria-label="Egress Proxy URL"
              spellCheck={false}
              type="text"
              value={egressProxyInput}
              onChange={(e) => setEgressProxyInput(e.target.value)}
              disabled={settings?.egressProxySource === "env"}
              placeholder={
                settings?.egressProxySource === "env"
                  ? "Cố định bởi STUDIO_EGRESS_PROXY_URL"
                  : settings?.egressProxyConfigured
                    ? "Nhập URL mới để thay thế (vd: socks5h://127.0.0.1:10808)"
                    : "socks5h://127.0.0.1:10808 hoặc http://user:pass@host:8080"
              }
              autoComplete="off"
              className="flex-1 bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 disabled:opacity-60"
            />
            <Button
              variant="coastal"
              size="sm"
              disabled={
                egressProxyBusy !== null ||
                (!egressProxyInput.trim() && !settings?.egressProxyConfigured)
              }
              onClick={() => void handleTestEgressProxy()}
              className="gap-1.5 shrink-0"
            >
              {egressProxyBusy === "test" ? (
                <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw aria-hidden="true" className="w-3.5 h-3.5" />
              )}
              <span>Kiểm tra IP</span>
            </Button>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <label className="inline-flex items-center gap-2 text-[11px] text-zinc-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={egressProxyRequired}
                onChange={(e) => setEgressProxyRequired(e.target.checked)}
                className="w-3.5 h-3.5 rounded border-white/20 bg-agy-code accent-agy-accent cursor-pointer"
              />
              <span>Fail-closed (chặn chạy nếu Gate sập, không lộ IP VPS)</span>
            </label>

            <div className="flex items-center gap-1.5 ml-auto">
              {settings?.egressProxyConfigured && settings.egressProxySource !== "env" && (
                <Button
                  ref={clearProxyTrigger}
                  aria-label="Tắt Egress Proxy"
                  variant="danger"
                  size="sm"
                  disabled={egressProxyBusy !== null}
                  onClick={() => setConfirmClearProxy(true)}
                >
                  {egressProxyBusy === "clear" ? (
                    <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <span>Tắt</span>
                  )}
                </Button>
              )}
              <Button
                variant="primary"
                size="sm"
                disabled={
                  egressProxyBusy !== null ||
                  (!egressProxyInput.trim() &&
                    egressProxyRequired === Boolean(settings?.egressProxyRequired))
                }
                onClick={() => void handleSaveEgressProxy()}
                className="gap-1.5"
              >
                {egressProxyBusy === "save" && <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />}
                <span>Lưu Gate</span>
              </Button>
            </div>
          </div>

          {confirmClearProxy && settings?.egressProxyConfigured && settings.egressProxySource !== "env" && (
            <InlineConfirm
              message="Tắt Egress Proxy và xoá cấu hình đã lưu?"
              confirmLabel="Tắt"
              danger
              busy={egressProxyBusy !== null}
              onCancel={() => {
                setConfirmClearProxy(false);
                clearProxyTrigger.current?.focus();
              }}
              onConfirm={() => {
                setConfirmClearProxy(false);
                void handleClearEgressProxy();
              }}
            />
          )}

          {egressProxyProbe && (
            <div
              className={cn(
                "px-3 py-2 rounded-lg border text-[11px] font-mono tabular-nums break-words",
                egressProxyProbe.ok
                  ? "bg-emerald-500/10 border-emerald-400/25 text-emerald-300"
                  : "bg-rose-500/10 border-rose-400/25 text-rose-300",
              )}
            >
              {egressProxyProbe.ok ? (
                <span>
                  OK · IP ra: <strong>{egressProxyProbe.egressIp ?? "unknown"}</strong>
                  {egressProxyProbe.country ? ` (${egressProxyProbe.country})` : ""}
                  {egressProxyProbe.colo ? ` · CF ${egressProxyProbe.colo}` : ""} ·{" "}
                  {egressProxyProbe.latencyMs}ms
                </span>
              ) : (
                <span>{egressProxyProbe.error || "Probe failed"}</span>
              )}
            </div>
          )}
        </div>

        {/* 2B. Infisical Cloud */}
        <div className="rounded-xl bg-agy-surface/70 border border-white/[0.08] p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-wrap">
              <KeyRound aria-hidden="true" className="w-4 h-4 text-agy-accent shrink-0" />
              <span className="text-xs font-semibold text-zinc-100">Infisical Cloud</span>
              {settings?.infisical?.configured && settings.infisical.environment && (
                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                  {settings.infisical.environment}
                  {settings.infisical.secretPath && settings.infisical.secretPath !== "/"
                    ? `:${settings.infisical.secretPath}`
                    : ""}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {settings && (
                <StatusPill
                  tone={
                    settings.infisical?.configured
                      ? settings.infisical.error
                        ? "rose"
                        : "emerald"
                      : "neutral"
                  }
                  label={
                    settings.infisical?.configured
                      ? settings.infisical.error
                        ? "Lỗi đồng bộ"
                        : `${settings.infisical.loadedCount} keys`
                      : "Chưa bật"
                  }
                />
              )}
              {settings?.infisical?.configured && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={infisicalReloading}
                  onClick={() => void handleReloadInfisical()}
                  className="gap-1.5"
                >
                  <RefreshCw aria-hidden="true" className={cn("w-3 h-3", infisicalReloading && "animate-spin")} />
                  <span>Đồng bộ</span>
                </Button>
              )}
            </div>
          </div>

          {settings?.infisical?.configured ? (
            <div className="space-y-2">
              {(settings.infisical.siteUrl || settings.infisical.lastSyncedAt) && (
                <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-zinc-400">
                  {settings.infisical.siteUrl && (
                    <span className="font-mono text-zinc-300">{settings.infisical.siteUrl}</span>
                  )}
                  {settings.infisical.lastSyncedAt && (
                    <span>
                      Sync:{" "}
                      <span className="font-mono text-zinc-300">
                        {new Date(settings.infisical.lastSyncedAt).toLocaleTimeString()}
                      </span>
                    </span>
                  )}
                </div>
              )}
              {settings.infisical.loadedKeys.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {settings.infisical.loadedKeys.map((k) => (
                    <span
                      key={k}
                      className="px-1.5 py-0.5 rounded bg-agy-code border border-white/[0.07] font-mono text-[10px] text-zinc-300"
                    >
                      {k}
                    </span>
                  ))}
                </div>
              )}
              {settings.infisical.error && (
                <div className="px-3 py-2 rounded-lg bg-rose-500/10 border border-rose-400/25 text-rose-300 font-mono text-[10.5px] break-words">
                  {settings.infisical.error}
                </div>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Đặt{" "}
              <span className="font-mono text-zinc-300">
                INFISICAL_CLIENT_ID / CLIENT_SECRET / PROJECT_ID
              </span>{" "}
              để nạp tập trung static secrets lúc boot và hỗ trợ đồng bộ nóng.
            </p>
          )}
        </div>
      </div>

      {/* SECTION 3: DIAGNOSTICS & ADVANCED (COLLAPSED BY DEFAULT) */}
      <div className="rounded-xl bg-agy-surface/50 border border-white/[0.07] overflow-hidden">
        <button
          type="button"
          onClick={() => setAdvancedOpen((v) => !v)}
          aria-expanded={advancedOpen}
          className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-white/[0.03] transition-colors"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Cpu aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <span className="text-xs font-medium text-zinc-200">Diagnostics & Nâng cao</span>
            {pureHubAdapters.length > 0 && (
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-[10.5px] font-mono font-medium tabular-nums px-1.5 py-px rounded-full",
                  activePureHubCount === pureHubAdapters.length
                    ? "bg-emerald-400 text-zinc-950"
                    : "bg-amber-400 text-zinc-950",
                )}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                {activePureHubCount}/{pureHubAdapters.length} Hub active
              </span>
            )}
          </div>
          <ChevronRight
            aria-hidden="true"
            className={cn(
              "w-4 h-4 text-zinc-500 transition-transform duration-150 shrink-0",
              advancedOpen && "rotate-90",
            )}
          />
        </button>

        {advancedOpen && (
          <div className="border-t border-white/[0.06] p-3.5 space-y-4">
            {/* Active Pure Hub Adapters */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-zinc-300">Hub Adapters</div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                {pureHubAdapters.map((a) => (
                  <div
                    key={a.id}
                    className="p-2.5 rounded-lg bg-agy-code/70 border border-white/[0.07] space-y-1 min-w-0"
                  >
                    <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-200">
                      {a.available ? (
                        <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <XCircle aria-hidden="true" className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                      )}
                      <span className="truncate">
                        {a.id === "codex-openai" ? "Codex (ChatGPT)" : a.label}
                      </span>
                    </div>
                    <div className="text-[10.5px] font-mono text-zinc-500 truncate">
                      {a.protocol}
                      {a.version ? ` · ${a.version}` : ""}
                    </div>
                    {!a.available && (a.installHint || a.reason) && (
                      <div className="text-[10px] font-mono text-amber-300/90 break-words">
                        {a.installHint || a.reason}
                      </div>
                    )}
                  </div>
                ))}
              </div>
              {legacyAdapters.length > 0 && (
                <div className="text-[10.5px] text-zinc-500">
                  Không hỗ trợ trên Pure Hub: {legacyAdapters.map((a) => a.label).join(", ")}.
                </div>
              )}
            </div>

            {/* Legacy Endpoint Config */}
            <div className="pt-3 border-t border-white/[0.06] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-zinc-300">
                  Legacy Endpoints (OpenCode / ACP)
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!legacyDirty || savingLegacy}
                  onClick={() => void handleSaveLegacy()}
                  className="gap-1.5"
                >
                  {savingLegacy ? (
                    <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Save aria-hidden="true" className="w-3.5 h-3.5" />
                  )}
                  <span>Lưu legacy</span>
                </Button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <div className="space-y-1">
                  <label htmlFor={`${formId}-daemon-url`} className="text-[11px] text-zinc-400">OpenCode Daemon URL</label>
                  <input
                    id={`${formId}-daemon-url`}
                    value={openCodeUrl}
                    onChange={(e) => setOpenCodeUrl(e.target.value)}
                    className="w-full bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${formId}-command`} className="text-[11px] text-zinc-400">ACP Binary Command</label>
                  <input
                    id={`${formId}-command`}
                    value={acpCommand}
                    onChange={(e) => setAcpCommand(e.target.value)}
                    placeholder="qwen / opencode / agy"
                    className="w-full bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${formId}-args`} className="text-[11px] text-zinc-400">ACP Args</label>
                  <input
                    id={`${formId}-args`}
                    value={acpArgs}
                    onChange={(e) => setAcpArgs(e.target.value)}
                    placeholder="--acp / acp"
                    className="w-full bg-agy-code border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
}
