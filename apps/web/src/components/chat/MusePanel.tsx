import museLogo from "@lobehub/icons-static-svg/icons/muse-color.svg";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  Lock,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { useAccountOrder } from "../../hooks/useAccountOrder";
import { sortItemsByAccountOrder } from "../../lib/accountOrder";
import {
  api,
  type MuseAccountSummary,
  type MuseAuditAlert,
  type MuseAuditResponse,
  type MuseQuotaSnapshot,
  type MuseStatus,
} from "../../lib/api";
import { ModalShell } from "../ModalShell";
import type { NotifyFn } from "../ToastViewport";
import { Button } from "../ui/Button";
import {
  formatMuseRemaining,
  museRemainingPct,
  museUnconfiguredQuotaHint,
  reconcileMuseQuotaState,
  resolveVisibleMuseQuota,
} from "./muse-quota";

type BridgeApproval = NonNullable<
  Awaited<ReturnType<typeof api.museApprovals>>["approval"]
>;

export type MuseStatusPayload = MuseStatus;

function formatMuseReset(unixSec?: number | null): string | null {
  if (typeof unixSec !== "number" || !Number.isFinite(unixSec) || unixSec <= 0) return null;
  const diffMs = unixSec * 1000 - Date.now();
  if (diffMs <= 0) return "sắp reset";
  const totalMin = Math.floor(diffMs / 60_000);
  if (totalMin < 1) return "<1m";
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function quotaBarTone(remainingPct: number): string {
  if (remainingPct >= 50) return "bg-emerald-400";
  if (remainingPct >= 15) return "bg-amber-300";
  return "bg-rose-400";
}

export function MuseQuotaBox({
  quota,
  loading,
  error,
  authConfigured = true,
  transport,
  quarantined = false,
  onRefresh,
  compact = false,
  label,
}: {
  quota: MuseQuotaSnapshot | null;
  loading: boolean;
  error?: string | null;
  authConfigured?: boolean;
  transport?: "python-worker" | "chrome-cdp";
  quarantined?: boolean;
  onRefresh: () => void;
  compact?: boolean;
  label?: string;
}) {
  const remainingPct = quota ? museRemainingPct(quota.percentUsed) : null;
  const resetLabel = formatMuseReset(quota?.resetsAt);
  const hasTopup = Boolean(quota && typeof quota.topupTotal === "number" && quota.topupTotal > 0);
  const topupRemPct =
    quota && hasTopup ? museRemainingPct(quota.topupPercentUsed ?? 0) : null;

  return (
    <div
      className={
        compact
          ? "mt-2 pt-2.5 border-t border-white/[0.06] px-2 space-y-2"
          : "space-y-2 rounded-lg border border-white/[0.06] bg-agy-code/70 p-2.5"
      }
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400 truncate">
            {label ? `Hạn mức · ${label}` : "Hạn mức Muse"}
          </span>
          {quota?.tierName && (
            <span
              className={
                quota.isPaid
                  ? "shrink-0 rounded-full bg-emerald-400 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-950"
                  : "shrink-0 rounded-full bg-zinc-700 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-100"
              }
            >
              {quota.tierName}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (!quarantined) onRefresh();
          }}
          disabled={loading || !authConfigured || quarantined}
          title="Làm mới hạn mức Muse"
          aria-label="Làm mới hạn mức Muse"
          className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-40"
        >
          <RefreshCw aria-hidden="true" className={loading ? "w-3 h-3 animate-spin" : "w-3 h-3"} />
        </button>
      </div>

      {!authConfigured ? (
        <div className="text-[11px] text-zinc-500">{museUnconfiguredQuotaHint(transport)}</div>
      ) : quarantined ? (
        <div className="text-[11px] text-rose-300/90">
          Tài khoản đang bị khóa cách ly — tạm ẩn hạn mức.
        </div>
      ) : quota ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-[10.5px]">
              <span className="text-zinc-400 truncate">
                {quota.usageLabel || "Hạn mức tuần"}
                {resetLabel && <span className="text-zinc-500"> · Reset {resetLabel}</span>}
              </span>
              <span
                className={
                  remainingPct !== null && remainingPct < 15
                    ? "font-mono tabular-nums shrink-0 text-rose-300"
                    : "font-mono tabular-nums shrink-0 text-zinc-200"
                }
              >
                {formatMuseRemaining(remainingPct ?? 0)}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={quota.usageLabel || "Hạn mức tuần"}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={remainingPct ?? 0}
              className={
                compact
                  ? "h-1 w-full rounded-full bg-white/[0.07] overflow-hidden"
                  : "h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden"
              }
            >
              <div
                className={`h-full rounded-full transition-[width,background-color] duration-300 ease-out ${quotaBarTone(remainingPct ?? 0)}`}
                style={{ width: `${remainingPct ?? 0}%` }}
              />
            </div>
          </div>

          {hasTopup && topupRemPct !== null && (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[10.5px]">
                <span className="text-zinc-400 truncate">
                  {quota.topupLabel || "Additional tokens"}
                </span>
                <span className="font-mono tabular-nums shrink-0 text-emerald-300">
                  {formatMuseRemaining(topupRemPct, quota.topupValueLabel)}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={quota.topupLabel || "Additional tokens"}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={topupRemPct}
                className={
                  compact
                    ? "h-1 w-full rounded-full bg-white/[0.07] overflow-hidden"
                    : "h-1.5 w-full rounded-full bg-white/[0.07] overflow-hidden"
                }
              >
                <div
                  className={`h-full rounded-full transition-[width,background-color] duration-300 ease-out ${quotaBarTone(topupRemPct)}`}
                  style={{ width: `${topupRemPct}%` }}
                />
              </div>
            </div>
          )}

          {error && <div className="text-[10px] text-rose-300 truncate">{error}</div>}
        </div>
      ) : loading ? (
        <div className="text-[11px] text-zinc-500">Đang kiểm tra hạn mức…</div>
      ) : error ? (
        <div className="flex items-center justify-between gap-2 text-[10.5px] text-rose-300">
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRefresh();
            }}
            className="shrink-0 text-amber-200 hover:text-amber-100"
          >
            Thử lại
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 text-[10.5px] text-zinc-500">
          <span>Chưa có dữ liệu hạn mức</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRefresh();
            }}
            className="text-amber-200 hover:text-amber-100"
          >
            Tải
          </button>
        </div>
      )}
    </div>
  );
}

function buildConnectorSetupPrompt(endpointUrl: string): string {
  return [
    "Tạo Custom Connector cho remote MCP server rồi kết nối:",
    "- Name: k-studio",
    "- Transport: remote streamable HTTP",
    `- URL: ${endpointUrl}`,
    "- Auth: API Key (Bearer header)",
    "Sau khi tạo link Secure Vault, gửi link để mình nhập Bearer token, rồi chạy list-tools kiểm tra toàn bộ tool.",
  ].join("\n");
}

export function MusePanel({ sessionId }: { sessionId: string }) {
  const [approval, setApproval] = useState<BridgeApproval | undefined>();
  const [mcpBusy, setMcpBusy] = useState(false);
  const [deciding, setDeciding] = useState(false);
  const [error, setError] = useState(false);
  const currentApprovalIdRef = useRef<string | null>(null);

  useEffect(() => {
    let closed = false;
    let polling = false;

    const poll = async () => {
      if (polling || closed) return;
      polling = true;
      try {
        const res = await api.museApprovals(sessionId);
        if (closed) return;
        setMcpBusy(Boolean(res.mcpBusy));

        if (res.approval && res.approval.id !== currentApprovalIdRef.current) {
          currentApprovalIdRef.current = res.approval.id;
          setApproval(res.approval);
        } else if (!res.approval && currentApprovalIdRef.current) {
          currentApprovalIdRef.current = null;
          setApproval(undefined);
        }
      } catch {
        if (!closed) setError(true);
      } finally {
        polling = false;
      }
    };

    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 500);

    return () => {
      closed = true;
      clearInterval(timer);
    };
  }, [sessionId]);

  const decide = async (approved: boolean) => {
    if (!approval || deciding) return;
    const id = approval.id;
    setDeciding(true);
    try {
      await api.museDecideApproval(sessionId, id, approved);
      if (currentApprovalIdRef.current === id) {
        currentApprovalIdRef.current = null;
        setApproval(undefined);
      }
    } catch {
      setError(true);
    } finally {
      setDeciding(false);
    }
  };

  if (error) {
    return (
      <span role="alert" className="text-[11px] text-rose-300">
        Lỗi duyệt thao tác Muse. Thử dừng lượt và tải lại.
      </span>
    );
  }

  return (
    <>
      {mcpBusy && !approval && (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white">
          <span className="h-1.5 w-1.5 rounded-full bg-current opacity-80 animate-pulse" />
          MCP
        </span>
      )}
      {approval && (
        <ModalShell
          open
          ariaLabel={`Phê duyệt Muse: ${approval.summary}`}
          // Escape and backdrop dismissal reject the request.
          onClose={() => { if (!deciding) void decide(false); }}
          mobileSize="fit"
          panelClassName="flex max-h-[90dvh] sm:max-w-xl flex-col overflow-hidden rounded-2xl border border-white/[0.08] bg-agy-surface text-zinc-100 shadow-[0_20px_48px_rgba(0,0,0,0.55)]"
        >
          <div className="shrink-0 space-y-1 border-b border-white/[0.06] p-4">
            <div className="flex items-center gap-2">
              <img width={16} height={16} src={museLogo} alt="" className="w-4 h-4 shrink-0" />
              <span
                className={
                  approval.kind === "delete"
                    ? "shrink-0 rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                    : approval.kind === "subagent"
                      ? "shrink-0 rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                      : "shrink-0 rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                }
              >
                {approval.kind === "edit"
                  ? "SỬA"
                  : approval.kind === "write"
                    ? "GHI"
                    : approval.kind === "mkdir"
                      ? "THƯ MỤC"
                      : approval.kind === "subagent"
                        ? "SUBAGENT"
                        : "XOÁ"}
              </span>
              <b className="truncate text-sm font-semibold text-zinc-100">
                {approval.summary}
              </b>
            </div>
            <p className="break-all font-mono text-[11px] text-zinc-400">{approval.path}</p>
          </div>

          <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-4">
            <div className="space-y-2 rounded-xl border border-white/[0.08] bg-agy-code p-3 font-mono text-xs">
              {approval.before !== undefined && (
                <div className="space-y-1">
                  <div className="font-sans text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
                    Bản gốc
                  </div>
                  <pre className="whitespace-pre-wrap break-all text-rose-200">{approval.before}</pre>
                </div>
              )}
              <div className="space-y-1">
                <div className="font-sans text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
                  {approval.kind === "subagent"
                    ? "Nội dung giao việc"
                    : approval.kind === "edit" || approval.kind === "write"
                      ? "Đề xuất"
                      : "Chi tiết"}
                </div>
                <pre className="whitespace-pre-wrap break-all text-emerald-300">{approval.text}</pre>
              </div>
            </div>
          </div>

          <div className="shrink-0 flex items-center justify-end gap-2 border-t border-white/[0.06] bg-agy-surface px-4 py-3">
            <Button
              variant="secondary"
              size="sm"
                data-autofocus
                disabled={deciding}
              onClick={() => void decide(false)}
            >
              Từ chối
            </Button>
            <Button
              variant={approval.kind === "delete" ? "destructive" : "primary"}
              size="sm"
              disabled={deciding}
              onClick={() => void decide(true)}
            >
              {approval.kind === "delete"
                ? "Xác nhận xoá"
                : approval.kind === "subagent"
                  ? "Duyệt giao việc"
                  : "Duyệt thao tác"}
            </Button>
          </div>
        </ModalShell>
      )}
    </>
  );
}

