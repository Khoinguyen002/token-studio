import {
  isNightDiscountActive,
  normalizeEffort,
  toEffectiveEffortSpecFromModel,
  type AdapterStatus,
  type AgyNodeQuota,
  type AgyNodeStatus,
  type AgyOrchestratorConfig,
  type AgyOrchestratorUpdateBody,
  type ClaudeCodeQuota,
  type ClaudeCodeStatus,
  type CodexOpenAiStatus,
  type FleetHubInfo,
  type MuseAuditAlert,
  type MuseAuditSummary,
  type MuseStatus,
  type OpenAiCompatQuota,
  type OpenAiCompatStatus,
  type ProjectRecord,
  type RemoteNodeSummary,
  type ResolvedProviderEnabledModels,
  type SessionContextStats,
  type SessionSummary,
  type SlashCommandItem,
  type StudioEvent,
  type SubagentSummary,
  type TokenPlanModel,
} from "@studio/protocol";
import { Laptop, Loader2, RefreshCw, Server } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, Route, Routes, useNavigate, useParams } from "react-router-dom";
import type { DrawerTab } from "./components/AuxiliaryDrawer";
import { ChatCanvas } from "./components/ChatCanvas";
import { ModalShell } from "./components/ModalShell";
import type { OpenFileOptions } from "./components/chat/formatters";
import type { LogInspectorTarget } from "./components/LogInspectorModal";
import { ResizeHandle } from "./components/ResizeHandle";
import type {
  RuntimeProviderTab,
  SettingsDomainSubTab,
  SettingsTab,
} from "./components/SettingsModal";
import { StudioSidebar } from "./components/StudioSidebar";
import {
  ToastViewport,
  type NotifyFn,
  type ToastItem,
  type ToastVariant,
} from "./components/ToastViewport";
import { Button } from "./components/ui/Button";
import { DRAFT_SESSION_ID, useStudioSessions } from "./hooks/useStudioSessions";
import { useVisualViewport } from "./hooks/useVisualViewport";
import { api, buildWsUrl, initClientToken, type HealthResponse } from "./lib/api";
import {
  formatOrchestratorButtonLabel,
  isAgyOrchestratorModel,
} from "./lib/agy-orchestrator";
import {
  mergeAgyAccountQuotas,
  mergeAgyQuota,
  mergeAgyStatusWithExistingQuotas,
} from "./lib/agy-quota-merge";
import {
  applyEnabledModelOrder,
  buildProviderModelsCatalog,
  collectAgyModels,
  findUnifiedModel,
  normalizeDefaultAdapter,
  resolveEffectiveDefaultSelection,
} from "./lib/defaultModel";
import { lazyWithRetry } from "./lib/lazyWithRetry";
import { syncAccountOrderFromServer } from "./lib/accountOrder";
import { syncPinnedModelsFromServer } from "./lib/pinnedModels";
import { syncProviderOrderFromServer } from "./lib/providerOrder";

const AddProjectModal = lazyWithRetry(() =>
  import("./components/AddProjectModal").then((m) => ({ default: m.AddProjectModal })),
);
const AuxiliaryDrawer = lazyWithRetry(() =>
  import("./components/AuxiliaryDrawer").then((m) => ({ default: m.AuxiliaryDrawer })),
);
const LogInspectorModal = lazyWithRetry(() =>
  import("./components/LogInspectorModal").then((m) => ({ default: m.LogInspectorModal })),
);
const NodesModal = lazyWithRetry(() =>
  import("./components/NodesModal").then((m) => ({ default: m.NodesModal })),
);
const loadSettingsModal = () => import("./components/SettingsModal");
const SettingsModal = lazyWithRetry(() =>
  loadSettingsModal().then((m) => ({ default: m.SettingsModal })),
);
const TasksDrawer = lazyWithRetry(() =>
  import("./components/TasksDrawer").then((m) => ({ default: m.TasksDrawer })),
);
const ChiefHqPage = lazyWithRetry(() =>
  import("./components/hq/ChiefHqPage").then((m) => ({ default: m.ChiefHqPage })),
);

function useOpenedOnce(open: boolean): boolean {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }
  return mounted || open;
}

const LAST_NODE_STORAGE_KEY = "token_studio_last_node";

function useToastQueue() {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const dismissTimersRef = useRef<Map<string, number>>(new Map());

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => {
      const target = prev.find((t) => t.id === id);
      if (!target || target.closing) return prev;
      return prev.map((t) => (t.id === id ? { ...t, closing: true } : t));
    });
    if (dismissTimersRef.current.has(id)) return;
    const timer = window.setTimeout(() => {
      dismissTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 180);
    dismissTimersRef.current.set(id, timer);
  }, []);

  const showToast: NotifyFn = useCallback((message: string, variant: ToastVariant = "info") => {
    const trimmed = message.trim();
    if (!trimmed) return;

    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ttl = variant === "error" ? 6500 : variant === "warning" ? 5200 : 3800;
    setToasts((prev) => {
      if (prev.some((t) => !t.closing && t.message === trimmed && t.variant === variant)) {
        return prev;
      }
      const next = [...prev, { id, message: trimmed, variant, durationMs: ttl }];
      return next.length > 5 ? next.slice(next.length - 5) : next;
    });
  }, []);

  useEffect(() => {
    const timers = dismissTimersRef.current;
    return () => {
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
    };
  }, []);

  return { toasts, showToast, dismissToast };
}

const DEFAULT_LEFT_WIDTH = 264;
const MIN_LEFT_WIDTH = 200;
const MAX_LEFT_WIDTH = 440;
const DEFAULT_RIGHT_WIDTH = 540;
const MIN_RIGHT_WIDTH = 340;
const MIN_CHAT_WIDTH = 360;

function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    if (Number.isFinite(raw) && raw >= min && raw <= max) return raw;
  } catch {
    // ignore
  }
  return fallback;
}

const AGY_STATUS_STORAGE_KEY = "token_studio_agy_status_v1";
const AGY_QUOTA_STORAGE_KEY = "token_studio_agy_quota_v1";
const AGY_STATUS_CLIENT_FRESH_MS = 10 * 60_000;
const AGY_QUOTA_CLIENT_FRESH_MS = 5 * 60_000;
const CODEX_OPENAI_STATUS_STORAGE_KEY = "token_studio_codex_openai_status_v1";
const CODEX_OPENAI_STATUS_CLIENT_FRESH_MS = 10 * 60_000;
const CODEX_OPENAI_QUOTA_CLIENT_FRESH_MS = 5 * 60_000;

function readCachedNodeMap<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, T>;
  } catch {
    return {};
  }
}

function writeCachedNodeMap<T>(
  key: string,
  map: Record<string, T | null>,
  predicate?: (value: T) => boolean,
): void {
  try {
    const clean: Record<string, T> = {};
    for (const [nodeId, value] of Object.entries(map)) {
      if (!value) continue;
      if (predicate && !predicate(value)) continue;
      clean[nodeId] = value;
    }
    localStorage.setItem(key, JSON.stringify(clean));
  } catch {
    // ignore quota / storage errors
  }
}

function readWorkspaceTabParams(): {
  sessionId: string;
  initialTab: DrawerTab;
  initialFile: string | null;
} | null {
  const params = new URLSearchParams(window.location.search);
  if (params.get("view") !== "workspace") return null;
  const sessionId = params.get("sessionId")?.trim();
  if (!sessionId) return null;
  const rawTab = params.get("tab");
  const initialTab: DrawerTab =
    rawTab === "terminal"
      ? "terminal"
      : rawTab === "git" || rawTab === "changes"
        ? "git"
        : rawTab === "subagents"
          ? "subagents"
          : "editor";
  const initialFile = params.get("file")?.trim() || null;
  return { sessionId, initialTab, initialFile };
}

