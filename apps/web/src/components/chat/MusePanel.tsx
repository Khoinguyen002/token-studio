import museLogo from "@lobehub/icons-static-svg/icons/muse-color.svg";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  PlugZap,
  RefreshCw,
  Save,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/api";
import { ModalShell } from "../ModalShell";
import type { NotifyFn } from "../ToastViewport";
import { Button } from "../ui/Button";

type BridgeApproval = NonNullable<
  Awaited<ReturnType<typeof api.museApprovals>>["approval"]
>;

export type MuseStatusPayload = Awaited<ReturnType<typeof api.museStatus>>;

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
      {approval &&
        createPortal(
          <div className="fixed inset-0 z-[999] grid place-items-center bg-black/70 p-4 sm:backdrop-blur-sm">
            <section
              role="dialog"
              aria-modal="true"
              className="flex max-h-[90dvh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-white/[0.10] bg-agy-surface text-zinc-100 shadow-2xl"
            >
              <div className="shrink-0 space-y-1 border-b border-white/[0.06] p-4">
                <div className="flex items-center gap-2">
                  <img src={museLogo} alt="" className="w-4 h-4 shrink-0" />
                  <span
                    className={
                      approval.kind === "delete"
                        ? "shrink-0 rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                        : "shrink-0 rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                    }
                  >
                    {approval.kind === "edit"
                      ? "SỬA"
                      : approval.kind === "write"
                        ? "GHI"
                        : approval.kind === "mkdir"
                          ? "THƯ MỤC"
                          : "XOÁ"}
                  </span>
                  <b className="truncate text-sm font-semibold text-zinc-100">
                    {approval.summary}
                  </b>
                </div>
                <p className="break-all font-mono text-[11px] text-zinc-400">{approval.path}</p>
              </div>

              <div className="min-h-0 flex-1 overflow-auto p-4">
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
                      {approval.kind === "edit" || approval.kind === "write" ? "Đề xuất" : "Chi tiết"}
                    </div>
                    <pre className="whitespace-pre-wrap break-all text-emerald-300">{approval.text}</pre>
                  </div>
                </div>
              </div>

              <div className="shrink-0 flex items-center justify-end gap-2 border-t border-white/[0.06] bg-agy-surface px-4 py-3">
                <Button
                  variant="secondary"
                  size="sm"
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
                  {approval.kind === "delete" ? "Xác nhận xoá" : "Duyệt thao tác"}
                </Button>
              </div>
            </section>
          </div>,
          document.body,
        )}
    </>
  );
}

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
  const [cookieInput, setCookieInput] = useState("");
  const [proxyInput, setProxyInput] = useState("");
  const [proxyDirty, setProxyDirty] = useState(false);
  const [busyAction, setBusyAction] = useState<"save" | "test" | "reveal" | "rotate" | "revoke" | null>(null);
  const [copiedKey, setCopiedKey] = useState<"url" | "token" | "prompt" | null>(null);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const onStatusChangeRef = useRef(onStatusChange);
  onStatusChangeRef.current = onStatusChange;

  useEffect(() => {
    if (status) onStatusChangeRef.current?.(status);
  }, [status]);

  const loadStatus = async () => {
    setLoading(true);
    try {
      const next = await api.museStatus();
      setStatus(next);
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : "Không tải được trạng thái Muse.",
        "error",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    setRevealedToken(null);
    setCookieInput("");
    setProxyInput("");
    setProxyDirty(false);
    setTestResult(null);
    void loadStatus();
  }, [active]);

  const copyText = async (key: "url" | "token" | "prompt", value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      onNotify(`Đã copy ${label}.`, "success");
      setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      onNotify(`Không thể copy ${label}.`, "error");
    }
  };

  const handleSaveConfig = async () => {
    const body: { cookie?: string; proxyUrl?: string } = {};
    if (cookieInput.trim()) body.cookie = cookieInput.trim();
    if (proxyDirty) body.proxyUrl = proxyInput.trim();
    if (!body.cookie && !proxyDirty) {
      onNotify("Nhập cookie mới hoặc Proxy URL cần đổi trước khi lưu.", "info");
      return;
    }
    setBusyAction("save");
    try {
      await api.museSaveConfig(body);
      setCookieInput("");
      setProxyInput("");
      setProxyDirty(false);
      onNotify("Đã lưu cấu hình Muse (mode 0600) và reload worker.", "success");
      await loadStatus();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không lưu được cấu hình.", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleTest = async () => {
    setBusyAction("test");
    setTestResult(null);
    try {
      const res = await api.museTestConnection();
      if (res.ok) {
        const msg = `Kết nối thành công · VM ${res.vmIdPrefix ?? "?"} · ${res.latencyMs ?? 0}ms`;
        setTestResult({ ok: true, text: msg });
        onNotify(msg, "success");
      } else {
        const msg = res.error || "Kết nối thất bại.";
        setTestResult({ ok: false, text: msg });
        onNotify(msg, "error");
      }
      await loadStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Không test được kết nối.";
      setTestResult({ ok: false, text: msg });
      onNotify(msg, "error");
    } finally {
      setBusyAction(null);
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
    setBusyAction("reveal");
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
      setBusyAction(null);
    }
  };

  const handleRotateToken = async () => {
    if (
      !confirm(
        "Xoay Bearer token mới? Token cũ sẽ bị vô hiệu ngay lập tức và bạn cần cập nhật lại trong Secure Vault của Muse.",
      )
    ) {
      return;
    }
    setBusyAction("rotate");
    try {
      const res = await api.museRotateToken();
      setRevealedToken(res.token);
      setStatus((prev) => (prev ? { ...prev, tokenFingerprint: res.tokenFingerprint } : prev));
      onNotify("Đã tạo Bearer token mới cho Muse MCP.", "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không xoay được token.", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRevokeLease = async () => {
    setBusyAction("revoke");
    try {
      await api.museRevokeLease();
      onNotify("Đã thu hồi Lease Muse đang chạy.", "success");
      await loadStatus();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không thu hồi được lease.", "error");
    } finally {
      setBusyAction(null);
    }
  };

  const endpointUrl = status?.endpointUrl ?? "https://agent.dounus.id.vn/muse-mcp";
  const setupPrompt = buildConnectorSetupPrompt(endpointUrl);

  return (
    <div className="space-y-4">
      {embedded && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-agy-surface px-3.5 py-2.5">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <img src={museLogo} alt="" className="w-4 h-4 shrink-0" />
            <span className="text-xs font-semibold text-zinc-100">Muse</span>
            <span
              className={
                status?.authConfigured
                  ? "rounded-full bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                  : "rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
              }
            >
              {status?.authConfigured ? "Đã nạp Cookie" : "Chưa có Cookie"}
            </span>
            <span
              className={
                status?.workerConnected
                  ? "rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                  : "rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100"
              }
            >
              {status?.workerConnected ? "WS Online" : "WS Idle"}
            </span>
          </div>
          <Button
            size="icon-sm"
            variant="ghost"
            disabled={loading}
            onClick={() => void loadStatus()}
            title="Làm mới trạng thái Muse"
            aria-label="Làm mới trạng thái Muse"
          >
            <RefreshCw className={loading ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />
          </Button>
        </div>
      )}

      {/* Section 1: Noise-XX WS Worker */}
      <section className="space-y-3 rounded-xl border border-white/[0.08] bg-agy-surface p-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-zinc-100">
            1. Kết nối Noise-XX WS (không cần Extension)
          </span>
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-zinc-300">
            Cookie (<code className="font-mono text-zinc-200">hatch_sess</code> hoặc chuỗi cookie đầy đủ)
          </label>
          <textarea
            rows={2}
            value={cookieInput}
            onChange={(e) => setCookieInput(e.target.value)}
            placeholder={
              status?.authConfigured
                ? "Đã lưu cookie trên VPS (để trống nếu không đổi)"
                : "Dán hatch_sess=... vào đây"
            }
            className="w-full rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
          />
        </div>

        <div className="space-y-1">
          <label className="text-[11px] font-medium text-zinc-300">
            Proxy URL {status?.proxyHost ? `(hiện tại: ${status.proxyHost})` : "(chưa đặt)"}
          </label>
          <input
            type="password"
            value={proxyInput}
            onChange={(e) => {
              setProxyInput(e.target.value);
              setProxyDirty(true);
            }}
            placeholder="http://user:pass@host:port (để trống để xoá nếu đã sửa)"
            className="w-full rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
          />
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <Button
            variant="primary"
            size="sm"
            disabled={busyAction !== null || loading}
            onClick={() => void handleSaveConfig()}
          >
            <Save className="w-3.5 h-3.5" />
            Lưu cấu hình
          </Button>
          <Button
            variant="coastal"
            size="sm"
            disabled={busyAction !== null || loading}
            onClick={() => void handleTest()}
          >
            <PlugZap className={busyAction === "test" ? "w-3.5 h-3.5 animate-pulse" : "w-3.5 h-3.5"} />
            Test kết nối
          </Button>
        </div>

        {testResult && (
          <div
            className={
              testResult.ok
                ? "text-[11px] text-emerald-400"
                : "text-[11px] text-rose-300"
            }
          >
            {testResult.text}
          </div>
        )}
      </section>

      {/* Section 2: Remote MCP Connector */}
      <section className="space-y-3 rounded-xl border border-white/[0.08] bg-agy-surface p-3">
        <div className="text-xs font-semibold text-zinc-100">
          2. Remote MCP Connector (<code className="font-mono text-coastal-300">k-studio</code>)
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="text-[11px] font-medium text-zinc-300">MCP Endpoint URL</label>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void copyText("url", endpointUrl, "Endpoint URL")}
            >
              {copiedKey === "url" ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              Copy URL
            </Button>
          </div>
          <div className="break-all rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-xs text-zinc-200">
            {endpointUrl}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="text-[11px] font-medium text-zinc-300">Bearer Token (nhập vào Secure Vault)</label>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                disabled={busyAction !== null || loading}
                onClick={() => void handleRevealOrCopy(false)}
              >
                {revealedToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                {revealedToken ? "Ẩn" : "Hiện"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busyAction !== null || loading}
                onClick={() => void handleRevealOrCopy(true)}
              >
                {copiedKey === "token" ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                Copy
              </Button>
              <Button
                variant="danger"
                size="sm"
                disabled={busyAction !== null || loading}
                onClick={() => void handleRotateToken()}
              >
                <RefreshCw className={busyAction === "rotate" ? "w-3.5 h-3.5 animate-spin" : "w-3.5 h-3.5"} />
                Xoay
              </Button>
            </div>
          </div>
          <div className="break-all rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-xs text-zinc-200">
            {revealedToken || status?.tokenFingerprint || "—"}
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="text-[11px] font-medium text-zinc-300">Prompt tạo Custom Connector (không chứa token)</label>
            <Button
              variant="coastal"
              size="sm"
              onClick={() => void copyText("prompt", setupPrompt, "prompt setup")}
            >
              {copiedKey === "prompt" ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Copy className="w-3.5 h-3.5" />}
              Copy Prompt
            </Button>
          </div>
          <pre className="whitespace-pre-wrap rounded-xl border border-white/[0.08] bg-agy-code p-3 font-mono text-[11px] text-zinc-300">
            {setupPrompt}
          </pre>
        </div>
      </section>

      {/* Section 3: Lease Status */}
      <div className="space-y-2 rounded-xl border border-white/[0.08] bg-agy-surface p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="text-xs font-medium text-zinc-200">Session Lease</span>
            <span
              className={
                status?.lease.active
                  ? "rounded-full bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                  : "rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100"
              }
            >
              {status?.lease.active ? "Đang mở" : "Đang khoá"}
            </span>
          </div>
          {status?.lease.active && (
            <Button
              variant="danger"
              size="sm"
              disabled={busyAction !== null}
              onClick={() => void handleRevokeLease()}
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              Thu hồi Lease ngay
            </Button>
          )}
        </div>
        {status?.lease.active ? (
          <div className="space-y-0.5 text-[11px] text-zinc-400">
            <div>
              Project:{" "}
              <span className="font-mono text-zinc-200">
                {status.lease.projectName || status.lease.projectPath}
              </span>
              {" · "}
              {status.lease.writable ? "Cho phép sửa (cần duyệt)" : "Chỉ đọc"}
            </div>
            {status.lease.expiresAt && (
              <div>
                Hết hạn:{" "}
                <span className="font-mono text-zinc-300">
                  {new Date(status.lease.expiresAt).toLocaleTimeString()}
                </span>
              </div>
            )}
          </div>
        ) : (
          <p className="text-[11px] text-zinc-500">
            Khi không có lượt chat Muse chạy, mọi lệnh <code className="font-mono text-zinc-400">tools/call</code> đều bị khoá kèm xác thực <code className="font-mono text-zinc-400">leaseToken</code> riêng từng lượt.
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
}: {
  open: boolean;
  onClose: () => void;
  onNotify: NotifyFn;
}) {
  const [headerStatus, setHeaderStatus] = useState<MuseStatusPayload | null>(null);

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Cấu hình Muse (Noise-XX WS + Remote MCP)"
      mobileSize="fit"
      panelClassName="sm:max-w-lg bg-agy-canvas border border-white/[0.10] shadow-2xl flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <img src={museLogo} alt="" className="w-4 h-4 shrink-0" />
          <span className="text-sm font-semibold text-zinc-100">Muse</span>
          <span
            className={
              headerStatus?.authConfigured
                ? "rounded-full bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                : "rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
            }
          >
            {headerStatus?.authConfigured ? "Đã nạp Cookie" : "Chưa có Cookie"}
          </span>
          <span
            className={
              headerStatus?.workerConnected
                ? "rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                : "rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100"
            }
          >
            {headerStatus?.workerConnected ? "WS Online" : "WS Idle"}
          </span>
        </div>
        <Button size="icon-sm" onClick={onClose} aria-label="Đóng">
          <X className="w-4 h-4" />
        </Button>
      </div>

      <div className="max-h-[75vh] overflow-y-auto p-4">
        <MuseSettingsCard active={open} onNotify={onNotify} onStatusChange={setHeaderStatus} />
      </div>
    </ModalShell>
  );
}