const MUSE_ALERT_KIND_LABELS: Record<MuseAuditAlert["kind"], string> = {
  foreign_thread: "Thread lạ được tạo bên ngoài K Studio",
  foreign_main_chat: "Tin nhắn lạ trong Main Chat",
  foreign_message: "Tin nhắn lạ trong thread K Studio",
  thread_deleted: "Thread bị xoá bên ngoài",
  thread_archived: "Thread bị lưu trữ (archive)",
  turn_deleted: "Lượt hội thoại (turn) bị xoá",
  coverage_lost: "Gián đoạn giám sát xâm nhập",
  queue_overflow: "Tràn hàng đợi sự kiện giám sát",
};

const MUSE_SEVERITY_STYLE: Record<MuseAuditAlert["severity"], { label: string; cls: string }> = {
  critical: { label: "Critical", cls: "bg-rose-500 text-white" },
  suspect: { label: "Nghi vấn", cls: "bg-amber-400 text-zinc-950" },
  coverage_lost: { label: "Mất phủ sóng", cls: "bg-orange-400 text-zinc-950" },
};

function formatAuditTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return "—";
  try {
    return new Date(ts).toLocaleString("vi-VN", {
      hour12: false,
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return new Date(ts).toISOString();
  }
}

type FormMode = { kind: "closed" } | { kind: "add" } | { kind: "edit"; accountId: string };

export function MuseSettingsCard({
  onNotify,
  onStatusChange,
  embedded = false,
  active = true,
}: {
  onNotify: NotifyFn;
  onStatusChange?: (status: MuseStatusPayload) => void;
  embedded?: boolean;
  active?: boolean;
}) {
  const [status, setStatus] = useState<MuseStatusPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [revealedToken, setRevealedToken] = useState<string | null>(null);

  const [formMode, setFormMode] = useState<FormMode>({ kind: "closed" });
  const [labelInput, setLabelInput] = useState("");
  const [transportInput, setTransportInput] = useState<"python-worker" | "chrome-cdp">("python-worker");
  const [cdpUrlInput, setCdpUrlInput] = useState("http://127.0.0.1:9225");
  const [cleanMessageInput, setCleanMessageInput] = useState(true);
  const [cookieInput, setCookieInput] = useState("");
  const [proxyInput, setProxyInput] = useState("");
  const [proxyDirty, setProxyDirty] = useState(false);
  const [makeDefaultInput, setMakeDefaultInput] = useState(false);

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const formId = useId();
  const [confirmation, setConfirmation] = useState<
    "rotate" | "revoke-all" | { turnId: string } | { rotateAccountId: string; label: string } | null
  >(null);
  const confirmRotate = confirmation === "rotate";
  const confirmTrigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setConfirmation(null);
  }, [busyKey, active]);

  const cancelConfirmation = () => {
    setConfirmation(null);
    confirmTrigger.current?.focus({ preventScroll: true });
  };

  const renderConfirmation = (message: string, action: string, runAction: () => void) => (
    <div className="flex w-full flex-wrap items-center justify-end gap-2 rounded-xl bg-agy-surface p-2 text-xs">
      <p className="min-w-0 flex-auto text-zinc-200">{message}</p>
      <Button
        variant="danger"
        size="sm"
        disabled={busyKey !== null || loading}
        onClick={() => {
          setConfirmation(null);
          runAction();
        }}
      >
        {action}
      </Button>
      <Button autoFocus variant="secondary" size="sm" onClick={cancelConfirmation}>Huỷ</Button>
    </div>
  );
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [testResultsById, setTestResultsById] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});

  const [quotaById, setQuotaById] = useState<Record<string, MuseQuotaSnapshot | null>>({});
  const [quotaLoadingById, setQuotaLoadingById] = useState<Record<string, boolean>>({});
  const [quotaErrorById, setQuotaErrorById] = useState<Record<string, string | null>>({});
  const [auditById, setAuditById] = useState<Record<string, MuseAuditResponse | null>>({});
  const [auditLoadingById, setAuditLoadingById] = useState<Record<string, boolean>>({});
  const [auditOpenById, setAuditOpenById] = useState<Record<string, boolean>>({});
  const [unlockOptsById, setUnlockOptsById] = useState<
    Record<string, { rotateMcpToken: boolean; rebaseline: boolean }>
  >({});
  const quotaReqSeqRef = useRef<Record<string, number>>({});
  const quotaByIdRef = useRef<Record<string, MuseQuotaSnapshot | null>>({});
  quotaByIdRef.current = quotaById;
  const quotaErrorByIdRef = useRef<Record<string, string | null>>({});
  quotaErrorByIdRef.current = quotaErrorById;
  const quotaLoadingByIdRef = useRef<Record<string, boolean>>({});
  quotaLoadingByIdRef.current = quotaLoadingById;
  const mountedRef = useRef(true);
  const accountsGenRef = useRef(0);
  const statusReqSeqRef = useRef(0);
  const statusRef = useRef<MuseStatusPayload | null>(null);
  statusRef.current = status;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      accountsGenRef.current += 1;
    };
  }, []);

  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  useEffect(() => {
    if (status) onStatusChangeRef.current?.(status);
  }, [status]);

  const resetForm = (next: FormMode, existing?: MuseAccountSummary) => {
    setFormMode(next);
    setLabelInput(existing?.label ?? "");
    const nextTransport = existing?.transport ?? "python-worker";
    setTransportInput(nextTransport);
    setCdpUrlInput(existing?.cdpUrl ?? "http://127.0.0.1:9225");
    setCleanMessageInput(existing?.cleanMessageMode ?? nextTransport === "chrome-cdp");
    setCookieInput("");
    setProxyInput("");
    setProxyDirty(false);
    setMakeDefaultInput(false);
    setConfirmDeleteId(null);
  };

  const applyStatusSnapshot = (
    next: MuseStatusPayload,
    bumpGen = false,
    forceResetIds?: readonly string[],
  ) => {
    if (bumpGen) accountsGenRef.current += 1;
    statusReqSeqRef.current += 1;
    const prevAccounts = statusRef.current?.accounts ?? [];
    const reconciled = reconcileMuseQuotaState<MuseQuotaSnapshot>({
      prevAccounts,
      nextAccounts: next.accounts,
      prevQuotaById: quotaByIdRef.current,
      prevErrorById: quotaErrorByIdRef.current,
      prevLoadingById: quotaLoadingByIdRef.current,
      reqSeqById: quotaReqSeqRef.current,
      forceResetIds,
    });
    const aliveIds = new Set(next.accounts.map((a) => a.id));
    statusRef.current = next;
    quotaReqSeqRef.current = reconciled.reqSeqById;
    quotaByIdRef.current = reconciled.quotaById;
    quotaErrorByIdRef.current = reconciled.errorById;
    quotaLoadingByIdRef.current = reconciled.loadingById;
    setStatus(next);
    setQuotaById(reconciled.quotaById);
    setQuotaErrorById(reconciled.errorById);
    setQuotaLoadingById(reconciled.loadingById);
    setTestResultsById((prev) => {
      const out: Record<string, { ok: boolean; text: string }> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (aliveIds.has(k)) out[k] = v;
      }
      return out;
    });
  };

  const loadAccountQuota = async (accountId: string, force = false) => {
    const seq = (quotaReqSeqRef.current[accountId] ?? 0) + 1;
    quotaReqSeqRef.current[accountId] = seq;

    setQuotaLoadingById((prev) => ({ ...prev, [accountId]: true }));
    setQuotaErrorById((prev) => ({ ...prev, [accountId]: null }));
    try {
      const res = await api.museQuota(force, { accountId });
      if (!mountedRef.current || quotaReqSeqRef.current[accountId] !== seq) {
        return;
      }
      if (res.quota) {
        setQuotaById((prev) => ({ ...prev, [accountId]: res.quota }));
      }
      setQuotaErrorById((prev) => ({
        ...prev,
        [accountId]: res.ok ? null : res.error || "Không tải được hạn mức Muse.",
      }));
    } catch (err) {
      if (!mountedRef.current || quotaReqSeqRef.current[accountId] !== seq) {
        return;
      }
      setQuotaErrorById((prev) => ({
        ...prev,
        [accountId]: err instanceof Error ? err.message : "Không tải được hạn mức Muse.",
      }));
    } finally {
      if (mountedRef.current && quotaReqSeqRef.current[accountId] === seq) {
        setQuotaLoadingById((prev) => ({ ...prev, [accountId]: false }));
      }
    }
  };

  const loadAllQuotas = async (force = false) => {
    const configured = (status?.accounts ?? []).filter(
      (a) => a.authConfigured && !a.watch?.quarantined,
    );
    if (configured.length === 0) return;
    setQuotaLoadingById((prev) => {
      const next = { ...prev };
      for (const a of configured) next[a.id] = true;
      return next;
    });
    const seqSnapshot: Record<string, number> = {};
    for (const a of configured) {
      const seq = (quotaReqSeqRef.current[a.id] ?? 0) + 1;
      quotaReqSeqRef.current[a.id] = seq;
      seqSnapshot[a.id] = seq;
    }
    try {
      const res = await api.museQuota(force, { all: true });
      if (!mountedRef.current) return;
      if (res.quotas) {
        setQuotaById((prev) => {
          const next = { ...prev };
          for (const [id, q] of Object.entries(res.quotas!)) {
            if (quotaReqSeqRef.current[id] !== seqSnapshot[id]) continue;
            if (q.quota) next[id] = q.quota;
          }
          return next;
        });
        setQuotaErrorById((prev) => {
          const next = { ...prev };
          for (const [id, q] of Object.entries(res.quotas!)) {
            if (quotaReqSeqRef.current[id] !== seqSnapshot[id]) continue;
            next[id] = q.ok ? null : q.error || "Không tải được hạn mức Muse.";
          }
          return next;
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error ? err.message : "Không tải được hạn mức Muse.";
      setQuotaErrorById((prev) => {
        const next = { ...prev };
        for (const a of configured) {
          if (quotaReqSeqRef.current[a.id] !== seqSnapshot[a.id]) continue;
          next[a.id] = msg;
        }
        return next;
      });
    } finally {
      if (mountedRef.current) {
        setQuotaLoadingById((prev) => {
          const next = { ...prev };
          for (const a of configured) {
            if (quotaReqSeqRef.current[a.id] === seqSnapshot[a.id]) next[a.id] = false;
          }
          return next;
        });
      }
    }
  };

  const loadStatus = async (fetchQuotas = false) => {
    const seq = ++statusReqSeqRef.current;
    setLoading(true);
    try {
      const next = await api.museStatus();
      if (!mountedRef.current || statusReqSeqRef.current !== seq) return;
      applyStatusSnapshot(next, false);
      const configured = next.accounts.filter(
        (a) => a.authConfigured && !a.watch?.quarantined,
      );
      if (fetchQuotas && configured.length > 0) {
        const seqSnapshot: Record<string, number> = {};
        setQuotaLoadingById((prev) => {
          const map = { ...prev };
          for (const a of configured) map[a.id] = true;
          return map;
        });
        for (const a of configured) {
          const qSeq = (quotaReqSeqRef.current[a.id] ?? 0) + 1;
          quotaReqSeqRef.current[a.id] = qSeq;
          seqSnapshot[a.id] = qSeq;
        }
        api
          .museQuota(false, { all: true })
          .then((res) => {
            if (!mountedRef.current || !res.quotas) return;
            setQuotaById((prev) => {
              const map = { ...prev };
              for (const [id, q] of Object.entries(res.quotas!)) {
                if (quotaReqSeqRef.current[id] !== seqSnapshot[id]) continue;
                if (q.quota) map[id] = q.quota;
              }
              return map;
            });
            setQuotaErrorById((prev) => {
              const map = { ...prev };
              for (const [id, q] of Object.entries(res.quotas!)) {
                if (quotaReqSeqRef.current[id] !== seqSnapshot[id]) continue;
                map[id] = q.ok ? null : q.error || "Không tải được hạn mức Muse.";
              }
              return map;
            });
          })
          .catch(() => {
            // keep individual error state empty on background fetch
          })
          .finally(() => {
            if (mountedRef.current) {
              setQuotaLoadingById((prev) => {
                const map = { ...prev };
                for (const a of configured) {
                  if (quotaReqSeqRef.current[a.id] === seqSnapshot[a.id]) map[a.id] = false;
                }
                return map;
              });
            }
          });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      onNotify(
        err instanceof Error ? err.message : "Không tải được trạng thái Muse.",
        "error",
      );
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    setRevealedToken(null);
    resetForm({ kind: "closed" });
    setTestResultsById({});
    setQuotaErrorById({});
    void loadStatus(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const auditOpenByIdRef = useRef(auditOpenById);
  auditOpenByIdRef.current = auditOpenById;
  useEffect(() => {
    if (!active) return;
    const onWatchEvent = (ev: Event) => {
      const detail = (ev as CustomEvent).detail as
        | { type: "watch_status"; accountId: string; watch: MuseAccountSummary["watch"] }
        | { type: "audit_alert"; accountId: string; alert: unknown; quarantined: boolean }
        | undefined;
      if (!detail?.accountId) return;
      if (detail.type === "watch_status") {
        statusReqSeqRef.current += 1;
        const curStatus = statusRef.current;
        const prevAcc = curStatus?.accounts.find((a) => a.id === detail.accountId) ?? null;
        if (!prevAcc) {
          void loadStatus(false);
        } else {
          const shouldInvalidate =
            prevAcc.watch?.unackedAlertCount !== detail.watch?.unackedAlertCount ||
            prevAcc.watch?.quarantined !== detail.watch?.quarantined;
          const nextStatus: MuseStatusPayload = {
            ...curStatus!,
            accounts: curStatus!.accounts.map((a) =>
              a.id === detail.accountId
                ? {
                    ...a,
                    intrusionWatchEnabled:
                      a.transport === "chrome-cdp"
                        ? a.intrusionWatchEnabled
                        : Boolean(detail.watch?.enabled),
                    watch: detail.watch,
                    ...(detail.watch?.quarantined ? { quota: null, quotaError: null } : {}),
                  }
                : a,
            ),
          };
          applyStatusSnapshot(
            nextStatus,
            false,
            detail.watch?.quarantined ? [detail.accountId] : undefined,
          );
          if (shouldInvalidate) {
            setAuditById((prev) => {
              if (!(detail.accountId in prev)) return prev;
              const next = { ...prev };
              delete next[detail.accountId];
              return next;
            });
            if (auditOpenByIdRef.current[detail.accountId]) {
              void loadAccountAudit(detail.accountId);
            }
          }
        }
      } else if (detail.type === "audit_alert") {
        if (detail.quarantined && statusRef.current) {
          const nextStatus: MuseStatusPayload = {
            ...statusRef.current,
            accounts: statusRef.current.accounts.map((a) =>
              a.id === detail.accountId
                ? {
                    ...a,
                    quota: null,
                    quotaError: null,
                    watch: a.watch ? { ...a.watch, quarantined: true } : a.watch,
                  }
                : a,
            ),
          };
          applyStatusSnapshot(nextStatus, false, [detail.accountId]);
        }
        setAuditById((prev) => {
          if (!(detail.accountId in prev)) return prev;
          const next = { ...prev };
          delete next[detail.accountId];
          return next;
        });
        void loadStatus(false);
        if (auditOpenByIdRef.current[detail.accountId]) {
          void loadAccountAudit(detail.accountId);
        }
      }
    };
    window.addEventListener("studio:muse-watch-event", onWatchEvent);
    return () => window.removeEventListener("studio:muse-watch-event", onWatchEvent);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  const copyText = async (key: string, value: string, label: string): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      onNotify(`Đã copy ${label}.`, "success");
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
      return true;
    } catch {
      onNotify(`Không thể copy ${label}.`, "error");
      return false;
    }
  };

  const handleSubmitForm = async () => {
    if (formMode.kind === "closed") return;
    if (formMode.kind === "add") {
      if (transportInput === "chrome-cdp") {
        const cdpUrl = cdpUrlInput.trim();
        if (!cdpUrl) {
          onNotify("Cần nhập CDP URL (ví dụ http://127.0.0.1:9225) khi dùng Chrome GUI.", "error");
          return;
        }
        setBusyKey("form-save");
        try {
          const res = await api.museCreateAccount({
            ...(labelInput.trim() ? { label: labelInput.trim() } : {}),
            transport: "chrome-cdp",
            cdpUrl,
            cleanMessageMode: cleanMessageInput,
            ...(makeDefaultInput ? { makeDefault: true } : {}),
          });
          applyStatusSnapshot(res.status, true);
          resetForm({ kind: "closed" });
          onNotify(`Đã thêm tài khoản Muse Chrome GUI "${res.account?.label ?? ""}".`, "success");
          if (res.account?.id && res.account.authConfigured && !res.account.watch?.quarantined) {
            void loadAccountQuota(res.account.id, true);
          }
        } catch (err) {
          onNotify(err instanceof Error ? err.message : "Không thêm được tài khoản Muse.", "error");
        } finally {
          setBusyKey(null);
        }
        return;
      }
      const cookie = cookieInput.trim();
      if (!cookie) {
        onNotify("Cần nhập Cookie (hatch_sess hoặc chuỗi cookie) khi thêm tài khoản.", "error");
        return;
      }
      setBusyKey("form-save");
      try {
        const res = await api.museCreateAccount({
          ...(labelInput.trim() ? { label: labelInput.trim() } : {}),
          transport: "python-worker",
          cookie,
          cleanMessageMode: false,
          ...(proxyInput.trim() ? { proxyUrl: proxyInput.trim() } : {}),
          ...(makeDefaultInput ? { makeDefault: true } : {}),
        });
        applyStatusSnapshot(res.status, true);
        resetForm({ kind: "closed" });
        onNotify(`Đã thêm tài khoản Muse "${res.account?.label ?? ""}".`, "success");
        if (res.account?.id && res.account.authConfigured) {
          void loadAccountQuota(res.account.id, true);
        }
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Không thêm được tài khoản Muse.", "error");
      } finally {
        setBusyKey(null);
      }
      return;
    }

    const targetId = formMode.accountId;
    const body: {
      label?: string | null;
      transport?: "python-worker" | "chrome-cdp";
      cdpUrl?: string | null;
      cleanMessageMode?: boolean;
      cookie?: string;
      proxyUrl?: string;
    } = {};
    const existing = status?.accounts.find((a) => a.id === targetId);
    const nextLabel = labelInput.trim();
    if (existing && nextLabel && nextLabel !== existing.label) {
      body.label = nextLabel;
    }
    const existingTransport = existing?.transport ?? "python-worker";
    if (transportInput !== existingTransport) {
      body.transport = transportInput;
    }
    const nextCdpUrl = cdpUrlInput.trim();
    if (transportInput === "chrome-cdp") {
      if (!nextCdpUrl) {
        onNotify("Cần nhập CDP URL khi chọn Chrome GUI.", "error");
        return;
      }
      if (nextCdpUrl !== (existing?.cdpUrl ?? "")) {
        body.cdpUrl = nextCdpUrl;
      }
      if (cleanMessageInput !== Boolean(existing?.cleanMessageMode)) {
        body.cleanMessageMode = cleanMessageInput;
      }
    } else {
      if (existing?.cleanMessageMode && transportInput !== existingTransport) {
        body.cleanMessageMode = false;
      }
      if (cookieInput.trim()) body.cookie = cookieInput.trim();
      if (proxyDirty) body.proxyUrl = proxyInput.trim();
    }

    if (
      body.label === undefined &&
      body.transport === undefined &&
      body.cdpUrl === undefined &&
      body.cleanMessageMode === undefined &&
      !body.cookie &&
      !(transportInput !== "chrome-cdp" && proxyDirty)
    ) {
      onNotify("Chưa có thay đổi nào để lưu.", "info");
      return;
    }

    setBusyKey(`edit:${targetId}`);
    try {
      const res = await api.museUpdateAccount(targetId, body);
      const transportOrAuthChanged = Boolean(
        body.cookie ||
          body.transport !== undefined ||
          body.cdpUrl !== undefined ||
          (transportInput !== "chrome-cdp" && proxyDirty),
      );
      applyStatusSnapshot(res.status, true, transportOrAuthChanged ? [targetId] : undefined);
      resetForm({ kind: "closed" });
      if (body.cookie && (res.account?.transport ?? "python-worker") !== "chrome-cdp") {
        onNotify(
          "Đã cập nhật cookie (mode 0600). Các thread Muse cũ của tài khoản này sẽ tự handover ở lượt sau.",
          "success",
        );
        if (!res.account?.watch?.quarantined) {
          void loadAccountQuota(targetId, true);
        }
      } else {
        onNotify("Đã cập nhật tài khoản Muse.", "success");
        if (
          transportOrAuthChanged &&
          res.account?.authConfigured &&
          !res.account?.watch?.quarantined
        ) {
          void loadAccountQuota(targetId, true);
        }
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không lưu được thay đổi.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleSetDefault = async (accountId: string) => {
    setBusyKey(`default:${accountId}`);
    try {
      const res = await api.museSetDefaultAccount(accountId);
      applyStatusSnapshot(res.status, false);
      onNotify("Đã đặt tài khoản Muse mặc định.", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không đặt được mặc định.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelete = async (accountId: string) => {
    setBusyKey(`delete:${accountId}`);
    try {
      const res = await api.museDeleteAccount(accountId);
      applyStatusSnapshot(res.status, true);
      if (formMode.kind === "edit" && formMode.accountId === accountId) {
        resetForm({ kind: "closed" });
      }
      setConfirmDeleteId(null);
      onNotify("Đã xoá tài khoản Muse và vô hiệu thread liên quan.", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không xoá được tài khoản Muse.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleTest = async (accountId: string) => {
    setBusyKey(`test:${accountId}`);
    setTestResultsById((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    const gen = accountsGenRef.current;
    try {
      const res = await api.museTestConnection(accountId);
      if (accountsGenRef.current !== gen) return;
      if (res.ok) {
        const msg = `Kết nối thành công · VM ${res.vmIdPrefix ?? "?"} · ${res.latencyMs ?? 0}ms`;
        setTestResultsById((prev) => ({ ...prev, [accountId]: { ok: true, text: msg } }));
        onNotify(msg, "success");
      } else {
        const msg = res.error || "Kết nối thất bại.";
        setTestResultsById((prev) => ({ ...prev, [accountId]: { ok: false, text: msg } }));
        onNotify(msg, "error");
      }
      await loadStatus(false);
    } catch (err) {
      if (accountsGenRef.current !== gen) return;
      const msg = err instanceof Error ? err.message : "Không test được kết nối.";
      setTestResultsById((prev) => ({ ...prev, [accountId]: { ok: false, text: msg } }));
      onNotify(msg, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevealOrCopy = async (doCopy: boolean) => {
    if (revealedToken) {
      if (doCopy) {
        await copyText("token", revealedToken, "Bearer Token");
      } else {
        setRevealedToken(null);
      }
      return;
    }
    setBusyKey("reveal");
    try {
      const res = await api.museRevealToken();
      if (doCopy) {
        await copyText("token", res.token, "Bearer Token");
      } else {
        setRevealedToken(res.token);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không lấy được token.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRotateToken = async () => {

    setBusyKey("rotate");
    try {
      const res = await api.museRotateToken();
      setRevealedToken(res.token);
      await loadStatus(false);
      onNotify("Đã xoay Bearer token mới và thu hồi các lease cũ.", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không xoay được token.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleCopyAccountToken = async (accountId: string, label: string) => {
    setBusyKey(`acc-token:${accountId}`);
    try {
      const res = await api.museRevealAccountToken(accountId);
      await copyText(`acc-token:${accountId}`, res.token, `MCP Token riêng (${label})`);
      await loadStatus(false);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không lấy được MCP token riêng.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRotateAccountToken = async (accountId: string, label: string) => {
    setBusyKey(`acc-rotate:${accountId}`);
    try {
      const res = await api.museRotateAccountToken(accountId);
      const copied = await copyText(`acc-token:${accountId}`, res.token, `MCP Token mới (${label})`);
      await loadStatus(false);
      onNotify(
        copied
          ? `Đã xoay MCP Token riêng cho "${label}" và đã copy.`
          : `Đã xoay MCP Token riêng cho "${label}" — hãy bấm nút MCP Token để copy thủ công.`,
        copied ? "success" : "info",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không xoay được MCP token riêng.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevokeLease = async (body: { turnId: string } | { all: true }, key: string) => {
    setBusyKey(key);
    try {
      await api.museRevokeLease(body);
      onNotify(
        "all" in body ? "Đã thu hồi toàn bộ Lease Muse." : "Đã thu hồi Lease Muse.",
        "success",
      );
      await loadStatus(false);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thu hồi được lease.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const loadAccountAudit = async (accountId: string) => {
    const gen = accountsGenRef.current;
    setAuditLoadingById((prev) => ({ ...prev, [accountId]: true }));
    try {
      const res = await api.museAudit(accountId, 50);
      if (accountsGenRef.current !== gen) return;
      setAuditById((prev) => ({ ...prev, [accountId]: res }));
    } catch (err) {
      if (accountsGenRef.current !== gen) return;
      onNotify(
        err instanceof Error ? err.message : "Không tải được lịch sử cảnh báo Muse.",
        "error",
      );
    } finally {
      setAuditLoadingById((prev) => ({ ...prev, [accountId]: false }));
    }
  };

  const handleToggleWatch = async (acc: MuseAccountSummary) => {
    const nextEnabled = !acc.intrusionWatchEnabled;
    setBusyKey(`watch:${acc.id}`);
    try {
      const res = await api.museUpdateAccount(acc.id, { intrusionWatchEnabled: nextEnabled });
      applyStatusSnapshot(res.status, false);
      onNotify(
        nextEnabled
          ? `Đã bật giám sát xâm nhập cho "${acc.label}".`
          : `Đã tắt giám sát xâm nhập cho "${acc.label}".`,
        "success",
      );
      if (nextEnabled) {
        void loadAccountAudit(acc.id);
      }
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : "Không cập nhật được giám sát xâm nhập.",
        "error",
      );
    } finally {
      setBusyKey(null);
    }
  };

  const handleAuditCheck = async (accountId: string) => {
    setBusyKey(`audit-check:${accountId}`);
    try {
      await api.museAuditCheck(accountId);
      onNotify("Đã hoàn tất quét kiểm tra xâm nhập.", "success");
      await Promise.all([loadStatus(false), loadAccountAudit(accountId)]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không quét được tài khoản Muse.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleAuditAck = async (
    accountId: string,
    body: { all: true } | { alertIds: string[] },
    key: string,
  ) => {
    setBusyKey(key);
    try {
      await api.museAuditAck({ accountId, ...body });
      await Promise.all([loadStatus(false), loadAccountAudit(accountId)]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không đánh dấu cảnh báo được.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleAuditUnlock = async (accountId: string) => {
    const opts = unlockOptsById[accountId] ?? { rotateMcpToken: false, rebaseline: false };
    setBusyKey(`unlock:${accountId}`);
    try {
      const res = await api.museAuditUnlock({
        accountId,
        ...(opts.rotateMcpToken ? { rotateMcpToken: true } : {}),
        ...(opts.rebaseline ? { rebaseline: true } : {}),
      });
      applyStatusSnapshot(res.status, false);
      setUnlockOptsById((prev) => {
        if (!(accountId in prev)) return prev;
        const next = { ...prev };
        delete next[accountId];
        return next;
      });
      if (res.tokenRotated) {
        setRevealedToken(null);
      }
      onNotify(
        res.tokenRotated
          ? "Đã mở khóa tài khoản và xoay Bearer token MCP mới (hãy cập nhật Secure Vault trong Muse)."
          : "Đã mở khóa tài khoản Muse.",
        "success",
      );
      await loadAccountAudit(accountId);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không mở khóa được tài khoản Muse.", "error");
    } finally {
      setBusyKey(null);
    }
  };

  const { accountOrderByProvider, moveAccount, resetAccountOrder } = useAccountOrder((msg) =>
    onNotify(msg, "error"),
  );
  const accounts = sortItemsByAccountOrder(
    status?.accounts ?? [],
    accountOrderByProvider.muse,
    (a) => a.id,
  );
  const accountVisibleIds = accounts.map((a) => a.id);
  const leases = status?.leases ?? [];
  const configuredCount = accounts.filter((a) => a.authConfigured).length;
  const onlineCount = accounts.filter((a) => a.workerConnected).length;
  const endpointUrl = status?.endpointUrl ?? "https://agent.dounus.id.vn/muse-mcp";
  const setupPrompt = buildConnectorSetupPrompt(endpointUrl);
  const editingAccount =
    formMode.kind === "edit" ? accounts.find((a) => a.id === formMode.accountId) : undefined;

  return (
    <div
      className="space-y-4"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !confirmation) return;
        event.preventDefault();
        event.stopPropagation();
        cancelConfirmation();
      }}
    >
      {embedded && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-agy-surface px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <img width={16} height={16} src={museLogo} alt="" className="w-4 h-4 shrink-0" />
            <span className="text-xs font-semibold text-zinc-100">Muse</span>
            <span
              className={
                configuredCount > 0
                  ? "rounded-full tabular-nums bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                  : "rounded-full tabular-nums bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
              }
            >
              {accounts.length > 0 ? `${accounts.length} tài khoản` : "Chưa có tài khoản"}
            </span>
            <span
              className={
                onlineCount > 0
                  ? "rounded-full tabular-nums bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                  : "rounded-full tabular-nums bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100"
              }
            >
              {onlineCount > 0 ? `${onlineCount} WS Online` : "WS Idle"}
            </span>
          </div>
          <div className="flex items-center gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={loading || configuredCount === 0}
              onClick={() => void loadAllQuotas(true)}
              title="Làm mới hạn mức tất cả tài khoản"
              aria-label="Làm mới hạn mức tất cả tài khoản"
            >
              <RefreshCw aria-hidden="true"
                className={
                  Object.values(quotaLoadingById).some(Boolean)
                    ? "w-3.5 h-3.5 animate-spin"
                    : "w-3.5 h-3.5"
                }
              />
            </Button>
          </div>
        </div>
      )}

      {/* Section 1: Multi-Account Noise-XX WS Workers */}
      <section className="space-y-3 rounded-xl border border-white/[0.08] bg-agy-surface p-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <div className="text-xs font-semibold text-zinc-100">
              1. Tài khoản Muse (Noise-XX WS)
            </div>
            <p className="text-[10.5px] text-zinc-500">
              Mỗi tài khoản: 1 worker, 1 slot, proxy riêng (tuỳ chọn).
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="ghost"
              size="sm"
              disabled={loading}
              onClick={() => void loadStatus(true)}
              title="Làm mới danh sách & hạn mức"
            >
              <RefreshCw aria-hidden="true" className={loading ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />
              Làm mới
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={busyKey !== null}
              onClick={() => resetForm({ kind: "add" })}
            >
              <Plus aria-hidden="true" className="w-3.5 h-3.5" />
              Thêm tài khoản
            </Button>
          </div>
        </div>
        {accounts.length > 1 && accountOrderByProvider.muse.length > 0 && (
          <div className="flex items-center justify-end">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => resetAccountOrder("muse")}
              className="h-6 px-2 gap-1 text-[10.5px] text-zinc-400 hover:text-zinc-200"
            >
              <RotateCcw aria-hidden="true" className="w-3 h-3" />
              Đặt lại thứ tự
            </Button>
          </div>
        )}

        {/* Inline Add / Edit Form */}
        {formMode.kind !== "closed" && (
          <div className="space-y-2.5 rounded-xl border border-coastal-500/35 bg-agy-code p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-100">
                {formMode.kind === "add"
                  ? "Thêm tài khoản Muse mới"
                  : `Sửa tài khoản: ${editingAccount?.label ?? formMode.accountId}`}
              </span>
              <button
                type="button"
                onClick={() => resetForm({ kind: "closed" })}
                className="p-0.5 rounded text-zinc-500 hover:text-zinc-200"
                aria-label="Đóng form"
              >
                <X aria-hidden="true" className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="space-y-1">
              <label htmlFor={`${formId}-label`} className="text-[11px] font-medium text-zinc-300">Tên hiển thị</label>
              <input
                id={`${formId}-label`}
                type="text"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                placeholder="VD: Muse Chính, Muse Acc 2"
                maxLength={80}
                className="w-full rounded-lg border border-white/[0.08] bg-agy-surface px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
              />
            </div>

            <div className="space-y-1">
              <span className="text-[11px] font-medium text-zinc-300">Transport</span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setTransportInput("chrome-cdp");
                    setCleanMessageInput(true);
                    setCookieInput("");
                    setProxyInput("");
                    setProxyDirty(false);
                  }}
                  className={
                    transportInput === "chrome-cdp"
                      ? "flex-1 rounded-lg border border-coastal-400/60 bg-coastal-500/20 px-2.5 py-1.5 text-[11px] font-medium text-coastal-200"
                      : "flex-1 rounded-lg border border-white/[0.08] bg-agy-surface px-2.5 py-1.5 text-[11px] text-zinc-400 hover:text-zinc-200"
                  }
                >
                  Chrome GUI (CDP)
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTransportInput("python-worker");
                    setCleanMessageInput(false);
                  }}
                  className={
                    transportInput === "python-worker"
                      ? "flex-1 rounded-lg border border-coastal-400/60 bg-coastal-500/20 px-2.5 py-1.5 text-[11px] font-medium text-coastal-200"
                      : "flex-1 rounded-lg border border-white/[0.08] bg-agy-surface px-2.5 py-1.5 text-[11px] text-zinc-400 hover:text-zinc-200"
                  }
                >
                  Python Worker
                </button>
              </div>
            </div>

            {transportInput === "chrome-cdp" ? (
              <div className="space-y-2">
                <div className="space-y-1">
                  <label htmlFor={`${formId}-cdp`} className="text-[11px] font-medium text-zinc-300">
                    CDP URL (chỉ loopback)
                  </label>
                  <input
                    id={`${formId}-cdp`}
                    type="text"
                    value={cdpUrlInput}
                    onChange={(e) => setCdpUrlInput(e.target.value)}
                    placeholder="http://127.0.0.1:9225"
                    className="w-full rounded-lg border border-white/[0.08] bg-agy-surface px-2.5 py-1.5 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
                  />
                </div>
                <label className="flex items-start gap-2 text-[11px] text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={cleanMessageInput}
                    onChange={(e) => setCleanMessageInput(e.target.checked)}
                    className="mt-0.5 rounded border-white/20 bg-agy-surface accent-coastal-500"
                  />
                  <span>
                    <span className="font-medium text-zinc-200">Clean Message Mode</span> — không nhồi{" "}
                    <code className="font-mono text-zinc-200">leaseToken</code> / header vào tin nhắn; xác thực bằng MCP Token riêng từng tài khoản và pull context qua{" "}
                    <code className="font-mono text-zinc-200">studio_get_context</code>.
                  </span>
                </label>
              </div>
            ) : (
              <>
                <div className="space-y-1">
                  <label htmlFor={`${formId}-cookie`} className="text-[11px] font-medium text-zinc-300">
                    Cookie (<code className="font-mono text-zinc-200">hatch_sess</code> hoặc chuỗi cookie đầy đủ)
                  </label>
                  <textarea
                    id={`${formId}-cookie`}
                    rows={2}
                    value={cookieInput}
                    onChange={(e) => setCookieInput(e.target.value)}
                    placeholder={
                      formMode.kind === "edit"
                        ? "Để trống nếu giữ nguyên cookie hiện tại"
                        : "Dán hatch_sess=... vào đây"
                    }
                    className="w-full rounded-lg border border-white/[0.08] bg-agy-surface px-2.5 py-1.5 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
                  />
                  {formMode.kind === "edit" && cookieInput.trim().length > 0 && (
                    <p className="text-[10.5px] text-amber-300">
                      Đổi cookie: thread cũ bị vô hiệu, ngữ cảnh handover ở lượt sau.
                    </p>
                  )}
                </div>

                <div className="space-y-1">
                  <label htmlFor={`${formId}-proxy`} className="text-[11px] font-medium text-zinc-300">
                    Proxy URL{" "}
                    {formMode.kind === "edit" && editingAccount?.proxyHost
                      ? `(hiện tại: ${editingAccount.proxyHost})`
                      : "(tuỳ chọn)"}
                  </label>
                  <input
                    id={`${formId}-proxy`}
                    type="password"
                    value={proxyInput}
                    onChange={(e) => {
                      setProxyInput(e.target.value);
                      setProxyDirty(true);
                    }}
                    placeholder={
                      formMode.kind === "edit"
                        ? "Không nhập nếu giữ nguyên proxy (gõ rồi xoá rỗng để gỡ proxy)"
                        : "http://user:pass@host:port"
                    }
                    className="w-full rounded-lg border border-white/[0.08] bg-agy-surface px-2.5 py-1.5 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
                  />
                  {formMode.kind === "edit" && proxyDirty && !proxyInput.trim() && (
                    <p className="text-[10.5px] text-amber-300">
                      Sẽ xoá cấu hình proxy khỏi tài khoản này khi lưu.
                    </p>
                  )}
                </div>
              </>
            )}

            {formMode.kind === "add" && (
              <label className="flex items-center gap-2 text-[11px] text-zinc-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={makeDefaultInput}
                  onChange={(e) => setMakeDefaultInput(e.target.checked)}
                  className="rounded border-white/20 bg-agy-surface"
                />
                Đặt làm tài khoản Muse mặc định
              </label>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                variant="ghost"
                size="sm"
                disabled={busyKey !== null}
                onClick={() => resetForm({ kind: "closed" })}
              >
                Huỷ
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busyKey !== null}
                onClick={() => void handleSubmitForm()}
              >
                <Save aria-hidden="true" className="w-3.5 h-3.5" />
                {formMode.kind === "add" ? "Lưu tài khoản mới" : "Lưu thay đổi"}
              </Button>
            </div>
          </div>
        )}

        {/* Account Cards */}
        {accounts.length === 0 ? (
          <div className="rounded-lg border border-dashed border-white/[0.10] bg-agy-code/50 px-3 py-4 text-center text-[11px] text-zinc-400">
            Chưa có tài khoản Muse nào. Bấm <strong className="text-zinc-200">Thêm tài khoản</strong> để nạp cookie.
          </div>
        ) : (
          <div className="space-y-2.5">
            {accounts.map((acc, idx) => {
              const testRes = testResultsById[acc.id];
              const isBusy =
                busyKey === `test:${acc.id}` ||
                busyKey === `edit:${acc.id}` ||
                busyKey === `default:${acc.id}` ||
                busyKey === `delete:${acc.id}`;
              return (
                <div
                  key={acc.id}
                  className="space-y-2 rounded-xl border border-white/[0.08] bg-agy-code/40 p-2.5"
                >
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-semibold text-zinc-100 truncate">
                          {acc.label}
                        </span>
                        <span className="font-mono text-[10px] text-zinc-500">{acc.id}</span>
                        {idx === 0 && (
                          <span className="rounded-full bg-amber-400 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-950">
                            Mặc định
                          </span>
                        )}
                        <span
                          className={
                            acc.transport === "chrome-cdp"
                              ? "rounded-full bg-sky-500/20 border border-sky-400/35 px-2 py-0.5 text-[9.5px] font-semibold text-sky-200"
                              : "rounded-full bg-zinc-700/80 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-200"
                          }
                        >
                          {acc.transport === "chrome-cdp"
                            ? acc.cleanMessageMode
                              ? "Chrome GUI · Clean"
                              : "Chrome GUI"
                            : "Python Worker"}
                        </span>
                        <span
                          className={
                            acc.authConfigured
                              ? "rounded-full bg-emerald-400 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-950"
                              : "rounded-full bg-amber-400 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-950"
                          }
                        >
                          {acc.transport === "chrome-cdp"
                            ? acc.authConfigured
                              ? "Đã cấu hình CDP"
                              : "Thiếu CDP URL"
                            : acc.authConfigured
                              ? "Đã nạp Cookie"
                              : "Thiếu Cookie"}
                        </span>
                        {acc.workerConnected && (
                          <span className="rounded-full bg-coastal-500 px-2 py-0.5 text-[9.5px] font-semibold text-white">
                            {acc.transport === "chrome-cdp" ? "CDP Online" : "WS Online"}
                          </span>
                        )}
                        {acc.busy && (
                          <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-100">
                            Đang chạy
                          </span>
                        )}
                        {acc.watch?.quarantined ? (
                          <span className="rounded-full bg-rose-500 px-2 py-0.5 text-[9.5px] font-semibold text-white">
                            ĐÃ KHÓA
                          </span>
                        ) : acc.watch?.status === "coverage_lost" ? (
                          <span className="rounded-full bg-amber-400 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-950">
                            Mất giám sát
                          </span>
                        ) : acc.watch?.status === "watching" ? (
                          <span className="rounded-full bg-emerald-400 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-950">
                            Đang giám sát
                          </span>
                        ) : acc.watch?.status === "initializing" ? (
                          <span className="rounded-full bg-zinc-600 px-2 py-0.5 text-[9.5px] font-semibold text-zinc-100">
                            Đang khởi tạo
                          </span>
                        ) : null}
                        {(acc.watch?.unackedAlertCount ?? 0) > 0 && (
                          <span className="rounded-full tabular-nums bg-rose-500/20 border border-rose-400/35 px-2 py-0.5 text-[9.5px] font-semibold text-rose-200">
                            {acc.watch.unackedAlertCount} cảnh báo
                          </span>
                        )}
                      </div>
                      <div className="text-[10.5px] text-zinc-500 flex items-center gap-2 flex-wrap">
                        {acc.transport === "chrome-cdp" ? (
                          <span className="font-mono">CDP: {acc.cdpUrl || "chưa đặt"}</span>
                        ) : (
                          <span>Proxy: {acc.proxyHost ? acc.proxyHost : "Trực tiếp"}</span>
                        )}
                        {acc.mcpTokenFingerprint && (
                          <span className="font-mono">· MCP {acc.mcpTokenFingerprint}</span>
                        )}
                        {acc.vmIdPrefix && <span>· VM {acc.vmIdPrefix}</span>}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 flex-wrap">
                      {accounts.length > 1 && (
                        <div className="flex items-center gap-0.5 mr-0.5">
                          <Button
                            variant="ghost"
                            size="icon-2xs"
                            disabled={idx === 0}
                            onClick={() =>
                              moveAccount("muse", accountVisibleIds, acc.id, -1)
                            }
                            title="Đưa lên trên"
                            aria-label={`Đưa ${acc.label} lên trên`}
                          >
                            <ChevronUp aria-hidden="true" className="w-3 h-3" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-2xs"
                            disabled={idx === accounts.length - 1}
                            onClick={() =>
                              moveAccount("muse", accountVisibleIds, acc.id, 1)
                            }
                            title="Đưa xuống dưới"
                            aria-label={`Đưa ${acc.label} xuống dưới`}
                          >
                            <ChevronDown aria-hidden="true" className="w-3 h-3" />
                          </Button>
                        </div>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busyKey !== null}
                        onClick={() => void handleCopyAccountToken(acc.id, acc.label)}
                        title="Copy Bearer MCP Token riêng của tài khoản này"
                        aria-label={`Copy MCP token riêng ${acc.label}`}
                      >
                        {copiedKey === `acc-token:${acc.id}` ? (
                          <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy aria-hidden="true" className="w-3.5 h-3.5" />
                        )}
                        MCP Token
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busyKey !== null}
                        onClick={(e) => {
                          confirmTrigger.current = e.currentTarget;
                          setConfirmation({ rotateAccountId: acc.id, label: acc.label });
                        }}
                        title="Xoay Bearer MCP Token riêng"
                        aria-label={`Xoay MCP token riêng ${acc.label}`}
                      >
                        <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                      <Button
                        variant="coastal"
                        size="sm"
                        disabled={busyKey !== null || !acc.authConfigured}
                        onClick={() => void handleTest(acc.id)}
                        title={
                          acc.transport === "chrome-cdp"
                            ? "Kiểm tra kết nối Chrome GUI CDP"
                            : "Kiểm tra kết nối Noise-XX WS"
                        }
                      >
                        <PlugZap aria-hidden="true"
                          className={
                            busyKey === `test:${acc.id}`
                              ? "w-3.5 h-3.5 animate-pulse"
                              : "w-3.5 h-3.5"
                          }
                        />
                        Test
                      </Button>
                      {idx !== 0 && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busyKey !== null}
                          onClick={() => void handleSetDefault(acc.id)}
                          aria-label={`Đưa ${acc.label} lên đầu`}
                          title="Đưa lên đầu"
                        >
                          <Star aria-hidden="true" className="w-3.5 h-3.5" />
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busyKey !== null}
                        onClick={() => resetForm({ kind: "edit", accountId: acc.id }, acc)}
                        title="Sửa tài khoản"
                        aria-label={`Sửa ${acc.label}`}
                      >
                        <Pencil aria-hidden="true" className="w-3.5 h-3.5" />
                      </Button>
                      {confirmDeleteId === acc.id ? (
                        <div className="flex items-center gap-1">
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={busyKey !== null || isBusy}
                            onClick={() => void handleDelete(acc.id)}
                          >
                            Xoá luôn
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={busyKey !== null}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            Huỷ
                          </Button>
                        </div>
                      ) : (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busyKey !== null}
                          onClick={() => setConfirmDeleteId(acc.id)}
                          title="Xoá tài khoản"
                          aria-label={`Xoá ${acc.label}`}
                        >
                          <Trash2 aria-hidden="true" className="w-3.5 h-3.5 text-rose-300" />
                        </Button>
                      )}
                    </div>
                  </div>

                  {confirmation &&
                    typeof confirmation === "object" &&
                    "rotateAccountId" in confirmation &&
                    confirmation.rotateAccountId === acc.id &&
                    renderConfirmation(
                      `Xoay MCP Token riêng cho "${acc.label}"? Token cũ + lease đang chạy bị thu hồi ngay. Cần cập nhật Secure Vault.`,
                      "Xoay luôn",
                      () => void handleRotateAccountToken(acc.id, acc.label),
                    )}

                  {testRes && (
                    <div
                      className={
                        testRes.ok ? "text-[11px] text-emerald-400" : "text-[11px] text-rose-300"
                      }
                    >
                      {testRes.text}
                    </div>
                  )}

                  {(() => {
                    const visQuota = resolveVisibleMuseQuota<MuseQuotaSnapshot>(
                      acc,
                      quotaById,
                      quotaErrorById,
                      quotaLoadingById,
                    );
                    return (
                      <MuseQuotaBox
                        quota={visQuota.quota}
                        loading={visQuota.loading}
                        error={visQuota.error}
                        authConfigured={acc.authConfigured}
                        transport={acc.transport}
                        quarantined={visQuota.quarantined}
                        onRefresh={() => {
                          if (!visQuota.quarantined) void loadAccountQuota(acc.id, true);
                        }}
                        label={accounts.length > 1 ? acc.label : undefined}
                      />
                    );
                  })()}
                  {acc.transport === "chrome-cdp" && acc.cleanMessageMode && (
                    <div className="rounded-lg border border-white/[0.06] bg-agy-code/50 px-2.5 py-1.5 text-[10.5px] text-zinc-400">
                      Chrome GUI DOM stream qua CDP (quota cache 10 phút). Tin nhắn sạch — pull context qua studio_get_context.
                    </div>
                  )}

                  {/* Intrusion Watcher Controls */}
                  {acc.watch && (() => {
                    const isChrome = acc.transport === "chrome-cdp";
                    const usesAccountToken = isChrome || Boolean(acc.cleanMessageMode);
                    const isAuditOpen = Boolean(auditOpenById[acc.id]);
                    const auditData = auditById[acc.id] ?? null;
                    const auditLoading = Boolean(auditLoadingById[acc.id]);
                    const unlockOpts = unlockOptsById[acc.id] ?? {
                      rotateMcpToken: false,
                      rebaseline: false,
                    };
                    const watchActive = isChrome ? Boolean(acc.cdpUrl) : acc.intrusionWatchEnabled;
                    const chromeStatusLabel = acc.watch.quarantined
                      ? "Bị khóa cách ly"
                      : acc.watch.status === "watching"
                        ? "Đang giám sát DOM"
                        : acc.watch.status === "initializing"
                          ? "Đang kết nối DOM..."
                          : acc.watch.status === "coverage_lost"
                            ? "Mất kết nối CDP"
                            : "Chưa kết nối";
                    const chromeStatusClass = acc.watch.quarantined
                      ? "text-rose-300"
                      : acc.watch.status === "watching"
                        ? "text-emerald-400"
                        : acc.watch.status === "coverage_lost"
                          ? "text-amber-300"
                          : "text-zinc-500";
                    return (
                      <div className="space-y-2 rounded-lg border border-white/[0.06] bg-agy-code/60 p-2.5">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          {isChrome ? (
                            <div className="flex items-center gap-2 text-[11px] font-medium text-zinc-200 flex-wrap">
                              <ShieldCheck
                                aria-hidden="true"
                                className={
                                  acc.watch.quarantined
                                    ? "w-3.5 h-3.5 text-rose-400"
                                    : acc.watch.status === "watching"
                                      ? "w-3.5 h-3.5 text-emerald-400"
                                      : acc.watch.status === "coverage_lost"
                                        ? "w-3.5 h-3.5 text-amber-300"
                                        : "w-3.5 h-3.5 text-zinc-500"
                                }
                              />
                              <span>Giám sát Chrome DOM</span>
                              <span className={`text-[10px] font-medium ${chromeStatusClass}`}>
                                · {chromeStatusLabel}
                              </span>
                            </div>
                          ) : (
                            <label className="flex items-center gap-2 text-[11px] font-medium text-zinc-200 cursor-pointer select-none">
                              <input
                                type="checkbox"
                                checked={acc.intrusionWatchEnabled}
                                disabled={!acc.authConfigured || busyKey !== null}
                                onChange={() => void handleToggleWatch(acc)}
                                className="rounded border-white/20 bg-agy-surface accent-coastal-500"
                              />
                              <ShieldCheck
                                aria-hidden="true"
                                className={
                                  acc.watch.quarantined
                                    ? "w-3.5 h-3.5 text-rose-400"
                                    : acc.watch.status === "watching"
                                      ? "w-3.5 h-3.5 text-emerald-400"
                                      : acc.watch.status === "coverage_lost"
                                        ? "w-3.5 h-3.5 text-amber-300"
                                        : "w-3.5 h-3.5 text-zinc-500"
                                }
                              />
                              <span>Giám sát xâm nhập</span>
                            </label>
                          )}
                          <div className="flex items-center gap-1 flex-wrap">
                            {!isChrome && acc.intrusionWatchEnabled && acc.authConfigured && (
                              <Button
                                variant="ghost"
                                size="sm"
                                disabled={busyKey !== null}
                                onClick={() => void handleAuditCheck(acc.id)}
                                title="Quét ngay sessions.list và các thread gần đây"
                              >
                                <RefreshCw
                                  aria-hidden="true"
                                  className={
                                    busyKey === `audit-check:${acc.id}`
                                      ? "w-3 h-3 animate-spin"
                                      : "w-3 h-3"
                                  }
                                />
                                Quét ngay
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                const nextOpen = !isAuditOpen;
                                setAuditOpenById((prev) => ({ ...prev, [acc.id]: nextOpen }));
                                if (nextOpen && !auditData) {
                                  void loadAccountAudit(acc.id);
                                }
                              }}
                            >
                              Lịch sử
                              {acc.watch.unackedAlertCount > 0
                                ? ` (${acc.watch.unackedAlertCount})`
                                : ""}
                            </Button>
                          </div>
                        </div>

                        {watchActive && (
                          <div className="flex items-center gap-x-3 gap-y-0.5 flex-wrap text-[10px] text-zinc-500 tabular-nums">
                            {!isChrome && (
                              <span>Quét cuối: {formatAuditTime(acc.watch.lastPollAt)}</span>
                            )}
                            <span>Sự kiện live: {formatAuditTime(acc.watch.lastLiveEventAt)}</span>
                            {!isChrome && acc.watch.vmId && (
                              <span className="font-mono">VM {acc.watch.vmId.slice(0, 8)}</span>
                            )}
                            {acc.watch.status === "coverage_lost" && acc.watch.coverageLostReason && (
                              <span className="text-amber-300">
                                Gián đoạn: {acc.watch.coverageLostReason}
                              </span>
                            )}
                            {acc.watch.lastError && acc.watch.status !== "coverage_lost" && (
                              <span className="text-rose-300">{acc.watch.lastError}</span>
                            )}
                          </div>
                        )}

                        {acc.watch.quarantined && (
                          <div className="space-y-2 rounded-lg border border-rose-500/45 bg-rose-950/45 p-2.5 text-[11px] text-rose-100">
                            <div className="flex items-start gap-2">
                              <Lock aria-hidden="true" className="w-3.5 h-3.5 shrink-0 text-rose-300 mt-0.5" />
                              <div className="min-w-0 space-y-0.5">
                                <div className="font-semibold text-rose-100">
                                  Tài khoản đã bị khóa cách ly tự động
                                </div>
                                <div className="text-rose-200/90 break-words">
                                  {acc.watch.quarantineReason || "Phát hiện hoạt động mức critical."}
                                </div>
                                <div className="text-[10px] text-rose-300/80 tabular-nums">
                                  Khoá lúc: {formatAuditTime(acc.watch.quarantinedAt)}
                                </div>
                              </div>
                            </div>
                            <div className="flex flex-col gap-1 pl-5 text-[10.5px] text-rose-100/90">
                              <label className="flex items-center gap-2 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={unlockOpts.rotateMcpToken}
                                  onChange={(e) =>
                                    setUnlockOptsById((prev) => ({
                                      ...prev,
                                      [acc.id]: { ...unlockOpts, rotateMcpToken: e.target.checked },
                                    }))
                                  }
                                  className="rounded border-rose-300/40 bg-rose-950/60"
                                />
                                {usesAccountToken
                                  ? "Xoay Bearer token MCP riêng của tài khoản này khi mở khóa"
                                  : "Xoay Bearer token MCP dùng chung khi mở khóa"}
                              </label>
                              {!isChrome && (
                                <label className="flex items-center gap-2 cursor-pointer select-none">
                                  <input
                                    type="checkbox"
                                    checked={unlockOpts.rebaseline}
                                    onChange={(e) =>
                                      setUnlockOptsById((prev) => ({
                                        ...prev,
                                        [acc.id]: { ...unlockOpts, rebaseline: e.target.checked },
                                      }))
                                    }
                                    className="rounded border-rose-300/40 bg-rose-950/60"
                                  />
                                  Lấy lại baseline mới từ VM sau khi mở khóa
                                </label>
                              )}
                            </div>
                            <div className="flex justify-end">
                              <Button
                                variant="danger"
                                size="sm"
                                disabled={busyKey !== null}
                                onClick={() => void handleAuditUnlock(acc.id)}
                              >
                                <Unlock aria-hidden="true" className="w-3.5 h-3.5" />
                                Xác nhận & Mở khóa
                              </Button>
                            </div>
                          </div>
                        )}

                        {isAuditOpen && (
                          <div className="space-y-1.5 border-t border-white/[0.06] pt-2">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Lịch sử cảnh báo ({auditData?.alerts.length ?? 0})
                              </span>
                              <div className="flex items-center gap-1">
                                {(acc.watch.unackedAlertCount ?? 0) > 0 && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={busyKey !== null}
                                    onClick={() =>
                                      void handleAuditAck(acc.id, { all: true }, `ack-all:${acc.id}`)
                                    }
                                  >
                                    <Check aria-hidden="true" className="w-3 h-3" />
                                    Đã xem hết
                                  </Button>
                                )}
                                <Button
                                  variant="ghost"
                                  size="icon-2xs"
                                  disabled={auditLoading}
                                  onClick={() => void loadAccountAudit(acc.id)}
                                  title="Tải lại lịch sử cảnh báo"
                                  aria-label="Tải lại lịch sử cảnh báo"
                                >
                                  <RefreshCw
                                    aria-hidden="true"
                                    className={auditLoading ? "w-3 h-3 animate-spin" : "w-3 h-3"}
                                  />
                                </Button>
                              </div>
                            </div>

                            {auditLoading && !auditData ? (
                              <div className="py-2 text-[10.5px] text-zinc-500">Đang tải...</div>
                            ) : !auditData || auditData.alerts.length === 0 ? (
                              <div className="py-2 text-[10.5px] text-zinc-500">
                                Chưa có cảnh báo xâm nhập nào.
                              </div>
                            ) : (
                              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                                {auditData.alerts.map((al) => {
                                  const sev = MUSE_SEVERITY_STYLE[al.severity];
                                  const deviceMismatch = Boolean(al.details?.deviceMismatch);
                                  const reason =
                                    typeof al.details?.reason === "string"
                                      ? al.details.reason
                                      : null;
                                  return (
                                    <div
                                      key={al.id}
                                      className={
                                        al.acknowledgedAt
                                          ? "flex items-start justify-between gap-2 rounded-lg border border-white/[0.05] bg-agy-surface/40 px-2 py-1.5 text-[10.5px] text-zinc-400"
                                          : "flex items-start justify-between gap-2 rounded-lg border border-white/[0.10] bg-agy-surface px-2 py-1.5 text-[10.5px] text-zinc-200"
                                      }
                                    >
                                      <div className="min-w-0 space-y-0.5">
                                        <div className="flex items-center gap-1.5 flex-wrap">
                                          <span
                                            className={`rounded-full px-1.5 py-0.5 text-[9px] font-semibold ${sev.cls}`}
                                          >
                                            {sev.label}
                                          </span>
                                          <span className="font-medium">
                                            {MUSE_ALERT_KIND_LABELS[al.kind] ?? al.kind}
                                          </span>
                                          {deviceMismatch && (
                                            <span className="rounded bg-rose-500/20 px-1 py-0.2 font-mono text-[9px] text-rose-300">
                                              deviceMismatch
                                            </span>
                                          )}
                                        </div>
                                        <div className="flex items-center gap-2 flex-wrap text-[10px] text-zinc-500 font-mono tabular-nums">
                                          <span>{formatAuditTime(al.createdAt)}</span>
                                          {al.sessionId && (
                                            <span>sid:{al.sessionId.slice(0, 12)}</span>
                                          )}
                                          {al.messageId && (
                                            <span>msg:{al.messageId.slice(0, 10)}</span>
                                          )}
                                          {reason && <span className="text-zinc-400">{reason}</span>}
                                        </div>
                                      </div>
                                      {!al.acknowledgedAt && (
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          disabled={busyKey !== null}
                                          onClick={() =>
                                            void handleAuditAck(
                                              acc.id,
                                              { alertIds: [al.id] },
                                              `ack:${al.id}`,
                                            )
                                          }
                                        >
                                          Đã xem
                                        </Button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Section 2: Shared Remote MCP Connector */}
      <section className="space-y-3 rounded-xl border border-white/[0.08] bg-agy-surface p-3">
        <div>
          <div className="text-xs font-semibold text-zinc-100">
            2. Remote MCP Connector (<code className="font-mono text-coastal-300">k-studio</code>)
          </div>
          <p className="text-[10.5px] text-zinc-500">
            Tài khoản <strong className="text-zinc-300">Chrome GUI (Clean)</strong> dùng nút{" "}
            <strong className="text-zinc-300">MCP Token</strong> riêng trên từng thẻ tài khoản (không cần{" "}
            <code className="font-mono text-zinc-400">leaseToken</code> trong tin nhắn). Token bên dưới chỉ dùng chung cho tài khoản{" "}
            <strong className="text-zinc-300">Python Worker</strong> cũ.
          </p>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-300">MCP Endpoint URL</span>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void copyText("url", endpointUrl, "Endpoint URL")}
            >
              {copiedKey === "url" ? (
                <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy aria-hidden="true" className="w-3.5 h-3.5" />
              )}
              Copy URL
            </Button>
          </div>
          <div className="break-all rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-xs text-zinc-200">
            {endpointUrl}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] font-medium text-zinc-300">
              Bearer Token (nhập vào Secure Vault của từng tài khoản Muse)
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                disabled={busyKey !== null || loading}
                onClick={() => void handleRevealOrCopy(false)}
              >
                {revealedToken ? (
                  <EyeOff aria-hidden="true" className="w-3.5 h-3.5" />
                ) : (
                  <Eye aria-hidden="true" className="w-3.5 h-3.5" />
                )}
                {revealedToken ? "Ẩn" : "Hiện"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busyKey !== null || loading}
                onClick={() => void handleRevealOrCopy(true)}
              >
                {copiedKey === "token" ? (
                  <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400" />
                ) : (
                  <Copy aria-hidden="true" className="w-3.5 h-3.5" />
                )}
                Copy
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busyKey !== null || loading}
                onClick={(event) => {
                  confirmTrigger.current = event.currentTarget;
                  setConfirmation("rotate");
                }}
              >
                <RefreshCw aria-hidden="true"
                  className={busyKey === "rotate" ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"}
                />
                Xoay
              </Button>
            </div>
          </div>
          {confirmRotate && renderConfirmation(
            "Xoay Bearer token dùng chung? Token cũ sẽ bị vô hiệu ngay, MỌI lease đang chạy của tất cả tài khoản Muse sẽ bị thu hồi, và bạn cần cập nhật lại trong Secure Vault của Muse.",
            "Xoay luôn",
            handleRotateToken,
          )}
          <div className="break-all rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-xs text-zinc-200">
            {revealedToken || status?.tokenFingerprint || "—"}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-300">
              Prompt tạo Custom Connector (không chứa token)
            </span>
            <Button
              variant="coastal"
              size="sm"
              onClick={() => void copyText("prompt", setupPrompt, "prompt setup")}
            >
              {copiedKey === "prompt" ? (
                <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-300" />
              ) : (
                <Copy aria-hidden="true" className="w-3.5 h-3.5" />
              )}
              Copy Prompt
            </Button>
          </div>
          <pre className="whitespace-pre-wrap rounded-xl border border-white/[0.08] bg-agy-code p-3 font-mono text-[11px] text-zinc-300">
            {setupPrompt}
          </pre>
        </div>
      </section>

      {/* Section 3: Active Leases */}
      <div className="space-y-2 rounded-xl border border-white/[0.08] bg-agy-surface p-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-zinc-200">Session Leases</span>
            <span
              className={
                leases.length > 0
                  ? "rounded-full tabular-nums bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                  : "rounded-full tabular-nums bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100"
              }
            >
              {leases.length > 0 ? `${leases.length} đang mở` : "Đang khoá"}
            </span>
          </div>
          {leases.length > 1 && (
            <Button
              variant="danger"
              size="sm"
              disabled={busyKey !== null}
              onClick={(event) => {
                confirmTrigger.current = event.currentTarget;
                setConfirmation("revoke-all");
              }}
            >
              <ShieldAlert aria-hidden="true" className="w-3.5 h-3.5" />
              Thu hồi tất cả
            </Button>
          )}
        </div>
        {confirmation === "revoke-all" && leases.length > 1 && renderConfirmation(
          `Thu hồi tất cả ${leases.length} lease đang mở?`,
          "Thu hồi tất cả",
          () => void handleRevokeLease({ all: true }, "revoke:all"),
        )}
        {leases.length > 0 ? (
          <div className="space-y-2">
            {leases.map((lease) => (
              <div
                key={lease.turnId}
                className="flex items-center justify-between gap-2 flex-wrap rounded-lg border border-white/[0.06] bg-agy-code/60 px-2.5 py-2 text-[11px]"
              >
                <div className="min-w-0 space-y-0.5 text-zinc-400">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="rounded-full bg-coastal-500 px-2 py-0.5 text-[9.5px] font-semibold text-white">
                      {lease.accountLabel || lease.accountId}
                    </span>
                    <span className="font-mono text-zinc-200 truncate">
                      {lease.projectName || lease.projectPath}
                    </span>
                    <span>· {lease.writable ? "Cho phép sửa" : "Chỉ đọc"}</span>
                  </div>
                  <div className="font-mono text-[10px] text-zinc-500">
                    turn {lease.turnId.slice(0, 8)} · hết hạn{" "}
                    {new Date(lease.expiresAt).toLocaleTimeString()}
                    {lease.inFlightMcpCalls > 0 ? ` · ${lease.inFlightMcpCalls} call đang chạy` : ""}
                  </div>
                </div>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={busyKey !== null}
                  onClick={(event) => {
                    confirmTrigger.current = event.currentTarget;
                    setConfirmation({ turnId: lease.turnId });
                  }}
                >
                  <ShieldAlert aria-hidden="true" className="w-3.5 h-3.5" />
                  Thu hồi
                </Button>
                {typeof confirmation === "object" && confirmation !== null && "turnId" in confirmation && confirmation.turnId === lease.turnId && renderConfirmation(
                  `Thu hồi lease của lượt ${lease.turnId.slice(0, 8)}?`,
                  "Thu hồi",
                  () => void handleRevokeLease({ turnId: lease.turnId }, `revoke:${lease.turnId}`),
                )}
              </div>
            ))}
          </div>
        ) : (
          <p className="text-[11px] text-zinc-500">
            Khi không có lượt chat Muse chạy, mọi lệnh{" "}
            <code className="font-mono text-zinc-400">tools/call</code> đều bị khoá kèm xác thực{" "}
            <code className="font-mono text-zinc-400">leaseToken</code> riêng từng lượt.
          </p>
        )}
      </div>
    </div>
  );
}

export function MuseSetupModal({
  open,
  onClose,
  onNotify,
  onStatusChange,
}: {
  open: boolean;
  onClose: () => void;
  onNotify: NotifyFn;
  onStatusChange?: (status: MuseStatusPayload) => void;
}) {
  const [headerStatus, setHeaderStatus] = useState<MuseStatusPayload | null>(null);
  const accCount = headerStatus?.accounts.length ?? 0;
  const anyOnline = headerStatus?.accounts.some((a) => a.workerConnected) ?? false;

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Cấu hình Muse (Multi-Account Noise-XX WS + Remote MCP)"
      mobileSize="fit"
      panelClassName="sm:max-w-xl bg-agy-canvas border border-white/[0.08] shadow-[0_20px_48px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <img width={16} height={16} src={museLogo} alt="" className="w-4 h-4 shrink-0" />
          <span className="text-sm font-semibold text-zinc-100">Muse</span>
          <span
            className={
              accCount > 0
                ? "rounded-full tabular-nums bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                : "rounded-full tabular-nums bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
            }
          >
            {accCount > 0 ? `${accCount} tài khoản` : "Chưa có tài khoản"}
          </span>
          <span
            className={
              anyOnline
                ? "rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                : "rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100"
            }
          >
            {anyOnline ? "WS Online" : "WS Idle"}
          </span>
        </div>
        <Button size="icon-sm" onClick={onClose} aria-label="Đóng">
          <X aria-hidden="true" className="w-4 h-4" />
        </Button>
      </div>

      <div className="max-h-[75vh] overflow-y-auto overscroll-contain p-4">
        <MuseSettingsCard
          active={open}
          onNotify={onNotify}
          onStatusChange={(next) => {
            setHeaderStatus(next);
            onStatusChange?.(next);
          }}
        />
      </div>
    </ModalShell>
  );
}
