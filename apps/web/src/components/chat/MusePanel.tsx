import { Check, Copy, Eye, EyeOff, RefreshCw, ShieldAlert, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/api";
import { ModalShell } from "../ModalShell";
import type { NotifyFn } from "../ToastViewport";
import { Button } from "../ui/Button";

type BridgeApproval = NonNullable<
  Awaited<ReturnType<typeof api.museBridge>>["approval"]
>;

type MuseStatusPayload = Awaited<ReturnType<typeof api.museStatus>>;

const MUSE_CONNECTOR_SETUP_PROMPT = [
  "Tạo Custom Connector cho remote MCP server rồi kết nối:",
  "- Name: k-studio",
  "- Transport: remote streamable HTTP",
  "- URL: https://agent.dounus.id.vn/muse-mcp",
  "- Auth: API Key (Bearer header)",
  "Sau khi tạo link Secure Vault, gửi link để mình nhập Bearer token, rồi chạy list-tools kiểm tra toàn bộ tool.",
].join("\n");

export function MusePanel({ sessionId }: { sessionId: string }) {
  const [approval, setApproval] = useState<BridgeApproval | undefined>();
  const [mcpBusy, setMcpBusy] = useState(false);
  const [error, setError] = useState(false);
  const currentApprovalIdRef = useRef<string | null>(null);

  useEffect(() => {
    let closed = false;
    let polling = false;
    let askPendingId = "";
    let deltaChain: Promise<void> = Promise.resolve();

    const receive = (e: MessageEvent) => {
      if (closed || e.origin !== location.origin || e.source !== window) return;
      const data = e.data as { type?: string; id?: string; delta?: string; text?: string | null } | null;
      if (!data || typeof data.type !== "string") return;

      if (data.type === "studio.muse.v3.delta" && data.id === askPendingId && typeof data.delta === "string") {
        const id = data.id;
        const delta = data.delta;
        if (!delta) return;
        deltaChain = deltaChain
          .then(async () => {
            if (closed) return;
            await api.museBridge(sessionId, { action: "delta", id, delta });
          })
          .catch(() => {
            // Keep turn alive on transient delta failures; final reply carries full text.
          });
        return;
      }

      if (data.type === "studio.muse.v3.done" && data.id === askPendingId) {
        const id = data.id;
        const finalText = typeof data.text === "string" ? data.text : null;
        askPendingId = "";
        deltaChain = deltaChain.then(async () => {
          if (closed) return;
          try {
            await api.museBridge(sessionId, { action: "reply", id, value: finalText });
          } catch {
            if (!closed) setError(true);
          }
        });
      }
    };

    const poll = async () => {
      if (polling || closed) return;
      polling = true;
      try {
        const res = await api.museBridge(sessionId, { action: "next" });
        if (closed) return;
        setMcpBusy(Boolean(res.mcpBusy));

        if (res.ask && !askPendingId) {
          askPendingId = res.ask.id;
          window.postMessage(
            { type: "studio.muse.v3.ask", id: res.ask.id, text: res.ask.text },
            location.origin,
          );
        }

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

    window.addEventListener("message", receive);
    void poll();
    const timer = setInterval(() => {
      void poll();
    }, 500);

    return () => {
      closed = true;
      clearInterval(timer);
      window.removeEventListener("message", receive);
      if (askPendingId) {
        window.postMessage(
          { type: "studio.muse.v3.cancel", id: askPendingId },
          location.origin,
        );
      }
    };
  }, [sessionId]);

  const decide = async (approved: boolean) => {
    if (!approval) return;
    const id = approval.id;
    try {
      await api.museBridge(sessionId, { action: "reply", id, value: approved });
      if (currentApprovalIdRef.current === id) {
        currentApprovalIdRef.current = null;
        setApproval(undefined);
      }
    } catch {
      setError(true);
    }
  };

  if (error) {
    return (
      <span role="alert" className="text-[11px] text-rose-300">
        Lỗi cầu nối Muse. Dừng lượt và tải lại.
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
              className="w-full max-w-xl rounded-2xl border border-white/[0.10] bg-agy-surface p-4 text-zinc-100 shadow-2xl space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center gap-2">
                    <span
                      className={
                        approval.kind === "delete"
                          ? "rounded-full bg-rose-500 px-2 py-0.5 text-[10px] font-semibold text-white"
                          : "rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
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
                  <p className="font-mono text-[11px] text-zinc-400 break-all">{approval.path}</p>
                </div>
              </div>

              <div className="max-h-[55vh] overflow-auto space-y-2 rounded-xl border border-white/[0.08] bg-agy-code p-3 text-xs font-mono">
                {approval.before !== undefined && (
                  <div className="space-y-1">
                    <div className="text-[10px] font-sans font-semibold uppercase tracking-wide text-zinc-400">
                      Bản gốc
                    </div>
                    <pre className="whitespace-pre-wrap break-all text-rose-200">{approval.before}</pre>
                  </div>
                )}
                <div className="space-y-1">
                  <div className="text-[10px] font-sans font-semibold uppercase tracking-wide text-zinc-400">
                    {approval.kind === "edit" || approval.kind === "write" ? "Đề xuất" : "Chi tiết"}
                  </div>
                  <pre className="whitespace-pre-wrap break-all text-emerald-300">{approval.text}</pre>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button variant="secondary" size="sm" onClick={() => void decide(false)}>
                  Từ chối
                </Button>
                <Button
                  variant={approval.kind === "delete" ? "destructive" : "primary"}
                  size="sm"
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

export function MuseSetupModal({
  open,
  onClose,
  onNotify,
}: {
  open: boolean;
  onClose: () => void;
  onNotify: NotifyFn;
}) {
  const [status, setStatus] = useState<MuseStatusPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [revealToken, setRevealToken] = useState(false);
  const [busyAction, setBusyAction] = useState<"rotate" | "revoke" | null>(null);
  const [copiedKey, setCopiedKey] = useState<"url" | "token" | "prompt" | null>(null);

  const bridgeReady =
    typeof document !== "undefined" && document.documentElement.dataset.museBridge === "0.3";

  const loadStatus = async () => {
    setLoading(true);
    try {
      const next = await api.museStatus();
      setStatus(next);
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : "Không tải được trạng thái Muse MCP.",
        "error",
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setRevealToken(false);
    void loadStatus();
  }, [open]);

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
      setStatus((prev) => (prev ? { ...prev, token: res.token } : prev));
      setRevealToken(true);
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
  const maskedToken = status?.token
    ? `${status.token.slice(0, 12)}${"•".repeat(20)}${status.token.slice(-6)}`
    : "";

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Cấu hình Muse Remote MCP"
      mobileSize="fit"
      panelClassName="sm:max-w-lg bg-agy-canvas border border-white/[0.10] shadow-2xl flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-white/[0.06] px-4 py-3">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-semibold text-zinc-100">Muse Remote MCP</span>
          <span
            className={
              bridgeReady
                ? "rounded-full bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
                : "rounded-full bg-amber-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950"
            }
          >
            {bridgeReady ? "Bridge 0.3" : "Thiếu Bridge 0.3"}
          </span>
        </div>
        <Button size="icon-sm" onClick={onClose} aria-label="Đóng">
          <X className="w-4 h-4" />
        </Button>
      </div>

      <div className="p-4 space-y-4 overflow-y-auto max-h-[75vh]">
        {/* Endpoint URL */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-zinc-300">MCP Endpoint URL</label>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void copyText("url", endpointUrl, "Endpoint URL")}
            >
              {copiedKey === "url" ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
              Copy URL
            </Button>
          </div>
          <div className="rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-xs text-zinc-200 break-all">
            {endpointUrl}
          </div>
        </div>

        {/* Bearer Token */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <label className="text-xs font-medium text-zinc-300">Bearer Token (nhập vào Secure Vault)</label>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setRevealToken((v) => !v)}
                disabled={!status?.token}
              >
                {revealToken ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                {revealToken ? "Ẩn" : "Hiện"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={!status?.token}
                onClick={() => status?.token && void copyText("token", status.token, "Bearer Token")}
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
          <div className="rounded-xl border border-white/[0.08] bg-agy-code px-3 py-2 font-mono text-xs text-zinc-200 break-all">
            {loading && !status ? "Đang tải..." : revealToken ? status?.token : maskedToken || "—"}
          </div>
          <p className="text-[11px] text-zinc-500">
            Không dán token trực tiếp vào khung chat Muse. Chỉ nhập vào link Secure Vault khi Muse tạo connector.
          </p>
        </div>

        {/* Setup Prompt */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-xs font-medium text-zinc-300">Prompt tạo Custom Connector (không chứa token)</label>
            <Button
              variant="coastal"
              size="sm"
              onClick={() => void copyText("prompt", MUSE_CONNECTOR_SETUP_PROMPT, "prompt setup")}
            >
              {copiedKey === "prompt" ? <Check className="w-3.5 h-3.5 text-emerald-300" /> : <Copy className="w-3.5 h-3.5" />}
              Copy Prompt
            </Button>
          </div>
          <pre className="whitespace-pre-wrap rounded-xl border border-white/[0.08] bg-agy-code p-3 font-mono text-[11px] text-zinc-300">
            {MUSE_CONNECTOR_SETUP_PROMPT}
          </pre>
        </div>

        {/* Lease status */}
        <div className="rounded-xl border border-white/[0.08] bg-agy-surface p-3 space-y-2">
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
            <div className="text-[11px] text-zinc-400 space-y-0.5">
              <div>
                Project: <span className="font-mono text-zinc-200">{status.lease.projectName || status.lease.projectPath}</span>
                {" · "}
                {status.lease.writable ? "Cho phép sửa (cần duyệt)" : "Chỉ đọc"}
              </div>
              {status.lease.expiresAt && (
                <div>
                  Hết hạn: <span className="font-mono text-zinc-300">{new Date(status.lease.expiresAt).toLocaleTimeString()}</span>
                  {typeof status.lease.inFlightMcpCalls === "number" && status.lease.inFlightMcpCalls > 0
                    ? ` · Đang chạy ${status.lease.inFlightMcpCalls} tool call`
                    : ""}
                </div>
              )}
            </div>
          ) : (
            <p className="text-[11px] text-zinc-500">
              Khi không có lượt chat Muse trên K Studio, mọi lệnh <code className="font-mono text-zinc-400">tools/call</code> đều bị từ chối (fail-closed).
            </p>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