function StandaloneWorkspaceView({
  sessionId,
  initialTab,
  initialFile,
}: {
  sessionId: string;
  initialTab: DrawerTab;
  initialFile: string | null;
}) {
  useVisualViewport();
  const [workDir, setWorkDir] = useState<string | null>(null);
  const [nodeId, setNodeId] = useState<string | null>(null);
  const [title, setTitle] = useState<string>("Workspace");
  const [error, setError] = useState<string | null>(null);
  const [subagents, setSubagents] = useState<SubagentSummary[]>([]);
  const [wsReconnectNonce, setWsReconnectNonce] = useState(0);
  const { toasts, showToast, dismissToast } = useToastQueue();
  const wsRef = useRef<WebSocket | null>(null);
  const rawSubscribersRef = useRef<Set<(ev: StudioEvent) => void>>(new Set());
  const subscribeRawEvents = useCallback((fn: (ev: StudioEvent) => void) => {
    rawSubscribersRef.current.add(fn);
    return () => {
      rawSubscribersRef.current.delete(fn);
    };
  }, []);
  const requestedFile = useMemo(
    () => (initialFile ? { path: initialFile, nonce: 1, sessionId } : null),
    [initialFile, sessionId],
  );

  const refreshSubagents = useCallback(async () => {
    try {
      const res = await api.listSubagents(sessionId);
      setSubagents(res.subagents);
    } catch {
      // ignore transient standalone refresh error
    }
  }, [sessionId]);

  const respondPermission = useCallback(
    (targetSessionId: string, requestId: string, optionId: string, allow: boolean) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        showToast("Mất kết nối WebSocket — chưa gửi được phản hồi quyền.", "warning");
        return;
      }
      ws.send(
        JSON.stringify({
          type: "permission_response",
          sessionId: targetSessionId,
          requestId,
          optionId,
          allow,
        }),
      );
    },
    [showToast],
  );

  useEffect(() => {
    initClientToken();
    let cancelled = false;
    void api
      .getSession(sessionId)
      .then((res) => {
        if (cancelled) return;
        const s = res.session;
        if (!s.workDirExists && initialTab !== "subagents" && (s.subagentCount ?? 0) === 0) {
          setError(`Thư mục làm việc không còn tồn tại trên đĩa: ${s.workDir}`);
          return;
        }
        const label = s.projectName || s.title || "Workspace";
        setTitle(label);
        setWorkDir(s.workDir);
        setNodeId(s.nodeId ?? null);
        document.title = `${label} — Workspace · K Studio`;
        if (s.sessionType !== "sub") {
          void refreshSubagents();
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Không tải được phiên Workspace");
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, initialTab, refreshSubagents]);

  useEffect(() => {
    let closed = false;
    let hadConnected = false;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (closed) return;
      const ws = new WebSocket(buildWsUrl("/ws/agent"));
      wsRef.current = ws;

      ws.onopen = () => {
        const wasReconnect = hadConnected;
        hadConnected = true;
        attempt = 0;
        if (wasReconnect) {
          setWsReconnectNonce((n) => n + 1);
          void refreshSubagents();
        }
      };

      ws.onmessage = (msg) => {
        try {
          const ev = JSON.parse(String(msg.data)) as StudioEvent;
          if (ev.type === "subagent_updated" && ev.parentSessionId === sessionId) {
            setSubagents((prev) => {
              const filtered = prev.filter((s) => s.id !== ev.subagent.id);
              return [ev.subagent, ...filtered].sort((a, b) => {
                const ar = a.status === "running" || a.status === "queued" ? 0 : 1;
                const br = b.status === "running" || b.status === "queued" ? 0 : 1;
                if (ar !== br) return ar - br;
                return b.lastMessageAt - a.lastMessageAt || b.createdAt - a.createdAt;
              });
            });
          }
          for (const sub of rawSubscribersRef.current) {
            sub(ev);
          }
        } catch {
          // ignore malformed event
        }
      };

      ws.onclose = () => {
        if (closed) return;
        const delay = Math.min(8000, 600 * Math.pow(1.6, attempt));
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [sessionId, refreshSubagents]);

  if (error) {
    return (
      <div className="app-viewport-fixed flex flex-col items-center justify-center bg-agy-canvas text-zinc-200 p-6 text-center gap-3">
        <p className="text-sm font-medium text-rose-300">{error}</p>
        <a
          href="/"
          className="px-3.5 py-1.5 rounded-xl bg-agy-surface border border-white/[0.09] hover:bg-agy-elevated text-xs text-zinc-200 transition-colors"
        >
          Về K Studio
        </a>
      </div>
    );
  }

  if (!workDir) {
    return (
      <div className="app-viewport-fixed flex items-center justify-center bg-agy-canvas">
        <span className="agy-shimmer-text text-[13.5px] font-medium">Loading workspace</span>
      </div>
    );
  }

  return (
    <div className="app-viewport-fixed flex bg-agy-canvas text-zinc-100 overflow-hidden">
      <Suspense
        fallback={
          <div className="flex-1 flex items-center justify-center bg-agy-canvas">
            <span className="agy-shimmer-text text-[13.5px] font-medium">Loading workspace</span>
          </div>
        }
      >
        <AuxiliaryDrawer
          sessionId={sessionId}
          workDir={workDir}
          nodeId={nodeId}
          fullScreen
          title={title}
          initialTab={initialTab}
          subagents={subagents}
          subscribeRawEvents={subscribeRawEvents}
          wsReconnectNonce={wsReconnectNonce}
          onRefreshSubagents={() => void refreshSubagents()}
          onRespondPermission={respondPermission}
          requestedFile={requestedFile}
          onToast={showToast}
        />
      </Suspense>
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export function App() {
  const navigate = useNavigate();
  const [workspaceRoute] = useState(() => {
    initClientToken();
    return readWorkspaceTabParams();
  });

  useEffect(() => {
    if (workspaceRoute) return;
    const onMsg = (e: Event) => {
      const raw = String((e as CustomEvent).detail ?? "");
      let u: URL;
      try {
        u = new URL(raw, window.location.origin);
      } catch {
        return;
      }
      if (u.origin !== window.location.origin) return;
      if (u.pathname === "/" && !u.search && window.location.pathname.startsWith("/node/")) return;
      const isSameNodeDeepLink =
        window.location.pathname.startsWith("/node/") &&
        u.pathname === window.location.pathname &&
        u.searchParams.has("session");
      if (isSameNodeDeepLink) return;
      if (u.pathname !== window.location.pathname || u.search !== window.location.search) {
        navigate(`${u.pathname}${u.search}`, {
          replace: u.pathname === window.location.pathname,
        });
      }
    };
    window.addEventListener("studio-open-url", onMsg);
    return () => window.removeEventListener("studio-open-url", onMsg);
  }, [workspaceRoute, navigate]);

  if (workspaceRoute) {
    return (
      <StandaloneWorkspaceView
        sessionId={workspaceRoute.sessionId}
        initialTab={workspaceRoute.initialTab}
        initialFile={workspaceRoute.initialFile}
      />
    );
  }

  return (
    <Routes>
      <Route path="/" element={<HubIndexRoute />} />
      <Route path="/hq" element={<ChiefHqRoute />} />
      <Route path="/node/:nodeId/hq" element={<ChiefHqRoute />} />
      <Route path="/node/:nodeId" element={<NodeWorkspaceRoute />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function ChiefHqRoute() {
  useVisualViewport();
  const { nodeId } = useParams<{ nodeId?: string }>();
  const { toasts, showToast, dismissToast } = useToastQueue();
  const fallbackNodeId = (() => {
    try {
      return window.localStorage.getItem(LAST_NODE_STORAGE_KEY);
    } catch {
      return null;
    }
  })();
  const effectiveRouteNodeId = nodeId ?? fallbackNodeId;
  return (
    <>
      <Suspense
        fallback={
          <div className="app-viewport-fixed flex items-center justify-center bg-agy-canvas text-zinc-400 text-sm">
            Đang tải Chief HQ…
          </div>
        }
      >
        <ChiefHqPage
          key={effectiveRouteNodeId ?? "__default__"}
          routeNodeId={effectiveRouteNodeId}
          onToast={showToast}
        />
      </Suspense>
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}

function HubIndexRoute() {
  useVisualViewport();
  const navigate = useNavigate();
  const { toasts, showToast, dismissToast } = useToastQueue();
  const [loading, setLoading] = useState(true);
  const [nodes, setNodes] = useState<RemoteNodeSummary[]>([]);
  const [hub, setHub] = useState<FleetHubInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nodesOpen, setNodesOpen] = useState(false);

  const loadNodes = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listNodes();
      setNodes(res.nodes);
      setHub(res.hub);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load nodes from sf hub");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadNodes();
  }, [loadNodes]);

  if (loading && nodes.length === 0) {
    return (
      <div className="app-viewport-fixed flex items-center justify-center bg-agy-canvas">
        <span className="agy-shimmer-text text-[13.5px] font-medium">
          Connecting to K Studio Hub
        </span>
      </div>
    );
  }

  if (nodes.length > 0) {
    let lastNodeId: string | null = null;
    try {
      lastNodeId = localStorage.getItem(LAST_NODE_STORAGE_KEY);
    } catch {
      // ignore storage failure
    }
    const target =
      (lastNodeId ? nodes.find((n) => n.id === lastNodeId) : undefined) ??
      nodes.find((n) => n.online && n.isVps) ??
      nodes.find((n) => n.online) ??
      nodes[0]!;
    return <Navigate to={`/node/${encodeURIComponent(target.id)}`} replace />;
  }

  return (
    <div className="app-viewport-fixed flex items-center justify-center bg-agy-canvas text-zinc-100 p-6">
      <div className="max-w-md w-full rounded-2xl border border-white/[0.08] bg-agy-surface p-6 shadow-[0_24px_64px_rgba(0,0,0,0.55)] space-y-5">
        <div className="flex items-start gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-400/25 flex items-center justify-center shrink-0">
            <Server aria-hidden="true" className="w-5 h-5 text-amber-300" />
          </div>
          <div className="space-y-1">
            <h1 className="text-base font-semibold text-zinc-100">
              K Studio Hub — Chưa có node nào kết nối
            </h1>
            <p className="text-xs text-zinc-400 leading-relaxed">
              Mọi workspace đều chạy qua <code className="text-amber-200 font-mono">sf agent</code>{" "}
              trên máy từ xa (VPS, PC, laptop hoặc Mac). Kết nối thiết bị đầu tiên để bắt đầu.
            </p>
          </div>
        </div>

        {(error || (hub && !hub.reachable && hub.error)) && (
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            {error || hub?.error}
          </div>
        )}

        <div className="flex items-center justify-end gap-2.5 pt-1">
          <Button
            variant="secondary"
            size="md"
            onClick={() => void loadNodes()}
            disabled={loading}
            className="gap-1.5"
          >
            <RefreshCw aria-hidden="true" className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            <span>Tải lại</span>
          </Button>
          <Button
            variant="primary"
            size="md"
            onClick={() => setNodesOpen(true)}
            className="gap-1.5 font-semibold"
          >
            <Laptop aria-hidden="true" className="w-3.5 h-3.5" />
            <span>Kết nối thiết bị / Quản lý Nodes</span>
          </Button>
        </div>
      </div>

      {nodesOpen && (
        <Suspense fallback={null}>
          <NodesModal
            open={nodesOpen}
            onClose={() => {
              setNodesOpen(false);
              void loadNodes();
            }}
            onToast={showToast}
            onSelectWorkspace={(nid) => navigate(`/node/${encodeURIComponent(nid)}`)}
            onNodesChanged={() => void loadNodes()}
          />
        </Suspense>
      )}
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

function NodeWorkspaceRoute() {
  const { nodeId } = useParams<{ nodeId: string }>();
  useEffect(() => {
    if (!nodeId) return;
    try {
      localStorage.setItem(LAST_NODE_STORAGE_KEY, nodeId);
    } catch {
      // ignore
    }
  }, [nodeId]);
  if (!nodeId) return <Navigate to="/" replace />;
  // key: switching workspace remounts the studio — sessions, drafts and UI
  // state of each remote node never bleed into each other.
  return <StudioApp key={`node:${nodeId}`} workspaceNodeId={nodeId} />;
}

function StudioApp({ workspaceNodeId }: { workspaceNodeId: string }) {
  useVisualViewport();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [adapters, setAdapters] = useState<AdapterStatus[]>([]);
  const [models, setModels] = useState<TokenPlanModel[]>([]);
  const [enabledModels, setEnabledModels] = useState<string[] | null>(null);
  const [enabledModelsByProvider, setEnabledModelsByProvider] =
    useState<ResolvedProviderEnabledModels | null>(null);
  const [nightDiscountActive, setNightDiscountActive] = useState(() => isNightDiscountActive());
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [isResizingLeft, setIsResizingLeft] = useState(false);
  const [isResizingRight, setIsResizingRight] = useState(false);
  const [leftWidth, setLeftWidth] = useState(() =>
    readStoredWidth("token_studio_left_width", DEFAULT_LEFT_WIDTH, MIN_LEFT_WIDTH, MAX_LEFT_WIDTH),
  );
  const [rightWidth, setRightWidth] = useState(() =>
    readStoredWidth("token_studio_right_width", DEFAULT_RIGHT_WIDTH, MIN_RIGHT_WIDTH, 960),
  );
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth < 768 : false,
  );
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [drawerBySession, setDrawerBySession] = useState<
    Record<string, { open: boolean; tab: DrawerTab }>
  >({});
  const [requestedSubagentId, setRequestedSubagentId] = useState<{
    id: string;
    nonce: number;
    sessionId: string;
  } | null>(null);
  const [drawerMounted, setDrawerMounted] = useState(false);
  const [drawerVisible, setDrawerVisible] = useState(false);
  const [drawerOpenVisual, setDrawerOpenVisual] = useState(false);
  const [requestedFile, setRequestedFile] = useState<{
    path: string;
    nonce: number;
    sessionId: string;
    diff?: boolean;
    startLine?: number;
    endLine?: number;
  } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nodesOpen, setNodesOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("global");
  const [settingsInitialSubTab, setSettingsInitialSubTab] =
    useState<SettingsDomainSubTab>("general");
  const [settingsInitialProvider, setSettingsInitialProvider] =
    useState<RuntimeProviderTab | null>(null);
  const [settingsInitialProjectId, setSettingsInitialProjectId] = useState<string | null>(null);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [tasksFocusId, setTasksFocusId] = useState<string | null>(null);
  const addProjectMounted = useOpenedOnce(addProjectOpen);
  const nodesMounted = useOpenedOnce(nodesOpen);
  const settingsMounted = useOpenedOnce(settingsOpen);
  // SettingsModal is a ~350KB lazy chunk; without prefetch the first click
  // sits on a null Suspense fallback until it downloads/parses. Warm it on
  // idle so opening Settings is instant.
  useEffect(() => {
    let idleId: number | null = null;
    const timer = window.setTimeout(() => {
      if ("requestIdleCallback" in window) {
        idleId = window.requestIdleCallback(() => void loadSettingsModal().catch(() => {}), { timeout: 3000 });
      } else {
        void loadSettingsModal().catch(() => {});
      }
    }, 1500);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== null && "cancelIdleCallback" in window) window.cancelIdleCallback(idleId);
    };
  }, []);
  const logsMounted = useOpenedOnce(logsOpen);
  const tasksMounted = useOpenedOnce(tasksOpen);
  const [logsTarget, setLogsTarget] = useState<LogInspectorTarget | null>(null);
  const [turnLlmCounts, setTurnLlmCounts] = useState<Record<string, number>>({});
  const [sessionContextStats, setSessionContextStats] = useState<SessionContextStats | null>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandItem[]>([]);
  const [slashCommandsLoading, setSlashCommandsLoading] = useState(false);
  const [slashCommandsError, setSlashCommandsError] = useState<string | undefined>(undefined);
  const [extensionsRevision, setExtensionsRevision] = useState(0);
  const slashReqSeqRef = useRef(0);
  const slashLastFetchedAtRef = useRef(0);
  const slashFetchedProjectRef = useRef<string | null | undefined>(undefined);
  const prevWorkspaceRefreshNonceRef = useRef(0);
  const { toasts, showToast, dismissToast } = useToastQueue();
  const metaRevision = useRef(0);
  const refreshMeta = useCallback(async (refreshModels = false) => {
    const revision = ++metaRevision.current;
    const [h, a, m] = await Promise.all([
      api.health(),
      api.adapters(),
      api.models(refreshModels),
    ]);
    if (revision !== metaRevision.current) return;
    setHealth(h);
    setAdapters(a.adapters);
    setModels(m.models);
    setEnabledModels(m.enabledModels ?? null);
    setEnabledModelsByProvider(m.enabledModelsByProvider ?? null);
    syncProviderOrderFromServer(h.providerOrder ?? m.providerOrder);
    syncAccountOrderFromServer(h.accountOrderByProvider ?? m.accountOrderByProvider);
    syncPinnedModelsFromServer(h.pinnedModelsByProvider ?? m.pinnedModelsByProvider);
    setNightDiscountActive(Boolean(m.nightDiscountActive ?? h.nightDiscountActive));
  }, []);

  useEffect(() => {
    const refresh = () => { void refreshMeta().catch(() => showToast("Không tải được thứ tự mới.", "error")); };
    window.addEventListener("studio:order-changed", refresh);
    return () => window.removeEventListener("studio:order-changed", refresh);
  }, [refreshMeta, showToast]);

  const visibleModels = useMemo(
    () => applyEnabledModelOrder(models, enabledModelsByProvider?.codex ?? enabledModels),
    [models, enabledModelsByProvider, enabledModels],
  );

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNightDiscountActive(isNightDiscountActive());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const onResize = () => {
      const mobile = window.innerWidth < 768;
      setIsMobile(mobile);
      if (!mobile) setMobileSidebarOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    initClientToken();
    void refreshMeta().catch((err) => {
      showToast(
        err instanceof Error ? err.message : "Failed to initialize K Studio",
        "error",
      );
    });
  }, [refreshMeta, showToast]);

  const museEventHandlersRef = useRef<{
    onWatchStatus?: (ev: { accountId: string; watch: MuseAuditSummary }) => void;
    onAuditAlert?: (ev: {
      accountId: string;
      accountLabel: string;
      alert: MuseAuditAlert;
      quarantined: boolean;
    }) => void;
  }>({});
  const handleMuseWatchStatusEvent = useCallback(
    (ev: { accountId: string; watch: MuseAuditSummary }) => {
      museEventHandlersRef.current.onWatchStatus?.(ev);
    },
    [],
  );
  const handleMuseAuditAlertEvent = useCallback(
    (ev: {
      accountId: string;
      accountLabel: string;
      alert: MuseAuditAlert;
      quarantined: boolean;
    }) => {
      museEventHandlersRef.current.onAuditAlert?.(ev);
    },
    [],
  );
  const studio = useStudioSessions(showToast, workspaceNodeId, {
    onMuseWatchStatus: handleMuseWatchStatusEvent,
    onMuseAuditAlert: handleMuseAuditAlertEvent,
  });
  const activeSession = studio.activeSession;
  const drawerReqNonceRef = useRef(0);

  const updateSessionDrawer = useCallback(
    (
      sessionId: string | null | undefined,
      updater: (prev: { open: boolean; tab: DrawerTab }) => { open: boolean; tab: DrawerTab },
    ) => {
      if (!sessionId || sessionId === DRAFT_SESSION_ID) return;
      setDrawerBySession((prev) => {
        const current = prev[sessionId] ?? { open: false, tab: "editor" };
        const next = updater(current);
        if (next.open === current.open && next.tab === current.tab) return prev;
        return { ...prev, [sessionId]: next };
      });
    },
    [],
  );

  const activeDrawerSessionId =
    studio.activeSessionId && studio.activeSessionId !== DRAFT_SESSION_ID
      ? studio.activeSessionId
      : null;
  const hydratedDrawerSession =
    activeSession && activeDrawerSessionId && activeSession.id === activeDrawerSessionId
      ? activeSession
      : null;
  const activeDrawerState = hydratedDrawerSession
    ? drawerBySession[hydratedDrawerSession.id]
    : undefined;
  const showDrawer = Boolean(activeDrawerState?.open);
  const activeDrawerTab: DrawerTab = activeDrawerState?.tab ?? "editor";

  const navigate = useNavigate();
  const [focusTurnId, setFocusTurnId] = useState<string | null>(null);
  const selectSessionRef = useRef(studio.selectSession);
  selectSessionRef.current = studio.selectSession;
  useEffect(() => {
    // Deep link from push notifications / Chief HQ: `/node/<id>?session=<sessionId>&turn=<turnId>`.
    const openUrl = (raw: string) => {
      let u: URL;
      try {
        u = new URL(raw, window.location.origin);
      } catch {
        return;
      }
      if (u.origin !== window.location.origin) return;
      if (u.pathname === "/" && !u.search && window.location.pathname.startsWith("/node/")) return;
      const sid = u.searchParams.get("session");
      const tid = u.searchParams.get("turn");
      if (u.pathname === `/node/${encodeURIComponent(workspaceNodeId)}` && sid) {
        selectSessionRef.current(sid);
        if (tid) setFocusTurnId(tid);
      }
    };
    const params = new URLSearchParams(window.location.search);
    const initial = params.get("session");
    const initialTurn = params.get("turn");
    if (initial) {
      selectSessionRef.current(initial);
      if (initialTurn) setFocusTurnId(initialTurn);
      params.delete("session");
      params.delete("turn");
      const qs = params.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
    }
    const onMsg = (e: Event) => openUrl(String((e as CustomEvent).detail ?? ""));
    window.addEventListener("studio-open-url", onMsg);
    return () => window.removeEventListener("studio-open-url", onMsg);
  }, [workspaceNodeId, navigate]);
  const [nodes, setNodes] = useState<RemoteNodeSummary[]>([]);
  const refreshNodes = useCallback(async () => {
    try {
      const res = await api.listNodes();
      setNodes(res.nodes);
    } catch {
      // ignore transient node-list errors
    }
  }, []);
  useEffect(() => {
    void refreshNodes();
    const timer = window.setInterval(() => void refreshNodes(), 30_000);
    return () => window.clearInterval(timer);
  }, [refreshNodes]);

  const [agyStatusByNode, setAgyStatusByNode] = useState<Record<string, AgyNodeStatus | null>>(() =>
    readCachedNodeMap<AgyNodeStatus>(AGY_STATUS_STORAGE_KEY),
  );
  const [agyStatusLoading, setAgyStatusLoading] = useState(false);
  const agyStatusByNodeRef = useRef(agyStatusByNode);
  agyStatusByNodeRef.current = agyStatusByNode;

  const [agyQuotaByNode, setAgyQuotaByNode] = useState<Record<string, AgyNodeQuota | null>>(() =>
    readCachedNodeMap<AgyNodeQuota>(AGY_QUOTA_STORAGE_KEY),
  );
  const [agyQuotaLoading, setAgyQuotaLoading] = useState(false);
  const agyQuotaByNodeRef = useRef(agyQuotaByNode);
  agyQuotaByNodeRef.current = agyQuotaByNode;
  const lastAgyStatusRefreshStartedAtRef = useRef<Record<string, number>>({});
  const agyQuotaInFlightCountRef = useRef(0);
  const agyCachedSyncInFlightRef = useRef<Promise<void> | null>(null);

  const refreshAgyNodeStatus = useCallback(
    async (force = false) => {
      const nodeId = workspaceNodeId;
      if (!nodeId) return;
      lastAgyStatusRefreshStartedAtRef.current[nodeId] = Date.now();
      setAgyStatusLoading(true);
      try {
        const res = await api.getNodeAgyStatus(nodeId, force);
        setAgyStatusByNode((prev) => {
          const fallbackEmail = res.status.authenticated
            ? (res.status.accountEmail ??
               prev[nodeId]?.accountEmail ??
               agyQuotaByNodeRef.current[nodeId]?.accountEmail)
            : undefined;
          const mergedRaw: AgyNodeStatus = fallbackEmail
            ? { ...res.status, accountEmail: fallbackEmail }
            : res.status;
          const merged = mergeAgyStatusWithExistingQuotas(prev[nodeId], mergedRaw);
          const next = { ...prev, [nodeId]: merged };
          writeCachedNodeMap(
            AGY_STATUS_STORAGE_KEY,
            next,
            (s) => s.installed && s.authenticated,
          );
          return next;
        });

        if (!res.status.authenticated) {
          setAgyQuotaByNode((prev) => {
            if (!prev[nodeId]) return prev;
            const next = { ...prev, [nodeId]: null };
            writeCachedNodeMap(AGY_QUOTA_STORAGE_KEY, next, (q) => q.available);
            return next;
          });
        } else if (res.status.tier) {
          const nextTier = res.status.tier;
          setAgyQuotaByNode((prev) => {
            const existing = prev[nodeId];
            if (!existing || !existing.available) return prev;
            if (
              existing.tier?.id === nextTier.id &&
              existing.tier?.name === nextTier.name
            ) {
              return prev;
            }
            const next = { ...prev, [nodeId]: { ...existing, tier: nextTier } };
            writeCachedNodeMap(AGY_QUOTA_STORAGE_KEY, next, (q) => q.available);
            return next;
          });
        }
      } catch {
        // leave previous status intact on transient probe error
      } finally {
        setAgyStatusLoading(false);
      }
    },
    [workspaceNodeId],
  );

  const refreshAgyQuota = useCallback(
    async (force = false, accountId?: string) => {
      const nodeId = workspaceNodeId;
      if (!nodeId) return;
      const reqStartedAt = Date.now();
      const prevStatus = agyStatusByNodeRef.current[nodeId];
      const isHubMode = Boolean(prevStatus?.hubMode);
      const prevQuotaEmail = agyQuotaByNodeRef.current[nodeId]?.accountEmail;
      const prevKnownEmail = prevQuotaEmail ?? prevStatus?.accountEmail;
      agyQuotaInFlightCountRef.current += 1;
      setAgyQuotaLoading(true);
      try {
        const res = isHubMode
          ? await api.getAgyHubQuota(force, accountId ? { accountId } : { all: true })
          : await api.getNodeAgyQuota(nodeId, force, accountId);
        const quotasMap =
          "quotas" in res ? (res.quotas as Record<string, AgyNodeQuota> | undefined) : undefined;
        const primaryQuota = res.quota;
        const accountSwitched = Boolean(
          !isHubMode &&
            primaryQuota.available &&
            primaryQuota.accountEmail &&
            prevKnownEmail &&
            primaryQuota.accountEmail !== prevKnownEmail,
        );
        const latestStatus = agyStatusByNodeRef.current[nodeId];
        const statusRefreshedConcurrently =
          (lastAgyStatusRefreshStartedAtRef.current[nodeId] ?? 0) >= reqStartedAt - 1_000;
        const quotaToStore: AgyNodeQuota =
          primaryQuota.available && !primaryQuota.tier && !accountSwitched && latestStatus?.tier
            ? { ...primaryQuota, tier: latestStatus.tier }
            : primaryQuota;

        if (!accountId || accountId === latestStatus?.defaultAccountId || accountId === latestStatus?.accountId) {
          setAgyQuotaByNode((prev) => {
            const existing = prev[nodeId];
            const merged = mergeAgyQuota(existing, quotaToStore, {
              allowErrorOverwrite: force,
            });
            if (merged === (existing ?? null)) {
              return prev;
            }
            const next = { ...prev, [nodeId]: merged };
            writeCachedNodeMap(AGY_QUOTA_STORAGE_KEY, next, (q) => q.available);
            return next;
          });
        }

        if (isHubMode && (quotasMap || accountId)) {
          setAgyStatusByNode((prev) => {
            const existing = prev[nodeId];
            if (!existing?.accounts?.length) return prev;
            const updatesMap: Record<string, AgyNodeQuota> = quotasMap
              ? { ...quotasMap }
              : accountId
                ? { [accountId]: primaryQuota }
                : {};
            const { accounts: nextAccounts, changed } = mergeAgyAccountQuotas(
              existing.accounts,
              updatesMap,
              { allowErrorOverwrite: force },
            );
            if (!changed) return prev;
            const next = {
              ...prev,
              [nodeId]: { ...existing, accounts: nextAccounts },
            };
            writeCachedNodeMap(
              AGY_STATUS_STORAGE_KEY,
              next,
              (s) => s.installed && s.authenticated,
            );
            return next;
          });
        } else if (accountSwitched) {
          if (statusRefreshedConcurrently) {
            setAgyStatusByNode((prev) => {
              const existing = prev[nodeId];
              if (!existing || existing.accountEmail === primaryQuota.accountEmail) return prev;
              const next = {
                ...prev,
                [nodeId]: { ...existing, accountEmail: primaryQuota.accountEmail },
              };
              writeCachedNodeMap(
                AGY_STATUS_STORAGE_KEY,
                next,
                (s) => s.installed && s.authenticated,
              );
              return next;
            });
          } else {
            // Account changed on node — re-probe models and tier instead of
            // stamping the new email onto the previous account's model list.
            void refreshAgyNodeStatus(true);
          }
        } else if (primaryQuota.available && primaryQuota.accountEmail) {
          setAgyStatusByNode((prev) => {
            const existing = prev[nodeId];
            if (!existing || existing.accountEmail === primaryQuota.accountEmail) return prev;
            const next = {
              ...prev,
              [nodeId]: { ...existing, accountEmail: primaryQuota.accountEmail },
            };
            writeCachedNodeMap(
              AGY_STATUS_STORAGE_KEY,
              next,
              (s) => s.installed && s.authenticated,
            );
            return next;
          });
        } else if (
          !primaryQuota.available &&
          /not logged in|authentication required|sign in/i.test(primaryQuota.error ?? "") &&
          !statusRefreshedConcurrently
        ) {
          void refreshAgyNodeStatus(true);
        }
      } catch {
        // leave previous quota intact on transient error
      } finally {
        agyQuotaInFlightCountRef.current = Math.max(0, agyQuotaInFlightCountRef.current - 1);
        if (agyQuotaInFlightCountRef.current === 0) {
          setAgyQuotaLoading(false);
        }
      }
    },
    [workspaceNodeId, refreshAgyNodeStatus],
  );

  const syncCachedAgyQuotas = useCallback(() => {
    const nodeId = workspaceNodeId;
    if (!nodeId) return;
    const status = agyStatusByNodeRef.current[nodeId];
    if (!status?.hubMode || !status.installed || !status.authenticated) return;
    if (agyCachedSyncInFlightRef.current) return;

    const p = (async () => {
      try {
        const res = await api.getAgyHubCachedQuotas();
        const quotasMap = res.quotas ?? {};
        setAgyStatusByNode((prev) => {
          const existing = prev[nodeId];
          if (!existing?.accounts?.length) return prev;
          const { accounts: nextAccounts, changed } = mergeAgyAccountQuotas(
            existing.accounts,
            quotasMap,
            { allowErrorOverwrite: false },
          );
          if (!changed) return prev;
          const next = {
            ...prev,
            [nodeId]: { ...existing, accounts: nextAccounts },
          };
          writeCachedNodeMap(
            AGY_STATUS_STORAGE_KEY,
            next,
            (s) => s.installed && s.authenticated,
          );
          return next;
        });

        const latestStatus = agyStatusByNodeRef.current[nodeId];
        const primaryId =
          latestStatus?.defaultAccountId ?? latestStatus?.accountId ?? Object.keys(quotasMap)[0];
        const primaryCached = (primaryId ? quotasMap[primaryId] : undefined) ?? res.quota ?? null;
        if (primaryCached) {
          const quotaToStore: AgyNodeQuota =
            primaryCached.available && !primaryCached.tier && latestStatus?.tier
              ? { ...primaryCached, tier: latestStatus.tier }
              : primaryCached;
          setAgyQuotaByNode((prev) => {
            const existing = prev[nodeId];
            const merged = mergeAgyQuota(existing, quotaToStore, {
              allowErrorOverwrite: false,
            });
            if (merged === (existing ?? null)) {
              return prev;
            }
            const next = { ...prev, [nodeId]: merged };
            writeCachedNodeMap(AGY_QUOTA_STORAGE_KEY, next, (q) => q.available);
            return next;
          });
        }
      } catch {
        // Silent cache-only sync never disrupts existing UI state
      }
    })();

    agyCachedSyncInFlightRef.current = p;
    void p.finally(() => {
      if (agyCachedSyncInFlightRef.current === p) {
        agyCachedSyncInFlightRef.current = null;
      }
    });
  }, [workspaceNodeId]);

  const applyAgyOrchestratorToCache = useCallback(
    (orchestrator: AgyOrchestratorConfig, fallbackStatus?: AgyNodeStatus) => {
      setAgyStatusByNode((prev) => {
        const next: Record<string, AgyNodeStatus | null> = {};
        for (const [k, existing] of Object.entries(prev)) {
          next[k] = existing ? { ...existing, orchestrator } : existing;
        }
        if (workspaceNodeId && !next[workspaceNodeId] && fallbackStatus) {
          next[workspaceNodeId] = { ...fallbackStatus, nodeId: workspaceNodeId, orchestrator };
        }
        writeCachedNodeMap(
          AGY_STATUS_STORAGE_KEY,
          next,
          (s) => s.installed && s.authenticated,
        );
        return next;
      });
    },
    [workspaceNodeId],
  );

  useEffect(() => {
    if (!workspaceNodeId) return;
    const cached = agyStatusByNodeRef.current[workspaceNodeId];
    if (
      cached &&
      cached.installed &&
      cached.authenticated &&
      Date.now() - cached.fetchedAt < AGY_STATUS_CLIENT_FRESH_MS
    ) {
      // Cached status is fresh, but sync lightweight hub-wide orchestrator config in case it changed elsewhere
      // (or pre-dates the `orchestrator` field).
      if (cached.hubMode !== false) {
        syncCachedAgyQuotas();
        void api
          .getAgyOrchestrator()
          .then((res) => applyAgyOrchestratorToCache(res.orchestrator))
          .catch(() => {});
      }
      return;
    }
    void refreshAgyNodeStatus(false);
  }, [workspaceNodeId, refreshAgyNodeStatus, applyAgyOrchestratorToCache, syncCachedAgyQuotas]);

  const activeAgyNodeStatus = agyStatusByNode[workspaceNodeId] ?? null;
  const activeAgyTargetAccountId = useMemo(() => {
    if (!activeAgyNodeStatus?.hubMode) return undefined;
    if (
      activeSession?.adapterId === "agy-acp" &&
      activeSession.accountId &&
      activeAgyNodeStatus.accounts?.some((a) => a.id === activeSession.accountId)
    ) {
      return activeSession.accountId;
    }
    return (
      activeAgyNodeStatus.defaultAccountId ??
      activeAgyNodeStatus.accountId ??
      activeAgyNodeStatus.accounts?.[0]?.id
    );
  }, [activeAgyNodeStatus, activeSession?.adapterId, activeSession?.accountId]);

  const handleUpdateAgyOrchestrator = useCallback(
    async (patch: AgyOrchestratorUpdateBody) => {
      try {
        const res = await api.updateAgyOrchestrator(patch);
        applyAgyOrchestratorToCache(res.orchestrator, res.status);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Không thể lưu cấu hình Orchestrator.",
          "error",
        );
        throw err;
      }
    },
    [applyAgyOrchestratorToCache, showToast],
  );
  const activeAgyQuota = agyQuotaByNode[workspaceNodeId] ?? null;

  useEffect(() => {
    if (!workspaceNodeId) return;
    if (!activeAgyNodeStatus?.installed || !activeAgyNodeStatus?.authenticated) return;
    const cached =
      (activeAgyTargetAccountId
        ? activeAgyNodeStatus.accounts?.find((a) => a.id === activeAgyTargetAccountId)?.quota
        : null) ?? agyQuotaByNodeRef.current[workspaceNodeId];
    if (
      cached &&
      cached.available &&
      Date.now() - cached.fetchedAt < AGY_QUOTA_CLIENT_FRESH_MS
    ) {
      return;
    }
    void refreshAgyQuota(false, activeAgyTargetAccountId);
  }, [
    workspaceNodeId,
    activeAgyNodeStatus?.installed,
    activeAgyNodeStatus?.authenticated,
    activeAgyTargetAccountId,
    refreshAgyQuota,
  ]);

  const [codexOpenAiStatus, setCodexOpenAiStatus] = useState<CodexOpenAiStatus | null>(() => {
    try {
      const raw = localStorage.getItem(CODEX_OPENAI_STATUS_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as CodexOpenAiStatus | null;
      if (parsed && typeof parsed === "object" && typeof parsed.fetchedAt === "number") {
        return parsed.login?.status === "pending"
          ? { ...parsed, login: { status: "idle" } }
          : parsed;
      }
      return null;
    } catch {
      return null;
    }
  });
  const codexOpenAiStatusRef = useRef(codexOpenAiStatus);
  codexOpenAiStatusRef.current = codexOpenAiStatus;
  const [codexOpenAiStatusLoading, setCodexOpenAiStatusLoading] = useState(false);
  const [codexOpenAiQuotaLoading, setCodexOpenAiQuotaLoading] = useState(false);

  const persistCodexOpenAiStatus = useCallback((next: CodexOpenAiStatus | null) => {
    try {
      if (!next) {
        localStorage.removeItem(CODEX_OPENAI_STATUS_STORAGE_KEY);
      } else {
        localStorage.setItem(CODEX_OPENAI_STATUS_STORAGE_KEY, JSON.stringify(next));
      }
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const refreshCodexOpenAiStatus = useCallback(
    async (force = false) => {
      setCodexOpenAiStatusLoading(true);
      try {
        const res = await api.getCodexOpenAiStatus(force);
        setCodexOpenAiStatus(res.status);
        persistCodexOpenAiStatus(res.status);
      } catch {
        // ignore background probe failures; explicit refresh in Settings handles UI feedback
      } finally {
        setCodexOpenAiStatusLoading(false);
      }
    },
    [persistCodexOpenAiStatus],
  );

  const refreshCodexOpenAiQuota = useCallback(
    async (force = false, accountId?: string) => {
      setCodexOpenAiQuotaLoading(true);
      try {
        const res = await api.getCodexOpenAiQuota(
          force,
          accountId ? { accountId } : { all: true },
        );
        setCodexOpenAiStatus((prev) => {
          if (!prev) return prev;
          const nextAccounts = prev.accounts?.map((acc) => {
            const updatedQ =
              res.quotas?.[acc.id] ?? (accountId === acc.id ? res.quota : undefined);
            return updatedQ ? { ...acc, quota: updatedQ } : acc;
          });
          const nextPrimaryQuota =
            !accountId || accountId === prev.accountId || accountId === prev.defaultAccountId
              ? res.quota
              : prev.quota;
          const next = {
            ...prev,
            quota: nextPrimaryQuota,
            ...(nextAccounts ? { accounts: nextAccounts } : {}),
          };
          persistCodexOpenAiStatus(next);
          return next;
        });
      } catch {
        // ignore transient quota fetch errors
      } finally {
        setCodexOpenAiQuotaLoading(false);
      }
    },
    [persistCodexOpenAiStatus],
  );

  const [claudeCodeStatus, setClaudeCodeStatus] = useState<ClaudeCodeStatus | null>(null);
  const [claudeCodeStatusLoading, setClaudeCodeStatusLoading] = useState(false);
  const [claudeCodeQuotaLoading, setClaudeCodeQuotaLoading] = useState(false);
  const claudeStatusRevRef = useRef(0);
  const claudeQuotaSeqRef = useRef(0);

  const applyClaudeCodeStatus = useCallback((next: ClaudeCodeStatus) => {
    claudeStatusRevRef.current += 1;
    setClaudeCodeStatus(next);
  }, []);

  const mergeClaudeCodeQuota = useCallback(
    (
      prev: ClaudeCodeStatus | null,
      quota: ClaudeCodeQuota,
      quotas?: Record<string, ClaudeCodeQuota>,
      targetProfileId?: string,
    ): ClaudeCodeStatus | null => {
      if (!prev) return prev;
      const byProfile = new Map<string, ClaudeCodeQuota>();
      for (const [id, q] of Object.entries(quotas ?? {})) {
        if (q) byProfile.set(q.profileId || id, q);
      }
      if (targetProfileId) {
        byProfile.set(targetProfileId, quota);
      } else if (quota.profileId) {
        byProfile.set(quota.profileId, quota);
      }
      const nextProfiles = prev.profiles?.map((profile) => {
        const updated = byProfile.get(profile.id);
        return updated ? { ...profile, quota: updated } : profile;
      });
      const primaryId = prev.profileId ?? prev.defaultProfileId;
      const nextPrimaryQuota =
        (primaryId ? byProfile.get(primaryId) : undefined) ??
        (!targetProfileId || targetProfileId === primaryId ? quota : prev.quota);
      return {
        ...prev,
        quota: nextPrimaryQuota,
        ...(nextProfiles ? { profiles: nextProfiles } : {}),
      };
    },
    [],
  );

  const refreshClaudeCodeQuota = useCallback(
    async (force = false, profileId?: string) => {
      const startStatusRev = claudeStatusRevRef.current;
      const quotaSeq = ++claudeQuotaSeqRef.current;
      setClaudeCodeQuotaLoading(true);
      try {
        const qRes = await api.getClaudeCodeQuota(
          force,
          profileId ? { profileId } : { all: true },
        );
        if (claudeStatusRevRef.current !== startStatusRev) return;
        setClaudeCodeStatus((prev) =>
          mergeClaudeCodeQuota(prev, qRes.quota, qRes.quotas, profileId),
        );
      } catch {
        // ignore transient quota fetch errors
      } finally {
        if (claudeQuotaSeqRef.current === quotaSeq) {
          setClaudeCodeQuotaLoading(false);
        }
      }
    },
    [mergeClaudeCodeQuota],
  );

  const refreshClaudeCodeStatus = useCallback(
    async (force = false) => {
      const startStatusRev = claudeStatusRevRef.current;
      setClaudeCodeStatusLoading(true);
      try {
        const res = await api.getClaudeCodeStatus(force);
        if (claudeStatusRevRef.current !== startStatusRev && !force) return;
        applyClaudeCodeStatus(res.status);
        const appliedRev = claudeStatusRevRef.current;
        const hasConfigured =
          res.status.configured || (res.status.profiles?.some((p) => p.configured) ?? false);
        if (hasConfigured) {
          void api
            .getClaudeCodeQuota(force, { all: true })
            .then((qRes) => {
              if (claudeStatusRevRef.current !== appliedRev) return;
              setClaudeCodeStatus((prev) =>
                mergeClaudeCodeQuota(prev, qRes.quota, qRes.quotas),
              );
            })
            .catch(() => {
              // ignore transient quota fetch errors
            });
        }
      } catch {
        // ignore transient probe errors; explicit refresh in Settings shows feedback
      } finally {
        setClaudeCodeStatusLoading(false);
      }
    },
    [applyClaudeCodeStatus, mergeClaudeCodeQuota],
  );

  useEffect(() => {
    void refreshClaudeCodeStatus(false);
  }, [refreshClaudeCodeStatus]);

  const [openAiCompatStatus, setOpenAiCompatStatus] = useState<OpenAiCompatStatus | null>(null);
  const [openAiCompatStatusLoading, setOpenAiCompatStatusLoading] = useState(false);
  const [openAiCompatQuotaLoading, setOpenAiCompatQuotaLoading] = useState(false);
  const openAiCompatStatusRevRef = useRef(0);
  const openAiCompatQuotaSeqRef = useRef(0);

  const applyOpenAiCompatStatus = useCallback((next: OpenAiCompatStatus) => {
    openAiCompatStatusRevRef.current += 1;
    setOpenAiCompatStatus(next);
  }, []);

  const mergeOpenAiCompatQuota = useCallback(
    (
      prev: OpenAiCompatStatus | null,
      quota: OpenAiCompatQuota,
      quotas?: Record<string, OpenAiCompatQuota>,
      targetProfileId?: string,
    ): OpenAiCompatStatus | null => {
      if (!prev) return prev;
      const byProfile = new Map<string, OpenAiCompatQuota>();
      for (const [id, q] of Object.entries(quotas ?? {})) {
        if (q) byProfile.set(q.profileId || id, q);
      }
      if (targetProfileId) {
        byProfile.set(targetProfileId, quota);
      } else if (quota.profileId) {
        byProfile.set(quota.profileId, quota);
      }
      const nextProfiles = prev.profiles?.map((profile) => {
        const updated = byProfile.get(profile.id);
        return updated ? { ...profile, quota: updated } : profile;
      });
      const primaryId = prev.profileId ?? prev.defaultProfileId;
      const nextPrimaryQuota =
        (primaryId ? byProfile.get(primaryId) : undefined) ??
        (!targetProfileId || targetProfileId === primaryId ? quota : prev.quota);
      return {
        ...prev,
        quota: nextPrimaryQuota,
        ...(nextProfiles ? { profiles: nextProfiles } : {}),
      };
    },
    [],
  );

  const refreshOpenAiCompatQuota = useCallback(
    async (force = false, profileId?: string) => {
      const startStatusRev = openAiCompatStatusRevRef.current;
      const quotaSeq = ++openAiCompatQuotaSeqRef.current;
      setOpenAiCompatQuotaLoading(true);
      try {
        if (profileId) {
          const qRes = await api.getOpenAiCompatQuota(force, { profileId });
          if (openAiCompatStatusRevRef.current !== startStatusRev) return;
          setOpenAiCompatStatus((prev) =>
            mergeOpenAiCompatQuota(prev, qRes.quota, undefined, profileId),
          );
        } else {
          const qRes = await api.getAllOpenAiCompatQuotas(force);
          if (openAiCompatStatusRevRef.current !== startStatusRev) return;
          setOpenAiCompatStatus((prev) =>
            mergeOpenAiCompatQuota(prev, qRes.quota, qRes.quotas, undefined),
          );
        }
      } catch {
        // ignore transient quota fetch errors
      } finally {
        if (openAiCompatQuotaSeqRef.current === quotaSeq) {
          setOpenAiCompatQuotaLoading(false);
        }
      }
    },
    [mergeOpenAiCompatQuota],
  );

  const refreshOpenAiCompatStatus = useCallback(
    async (force = false) => {
      const startStatusRev = openAiCompatStatusRevRef.current;
      setOpenAiCompatStatusLoading(true);
      try {
        const res = await api.getOpenAiCompatStatus(force);
        if (openAiCompatStatusRevRef.current !== startStatusRev && !force) return;
        applyOpenAiCompatStatus(res.status);
        const appliedRev = openAiCompatStatusRevRef.current;
        const hasConfigured =
          res.status.configured || (res.status.profiles?.some((p) => p.configured) ?? false);
        if (hasConfigured) {
          void api
            .getAllOpenAiCompatQuotas(force)
            .then((qRes) => {
              if (openAiCompatStatusRevRef.current !== appliedRev) return;
              setOpenAiCompatStatus((prev) =>
                mergeOpenAiCompatQuota(prev, qRes.quota, qRes.quotas),
              );
            })
            .catch(() => {
              // ignore transient quota fetch errors
            });
        }
      } catch {
        // ignore transient probe errors; explicit refresh in Settings shows feedback
      } finally {
        setOpenAiCompatStatusLoading(false);
      }
    },
    [applyOpenAiCompatStatus, mergeOpenAiCompatQuota],
  );

  useEffect(() => {
    void refreshOpenAiCompatStatus(false);
  }, [refreshOpenAiCompatStatus]);

  const lastCodexLoginNotifRef = useRef<string | null>(null);
  const codexLoginStatus = codexOpenAiStatus?.login.status ?? "idle";
  const codexLoginId = codexOpenAiStatus?.login.loginId ?? "";
  useEffect(() => {
    if (codexLoginStatus !== "pending") return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api.getCodexOpenAiStatus(false);
        if (cancelled) return;
        setCodexOpenAiStatus(res.status);
        persistCodexOpenAiStatus(res.status);
        const st = res.status.login;
        const key = `${st.loginId ?? ""}:${st.status}`;
        if (st.status === "succeeded" && lastCodexLoginNotifRef.current !== key) {
          lastCodexLoginNotifRef.current = key;
          showToast("Đã đăng nhập Codex (ChatGPT) thành công.", "success");
        } else if (st.status === "failed" && lastCodexLoginNotifRef.current !== key) {
          lastCodexLoginNotifRef.current = key;
          showToast(st.error || "Đăng nhập ChatGPT thất bại.", "error");
        }
      } catch {
        // ignore transient polling errors
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [codexLoginStatus, codexLoginId, persistCodexOpenAiStatus, showToast]);

  useEffect(() => {
    const cached = codexOpenAiStatusRef.current;
    const isFresh =
      cached &&
      typeof cached.fetchedAt === "number" &&
      Date.now() - cached.fetchedAt < CODEX_OPENAI_STATUS_CLIENT_FRESH_MS;
    if (!isFresh) {
      void refreshCodexOpenAiStatus(false);
      return;
    }
    if (
      cached.installed &&
      cached.authenticated &&
      (!cached.quota ||
        !cached.quota.available ||
        Date.now() - cached.quota.fetchedAt >= CODEX_OPENAI_QUOTA_CLIENT_FRESH_MS)
    ) {
      void refreshCodexOpenAiQuota(false);
    }
  }, [refreshCodexOpenAiStatus, refreshCodexOpenAiQuota]);

  const [museStatus, setMuseStatus] = useState<MuseStatus | null>(null);
  const refreshMuseStatus = useCallback(() => {
    api
      .museStatus()
      .then((res) => setMuseStatus(res))
      .catch(() => {
        // leave prior status untouched
      });
  }, []);
  useEffect(() => {
    refreshMuseStatus();
  }, [refreshMuseStatus]);
  museEventHandlersRef.current = {
    onWatchStatus: ({ accountId, watch }) => {
      setMuseStatus((prev) => {
        if (!prev) {
          refreshMuseStatus();
          return prev;
        }
        const exists = prev.accounts.some((a) => a.id === accountId);
        if (!exists) {
          refreshMuseStatus();
          return prev;
        }
        return {
          ...prev,
          accounts: prev.accounts.map((a) =>
            a.id === accountId
              ? {
                  ...a,
                  intrusionWatchEnabled:
                    a.transport === "chrome-cdp" ? a.intrusionWatchEnabled : watch.enabled,
                  watch,
                }
              : a,
          ),
        };
      });
      window.dispatchEvent(
        new CustomEvent("studio:muse-watch-event", {
          detail: { type: "watch_status", accountId, watch },
        }),
      );
    },
    onAuditAlert: ({ accountId, accountLabel, alert, quarantined }) => {
      refreshMuseStatus();
      window.dispatchEvent(
        new CustomEvent("studio:muse-watch-event", {
          detail: { type: "audit_alert", accountId, alert, quarantined },
        }),
      );
      const label = accountLabel || accountId;
      const kindMap: Record<MuseAuditAlert["kind"], string> = {
        foreign_thread: "phát hiện thread lạ",
        foreign_main_chat: "tin nhắn lạ trong Main Chat",
        foreign_message: "tin nhắn lạ trong thread",
        thread_deleted: "thread bị xoá bên ngoài",
        thread_archived: "thread bị lưu trữ",
        turn_deleted: "turn hội thoại bị xoá",
        coverage_lost: "mất giám sát xâm nhập",
        queue_overflow: "tràn hàng đợi giám sát",
      };
      const reason = kindMap[alert.kind] ?? alert.kind;
      if (alert.severity === "critical") {
        showToast(
          quarantined
            ? `[Muse · ${label}] Đã khóa cách ly: ${reason}. Mở Cấu hình Muse để mở khóa.`
            : `[Muse · ${label}] Cảnh báo nghiêm trọng: ${reason}.`,
          "error",
        );
      } else {
        showToast(`[Muse · ${label}] Cảnh báo bảo mật: ${reason}.`, "warning");
      }
    },
  };

  const handleSelectWorkspace = useCallback(
    (nodeId: string) => {
      navigate(`/node/${encodeURIComponent(nodeId)}`);
    },
    [navigate],
  );

  const handleWakeNode = useCallback(
    async (node: RemoteNodeSummary) => {
      try {
        const res = await api.nodePower(node.id, { action: "wake" });
        if (!res.ok) {
          showToast(res.error || `Không thể wake ${node.name}`, "error");
          return;
        }
        showToast(
          res.method === "direct-soft-wake"
            ? `${node.name} đã bật lại (soft-wake).`
            : `Đã gửi Magic Packet tới ${node.name} — đang đợi agent online…`,
          "success",
        );
        void refreshNodes();
      } catch (err) {
        showToast(err instanceof Error ? err.message : `Wake ${node.name} failed`, "error");
      }
    },
    [refreshNodes, showToast],
  );

  const toggleDrawer = useCallback(() => {
    if (!hydratedDrawerSession) return;
    const willOpen = !showDrawer;
    updateSessionDrawer(hydratedDrawerSession.id, (curr) => ({
      ...curr,
      open: !curr.open,
    }));
    if (willOpen && window.innerWidth < 1360) {
      setSidebarCollapsed(true);
    }
  }, [hydratedDrawerSession, showDrawer, updateSessionDrawer]);

  const openFileInDrawer = useCallback(
    (relPath: string, opts?: OpenFileOptions) => {
      if (!hydratedDrawerSession) return;
      const ownerId = hydratedDrawerSession.id;
      updateSessionDrawer(ownerId, () => ({ open: true, tab: "editor" }));
      if (window.innerWidth < 1360) {
        setSidebarCollapsed(true);
      }
      setRequestedSubagentId((prev) => (prev?.sessionId === ownerId ? null : prev));
      setRequestedFile({
        path: relPath,
        nonce: ++drawerReqNonceRef.current,
        sessionId: ownerId,
        diff: opts?.diff,
        startLine: opts?.startLine,
        endLine: opts?.endLine,
      });
    },
    [hydratedDrawerSession, updateSessionDrawer],
  );

  const handleResizeLeft = useCallback(
    (deltaX: number) => {
      setLeftWidth((prev) => {
        const rightUsed = showDrawer ? rightWidth : 0;
        const maxAllowed = Math.min(
          MAX_LEFT_WIDTH,
          Math.max(MIN_LEFT_WIDTH, window.innerWidth - rightUsed - MIN_CHAT_WIDTH),
        );
        const next = Math.round(Math.min(maxAllowed, Math.max(MIN_LEFT_WIDTH, prev + deltaX)));
        try {
          localStorage.setItem("token_studio_left_width", String(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [showDrawer, rightWidth],
  );

  const handleResizeRight = useCallback(
    (deltaX: number) => {
      setRightWidth((prev) => {
        const leftUsed = sidebarCollapsed ? 54 : leftWidth;
        const maxAllowed = Math.max(
          MIN_RIGHT_WIDTH,
          Math.min(Math.round(window.innerWidth * 0.72), window.innerWidth - leftUsed - MIN_CHAT_WIDTH),
        );
        const next = Math.round(Math.min(maxAllowed, Math.max(MIN_RIGHT_WIDTH, prev - deltaX)));
        try {
          localStorage.setItem("token_studio_right_width", String(next));
        } catch {
          // ignore
        }
        return next;
      });
    },
    [sidebarCollapsed, leftWidth],
  );

  const isActiveAgyRunning = Boolean(
    activeSession &&
      activeSession.adapterId === "agy-acp" &&
      activeSession.id !== DRAFT_SESSION_ID &&
      studio.runningMap[activeSession.id],
  );
  const wasAgyRunningRef = useRef(false);
  const lastRunningAgyAccountIdRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (isActiveAgyRunning) {
      lastRunningAgyAccountIdRef.current = activeAgyTargetAccountId;
    }
    const prev = wasAgyRunningRef.current;
    wasAgyRunningRef.current = isActiveAgyRunning;
    if (prev && !isActiveAgyRunning && workspaceNodeId) {
      void refreshAgyQuota(false, lastRunningAgyAccountIdRef.current ?? activeAgyTargetAccountId);
    }
  }, [isActiveAgyRunning, workspaceNodeId, activeAgyTargetAccountId, refreshAgyQuota]);
  // Warm the TasksDrawer chunk while idle so the first open never waits on network.
  useEffect(() => {
    if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
      void import("./components/TasksDrawer");
    }
  }, [activeSession?.id]);
  const activeSessionSummary = useMemo(
    () => studio.sessions.find((s) => s.id === studio.activeSessionId) ?? null,
    [studio.sessions, studio.activeSessionId],
  );
  const activeDraft = activeSession ? (studio.drafts[activeSession.id] ?? "") : "";
  const activeAttached = activeSession ? (studio.attachedBySession[activeSession.id] ?? []) : [];
  const activePendingFiles = activeSession
    ? (studio.pendingFilesBySession[activeSession.id] ?? [])
    : [];
  const isSubmittingActive = Boolean(
    activeSession && studio.submittingSessionId === activeSession.id,
  );
  const providerModelsCatalog = useMemo(
    () =>
      buildProviderModelsCatalog({
        tokenPlanModels: models,
        codexOpenAiStatus,
        agyStatus: activeAgyNodeStatus,
        claudeCodeStatus,
        openAiCompatStatus,
        defaultThinkingByProvider: health?.defaultThinkingByProvider ?? null,
      }),
    [
      models,
      codexOpenAiStatus,
      activeAgyNodeStatus,
      claudeCodeStatus,
      openAiCompatStatus,
      health?.defaultThinkingByProvider,
    ],
  );

  const resolveSessionModelLabel = useCallback(
    (s: SessionSummary): string => {
      if (s.adapterId === "muse") return "Muse Web";
      if (!s.model) return "";
      const adapter = normalizeDefaultAdapter(s.adapterId);
      const meta = findUnifiedModel(providerModelsCatalog, adapter, s.model);
      if (adapter === "agy-acp" && isAgyOrchestratorModel(s.model)) {
        return formatOrchestratorButtonLabel(
          activeAgyNodeStatus?.orchestrator,
          collectAgyModels(activeAgyNodeStatus),
          meta?.label ?? s.model,
        );
      }
      return meta?.label ?? s.model;
    },
    [providerModelsCatalog, activeAgyNodeStatus],
  );

  const resolveNewChatDefaults = useCallback(
    (project?: ProjectRecord | null) => {
      const targetNodeId = project?.nodeId ?? workspaceNodeId;
      const resolved = resolveEffectiveDefaultSelection({
        global: health,
        nodeOverride: targetNodeId ? health?.nodeOverrides?.[targetNodeId] : null,
        project,
        fallbackModel: health?.defaultAdapter === "agy-acp"
          ? applyEnabledModelOrder(collectAgyModels(activeAgyNodeStatus), enabledModelsByProvider?.["agy-acp"])[0]?.id
          : health?.defaultAdapter === "codex-openai"
            ? applyEnabledModelOrder(codexOpenAiStatus?.models ?? [], enabledModelsByProvider?.["codex-openai"])[0]?.id
            : health?.defaultAdapter === "claude-code" ? undefined : visibleModels[0]?.id,
        catalog: providerModelsCatalog,
      });
      if (!resolved.model) throw new Error("Provider chưa có model khả dụng. Kiểm tra cài đặt model.");
      const defaultClaudeProfileId =
        health?.accountOrderByProvider?.["claude-code"]?.[0] ??
        claudeCodeStatus?.defaultProfileId ?? claudeCodeStatus?.profileId ?? null;
      const matchedClaudeProfile =
        resolved.adapterId === "claude-code"
          ? (claudeCodeStatus?.profiles?.find(
              (p) =>
                p.id === defaultClaudeProfileId &&
                p.models.some((m) => m.id === resolved.model),
            ) ??
            claudeCodeStatus?.profiles?.find((p) =>
              p.models.some((m) => m.id === resolved.model),
            ) ??
            claudeCodeStatus?.profiles?.find((p) => p.id === defaultClaudeProfileId) ??
            null)
          : null;
      const matchedClaudeModel = matchedClaudeProfile?.models.find(
        (m) => m.id === resolved.model,
      );
      const defaultOpenAiCompatProfileId =
        health?.accountOrderByProvider?.codex?.[0] ??
        openAiCompatStatus?.defaultProfileId ?? openAiCompatStatus?.profileId ?? null;
      const matchedOpenAiCompatProfile =
        resolved.adapterId === "codex"
          ? (openAiCompatStatus?.profiles?.find(
              (p) =>
                p.id === defaultOpenAiCompatProfileId &&
                p.models.some((m) => m.id === resolved.model),
            ) ??
            openAiCompatStatus?.profiles?.find((p) =>
              p.models.some((m) => m.id === resolved.model),
            ) ??
            openAiCompatStatus?.profiles?.find((p) => p.id === defaultOpenAiCompatProfileId) ??
            openAiCompatStatus?.profiles?.[0] ??
            null)
          : null;
      const matchedOpenAiCompatModel = matchedOpenAiCompatProfile?.models.find(
        (m) => m.id === resolved.model,
      );
      const matchedCompatSpec =
        resolved.adapterId === "claude-code" && matchedClaudeModel
          ? toEffectiveEffortSpecFromModel(matchedClaudeModel, {
              engine: "claude-code",
              providerId: matchedClaudeProfile?.providerId,
            })
          : resolved.adapterId === "codex" && matchedOpenAiCompatModel
            ? toEffectiveEffortSpecFromModel(matchedOpenAiCompatModel, {
                engine: "codex",
                providerId: matchedOpenAiCompatProfile?.providerId,
              })
            : null;
      const effectiveThinkingLevel = matchedCompatSpec
        ? !matchedCompatSpec.supported
          ? null
          : resolved.thinkingLevel
            ? (normalizeEffort(resolved.thinkingLevel, matchedCompatSpec, {
                modelId: resolved.model,
                engine: resolved.adapterId === "claude-code" ? "claude-code" : "codex",
                providerId:
                  resolved.adapterId === "claude-code"
                    ? matchedClaudeProfile?.providerId
                    : matchedOpenAiCompatProfile?.providerId,
              }) ?? matchedCompatSpec.defaultLevel)
            : null
        : resolved.thinkingLevel;
      const accountId =
        resolved.adapterId === "agy-acp"
          ? (activeAgyNodeStatus?.defaultAccountId ?? activeAgyNodeStatus?.accountId ?? null)
          : resolved.adapterId === "codex-openai"
            ? (codexOpenAiStatus?.defaultAccountId ?? codexOpenAiStatus?.accountId ?? null)
            : resolved.adapterId === "claude-code"
              ? (matchedClaudeProfile?.id ?? defaultClaudeProfileId)
              : resolved.adapterId === "codex"
                ? (matchedOpenAiCompatProfile?.id ?? defaultOpenAiCompatProfileId)
                : resolved.adapterId === "muse"
                  ? (museStatus?.defaultAccountId ?? museStatus?.accountId ?? null)
                  : null;
      return {
        adapterId: resolved.adapterId,
        accountId: resolved.source === "global"
          ? health?.accountOrderByProvider?.[resolved.adapterId]?.[0] ?? accountId
          : accountId,
        model: resolved.model,
        thinkingLevel: effectiveThinkingLevel,
      };
    },
    [
      workspaceNodeId,
      health,
      visibleModels,
      enabledModelsByProvider,
      activeAgyNodeStatus,
      codexOpenAiStatus,
      providerModelsCatalog,
      activeAgyNodeStatus?.defaultAccountId,
      activeAgyNodeStatus?.accountId,
      codexOpenAiStatus?.defaultAccountId,
      codexOpenAiStatus?.accountId,
      claudeCodeStatus,
      openAiCompatStatus,
      museStatus?.defaultAccountId,
      museStatus?.accountId,
    ],
  );

  useEffect(() => {
    // Before /health lands, keep whatever index.html restored from the
    // localStorage cache — applying the amber default here would flash
    // the darker bronze until the fetch resolves.
    if (!health) return;
    const mode = health.inlineCodeColor ?? "amber";
    const root = document.documentElement;
    root.dataset.codeChip = mode;
    if (mode === "custom") {
      const hex = health?.inlineCodeCustomColor ?? "#cabca5";
      const n = parseInt(hex.slice(1), 16);
      const r = (n >> 16) & 255;
      const g = (n >> 8) & 255;
      const b = n & 255;
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      // Picked hue becomes the chip TEXT color; background is a 12% tint of it
      // (same translucent style as the coastal palette). Too-dark picks are lifted.
      root.style.setProperty(
        "--code-chip-fg",
        lum > 0.35 ? hex : `color-mix(in srgb, ${hex} 45%, white)`,
      );
      root.style.setProperty("--code-chip-bg", `color-mix(in srgb, ${hex} 12%, transparent)`);
    } else {
      root.style.removeProperty("--code-chip-bg");
      root.style.removeProperty("--code-chip-fg");
    }
    // Cache the resolved palette so index.html can restore it before
    // first paint on the next load (no bronze → accent flash while
    // /health is still in flight). Only once health actually arrived,
    // so the pre-load default never overwrites the saved choice.
    if (health) {
      try {
        localStorage.setItem(
          "agy-code-chip",
          JSON.stringify({
            mode,
            fg: root.style.getPropertyValue("--code-chip-fg") || null,
            bg: root.style.getPropertyValue("--code-chip-bg") || null,
          }),
        );
      } catch {
        // Private mode / storage full: flash returns, nothing breaks.
      }
    }
  }, [health, health?.inlineCodeColor, health?.inlineCodeCustomColor]);

  const completedTurnKey = activeSession
    ? `${activeSession.id}:${activeSession.turns.map((t) => `${t.id}:${t.status}`).join(",")}`
    : "";

  useEffect(() => {
    if (!activeSession || activeSession.id === DRAFT_SESSION_ID) {
      setTurnLlmCounts({});
      setSessionContextStats(null);
      return;
    }
    let cancelled = false;
    void Promise.all([
      api.getTurnLlmCounts(activeSession.id),
      api.getSessionContextStats(activeSession.id),
    ])
      .then(([countsRes, statsRes]) => {
        if (!cancelled) {
          setTurnLlmCounts(countsRes.counts);
          setSessionContextStats(statsRes.stats);
        }
      })
      .catch(() => {
        // ignore transient count/stats errors
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession?.id, activeSession?.adapterId, completedTurnKey, activeSession?.compactedAt]);

  const fetchSlashCommands = useCallback(
    async (
      projectId: string | null,
      nodeId: string | null,
      opts?: { refresh?: boolean; clearProjectCommands?: boolean },
    ) => {
      const seq = ++slashReqSeqRef.current;
      slashFetchedProjectRef.current = `${projectId ?? ""}|${nodeId ?? ""}`;
      if (opts?.clearProjectCommands) {
        setSlashCommands((prev) =>
          prev.filter((item) => item.source === "global" || item.source === "builtin"),
        );
      }
      setSlashCommandsLoading(true);
      try {
        const res = await api.getSlashCommands(projectId, { nodeId, refresh: opts?.refresh });
        if (seq !== slashReqSeqRef.current) return;
        setSlashCommands(res.commands);
        setSlashCommandsError(res.projectSkillsError);
        slashLastFetchedAtRef.current = Date.now();
      } catch {
        // ignore transient slash-command lookup errors
      } finally {
        if (seq === slashReqSeqRef.current) {
          setSlashCommandsLoading(false);
        }
      }
    },
    [],
  );

  const activeSessionProjectId = activeSession?.projectId ?? null;
  const activeSessionNodeId = activeSession?.nodeId ?? workspaceNodeId ?? null;
  useEffect(() => {
    const scopeKey = `${activeSessionProjectId ?? ""}|${activeSessionNodeId ?? ""}`;
    const scopeChanged = slashFetchedProjectRef.current !== scopeKey;
    const workspaceRefreshed =
      studio.workspaceRefreshNonce !== prevWorkspaceRefreshNonceRef.current;
    prevWorkspaceRefreshNonceRef.current = studio.workspaceRefreshNonce;

    void fetchSlashCommands(activeSessionProjectId, activeSessionNodeId, {
      refresh: workspaceRefreshed || extensionsRevision > 0,
      clearProjectCommands: scopeChanged,
    });
  }, [
    activeSessionProjectId,
    activeSessionNodeId,
    extensionsRevision,
    studio.workspaceRefreshNonce,
    fetchSlashCommands,
  ]);

  const handleSlashPaletteOpen = useCallback(() => {
    if (!slashCommandsLoading && Date.now() - slashLastFetchedAtRef.current > 10_000) {
      void fetchSlashCommands(activeSessionProjectId, activeSessionNodeId, { refresh: true });
    }
  }, [activeSessionProjectId, activeSessionNodeId, slashCommandsLoading, fetchSlashCommands]);

  const canShowDrawer = Boolean(
    showDrawer &&
      hydratedDrawerSession &&
      (hydratedDrawerSession.workDirExists ||
        activeDrawerTab === "subagents" ||
        (hydratedDrawerSession.subagentCount ?? 0) > 0),
  );
  const effectiveDrawerOpen = drawerOpenVisual && canShowDrawer;

  useEffect(() => {
    if (canShowDrawer) {
      setDrawerMounted(true);
      setDrawerVisible(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => setDrawerOpenVisual(true));
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }
    setDrawerOpenVisual(false);
    const timer = window.setTimeout(() => setDrawerVisible(false), 230);
    return () => window.clearTimeout(timer);
  }, [canShowDrawer]);

  const openSubagentsDrawer = useCallback(
    (subagentId?: string) => {
      if (!hydratedDrawerSession) return;
      const ownerId = hydratedDrawerSession.id;
      updateSessionDrawer(ownerId, () => ({ open: true, tab: "subagents" }));
      setRequestedFile((prev) => (prev?.sessionId === ownerId ? null : prev));
      if (subagentId) {
        setRequestedSubagentId({
          id: subagentId,
          nonce: ++drawerReqNonceRef.current,
          sessionId: ownerId,
        });
      } else {
        setRequestedSubagentId((prev) => (prev?.sessionId === ownerId ? null : prev));
      }
      void studio.refreshSubagents(ownerId);
      if (window.innerWidth < 1360) setSidebarCollapsed(true);
    },
    [hydratedDrawerSession, studio, updateSessionDrawer],
  );

  const openDevOpsSession = useCallback(async () => {
    setMobileSidebarOpen(false);
    try {
      const res = await api.hqDevOpsSession(workspaceNodeId);
      const sessionId = res?.session?.id;
      if (typeof sessionId !== "string" || !sessionId) {
        throw new Error("Không lấy được conversation @devops từ server (backend có thể chưa restart).");
      }
      studio.upsertHqSession(res.session);
      studio.selectSession(sessionId);
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : "Không mở được conversation @devops",
        "error",
      );
    }
  }, [showToast, studio, workspaceNodeId]);

  const openProjectLeadSession = useCallback(
    async (projectId: string) => {
      try {
        const res = await api.hqLeadSession(projectId, workspaceNodeId);
        const sessionId = res?.session?.id;
        if (typeof sessionId !== "string" || !sessionId) {
          throw new Error(
            "Không lấy được conversation Project Lead từ server (backend có thể chưa restart).",
          );
        }
        studio.upsertHqSession(res.session);
        studio.selectSession(sessionId);
        setMobileSidebarOpen(false);
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : "Không mở được conversation Project Lead",
          "error",
        );
      }
    },
    [showToast, studio, workspaceNodeId],
  );

  return (
    <div className="app-viewport-fixed flex bg-agy-canvas text-zinc-100 overflow-hidden">
      {mobileSidebarOpen && (
        <div
          aria-hidden="true"
          className="absolute inset-0 z-40 bg-black/60 backdrop-blur-xs md:hidden"
          onClick={() => setMobileSidebarOpen(false)}
        />
      )}

      <StudioSidebar
        collapsed={sidebarCollapsed}
        width={leftWidth}
        isResizing={isResizingLeft}
        isMobile={isMobile}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onToggleCollapsed={() => setSidebarCollapsed((v) => !v)}
        health={health}
        wsConnected={studio.wsConnected}
        concurrency={studio.concurrency}
        projects={studio.projects}
        sessions={studio.sessions}
        resolveModelLabel={resolveSessionModelLabel}
        initialLoading={studio.initialLoading}
        activeSessionId={studio.activeSessionId}
        runningMap={studio.runningMap}
        unreadMap={studio.unreadMap}
        activityMap={studio.activityMap}
        onSelectSession={(id) => studio.selectSession(id)}
        onPrefetchSession={(id) => studio.prefetchSession(id)}
        onCreateConversation={async () => {
          try {
            await studio.createConversation(resolveNewChatDefaults(null));
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : "Failed to create conversation",
              "error",
            );
          }
        }}
        onCreateProjectChat={async (projectId) => {
          try {
            const proj = studio.projects.find((p) => p.id === projectId) ?? null;
            await studio.createProjectChat(projectId, {
              project: proj ?? undefined,
              ...resolveNewChatDefaults(proj),
            });
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : "Failed to create project chat",
              "error",
            );
          }
        }}
        onOpenAddProject={() => setAddProjectOpen(true)}
        onOpenNodes={() => setNodesOpen(true)}
        hqPendingApprovalsCount={studio.hqPendingApprovalsCount}
        hqSessions={studio.hqSessions}
        activeHqRole={activeSession?.hqRole ?? null}
        activeSessionProjectId={activeSession?.projectId ?? null}
        onOpenDevOps={openDevOpsSession}
        onOpenProjectLead={openProjectLeadSession}
        onRefreshHqSessions={studio.refreshHqSessions}
        onOpenChiefHq={() => {
          setMobileSidebarOpen(false);
          navigate(`/node/${encodeURIComponent(workspaceNodeId)}/hq`);
        }}
        onRemoveProject={async (projectId) => {
          try {
            await studio.removeProject(projectId, false);
            showToast(
              "Đã gỡ project. Phiên cũ vẫn ở Conversations.",
              "info",
            );
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to remove project", "error");
          }
        }}
        onRenameProject={async (projectId, name) => {
          try {
            await studio.renameProject(projectId, name);
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to rename project", "error");
          }
        }}
        onRenameSession={async (id, title) => {
          try {
            await studio.updateSession(id, { title });
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to rename session", "error");
          }
        }}
        onTogglePinSession={async (id, pinned) => {
          try {
            await studio.updateSession(id, { pinned });
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to pin session", "error");
          }
        }}
        onDeleteSession={async (id) => {
          try {
            await studio.deleteSession(id);
            setDrawerBySession((prev) => {
              if (!prev[id]) return prev;
              const next = { ...prev };
              delete next[id];
              return next;
            });
            setRequestedFile((prev) => (prev?.sessionId === id ? null : prev));
            setRequestedSubagentId((prev) => (prev?.sessionId === id ? null : prev));
            showToast("Đã xóa phiên chat.", "info");
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to delete session", "error");
          }
        }}
        onAbortSession={(id) => studio.abortSession(id)}
        onOpenProjectSettings={(projectId) => {
          setSettingsInitialTab("projects");
          setSettingsInitialSubTab("general");
          setSettingsInitialProvider(null);
          setSettingsInitialProjectId(projectId);
          setSettingsOpen(true);
        }}
        onOpenSettings={() => {
          setSettingsInitialTab("global");
          setSettingsInitialSubTab("general");
          setSettingsInitialProvider(null);
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        onOpenLogs={() => {
          setSettingsInitialTab("observability");
          setSettingsInitialSubTab("general");
          setSettingsInitialProvider(null);
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        workspaceNodeId={workspaceNodeId}
        nodes={nodes}
        onSelectWorkspace={handleSelectWorkspace}
        onWakeNode={(n) => void handleWakeNode(n)}
        onToast={showToast}
      />

      {!sidebarCollapsed && !isMobile && (
        <ResizeHandle
          ariaLabel="Resize left sidebar"
          value={leftWidth}
          min={200}
          max={440}
          onResize={handleResizeLeft}
          onDraggingChange={setIsResizingLeft}
          onReset={() => {
            setLeftWidth(DEFAULT_LEFT_WIDTH);
            try {
              localStorage.setItem("token_studio_left_width", String(DEFAULT_LEFT_WIDTH));
            } catch {
              // ignore
            }
          }}
        />
      )}

      <ChatCanvas
        session={activeSession}
        activeSessionSummary={activeSessionSummary}
        isMobile={isMobile}
        initialLoading={studio.initialLoading}
        loading={studio.loadingSession}
        loadingOlderTurns={studio.loadingOlderTurns}
        onLoadOlderTurns={studio.loadOlderTurns}
        projects={studio.projects}
        adapters={adapters}
        models={visibleModels}
        enabledModelsByProvider={enabledModelsByProvider}
        modelOrderByProvider={health?.modelOrderByProvider}
        defaultThinkingByProvider={health?.defaultThinkingByProvider ?? null}
        agyNodeStatus={activeAgyNodeStatus}
        agyNodeStatusLoading={agyStatusLoading}
        onRefreshAgyStatus={() => {
          void refreshAgyNodeStatus(true);
          void refreshAgyQuota(true, activeAgyTargetAccountId);
        }}
        onUpdateAgyOrchestrator={handleUpdateAgyOrchestrator}
        agyQuota={activeAgyQuota}
        agyQuotaLoading={agyQuotaLoading}
        onRefreshAgyQuota={(force, accountId) => void refreshAgyQuota(force, accountId)}
        onSyncCachedAgyQuotas={syncCachedAgyQuotas}
        agyRuntime={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.agyRuntimeBySession[activeSession.id] ?? null)
            : null
        }
        codexOpenAiStatus={codexOpenAiStatus}
        codexOpenAiStatusLoading={codexOpenAiStatusLoading}
        onRefreshCodexOpenAiStatus={(force) => void refreshCodexOpenAiStatus(force ?? true)}
        codexOpenAiQuotaLoading={codexOpenAiQuotaLoading}
        onRefreshCodexOpenAiQuota={(force, accountId) =>
          void refreshCodexOpenAiQuota(force ?? false, accountId)
        }
        claudeCodeStatus={claudeCodeStatus}
        claudeCodeStatusLoading={claudeCodeStatusLoading}
        onRefreshClaudeCodeStatus={(force) => void refreshClaudeCodeStatus(force ?? true)}
        claudeCodeQuotaLoading={claudeCodeQuotaLoading}
        onRefreshClaudeCodeQuota={(force, profileId) =>
          void refreshClaudeCodeQuota(force ?? false, profileId)
        }
        openAiCompatStatus={openAiCompatStatus}
        openAiCompatStatusLoading={openAiCompatStatusLoading}
        onRefreshOpenAiCompatStatus={(force) => void refreshOpenAiCompatStatus(force ?? true)}
        openAiCompatQuotaLoading={openAiCompatQuotaLoading}
        onRefreshOpenAiCompatQuota={(force, profileId) =>
          void refreshOpenAiCompatQuota(force ?? false, profileId)
        }
        museStatus={museStatus}
        onRefreshMuseStatus={refreshMuseStatus}
        nightDiscountActive={nightDiscountActive}
        runningMap={studio.runningMap}
        draft={activeDraft}
        attachedContext={activeAttached}
        pendingFiles={activePendingFiles}
        isSubmitting={isSubmittingActive}
        showDrawer={showDrawer}
        onToggleDrawer={toggleDrawer}
        onOpenTerminal={() => {
          if (!hydratedDrawerSession) return;
          const ownerId = hydratedDrawerSession.id;
          setRequestedFile((prev) => (prev?.sessionId === ownerId ? null : prev));
          setRequestedSubagentId((prev) => (prev?.sessionId === ownerId ? null : prev));
          updateSessionDrawer(ownerId, () => ({ open: true, tab: "terminal" }));
          if (window.innerWidth < 1360) setSidebarCollapsed(true);
        }}
        onOpenFileInDrawer={openFileInDrawer}
        onDraftChange={(val) => {
          if (activeSession) studio.setDraft(activeSession.id, val);
        }}
        onRemoveContext={(idx) => {
          if (activeSession) studio.removeAttachedContext(activeSession.id, idx);
        }}
        onAddFiles={(files) => {
          if (activeSession) studio.addPendingFiles(activeSession.id, files);
        }}
        onRemovePendingFile={(fileId) => {
          if (activeSession) studio.removePendingFile(activeSession.id, fileId);
        }}
        onRenameSession={async (title) => {
          if (!activeSession) return;
          try {
            await studio.updateSession(activeSession.id, { title });
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to rename session", "error");
          }
        }}
        onUpdateSessionPrefs={async (patch) => {
          if (!activeSession) return false;
          try {
            await studio.updateSession(activeSession.id, patch);
            return true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : "Failed to update session";
            if (msg.includes("MUSE_ACCOUNT_NOT_FOUND")) {
              refreshMuseStatus();
            }
            showToast(msg, "error");
            return false;
          }
        }}
        onSendPrompt={(prompt, opts) => {
          if (!activeSession) return;
          void studio.sendPrompt(activeSession.id, prompt, {
            ...opts,
            attachedContext: opts.detached ? [] : activeAttached,
          });
        }}
        onAbort={() => {
          if (activeSession) studio.abortSession(activeSession.id);
        }}
        onRespondPermission={(requestId, optionId, allow) => {
          if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
            studio.respondPermission(activeSession.id, requestId, optionId, allow);
          }
        }}
        onRespondElicitation={(requestId, action, content) => {
          if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
            studio.respondElicitation(activeSession.id, requestId, action, content);
          }
        }}
        onCreateConversation={async () => {
          try {
            await studio.createConversation(resolveNewChatDefaults(null));
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : "Failed to create conversation",
              "error",
            );
          }
        }}
        onOpenAddProject={() => setAddProjectOpen(true)}
        onOpenSettings={(tab, subTab, provider) => {
          setSettingsInitialTab(tab ?? "global");
          setSettingsInitialSubTab(subTab ?? (tab ? "general" : "providers"));
          setSettingsInitialProvider(provider ?? null);
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        onOpenExtensionsSettings={() => {
          const projId = activeSession?.projectId ?? null;
          setSettingsInitialTab(projId ? "projects" : "global");
          setSettingsInitialSubTab("skills");
          setSettingsInitialProvider(null);
          setSettingsInitialProjectId(projId);
          setSettingsOpen(true);
        }}
        slashCommands={slashCommands}
        slashCommandsLoading={slashCommandsLoading}
        slashCommandsError={slashCommandsError}
        onSlashPaletteOpen={handleSlashPaletteOpen}
        turnLlmCounts={turnLlmCounts}
        contextStats={sessionContextStats}
        isCompacting={Boolean(activeSession && studio.compactingSessionId === activeSession.id)}
        onCompactSession={async () => {
          if (!activeSession) return false;
          const res = await studio.compactSession(activeSession.id);
          return Boolean(res);
        }}
        queue={activeSession ? studio.queueBySession[activeSession.id] ?? [] : []}
        todos={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.todosBySession[activeSession.id] ?? [])
            : []
        }
        onUpdateTodo={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (todoId, patch) => studio.updateSessionTodo(activeSession.id, todoId, patch)
            : undefined
        }
        onDeleteTodo={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (todoId) => studio.deleteSessionTodo(activeSession.id, todoId)
            : undefined
        }
        onClearTodos={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (scope) => studio.clearSessionTodos(activeSession.id, scope)
            : undefined
        }
        pendingSendNow={
          activeSession ? studio.pendingSendNowBySession[activeSession.id] ?? null : null
        }
        onSendQueuedNow={(messageId, opts) => {
          if (activeSession) void studio.sendQueuedNow(activeSession.id, messageId, opts);
        }}
        onRemoveQueued={(messageId) => {
          if (activeSession) void studio.removeQueuedMessage(activeSession.id, messageId);
        }}
        onEditQueued={(msg) => {
          if (activeSession) void studio.editQueuedMessage(activeSession.id, msg);
        }}
        onRevertTurn={studio.revertTurn}
        onOpenSessionLogs={() => {
          setSettingsInitialTab("observability");
          setSettingsInitialSubTab("general");
          setSettingsInitialProvider(null);
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        onInspectTurn={(turnId) => {
          setLogsTarget({ tab: "trace", turnId });
          setLogsOpen(true);
        }}
        focusTurnId={focusTurnId}
        onFocusTurnHandled={() => setFocusTurnId(null)}
        runningTaskCount={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.tasksBySession[activeSession.id]?.filter((t) => t.status === "running").length ??
                activeSession.runningTaskCount ??
                0)
            : 0
        }
        tasks={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.tasksBySession[activeSession.id] ?? [])
            : []
        }
        schedules={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.schedulesBySession[activeSession.id] ?? [])
            : []
        }
        activeScheduleCount={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.schedulesBySession[activeSession.id]?.filter((j) => j.status === "active").length ??
                activeSession.activeScheduleCount ??
                0)
            : 0
        }
        wakeupPaused={Boolean(
          activeSession &&
            activeSession.id !== DRAFT_SESSION_ID &&
            studio.wakeupPausedBySession[activeSession.id],
        )}
        onRefreshTasks={() => {
          if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
            void studio.refreshSessionTasks(activeSession.id);
          }
        }}
        onCancelSchedule={async (jobId) => {
          if (!activeSession || activeSession.id === DRAFT_SESSION_ID) return;
          try {
            await studio.cancelScheduledJob(activeSession.id, jobId);
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to cancel schedule", "error");
          }
        }}
        onOpenTasks={(taskId) => {
          if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
            void studio.refreshSessionTasks(activeSession.id);
          }
          setTasksFocusId(taskId ?? null);
          setTasksOpen(true);
        }}
        subagents={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.subagentsBySession[activeSession.id] ?? [])
            : []
        }
        runningSubagentCount={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.subagentsBySession[activeSession.id]?.filter(
                (s) => s.status === "running" || s.status === "queued",
              ).length ??
                activeSession.runningSubagentCount ??
                0)
            : 0
        }
        onRefreshSubagents={() => {
          if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
            void studio.refreshSubagents(activeSession.id);
          }
        }}
        onStopSubagent={async (subId) => {
          if (!activeSession || activeSession.id === DRAFT_SESSION_ID) return;
          try {
            await api.stopSubagent(activeSession.id, subId);
            void studio.refreshSubagents(activeSession.id);
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Không dừng được subagent.", "error");
          }
        }}
        onCloseSubagent={async (subId) => {
          if (!activeSession || activeSession.id === DRAFT_SESSION_ID) return;
          try {
            await api.closeSubagent(activeSession.id, subId);
            void studio.refreshSubagents(activeSession.id);
            showToast("Đã lưu trữ subagent.", "info");
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Không lưu trữ được subagent.", "error");
          }
        }}
        onOpenSubagents={openSubagentsDrawer}
        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        onNotify={showToast}
      />

      {drawerMounted &&
        activeSession &&
        activeSession.id !== DRAFT_SESSION_ID &&
        (activeSession.workDirExists ||
          (drawerBySession[activeSession.id]?.tab ?? "editor") === "subagents" ||
          (activeSession.subagentCount ?? 0) > 0) && (
        <>
          {effectiveDrawerOpen && !isMobile && (
            <ResizeHandle
              ariaLabel="Resize workspace drawer"
              value={rightWidth}
              min={340}
              max={960}
              onResize={handleResizeRight}
              onDraggingChange={setIsResizingRight}
              onReset={() => {
                setRightWidth(DEFAULT_RIGHT_WIDTH);
                try {
                  localStorage.setItem("token_studio_right_width", String(DEFAULT_RIGHT_WIDTH));
                } catch {
                  // ignore
                }
              }}
            />
          )}
          <div
            aria-hidden={!effectiveDrawerOpen}
            inert={!effectiveDrawerOpen}
            style={{
              width: isMobile
                ? "100%"
                : (effectiveDrawerOpen ? `${rightWidth}px` : "0px"),
            }}
            className={`absolute inset-0 z-40 md:relative md:inset-auto md:z-auto shrink-0 h-full overflow-hidden border-l border-white/[0.06] bg-agy-sidebar ${
              isResizingRight
                ? "transition-none"
                : "transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] md:transition-[width]"
            } ${
              isMobile
                ? (effectiveDrawerOpen ? "translate-x-0" : "translate-x-full pointer-events-none")
                : (effectiveDrawerOpen ? "translate-x-0" : "pointer-events-none")
            } ${
              !drawerVisible ? "invisible pointer-events-none" : ""
            }`}
          >
            <div
              className={`h-full md:transition-opacity md:duration-150 ${
                effectiveDrawerOpen
                  ? "opacity-100 pointer-events-auto md:delay-75"
                  : "md:opacity-0 pointer-events-none"
              }`}
            >
              <Suspense
                fallback={
                  <div className="h-full w-full flex items-center justify-center bg-agy-sidebar text-xs text-zinc-500">
                    <span className="agy-shimmer-text font-medium">Loading workspace</span>
                  </div>
                }
              >
                <AuxiliaryDrawer
                  sessionId={activeSession.id}
                  workDir={activeSession.workDir}
                  nodeId={activeSession.nodeId ?? null}
                  width={rightWidth}
                  visible={effectiveDrawerOpen}
                  refreshNonce={studio.workspaceRefreshNonce}
                  activeTab={drawerBySession[activeSession.id]?.tab ?? "editor"}
                  onTabChange={(tab) => {
                    if (hydratedDrawerSession?.id !== activeSession.id) return;
                    updateSessionDrawer(activeSession.id, (curr) => ({ ...curr, tab }));
                  }}
                  requestedSubagentId={
                    hydratedDrawerSession && requestedSubagentId?.sessionId === hydratedDrawerSession.id
                      ? requestedSubagentId
                      : null
                  }
                  onRequestedSubagentHandled={(nonce) =>
                    setRequestedSubagentId((prev) => (prev?.nonce === nonce ? null : prev))
                  }
                  subagents={studio.subagentsBySession[activeSession.id] ?? []}
                  subscribeRawEvents={studio.subscribeRawEvents}
                  wsReconnectNonce={studio.wsReconnectNonce}
                  onRefreshSubagents={() => void studio.refreshSubagents(activeSession.id)}
                  onRespondPermission={studio.respondPermission}
                  onInspectTurn={(turnId) => {
                    setLogsTarget({ tab: "trace", turnId });
                    setLogsOpen(true);
                  }}
                  requestedFile={
                    hydratedDrawerSession && requestedFile?.sessionId === hydratedDrawerSession.id
                      ? requestedFile
                      : null
                  }
                  onRequestedFileHandled={(nonce) =>
                    setRequestedFile((prev) => (prev?.nonce === nonce ? null : prev))
                  }
                  onAttachContext={(ctx) => studio.addAttachedContext(activeSession.id, ctx)}
                  onClose={() => {
                    if (hydratedDrawerSession?.id !== activeSession.id) return;
                    updateSessionDrawer(activeSession.id, (curr) => ({ ...curr, open: false }));
                  }}
                  onToast={showToast}
                />
              </Suspense>
            </div>
          </div>
        </>
      )}

      <ToastViewport toasts={toasts} onDismiss={dismissToast} />

      {addProjectMounted && (
        <Suspense fallback={null}>
          <AddProjectModal
            open={addProjectOpen}
            nodeId={workspaceNodeId}
            onClose={() => setAddProjectOpen(false)}
            onToast={showToast}
            onConfirm={async (targetPath, name) => {
              const project = await studio.addProject(targetPath, name, workspaceNodeId);
              await studio.createProjectChat(project.id, {
                project,
                ...resolveNewChatDefaults(project),
              });
              showToast(`Đã thêm project "${project.name}".`, "success");
            }}
          />
        </Suspense>
      )}

      {nodesMounted && (
        <Suspense fallback={null}>
          <NodesModal
            open={nodesOpen}
            onClose={() => {
              setNodesOpen(false);
              void refreshNodes();
            }}
            onToast={showToast}
            onSelectWorkspace={(nid) => handleSelectWorkspace(nid)}
            onNodesChanged={() => void refreshNodes()}
          />
        </Suspense>
      )}

      {settingsMounted && (
        <Suspense
          fallback={
            <ModalShell
              open={settingsOpen}
              onClose={() => setSettingsOpen(false)}
              ariaLabel="K Studio Settings"
              mobileSize="full"
              panelClassName="sm:max-w-4xl sm:h-[min(660px,86vh)] bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
            >
              <div className="px-4 sm:px-5 pt-3.5 pb-3 border-b border-white/[0.06] flex items-center gap-2 text-sm font-semibold text-zinc-100">
                <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-400" />
                <span>Settings</span>
              </div>
              <div aria-hidden="true" className="flex-1 p-4 sm:p-5 space-y-3">
                <div className="h-9 rounded-full bg-white/[0.04] animate-pulse" />
                <div className="h-4 w-1/3 rounded bg-white/[0.04] animate-pulse" />
                <div className="h-24 rounded-xl bg-white/[0.03] animate-pulse" />
                <div className="h-24 rounded-xl bg-white/[0.03] animate-pulse" />
              </div>
            </ModalShell>
          }
        >
          <SettingsModal
            open={settingsOpen}
            initialTab={settingsInitialTab}
            initialSubTab={settingsInitialSubTab}
            initialProvider={settingsInitialProvider}
            initialProjectId={settingsInitialProjectId}
            projects={studio.projects}
            activeProjectId={activeSession?.projectId ?? null}
            activeSessionId={studio.activeSessionId}
            nodes={nodes}
            adapters={adapters}
            models={models}
            codexOpenAiStatus={codexOpenAiStatus}
            codexOpenAiStatusLoading={codexOpenAiStatusLoading}
            onRefreshCodexOpenAiStatus={(force) => void refreshCodexOpenAiStatus(force ?? true)}
            codexOpenAiQuotaLoading={codexOpenAiQuotaLoading}
            onRefreshCodexOpenAiQuota={(force) => void refreshCodexOpenAiQuota(force ?? false)}
            onCodexOpenAiStatusChange={(next) => {
              setCodexOpenAiStatus(next);
              persistCodexOpenAiStatus(next);
            }}
            agyStatus={activeAgyNodeStatus}
            agyStatusLoading={agyStatusLoading}
            onRefreshAgyStatus={(force) => void refreshAgyNodeStatus(force ?? true)}
            onAgyHubChanged={() => {
              void refreshAgyNodeStatus(false);
              void refreshAgyQuota(false);
            }}
            onAgyOrchestratorChanged={applyAgyOrchestratorToCache}
            claudeCodeStatus={claudeCodeStatus}
            claudeCodeStatusLoading={claudeCodeStatusLoading}
            onRefreshClaudeCodeStatus={(force) => void refreshClaudeCodeStatus(force ?? true)}
            claudeCodeQuotaLoading={claudeCodeQuotaLoading}
            onRefreshClaudeCodeQuota={(force, profileId) =>
              void refreshClaudeCodeQuota(force ?? false, profileId)
            }
            onClaudeCodeStatusChange={applyClaudeCodeStatus}
            openAiCompatStatus={openAiCompatStatus}
            openAiCompatStatusLoading={openAiCompatStatusLoading}
            onRefreshOpenAiCompatStatus={(force) => void refreshOpenAiCompatStatus(force ?? true)}
            openAiCompatQuotaLoading={openAiCompatQuotaLoading}
            onRefreshOpenAiCompatQuota={(force, profileId) =>
              void refreshOpenAiCompatQuota(force ?? false, profileId)
            }
            onOpenAiCompatStatusChange={applyOpenAiCompatStatus}
            nightDiscountActive={nightDiscountActive}
            onRefreshModels={() => refreshMeta(true)}
            onClose={() => {
              setSettingsOpen(false);
              refreshMuseStatus();
            }}
            onOpenDevOps={() => void openDevOpsSession()}
            onToast={showToast}
            onExtensionsChanged={() => setExtensionsRevision((v) => v + 1)}
            onSaved={async () => {
              await refreshMeta();
              await studio.refreshLists();
              setExtensionsRevision((v) => v + 1);
            }}
          />
        </Suspense>
      )}

      {logsMounted && (
        <Suspense fallback={null}>
          <LogInspectorModal
            open={logsOpen}
            activeSessionId={studio.activeSessionId}
            target={logsTarget}
            onClose={() => setLogsOpen(false)}
            onToast={showToast}
          />
        </Suspense>
      )}

      {tasksMounted && (
        <Suspense
          fallback={
            <div role="status" aria-label="Loading tasks" className="app-viewport-fixed z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm">
              <div aria-hidden="true" className="w-6 h-6 mb-10 sm:mb-0 rounded-full border-2 border-zinc-500 border-t-transparent animate-spin" />
            </div>
          }
        >
          <TasksDrawer
            open={tasksOpen}
            sessionId={activeSession && activeSession.id !== DRAFT_SESSION_ID ? activeSession.id : null}
            tasks={
              activeSession && activeSession.id !== DRAFT_SESSION_ID
                ? (studio.tasksBySession[activeSession.id] ?? [])
                : []
            }
            schedules={
              activeSession && activeSession.id !== DRAFT_SESSION_ID
                ? (studio.schedulesBySession[activeSession.id] ?? [])
                : []
            }
            wakeupPaused={
              activeSession && activeSession.id !== DRAFT_SESSION_ID
                ? (studio.wakeupPausedBySession[activeSession.id] ?? null)
                : null
            }
            initialTaskId={tasksFocusId}
            onClose={() => {
              setTasksOpen(false);
              setTasksFocusId(null);
            }}
            onRefresh={async () => {
              if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
                await studio.refreshSessionTasks(activeSession.id);
              }
            }}
            onKillTask={async (taskId) => {
              if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
                await studio.killBackgroundTask(activeSession.id, taskId);
              }
            }}
            onSendInput={async (taskId, input) => {
              await studio.sendBackgroundTaskInput(taskId, input);
            }}
            onCancelSchedule={async (jobId) => {
              if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
                await studio.cancelScheduledJob(activeSession.id, jobId);
              }
            }}
            onResumeWakeups={async () => {
              if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
                await studio.resumeSessionWakeups(activeSession.id);
              }
            }}
            onToast={showToast}
          />
        </Suspense>
      )}
    </div>
  );
}
