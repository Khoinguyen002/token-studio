import {
  upsertTurnWidgetBlock,
  type HqApprovalItem,
  type HqProjectLock,
  type HqReplyRef,
  type HqTaskReceipt,
  type HqTaskRecord,
  type ProjectRecord,
  type SessionSummary,
  type StoredTurn,
  type StudioEvent,
  type TurnWidget,
} from "@studio/protocol";
import {
  Archive,
  ExternalLink,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Settings,
  ShieldAlert,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, buildWsUrl } from "../../lib/api";
import {
  buildProviderModelsCatalog,
  type ProviderModelsCatalog,
} from "../../lib/defaultModel";
import { MarkdownView } from "../MarkdownView";
import type { NotifyFn } from "../ToastViewport";
import { TurnWidgetList } from "../chat/TurnWidgetBlock";
import { extractTurnWidgets } from "../chat/turn-widgets";
import { Button, TOOLBAR_BTN } from "../ui/Button";
import { AnswerPeekSheet } from "./AnswerPeekSheet";
import { HqComposer } from "./HqComposer";
import { HqLiveOpsRail } from "./HqLiveOpsRail";
import { HqSettingsTab } from "./HqSettingsTab";
import type { HqPeekTarget } from "./HqTaskCard";

const HQ_RAIL_STORAGE_KEY = "token_studio_hq_rail_open";
const LAST_NODE_STORAGE_KEY = "token_studio_last_node";

const TERMINAL_TASK_STATUSES = new Set<HqTaskRecord["status"]>([
  "completed",
  "failed",
  "cancelled",
]);

function formatDayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  if (sameDay(d, now)) return "Hôm nay";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Hôm qua";
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getFullYear()}`;
}

function stripInternalHeaders(prompt: string): string {
  return prompt
    .replace(/^\[HQ_REPLY_REF\][^\n]*(?:\n\(Forward these IDs[^\n]*\))?\s*/i, "")
    .replace(/^\[HQ_TARGET_PROJECT\][^\n]*\s*/i, "")
    .trim();
}

function mergeReceiptIntoTask(existing: HqTaskRecord, receipt: HqTaskReceipt): HqTaskRecord {
  return {
    ...existing,
    projectId: receipt.projectId,
    projectName: receipt.projectName ?? existing.projectName,
    rolePath: receipt.rolePath,
    status: receipt.status,
    headline: receipt.headline,
    metricsLine: receipt.metricsLine ?? existing.metricsLine,
    workerSessionId: receipt.sessionId,
    workerTurnId: receipt.turnId,
    filesChanged: receipt.filesChanged ?? existing.filesChanged,
    needsDeploy: receipt.needsDeploy,
    deployScope: receipt.deployScope ?? existing.deployScope,
    commitSha: receipt.commitSha ?? existing.commitSha,
    updatedAt: receipt.updatedAt,
  };
}

function upsertWidget(turn: StoredTurn, widget: TurnWidget): StoredTurn {
  return {
    ...turn,
    blocks: upsertTurnWidgetBlock(turn.blocks ?? [], widget),
  };
}

export function ChiefHqPage({ onToast }: { onToast: NotifyFn }) {
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [chiefSession, setChiefSession] = useState<SessionSummary | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [turns, setTurns] = useState<StoredTurn[]>([]);
  const [activeTasks, setActiveTasks] = useState<HqTaskRecord[]>([]);
  const [recentTasks, setRecentTasks] = useState<HqTaskRecord[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<HqApprovalItem[]>([]);
  const [locks, setLocks] = useState<HqProjectLock[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);

  const [sending, setSending] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  const [replyRef, setReplyRef] = useState<HqReplyRef | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [composerFocusNonce, setComposerFocusNonce] = useState(0);

  const [peekTarget, setPeekTarget] = useState<HqPeekTarget | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [mobileRailOpen, setMobileRailOpen] = useState(false);
  const [railOpen, setRailOpen] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem(HQ_RAIL_STORAGE_KEY);
      return saved === null ? true : saved === "1";
    } catch {
      return true;
    }
  });
  const [catalog, setCatalog] = useState<ProviderModelsCatalog>({
    tokenPlan: [],
    codexOpenAi: [],
    agy: [],
    claudeCode: [],
    muse: [],
  });

  const chiefSessionIdRef = useRef<string | null>(null);
  chiefSessionIdRef.current = chiefSession?.id ?? null;
  const scrollEndRef = useRef<HTMLDivElement | null>(null);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const loadBootstrap = useCallback(async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) setLoading(true);
    try {
      const res = await api.hqBootstrap(30);
      setChiefSession(res.chiefSession);
      setSetupRequired(Boolean(res.setupRequired));
      setSetupMessage(res.setupMessage ?? null);
      setTurns(res.turns);
      setActiveTasks(res.activeTasks);
      setRecentTasks(res.recentTasks);
      setPendingApprovals(res.pendingApprovals);
      setLocks(res.locks);
      setProjects(res.projects);
      const running = res.turns.some((t) => t.status === "running" || t.status === "queued");
      setStreaming(running);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không tải được Chief HQ", "error");
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  }, [onToast]);

  const refreshTasksSnapshot = useCallback(async () => {
    try {
      const res = await api.hqTasks({ limit: 80 });
      setActiveTasks(res.tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status)));
      setRecentTasks(res.tasks.filter((t) => TERMINAL_TASK_STATUSES.has(t.status)).slice(0, 20));
    } catch {
      // ignore transient refresh errors
    }
  }, []);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    try {
      window.localStorage.setItem(HQ_RAIL_STORAGE_KEY, railOpen ? "1" : "0");
    } catch {
      // ignore
    }
  }, [railOpen]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns.length, streaming]);

  // Lazy-load provider model catalog when opening inline HQ Settings modal
  useEffect(() => {
    if (!settingsOpen) return;
    let cancelled = false;
    void Promise.allSettled([
      api.models(false),
      api.health(),
      api.getAgyHubStatus(false),
      api.getCodexOpenAiStatus(false),
      api.getClaudeCodeStatus(false),
      api.getOpenAiCompatStatus(false),
    ]).then(([modelsRes, healthRes, agyRes, codexRes, claudeRes, compatRes]) => {
      if (cancelled) return;
      setCatalog(
        buildProviderModelsCatalog({
          tokenPlanModels: modelsRes.status === "fulfilled" ? modelsRes.value.models : [],
          healthResDefault: undefined,
          agyStatus: agyRes.status === "fulfilled" ? agyRes.value : null,
          codexOpenAiStatus: codexRes.status === "fulfilled" ? codexRes.value : null,
          claudeCodeStatus: claudeRes.status === "fulfilled" ? claudeRes.value : null,
          openAiCompatStatus: compatRes.status === "fulfilled" ? compatRes.value : null,
          defaultThinkingByProvider:
            healthRes.status === "fulfilled"
              ? (healthRes.value.defaultThinkingByProvider ?? null)
              : null,
        } as Parameters<typeof buildProviderModelsCatalog>[0]),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [settingsOpen]);

  // Live WebSocket stream for Chief turns + global HQ events
  useEffect(() => {
    let closed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    const handleEvent = (ev: StudioEvent) => {
      if (ev.type === "hq_task_updated") {
        const receipt = ev.task;
        let known = false;
        setActiveTasks((prev) => {
          const found = prev.find((t) => t.id === receipt.taskId);
          if (found) known = true;
          const rest = prev.filter((t) => t.id !== receipt.taskId);
          if (!TERMINAL_TASK_STATUSES.has(receipt.status) && found) {
            return [mergeReceiptIntoTask(found, receipt), ...rest];
          }
          return rest;
        });
        setRecentTasks((prev) => {
          const found = prev.find((t) => t.id === receipt.taskId);
          if (found) known = true;
          const rest = prev.filter((t) => t.id !== receipt.taskId);
          if (TERMINAL_TASK_STATUSES.has(receipt.status) && found) {
            return [mergeReceiptIntoTask(found, receipt), ...rest].slice(0, 20);
          }
          return rest;
        });
        if (!known) {
          void refreshTasksSnapshot();
        }
        return;
      }

      if (ev.type === "hq_approval_updated") {
        const approval = ev.approval;
        setPendingApprovals((prev) => {
          const rest = prev.filter((a) => a.id !== approval.id);
          return approval.status === "pending" ? [approval, ...rest] : rest;
        });
        return;
      }

      if (ev.type === "hq_lock_updated") {
        setLocks((prev) => {
          const rest = prev.filter((l) => l.projectId !== ev.projectId);
          return ev.lock ? [ev.lock, ...rest] : rest;
        });
        return;
      }

      const chiefId = chiefSessionIdRef.current;
      if (!chiefId || !("sessionId" in ev) || ev.sessionId !== chiefId) return;

      if (ev.type === "turn_start") {
        setStreaming(true);
        setActiveToolName(null);
        setTurns((prev) => {
          if (prev.some((t) => t.id === ev.turnId)) return prev;
          const placeholder: StoredTurn = {
            id: ev.turnId,
            sessionId: ev.sessionId,
            seq: ev.seq ?? prev.length + 1,
            trigger: ev.trigger ?? "user",
            prompt: ev.prompt ?? "",
            adapterId: ev.adapterId,
            accountId: ev.accountId,
            model: ev.model,
            permissionMode: ev.permissionMode ?? "plan",
            status: ev.status ?? "running",
            thinking: "",
            text: "",
            tools: [],
            permissions: [],
            blocks: [],
            startedAt: ev.timestamp,
          };
          return [...prev, placeholder];
        });
        return;
      }

      if (ev.type === "text_delta") {
        setTurns((prev) =>
          prev.map((t) => (t.id === ev.turnId ? { ...t, text: t.text + ev.delta } : t)),
        );
        return;
      }

      if (ev.type === "tool_call") {
        setActiveToolName(ev.toolName);
        return;
      }

      if (ev.type === "tool_result") {
        setActiveToolName(null);
        return;
      }

      if (ev.type === "turn_widget") {
        setTurns((prev) =>
          prev.map((t) => (t.id === ev.turnId ? upsertWidget(t, ev.widget) : t)),
        );
        return;
      }

      if (ev.type === "turn_done") {
        setStreaming(false);
        setActiveToolName(null);
        let found = false;
        setTurns((prev) =>
          prev.map((t) => {
            if (t.id !== ev.turnId) return t;
            found = true;
            return {
              ...t,
              status: ev.status ?? (ev.aborted ? "aborted" : "completed"),
              durationMs: ev.durationMs,
              finishedAt: Date.now(),
            };
          }),
        );
        if (!found) void loadBootstrap({ silent: true });
        return;
      }

      if (ev.type === "error") {
        setStreaming(false);
        setActiveToolName(null);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === ev.turnId ? { ...t, status: "error", error: ev.message } : t,
          ),
        );
      }
    };

    const connect = () => {
      if (closed) return;
      try {
        ws = new WebSocket(buildWsUrl("/ws/agent"));
      } catch {
        reconnectTimer = window.setTimeout(connect, 2500);
        return;
      }
      ws.onopen = () => setWsConnected(true);
      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as StudioEvent;
          if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
            handleEvent(parsed);
          }
        } catch {
          // ignore malformed WS frames
        }
      };
      ws.onclose = () => {
        setWsConnected(false);
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 2500);
        }
      };
      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [loadBootstrap, refreshTasksSnapshot]);

  const handleSend = useCallback(
    async (promptText: string) => {
      const trimmed = promptText.trim();
      if (!trimmed) return;
      setSending(true);
      try {
        const res = await api.hqSendMessage({
          prompt: trimmed,
          projectId: selectedProjectId ?? undefined,
          replyRef,
        });
        setReplyRef(null);
        setSelectedProjectId(null);
        setStreaming(true);
        setTurns((prev) => {
          if (prev.some((t) => t.id === res.turnId)) return prev;
          return [
            ...prev,
            {
              id: res.turnId,
              sessionId: res.sessionId,
              seq: res.seq,
              trigger: "user",
              prompt: trimmed,
              adapterId: chiefSession?.adapterId ?? "codex-openai",
              model: chiefSession?.model ?? "",
              permissionMode: "plan",
              status: "running",
              thinking: "",
              text: "",
              tools: [],
              permissions: [],
              blocks: [],
              startedAt: Date.now(),
              hqReplyRef: replyRef,
            },
          ];
        });
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Gửi lệnh tới Chief thất bại", "error");
      } finally {
        setSending(false);
      }
    },
    [chiefSession, onToast, replyRef, selectedProjectId],
  );

  const handleStop = useCallback(() => {
    if (!chiefSession) return;
    void api.abortSession(chiefSession.id).catch(() => undefined);
    setStreaming(false);
    setActiveToolName(null);
  }, [chiefSession]);

  const handleArchive = useCallback(async () => {
    if (archiving) return;
    setArchiving(true);
    try {
      const res = await api.hqArchiveOld();
      onToast(res.message ?? "Đã dọn ngữ cảnh Chief HQ.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Dọn bàn thất bại", "error");
    } finally {
      setArchiving(false);
    }
  }, [archiving, onToast]);

  const handleDecideApproval = useCallback(
    async (approvalId: string, decision: "approve" | "reject") => {
      try {
        await api.hqDecideApproval(approvalId, decision);
        onToast(
          decision === "approve"
            ? "Đã duyệt — đang kích hoạt @devops."
            : "Đã từ chối yêu cầu deploy.",
          decision === "approve" ? "success" : "info",
        );
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Xử lý phê duyệt thất bại", "error");
      }
    },
    [onToast],
  );

  const handleDeployTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await api.hqTaskDeploy(taskId);
        onToast(
          res.autoApproved
            ? "Đã tự duyệt web-only — đang chạy @devops."
            : "Đã tạo yêu cầu phê duyệt deploy.",
          "success",
        );
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Gửi yêu cầu deploy thất bại", "error");
      }
    },
    [onToast],
  );

  const handleCancelTask = useCallback(
    async (taskId: string) => {
      try {
        await api.hqTaskCancel(taskId);
        onToast("Đã huỷ tác vụ.", "info");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Huỷ tác vụ thất bại", "error");
      }
    },
    [onToast],
  );

  const handleReleaseLock = useCallback(
    async (projectId: string) => {
      try {
        await api.hqReleaseLock(projectId);
        onToast("Đã gỡ khoá ghi.", "success");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Gỡ khoá thất bại", "error");
      }
    },
    [onToast],
  );

  const handleReplyCard = useCallback((ref: HqReplyRef) => {
    setReplyRef(ref);
    if (ref.projectId) setSelectedProjectId(ref.projectId);
    setPeekTarget(null);
    setMobileRailOpen(false);
    setComposerFocusNonce((n) => n + 1);
  }, []);

  const resolveLastNodeId = useCallback((): string | null => {
    try {
      const stored = window.localStorage.getItem(LAST_NODE_STORAGE_KEY);
      if (stored) return stored;
    } catch {
      // ignore
    }
    return projects.find((p) => p.nodeId)?.nodeId ?? null;
  }, [projects]);

  const handleOpenIde = useCallback(() => {
    const nodeId = resolveLastNodeId();
    if (nodeId) {
      navigate(`/node/${encodeURIComponent(nodeId)}`);
    } else {
      navigate("/");
    }
  }, [navigate, resolveLastNodeId]);

  const handleOpenTurnInIde = useCallback(
    (params: { nodeId: string | null; sessionId: string; turnId: string }) => {
      const nodeId = params.nodeId ?? resolveLastNodeId();
      if (!nodeId) {
        onToast("Không tìm thấy node để mở phiên trong IDE.", "error");
        return;
      }
      navigate(
        `/node/${encodeURIComponent(nodeId)}?session=${encodeURIComponent(params.sessionId)}&turn=${encodeURIComponent(params.turnId)}`,
      );
    },
    [navigate, onToast, resolveLastNodeId],
  );

  const hqHandlers = useMemo(
    () => ({
      onPeek: (target: HqPeekTarget) => setPeekTarget(target),
      onReplyCard: handleReplyCard,
      onDecideApproval: handleDecideApproval,
      onDeployTask: handleDeployTask,
    }),
    [handleDecideApproval, handleDeployTask, handleReplyCard],
  );

  const groupedTurns = useMemo(() => {
    const groups: Array<{ label: string; items: StoredTurn[] }> = [];
    for (const turn of turns) {
      const label = formatDayLabel(turn.startedAt);
      const last = groups[groups.length - 1];
      if (!last || last.label !== label) {
        groups.push({ label, items: [turn] });
      } else {
        last.items.push(turn);
      }
    }
    return groups;
  }, [turns]);

  return (
    <div className="app-viewport-fixed flex flex-col bg-agy-canvas text-zinc-100 overflow-hidden">
      {/* Topbar 44px */}
      <header className="shrink-0 h-11 px-3 md:px-4 flex items-center justify-between gap-2 border-b border-white/[0.06] bg-agy-sidebar">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="/favicon-dark.svg?v=9020028"
            alt=""
            aria-hidden="true"
            className="w-4.5 h-4.5 shrink-0 select-none object-contain"
          />
          <span className="text-[13.5px] font-semibold text-zinc-100 whitespace-nowrap">
            Chief HQ
          </span>
          {chiefSession && (
            <span
              className={`hidden sm:inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-mono truncate max-w-[200px] ${
                streaming
                  ? "bg-coastal-500 text-white"
                  : "bg-zinc-700 text-zinc-100"
              }`}
            >
              {streaming && (
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
              )}
              <span className="truncate">{streaming ? "Đang xử lý…" : chiefSession.model}</span>
            </span>
          )}
          {!wsConnected && (
            <span
              title="Đang kết nối lại…"
              className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0"
            />
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {activeTasks.length > 0 && (
            <span className="hidden md:inline-flex items-center gap-1 rounded-full bg-coastal-500 px-2 py-0.5 text-[10.5px] font-mono tabular-nums font-semibold text-white">
              {activeTasks.length} đang chạy
            </span>
          )}
          {pendingApprovals.length > 0 && (
            <button
              type="button"
              onClick={() => {
                if (window.innerWidth < 768) setMobileRailOpen(true);
                else setRailOpen(true);
              }}
              className="hidden md:inline-flex items-center gap-1 rounded-full bg-amber-400 px-2 py-0.5 text-[10.5px] font-mono tabular-nums font-semibold text-zinc-950 cursor-pointer"
            >
              <ShieldAlert aria-hidden="true" className="w-3 h-3" />
              <span>{pendingApprovals.length} chờ duyệt</span>
            </button>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={archiving || turns.length === 0}
            onClick={() => void handleArchive()}
            title="Dọn ngữ cảnh Chief (lịch sử vẫn giữ nguyên)"
            className="gap-1 px-2.5 hidden sm:inline-flex"
          >
            {archiving ? (
              <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Archive aria-hidden="true" className="w-3.5 h-3.5" />
            )}
            <span>Dọn bàn</span>
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={() => setSettingsOpen(true)}
            title="Cài đặt Đội ngũ HQ"
            aria-label="Cài đặt Đội ngũ HQ"
            className={TOOLBAR_BTN}
          >
            <Settings aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={() => setRailOpen((v) => !v)}
            title={railOpen ? "Ẩn Live Ops" : "Hiện Live Ops"}
            aria-label={railOpen ? "Ẩn Live Ops" : "Hiện Live Ops"}
            className={`hidden md:inline-flex ${TOOLBAR_BTN}`}
          >
            {railOpen ? (
              <PanelRightClose aria-hidden="true" className="w-3.5 h-3.5" />
            ) : (
              <PanelRightOpen aria-hidden="true" className="w-3.5 h-3.5" />
            )}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={handleOpenIde}
            className="gap-1 px-2.5"
          >
            <span className="hidden sm:inline">Studio IDE</span>
            <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
        </div>
      </header>

      {/* Mobile Sticky Status Strip */}
      <button
        type="button"
        onClick={() => setMobileRailOpen(true)}
        className="md:hidden shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-white/[0.06] bg-agy-sidebar/90 text-xs cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-mono tabular-nums font-semibold ${
              activeTasks.length > 0 ? "bg-coastal-500 text-white" : "bg-zinc-700 text-zinc-100"
            }`}
          >
            {activeTasks.length} đang chạy
          </span>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-mono tabular-nums font-semibold ${
              pendingApprovals.length > 0 ? "bg-amber-400 text-zinc-950" : "bg-zinc-700 text-zinc-100"
            }`}
          >
            {pendingApprovals.length} chờ duyệt
          </span>
        </div>
        <span className="text-[11px] text-agy-accent font-medium shrink-0">Live Ops</span>
      </button>

      {/* Main 2-Pane Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Timeline + Composer */}
        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
          <div className="flex-1 min-h-0 overflow-y-auto px-3 md:px-6 py-5">
            <div className="max-w-3xl mx-auto space-y-6">
              {loading ? (
                <div className="flex items-center justify-center py-20 text-zinc-400 gap-2 text-sm">
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-agy-accent" />
                  <span>Đang tải Chief HQ…</span>
                </div>
              ) : setupRequired ? (
                <div className="rounded-3xl border border-white/[0.1] bg-agy-surface p-6 text-center space-y-3">
                  <p className="text-sm font-semibold text-zinc-100">
                    Chưa cấu hình provider tin cậy cho Chief HQ
                  </p>
                  <p className="text-xs text-zinc-400 max-w-md mx-auto leading-relaxed">
                    {setupMessage ??
                      "Chief (L1), Project Lead (L2) và @devops không dùng Muse. Vui lòng cấu hình ít nhất một adapter tin cậy (Codex Official, Antigravity ACP, Anthropic Compat, hoặc OpenAI Compat)."}
                  </p>
                  <Button
                    size="md"
                    variant="primary"
                    onClick={() => setSettingsOpen(true)}
                    className="gap-1.5 font-semibold"
                  >
                    <Settings aria-hidden="true" className="w-4 h-4" />
                    <span>Mở Cài đặt HQ</span>
                  </Button>
                </div>
              ) : turns.length === 0 ? (
                <div className="py-16 text-center space-y-5">
                  <div className="space-y-1.5">
                    <h1 className="text-lg font-semibold text-zinc-100">Chief HQ</h1>
                    <p className="text-xs text-zinc-400 max-w-md mx-auto leading-relaxed">
                      Mày chỉ cần nói việc cần làm. Tao sẽ điều phối Project Lead &amp; Worker từng project, trả Card gọn nhẹ kèm nút Xem kết quả gốc — không làm phình ngữ cảnh.
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    {[
                      "Liệt kê các project đang đăng ký và trạng thái lock",
                      "Cho @devops check tình trạng token-studio hiện tại",
                      "Có tác vụ HQ nào đang chạy hoặc chờ duyệt không?",
                    ].map((starter) => (
                      <Button
                        key={starter}
                        size="sm"
                        variant="secondary"
                        onClick={() => void handleSend(starter)}
                      >
                        {starter}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : (
                groupedTurns.map((group) => (
                  <div key={group.label} className="space-y-5">
                    <div className="flex items-center gap-3">
                      <span className="flex-1 h-px bg-white/[0.06]" />
                      <span className="text-[10.5px] font-medium text-zinc-500 uppercase tracking-wide">
                        {group.label}
                      </span>
                      <span className="flex-1 h-px bg-white/[0.06]" />
                    </div>

                    {group.items.map((turn, idx) => {
                      const isLastGlobal =
                        turn.id === turns[turns.length - 1]?.id;
                      const displayPrompt = stripInternalHeaders(turn.prompt);
                      const isRunning = turn.status === "running" || turn.status === "queued";
                      return (
                        <div key={turn.id ?? idx} className="space-y-3">
                          {/* Owner message */}
                          <div className="flex flex-col items-end gap-1.5">
                            {turn.hqReplyRef && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-agy-elevated px-2.5 py-0.5 text-[10.5px] text-zinc-300 max-w-[85%]">
                                <span className="text-agy-accent">↩</span>
                                <span className="truncate">{turn.hqReplyRef.label}</span>
                              </span>
                            )}
                            <div className="max-w-[88%] rounded-2xl rounded-br-md bg-agy-elevated px-3.5 py-2.5 text-[13.5px] leading-relaxed text-zinc-100 whitespace-pre-wrap break-words">
                              {displayPrompt}
                            </div>
                          </div>

                          {/* Chief response + interactive Cards */}
                          <div className="space-y-2.5 max-w-full">
                            {turn.text.trim() && (
                              <div className="text-[13.5px] leading-relaxed text-zinc-200">
                                <MarkdownView content={turn.text} streaming={isRunning} />
                              </div>
                            )}

                            {isRunning && (
                              <div className="inline-flex items-center gap-2 rounded-full bg-agy-surface border border-white/[0.06] px-2.5 py-1 text-[11px] text-zinc-300">
                                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-agy-accent" />
                                <span>
                                  {activeToolName
                                    ? `Đang gọi ${activeToolName}…`
                                    : "Chief đang suy nghĩ…"}
                                </span>
                              </div>
                            )}

                            {turn.error && (
                              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
                                {turn.error}
                              </div>
                            )}

                            {(() => {
                              const widgets = extractTurnWidgets(turn);
                              if (!widgets.length) return null;
                              return (
                                <TurnWidgetList
                                  turnId={turn.id}
                                  widgets={widgets}
                                  canQuickReply={isLastGlobal && !streaming}
                                  onQuickReply={(p) => void handleSend(p)}
                                  hqHandlers={hqHandlers}
                                />
                              );
                            })()}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
              <div ref={scrollEndRef} />
            </div>
          </div>

          <HqComposer
            projects={projects}
            replyRef={replyRef}
            selectedProjectId={selectedProjectId}
            sending={sending}
            streaming={streaming}
            disabled={setupRequired}
            focusNonce={composerFocusNonce}
            onClearReplyRef={() => setReplyRef(null)}
            onSelectProject={setSelectedProjectId}
            onSend={handleSend}
            onStop={handleStop}
          />
        </main>

        {/* Desktop Right Rail */}
        {railOpen && (
          <aside className="hidden md:flex w-[300px] shrink-0 flex-col border-l border-white/[0.06] bg-agy-sidebar/70 overflow-hidden">
            <HqLiveOpsRail
              pendingApprovals={pendingApprovals}
              activeTasks={activeTasks}
              recentTasks={recentTasks}
              locks={locks}
              projectNameById={projectNameById}
              onDecideApproval={handleDecideApproval}
              onCancelTask={handleCancelTask}
              onPeek={(t) => setPeekTarget(t)}
              onReplyCard={handleReplyCard}
              onReleaseLock={handleReleaseLock}
            />
          </aside>
        )}
      </div>

      {/* Mobile Live Ops Bottom Sheet */}
      {mobileRailOpen && (
        <div
          className="md:hidden fixed inset-0 z-40 flex items-end bg-black/60 backdrop-blur-[2px]"
          onClick={() => setMobileRailOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Live Ops"
        >
          <div
            className="w-full max-h-[82dvh] flex flex-col rounded-t-2xl border-t border-white/[0.1] bg-agy-sidebar overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-white/[0.06]">
              <span className="text-sm font-semibold text-zinc-100">Live Ops</span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Đóng Live Ops"
                onClick={() => setMobileRailOpen(false)}
              >
                <X aria-hidden="true" className="w-4 h-4" />
              </Button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto">
              <HqLiveOpsRail
                pendingApprovals={pendingApprovals}
                activeTasks={activeTasks}
                recentTasks={recentTasks}
                locks={locks}
                projectNameById={projectNameById}
                onDecideApproval={handleDecideApproval}
                onCancelTask={handleCancelTask}
                onPeek={(t) => {
                  setMobileRailOpen(false);
                  setPeekTarget(t);
                }}
                onReplyCard={handleReplyCard}
                onReleaseLock={handleReleaseLock}
              />
            </div>
          </div>
        </div>
      )}

      {/* Answer Peek Sheet */}
      <AnswerPeekSheet
        open={Boolean(peekTarget)}
        target={peekTarget}
        onClose={() => setPeekTarget(null)}
        onOpenInIde={handleOpenTurnInIde}
        onReplyCard={handleReplyCard}
        onDeployTask={(taskId) => void handleDeployTask(taskId)}
      />

      {/* Inline HQ Settings Modal */}
      {settingsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-[2px]"
          onClick={() => setSettingsOpen(false)}
          role="dialog"
          aria-modal="true"
          aria-label="Cài đặt Đội ngũ HQ"
        >
          <div
            className="w-full max-w-3xl max-h-[88dvh] flex flex-col rounded-2xl border border-white/[0.1] bg-agy-sidebar overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.6)]"
            onClick={(e) => e.stopPropagation()}
          >
            <header className="shrink-0 flex items-center justify-between px-4 py-3 border-b border-white/[0.06]">
              <h2 className="text-sm font-semibold text-zinc-100">Đội ngũ HQ &amp; Runbooks</h2>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Đóng"
                onClick={() => setSettingsOpen(false)}
              >
                <X aria-hidden="true" className="w-4 h-4" />
              </Button>
            </header>
            <div className="flex-1 min-h-0 overflow-y-auto p-4">
              <HqSettingsTab
                projects={projects}
                providerModelsCatalog={catalog}
                onToast={onToast}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
