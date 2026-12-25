import type {
  SendNowPendingState,
  SessionDetail,
  StoredTurn,
  StudioEvent,
  SubagentSummary,
} from "@studio/protocol";
import {
  Archive,
  ArrowUp,
  Bot,
  Check,
  Copy,
  Loader2,
  RefreshCw,
  Square,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { applyEventToTurn } from "../hooks/useStudioSessions";
import { api } from "../lib/api";
import { cn } from "../lib/cn";
import { normalizeDisplayAdapter, providerDisplayName } from "../lib/defaultModel";
import {
  hasScrollableDownAncestor,
  hasScrollableUpAncestor,
  resolveNearBottomAfterScroll,
  syncDetachedDistanceOnResize,
} from "./chat/chat-scroll";
import type { OpenFileOptions } from "./chat/formatters";
import { TurnItem } from "./chat/TurnItem";
import type { NotifyFn } from "./ToastViewport";
import { InlineConfirm } from "./ui/InlineConfirm";
import { Button } from "./ui/Button";

interface SubagentsDrawerProps {
  visible?: boolean;
  parentSessionId: string;
  subagents: SubagentSummary[];
  selectedSubagentId?: string | null;
  onSelectSubagent?: (id: string | null) => void;
  subscribeRawEvents: (fn: (ev: StudioEvent) => void) => () => void;
  wsReconnectNonce?: number;
  onRefreshSubagents: () => void;
  onRespondPermission?: (
    sessionId: string,
    requestId: string,
    optionId: string,
    allow: boolean,
  ) => Promise<void> | void;
  onOpenFile?: (relPath: string, opts?: OpenFileOptions) => void;
  onInspectTurn?: (turnId: string) => void;
  onNotify: NotifyFn;
}

const TERMINAL_SUBAGENT_STATUSES = new Set<SubagentSummary["status"]>([
  "completed",
  "aborted",
  "error",
  "closed",
]);

function applySubagentEventToDetail(prev: SessionDetail, ev: StudioEvent): SessionDetail {
  if (ev.type === "turn_start") {
    if (prev.turns.some((t) => t.id === ev.turnId)) {
      return {
        ...prev,
        activeStatus: ev.status ?? "running",
        activeTurnId: ev.turnId,
      };
    }
    const newTurn: StoredTurn = {
      id: ev.turnId,
      sessionId: prev.id,
      seq: ev.seq ?? prev.turns.length + 1,
      trigger: ev.trigger ?? "subagent",
      prompt: ev.prompt ?? "",
      attachedContext: ev.attachedContext,
      adapterId: ev.adapterId,
      accountId: ev.accountId,
      model: ev.model,
      permissionMode: ev.permissionMode ?? prev.permissionMode,
      thinking: "",
      text: "",
      tools: [],
      permissions: [],
      status: ev.status ?? "running",
      startedAt: ev.timestamp,
      liveEventSeq: ev.eventSeq,
    };
    return {
      ...prev,
      activeStatus: ev.status ?? "running",
      activeTurnId: ev.turnId,
      turnCount: Math.max(prev.turnCount, newTurn.seq),
      turns: [...prev.turns, newTurn],
    };
  }

  if (ev.type === "turn_done") {
    return {
      ...prev,
      activeStatus: undefined,
      activeTurnId: undefined,
      turns: prev.turns.map((t) =>
        t.id === ev.turnId ? applyEventToTurn(t, ev) : t,
      ),
    };
  }

  if ("turnId" in ev) {
    return {
      ...prev,
      activeStatus: ev.type === "turn_status" ? ev.status : prev.activeStatus,
      turns: prev.turns.map((t) =>
        t.id === ev.turnId ? applyEventToTurn(t, ev) : t,
      ),
    };
  }

  return prev;
}

function statusDotClass(status: SubagentSummary["status"]): string {
  switch (status) {
    case "running":
      return "bg-amber-400 animate-pulse";
    case "queued":
      return "bg-amber-300/70 animate-pulse";
    case "completed":
      return "bg-emerald-400";
    case "error":
      return "bg-rose-400";
    case "idle":
    case "aborted":
    case "closed":
    default:
      return "bg-zinc-500";
  }
}

function statusLabel(status: SubagentSummary["status"]): string {
  switch (status) {
    case "running":
      return "Đang chạy";
    case "queued":
      return "Đang chờ";
    case "completed":
      return "Hoàn thành";
    case "error":
      return "Lỗi";
    case "aborted":
      return "Đã dừng";
    case "closed":
      return "Lưu trữ";
    case "idle":
    default:
      return "Chờ lệnh";
  }
}

export function SubagentsDrawer({
  visible = true,
  parentSessionId,
  subagents,
  selectedSubagentId = null,
  onSelectSubagent,
  subscribeRawEvents,
  wsReconnectNonce = 0,
  onRefreshSubagents,
  onRespondPermission,
  onOpenFile,
  onInspectTurn,
  onNotify,
}: SubagentsDrawerProps) {
  const [internalSelectedId, setInternalSelectedId] = useState<string | null>(
    selectedSubagentId ?? null,
  );
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [closing, setClosing] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [sending, setSending] = useState(false);
  const [forcingCut, setForcingCut] = useState(false);
  const [pendingSendNow, setPendingSendNow] = useState<SendNowPendingState | null>(null);
  const [draft, setDraft] = useState("");
  const [sendMode, setSendMode] = useState<"graceful" | "queue" | "force">("graceful");
  const [copiedId, setCopiedId] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const stickyRef = useRef(true);
  const prevScrollTopRef = useRef(0);
  const prevDistanceFromBottomRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const detailIdRef = useRef<string | null>(null);
  const hydratingSubIdRef = useRef<string | null>(null);
  const hydrationBufferRef = useRef<StudioEvent[]>([]);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const prevSummaryStatusRef = useRef<string | null>(null);

  useEffect(() => {
    if (selectedSubagentId) {
      setInternalSelectedId(selectedSubagentId);
      const hit = subagents.find((s) => s.id === selectedSubagentId);
      if (hit && (hit.closed || hit.status === "closed")) {
        setShowArchived(true);
      }
    }
  }, [selectedSubagentId, subagents]);

  const openSubagents = useMemo(
    () => subagents.filter((s) => !s.closed && s.status !== "closed"),
    [subagents],
  );
  const archivedSubagents = useMemo(
    () => subagents.filter((s) => s.closed || s.status === "closed"),
    [subagents],
  );

  const effectiveId = useMemo(() => {
    if (internalSelectedId && subagents.some((s) => s.id === internalSelectedId)) {
      return internalSelectedId;
    }
    if (selectedSubagentId && subagents.some((s) => s.id === selectedSubagentId)) {
      return selectedSubagentId;
    }
    const active = openSubagents.find((s) => s.status === "running" || s.status === "queued");
    return active?.id ?? openSubagents[0]?.id ?? subagents[0]?.id ?? null;
  }, [internalSelectedId, selectedSubagentId, subagents, openSubagents]);

  const selectedSummary = useMemo(
    () => (effectiveId ? subagents.find((s) => s.id === effectiveId) ?? null : null),
    [effectiveId, subagents],
  );

  const loadSubagentDetail = useCallback(
    (subId: string) => {
      fetchAbortRef.current?.abort();
      const ac = new AbortController();
      fetchAbortRef.current = ac;

      const isSwitch = detailIdRef.current !== subId;
      detailIdRef.current = subId;
      if (isSwitch) {
        setDetail(null);
        setPendingSendNow(null);
        stickyRef.current = true;
        prevScrollTopRef.current = 0;
        prevDistanceFromBottomRef.current = 0;
      }

      hydratingSubIdRef.current = subId;
      hydrationBufferRef.current = [];
      setLoading(true);

      void api
        .getSession(subId, ac.signal, { turnLimit: 60 })
        .then((res) => {
          if (ac.signal.aborted || detailIdRef.current !== subId) return;
          hydratingSubIdRef.current = null;
          const buffered = hydrationBufferRef.current;
          hydrationBufferRef.current = [];

          let hydrated: SessionDetail = res.session;
          let nextSendNow: SendNowPendingState | null = hydrated.pendingSendNow ?? null;
          for (const ev of buffered) {
            if (ev.type === "send_now_updated") {
              nextSendNow = ev.phase
                ? {
                    messageId: ev.messageId ?? "",
                    requestedAt: nextSendNow?.requestedAt ?? Date.now(),
                    phase: ev.phase,
                    waitingTools: ev.waitingTools ?? [],
                  }
                : null;
              continue;
            }
            if (ev.type === "turn_done") {
              nextSendNow = null;
            }
            hydrated = applySubagentEventToDetail(hydrated, ev);
          }

          setDetail(hydrated);
          setPendingSendNow(nextSendNow);
        })
        .catch((err) => {
          if ((err as Error).name !== "AbortError") {
            hydratingSubIdRef.current = null;
            hydrationBufferRef.current = [];
            onNotify(
              err instanceof Error ? err.message : "Không tải được chi tiết subagent.",
              "error",
            );
          }
        })
        .finally(() => {
          if (!ac.signal.aborted) setLoading(false);
        });
    },
    [onNotify],
  );

  // Hydrate full SessionDetail whenever selected subagent changes or WS reconnects
  useEffect(() => {
    if (!effectiveId) {
      fetchAbortRef.current?.abort();
      detailIdRef.current = null;
      hydratingSubIdRef.current = null;
      hydrationBufferRef.current = [];
      setDetail(null);
      setPendingSendNow(null);
      return;
    }
    loadSubagentDetail(effectiveId);
    return () => {
      fetchAbortRef.current?.abort();
    };
  }, [effectiveId, wsReconnectNonce, loadSubagentDetail]);

  // If subagent_updated transitioned to terminal while detail still shows running/queued, re-fetch
  useEffect(() => {
    const nextStatus = selectedSummary?.status ?? null;
    const prevStatus = prevSummaryStatusRef.current;
    prevSummaryStatusRef.current = nextStatus;
    if (
      effectiveId &&
      selectedSummary &&
      selectedSummary.id === effectiveId &&
      nextStatus &&
      TERMINAL_SUBAGENT_STATUSES.has(nextStatus) &&
      prevStatus !== nextStatus &&
      detail?.id === effectiveId &&
      (detail.activeStatus === "running" || detail.activeStatus === "queued")
    ) {
      loadSubagentDetail(effectiveId);
    }
  }, [effectiveId, selectedSummary, detail?.id, detail?.activeStatus, loadSubagentDetail]);

  // Stream live WS events targeting the selected subagent
  useEffect(() => {
    if (!effectiveId) return;
    return subscribeRawEvents((ev) => {
      if (!("sessionId" in ev) || ev.sessionId !== effectiveId) return;

      if (hydratingSubIdRef.current === effectiveId) {
        hydrationBufferRef.current.push(ev);
        return;
      }

      if (ev.type === "send_now_updated") {
        setPendingSendNow((prev) =>
          ev.phase
            ? {
                messageId: ev.messageId ?? prev?.messageId ?? "",
                requestedAt: prev?.requestedAt ?? Date.now(),
                phase: ev.phase,
                waitingTools: ev.waitingTools ?? [],
              }
            : null,
        );
        return;
      }

      if (ev.type === "turn_done") {
        setPendingSendNow(null);
      }

      if (ev.type === "turn_start" || ev.type === "turn_done" || "turnId" in ev) {
        setDetail((prev) => (prev && prev.id === effectiveId ? applySubagentEventToDetail(prev, ev) : prev));
      }
    });
  }, [effectiveId, subscribeRawEvents]);

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !stickyRef.current) return;
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - target) > 1) {
      el.scrollTop = target;
    }
    prevScrollTopRef.current = el.scrollTop;
    prevDistanceFromBottomRef.current = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
  }, []);

  useLayoutEffect(() => {
    stickyRef.current = true;
    prevScrollTopRef.current = 0;
    prevDistanceFromBottomRef.current = 0;
  }, [effectiveId]);

  useLayoutEffect(() => {
    pinToBottom();
  }, [detail?.id, detail?.turns, pinToBottom]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0 && el.scrollTop > 0 && !hasScrollableUpAncestor(e.target, el)) {
        stickyRef.current = false;
      } else if (
        e.deltaY > 0 &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= 2 &&
        !hasScrollableDownAncestor(e.target, el)
      ) {
        stickyRef.current = true;
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      touchStartYRef.current = e.touches[0]?.clientY ?? null;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchStartYRef.current === null) return;
      const currY = e.touches[0]?.clientY;
      if (currY === undefined) return;
      const deltaY = currY - touchStartYRef.current;
      if (deltaY > 8 && el.scrollTop > 0 && !hasScrollableUpAncestor(e.target, el)) {
        stickyRef.current = false;
      } else if (
        deltaY < -8 &&
        el.scrollHeight - el.scrollTop - el.clientHeight <= 2 &&
        !hasScrollableDownAncestor(e.target, el)
      ) {
        stickyRef.current = true;
      }
    };

    const clearTouch = () => {
      touchStartYRef.current = null;
    };

    el.addEventListener("wheel", onWheel, { passive: true });
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: true });
    el.addEventListener("touchend", clearTouch, { passive: true });
    el.addEventListener("touchcancel", clearTouch, { passive: true });

    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", clearTouch);
      el.removeEventListener("touchcancel", clearTouch);
    };
  }, [effectiveId]);

  const hasDetailTurns = Boolean(detail && detail.turns.length > 0);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;

    const ro = new ResizeObserver(() => {
      if (stickyRef.current) {
        pinToBottom();
      } else {
        prevDistanceFromBottomRef.current = syncDetachedDistanceOnResize({
          isNearBottom: false,
          prevScrollTop: prevScrollTopRef.current,
          prevDistanceFromBottom: prevDistanceFromBottomRef.current,
          currScrollTop: scroller.scrollTop,
          currScrollHeight: scroller.scrollHeight,
          currClientHeight: scroller.clientHeight,
        });
      }
    });
    ro.observe(scroller);
    if (contentRef.current) {
      ro.observe(contentRef.current);
    }
    return () => ro.disconnect();
  }, [effectiveId, hasDetailTurns, pinToBottom]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const currScrollTop = el.scrollTop;
    const nextSticky = resolveNearBottomAfterScroll({
      wasNearBottom: stickyRef.current,
      prevScrollTop: prevScrollTopRef.current,
      prevDistanceFromBottom: prevDistanceFromBottomRef.current,
      currScrollTop,
      currScrollHeight: el.scrollHeight,
      currClientHeight: el.clientHeight,
    });
    stickyRef.current = nextSticky.isNearBottom;
    prevScrollTopRef.current = currScrollTop;
    prevDistanceFromBottomRef.current = nextSticky.distanceFromBottom;
  };

  const isSelectedActive = useMemo(() => {
    if (!selectedSummary || selectedSummary.closed || selectedSummary.status === "closed") {
      return false;
    }
    if (selectedSummary.status === "running" || selectedSummary.status === "queued") {
      return true;
    }
    if (
      detail &&
      detail.id === selectedSummary.id &&
      (detail.activeStatus === "running" || detail.activeStatus === "queued")
    ) {
      const latestTurnStarted = detail.turns[detail.turns.length - 1]?.startedAt ?? 0;
      return latestTurnStarted > selectedSummary.updatedAt;
    }
    return false;
  }, [selectedSummary, detail]);

  const hintId = useId();
  const agentName = selectedSummary?.role || selectedSummary?.title || effectiveId;
  const [pending, setPending] = useState<{
    action: "stop" | "archive" | "cut";
    trigger: HTMLButtonElement;
  } | null>(null);
  useEffect(() => setPending(null), [effectiveId, visible, isSelectedActive, selectedSummary?.closed]);
  useEffect(() => {
    setPending((prev) => prev?.action === "cut" ? null : prev);
  }, [pendingSendNow?.messageId, pendingSendNow?.phase]);

  const handleCopyId = () => {
    if (!effectiveId) return;
    void navigator.clipboard
      .writeText(effectiveId)
      .then(() => {
        setCopiedId(true);
        setTimeout(() => setCopiedId(false), 1400);
      })
      .catch(() => {
        onNotify("Không copy được vào clipboard.", "error");
      });
  };

  const handleStop = async () => {
    if (!effectiveId || stopping) return;
    setStopping(true);
    try {
      await api.stopSubagent(parentSessionId, effectiveId);
      setPendingSendNow(null);
      onRefreshSubagents();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không dừng được subagent.", "error");
    } finally {
      setStopping(false);
    }
  };

  const handleCloseSubagent = async () => {
    if (!effectiveId || closing) return;
    setClosing(true);
    try {
      await api.closeSubagent(parentSessionId, effectiveId);
      setPendingSendNow(null);
      const nextOpen = openSubagents.find((s) => s.id !== effectiveId);
      if (nextOpen) {
        setInternalSelectedId(nextOpen.id);
        onSelectSubagent?.(nextOpen.id);
      }
      onRefreshSubagents();
      onNotify("Đã lưu trữ subagent.", "info");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không lưu trữ được subagent.", "error");
    } finally {
      setClosing(false);
    }
  };

  const handleForceCut = async () => {
    if (!effectiveId || forcingCut) return;
    setForcingCut(true);
    try {
      if (pendingSendNow?.messageId) {
        await api.sendQueuedNow(effectiveId, pendingSendNow.messageId, { force: true });
      } else {
        await api.stopSubagent(parentSessionId, effectiveId);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không cắt được turn hiện tại.", "error");
    } finally {
      setForcingCut(false);
    }
  };

  const handleSend = async (overrideMode?: "queue" | "graceful" | "force") => {
    const text = draft.trim();
    if (!text || !effectiveId || sending) return;
    if (selectedSummary?.status === "closed") {
      onNotify("Subagent này đã đóng và không thể nhận thêm tin nhắn.", "warning");
      return;
    }
    const modeToUse = overrideMode ?? (isSelectedActive ? sendMode : "queue");
    setSending(true);
    try {
      const res = await api.sendSubagentMessage(parentSessionId, effectiveId, {
        message: text,
        mode: modeToUse,
      });
      setDraft("");
      stickyRef.current = true;
      if (res.delivery === "draining") {
        setPendingSendNow((prev) =>
          prev && prev.phase === "draining"
            ? prev
            : {
                messageId: "",
                requestedAt: Date.now(),
                phase: "draining",
                waitingTools: res.waitingTools ?? [],
              },
        );
      } else if (res.delivery === "aborting") {
        setPendingSendNow((prev) => ({
          messageId: prev?.messageId ?? "",
          requestedAt: prev?.requestedAt ?? Date.now(),
          phase: "aborting",
          waitingTools: [],
        }));
      }
      onRefreshSubagents();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "Không gửi được tin nhắn tới subagent.", "error");
    } finally {
      setSending(false);
    }
  };

  if (subagents.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-6 text-center bg-agy-canvas">
        <div className="w-10 h-10 rounded-xl bg-amber-500/12 border border-amber-400/25 flex items-center justify-center mb-3">
          <Bot aria-hidden="true" className="w-5 h-5 text-amber-300" />
        </div>
        <p className="text-xs font-medium text-zinc-200">Chưa có Subagent nào trong phiên này</p>
        <p className="mt-1.5 text-[11px] text-zinc-500 max-w-xs leading-relaxed">
          Khi agent gọi <code className="font-mono text-amber-200/90">/subagent</code> hoặc{" "}
          <code className="font-mono text-zinc-300">studio_subagent:spawn_subagent</code>, các turn của subagent sẽ stream trực tiếp ở đây.
        </p>
      </div>
    );
  }

  return (
    <div className="h-full min-h-0 flex flex-col bg-agy-canvas">
      {/* Top Subagent Selector Pills */}
      <div className="shrink-0 px-2.5 py-2 border-b border-white/[0.06] bg-agy-sidebar/75 flex items-center gap-1.5">
        <div className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto overscroll-x-contain no-scrollbar">
          {(showArchived || openSubagents.length === 0
            ? [...openSubagents, ...archivedSubagents]
            : openSubagents
          ).map((sub) => {
            const active = sub.id === effectiveId;
            return (
              <button
                key={sub.id}
                aria-pressed={active}
                type="button"
                onClick={() => {
                  setInternalSelectedId(sub.id);
                  onSelectSubagent?.(sub.id);
                }}
                title={`${sub.role} · ${sub.model} (${statusLabel(sub.status)})`}
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-left transition-colors shrink-0 max-w-[200px]",
                  active
                    ? "bg-agy-elevated border-amber-400/35 text-zinc-100"
                    : "bg-agy-surface/70 border-white/[0.07] text-zinc-400 hover:text-zinc-200 hover:border-white/[0.14]",
                  (sub.closed || sub.status === "closed") && !active && "opacity-75",
                )}
              >
                <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", statusDotClass(sub.status))} />
                <span className="text-[11px] font-medium truncate">
                  {sub.role || sub.title}
                  <span className="sr-only"> {statusLabel(sub.closed ? "closed" : sub.status)}</span>
                </span>
                <span className="text-[10px] font-mono text-zinc-500 truncate max-w-[72px]">
                  {sub.model}
                </span>
              </button>
            );
          })}
          {archivedSubagents.length > 0 && openSubagents.length > 0 && (
            <button
              type="button"
              aria-pressed={showArchived}
              onClick={() => setShowArchived((v) => !v)}
              title={showArchived ? "Ẩn subagent đã lưu trữ" : "Hiện subagent đã lưu trữ"}
              className={cn(
                "inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[10.5px] shrink-0 transition-colors",
                showArchived
                  ? "bg-agy-elevated border-white/[0.16] text-zinc-200"
                  : "bg-agy-surface/50 border-white/[0.07] text-zinc-500 hover:text-zinc-300 hover:border-white/[0.14]",
              )}
            >
              <Archive aria-hidden="true" className="w-3 h-3 shrink-0" />
              <span className="tabular-nums">Lưu trữ ({archivedSubagents.length})</span>
            </button>
          )}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => {
            onRefreshSubagents();
            if (effectiveId) loadSubagentDetail(effectiveId);
          }}
          title="Làm mới danh sách subagent"
          aria-label="Refresh subagents"
          className="text-zinc-400 hover:text-zinc-100 shrink-0"
        >
          <RefreshCw aria-hidden="true" className="w-3.5 h-3.5" />
        </Button>
      </div>

      {/* Selected Subagent Header Meta */}
      {selectedSummary && (
        <div className="shrink-0 px-3 py-2 border-b border-white/[0.06] bg-agy-sidebar/40 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-zinc-100 truncate max-w-[220px]">
                {selectedSummary.role}
              </span>
              <span
                className={cn(
                  "inline-flex items-center gap-1.5 text-[10px] font-mono font-medium px-1.5 py-px rounded-full",
                  selectedSummary.status === "running" || selectedSummary.status === "queued"
                    ? "bg-amber-400 text-zinc-950"
                    : selectedSummary.status === "completed"
                      ? "bg-emerald-400 text-zinc-950"
                      : selectedSummary.status === "error"
                        ? "bg-rose-500 text-white"
                        : "bg-zinc-700 text-zinc-100",
                )}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                {statusLabel(selectedSummary.status)}
              </span>
              <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium">
                {providerDisplayName(normalizeDisplayAdapter(selectedSummary.adapterId))} ·{" "}
                {selectedSummary.model}
              </span>
            </div>
            {selectedSummary.title && (
              <div className="text-[11px] text-zinc-400 truncate" title={selectedSummary.title}>
                {selectedSummary.title}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              variant="ghost"
              size="sm"
              onClick={handleCopyId}
              aria-label={`Copy ID ${selectedSummary.id.slice(0, 8)} · ${agentName}`}
              title={`Copy Subagent ID: ${selectedSummary.id}`}
              className="gap-1 text-[10.5px] font-mono text-zinc-400 hover:text-zinc-100 px-2 py-1"
            >
              {copiedId ? (
                <Check aria-hidden="true" className="w-3 h-3 text-emerald-400" />
              ) : (
                <Copy aria-hidden="true" className="w-3 h-3" />
              )}
              <span>{selectedSummary.id.slice(0, 8)}</span>
            </Button>
            <span className="sr-only" aria-live="polite">{copiedId ? "Đã sao chép ID" : ""}</span>
            {isSelectedActive ? (
              <Button
                variant="destructive"
                size="sm"
                disabled={stopping}
                aria-label={`Stop ${agentName}`}
                onClick={(e) => setPending({ action: "stop", trigger: e.currentTarget })}
                title="Dừng subagent này"
                className="gap-1 px-2 py-1 text-[11px]"
              >
                {stopping ? (
                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                ) : (
                  <Square aria-hidden="true" className="w-3 h-3 fill-current" />
                )}
                <span>Stop</span>
              </Button>
            ) : (
              !selectedSummary.closed &&
              selectedSummary.status !== "closed" && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={closing}
                  aria-label={`Lưu trữ ${agentName}`}
                  onClick={(e) => setPending({ action: "archive", trigger: e.currentTarget })}
                  title="Lưu trữ subagent (chỉ giữ lịch sử đọc)"
                  className="gap-1 px-2 py-1 text-[11px]"
                >
                  {closing ? (
                    <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                  ) : (
                    <Archive aria-hidden="true" className="w-3 h-3" />
                  )}
                  <span>Lưu trữ</span>
                </Button>
              )
            )}
          </div>
        </div>
      )}

      {pending && selectedSummary && (
        <InlineConfirm
          key={pending.action}
          className="mx-2.5 my-2 shrink-0"
          danger
          message={pending.action === "archive"
            ? `Lưu trữ ${agentName}? Hội thoại sẽ chỉ còn quyền đọc.`
            : pending.action === "cut"
              ? `Cắt ngay ${agentName} mà không đợi tool hoàn tất?`
              : `Dừng ${agentName}?`}
          confirmLabel={{ stop: "Dừng", archive: "Lưu trữ", cut: "Cắt ngay" }[pending.action]}
          onCancel={() => {
            setPending(null);
            pending.trigger.focus();
          }}
          onConfirm={() => {
            setPending(null);
            if (pending.action === "stop") void handleStop();
            else if (pending.action === "archive") void handleCloseSubagent();
            else void handleForceCut();
          }}
        />
      )}

      {/* Turns Body */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain px-3 py-3"
      >
        <div
          ref={contentRef}
          className={detail && detail.turns.length > 0 ? "space-y-5" : "h-full"}
        >
          {loading && !detail ? (
            <div className="h-full flex items-center justify-center text-xs text-zinc-500 gap-2">
              <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-300" />
              <span>Đang tải hội thoại subagent…</span>
            </div>
          ) : detail && detail.turns.length > 0 ? (
            detail.turns.map((turn, idx) => {
              const isLastTurn = idx === detail.turns.length - 1;
              const isTurnLive = turn.status === "running" || turn.status === "queued";
              return (
                <div
                  key={turn.id}
                  className={cn(
                    "space-y-2",
                    isLastTurn && isTurnLive && "[overflow-anchor:none]",
                  )}
                >
                  <TurnItem
                    turn={turn}
                    workDir={detail.workDir}
                    isHistorical={!isLastTurn && !isTurnLive}
                    onOpenFile={onOpenFile ?? (() => {})}
                    onInspectTurn={onInspectTurn ?? (() => {})}
                    onRespondPermission={
                      onRespondPermission
                        ? (reqId, optId, allow) =>
                            void onRespondPermission(detail.id, reqId, optId, allow)
                        : undefined
                    }
                    onPreviewImages={() => {}}
                    onStreamProgress={pinToBottom}
                    onNotify={onNotify}
                  />
                </div>
              );
            })
          ) : (
            <div className="h-full flex items-center justify-center text-xs text-zinc-500">
              Subagent chưa bắt đầu turn nào.
            </div>
          )}
        </div>
      </div>

      {/* Bottom Interactive Follow-up Composer */}
      <div className="shrink-0 p-2.5 border-t border-white/[0.06] bg-agy-sidebar/75">
        {selectedSummary?.status === "closed" ? (
          <div className="px-2.5 py-2 rounded-lg bg-agy-surface/60 border border-white/[0.07] text-[11px] text-zinc-400 text-center">
            Subagent đã đóng — chỉ xem lịch sử.
          </div>
        ) : (
          <div className="space-y-1.5">
            {isSelectedActive && (
              <div className="flex items-center justify-between gap-2 px-0.5 text-[10.5px]">
                <span className="text-zinc-500">Subagent đang chạy — cách chèn:</span>
                <div role="group" aria-label="Chế độ gửi" className="inline-flex items-center p-0.5 rounded-md bg-agy-canvas border border-white/[0.08]">
                  {(
                    [
                      { id: "graceful", label: "Đợi hết bước" },
                      { id: "queue", label: "Xếp hàng" },
                      { id: "force", label: "Ngắt ngay" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      aria-pressed={sendMode === opt.id}
                      type="button"
                      onClick={() => setSendMode(opt.id)}
                      className={cn(
                        "px-2 py-0.5 rounded text-[10px] transition-colors",
                        sendMode === opt.id
                          ? "bg-agy-elevated text-amber-200 font-medium"
                          : "text-zinc-500 hover:text-zinc-300",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {pendingSendNow && isSelectedActive && (
              <div role="status" className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-amber-500/12 border border-amber-400/25 text-[11px] text-amber-200">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin shrink-0" />
                  <span className="truncate">
                    {pendingSendNow.phase === "aborting"
                      ? "Đang dừng turn để chèn ngay…"
                      : pendingSendNow.waitingTools.length > 0
                        ? `Đang đợi tool xong: ${pendingSendNow.waitingTools.join(", ")}`
                        : "Đang chờ kết thúc bước hiện tại…"}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={forcingCut || pendingSendNow.phase === "aborting"}
                  aria-label={`Cắt ngay ${agentName}`}
                  onClick={(e) => setPending({ action: "cut", trigger: e.currentTarget })}
                  title="Ngắt ngay lập tức (không đợi tool)"
                  className="px-2 py-0.5 text-[10.5px] font-medium text-amber-200 hover:text-rose-200 hover:bg-rose-500/15 gap-1 shrink-0"
                >
                  <Zap aria-hidden="true" className="w-3 h-3" />
                  <span>Cắt ngay</span>
                </Button>
              </div>
            )}
            <div className="flex items-end gap-1.5">
              <span id={hintId} className="sr-only">Enter để gửi, Shift+Enter để xuống dòng.</span>
              <textarea
                aria-label="Tin nhắn cho subagent"
                aria-describedby={hintId}
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
                placeholder={
                  isSelectedActive
                    ? "Nhắn thêm / điều hướng subagent… (Enter để gửi)"
                    : "Gửi chỉ thị tiếp theo cho subagent… (Enter để gửi)"
                }
                className="flex-1 min-w-0 resize-none rounded-xl bg-agy-canvas border border-white/[0.1] px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-200/40"
              />
              <Button
                variant="primary"
                size="icon-md"
                disabled={sending || !draft.trim() || !effectiveId}
                onClick={() => void handleSend()}
                title={
                  isSelectedActive && sendMode === "force"
                    ? "Ngắt ngay và gửi"
                    : "Gửi tới subagent"
                }
                aria-label="Send to subagent"
                className="shrink-0 rounded-xl"
              >
                {sending ? (
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                ) : isSelectedActive && sendMode === "force" ? (
                  <Zap aria-hidden="true" className="w-4 h-4" />
                ) : (
                  <ArrowUp aria-hidden="true" className="w-4 h-4" />
                )}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
