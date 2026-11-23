import {
  isNightDiscountActive,
  type AdapterStatus,
  type SessionContextStats,
  type RemoteNodeSummary,
  type SlashCommandItem,
  type TokenPlanModel,
} from "@studio/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Navigate, Route, Routes, useNavigate, useParams } from "react-router-dom";
import { AddProjectModal } from "./components/AddProjectModal";
import { AuxiliaryDrawer, type DrawerTab } from "./components/AuxiliaryDrawer";
import { ChatCanvas } from "./components/ChatCanvas";
import { LogInspectorModal, type LogInspectorTarget } from "./components/LogInspectorModal";
import { NodesModal } from "./components/NodesModal";
import { TasksDrawer } from "./components/TasksDrawer";
import { ResizeHandle } from "./components/ResizeHandle";
import { SettingsModal, type SettingsTab } from "./components/SettingsModal";
import { StudioSidebar } from "./components/StudioSidebar";
import {
  ToastViewport,
  type NotifyFn,
  type ToastItem,
  type ToastVariant,
} from "./components/ToastViewport";
import { DRAFT_SESSION_ID, useStudioSessions } from "./hooks/useStudioSessions";
import { useVisualViewport } from "./hooks/useVisualViewport";
import { api, initClientToken, type HealthResponse } from "./lib/api";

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
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const dismissTimersRef = useRef<Map<string, number>>(new Map());
  const requestedFile = useMemo(
    () => (initialFile ? { path: initialFile, nonce: 1, sessionId } : null),
    [initialFile, sessionId],
  );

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

  useEffect(() => {
    initClientToken();
    let cancelled = false;
    void api
      .getSession(sessionId)
      .then((res) => {
        if (cancelled) return;
        const s = res.session;
        if (!s.workDirExists) {
          setError(`Thư mục làm việc không còn tồn tại trên đĩa: ${s.workDir}`);
          return;
        }
        const label = s.projectName || s.title || "Workspace";
        setTitle(label);
        setWorkDir(s.workDir);
        setNodeId(s.nodeId ?? null);
        document.title = `${label} — Workspace · K Studio`;
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Không tải được phiên Workspace");
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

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
      <AuxiliaryDrawer
        sessionId={sessionId}
        workDir={workDir}
        nodeId={nodeId}
        fullScreen
        title={title}
        initialTab={initialTab}
        requestedFile={requestedFile}
        onToast={showToast}
      />
      <ToastViewport toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export function App() {
  const [workspaceRoute] = useState(() => {
    initClientToken();
    return readWorkspaceTabParams();
  });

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
      <Route path="/" element={<StudioApp key="vps" workspaceNodeId={null} />} />
      <Route path="/node/:nodeId" element={<NodeWorkspaceRoute />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function NodeWorkspaceRoute() {
  const { nodeId } = useParams<{ nodeId: string }>();
  if (!nodeId) return <Navigate to="/" replace />;
  // key: switching workspace remounts the studio — sessions, drafts and UI
  // state of VPS and remote nodes never bleed into each other.
  return <StudioApp key={`node:${nodeId}`} workspaceNodeId={nodeId} />;
}

function StudioApp({ workspaceNodeId }: { workspaceNodeId: string | null }) {
  useVisualViewport();
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [adapters, setAdapters] = useState<AdapterStatus[]>([]);
  const [models, setModels] = useState<TokenPlanModel[]>([]);
  const [enabledModels, setEnabledModels] = useState<string[] | null>(null);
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
  const [showDrawer, setShowDrawer] = useState(false);
  const [drawerMounted, setDrawerMounted] = useState(false);
  const [drawerVisible, setDrawerVisible] = useState(false);
  const [drawerOpenVisual, setDrawerOpenVisual] = useState(false);
  const [requestedFile, setRequestedFile] = useState<{
    path: string;
    nonce: number;
    sessionId: string;
  } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nodesOpen, setNodesOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("global");
  const [settingsInitialProjectId, setSettingsInitialProjectId] = useState<string | null>(null);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [logsTarget, setLogsTarget] = useState<LogInspectorTarget | null>(null);
  const [turnLlmCounts, setTurnLlmCounts] = useState<Record<string, number>>({});
  const [sessionContextStats, setSessionContextStats] = useState<SessionContextStats | null>(null);
  const [slashCommands, setSlashCommands] = useState<SlashCommandItem[]>([]);
  const [extensionsRevision, setExtensionsRevision] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const dismissTimersRef = useRef<Map<string, number>>(new Map());
  const warnedMissingKeyRef = useRef(false);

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

  const refreshMeta = useCallback(async (refreshModels = false) => {
    const [h, a, m] = await Promise.all([
      api.health(),
      api.adapters(),
      api.models(refreshModels),
    ]);
    setHealth(h);
    setAdapters(a.adapters);
    setModels(m.models);
    setEnabledModels(m.enabledModels ?? null);
    setNightDiscountActive(Boolean(m.nightDiscountActive ?? h.nightDiscountActive));
    if (!h.apiKeyConfigured && !warnedMissingKeyRef.current) {
      warnedMissingKeyRef.current = true;
      showToast(
        "Chưa cấu hình TOKEN_PLAN_API_KEY trên server (env hoặc ~/.config/token-studio/config.json).",
        "warning",
      );
    }
  }, [showToast]);

  const visibleModels = useMemo(() => {
    if (!enabledModels || enabledModels.length === 0) return models;
    const byId = new Map(models.map((m) => [m.id, m]));
    const ordered = enabledModels
      .map((id) => byId.get(id))
      .filter((m): m is TokenPlanModel => Boolean(m));
    return ordered.length > 0 ? ordered : models;
  }, [models, enabledModels]);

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

  const studio = useStudioSessions(showToast, workspaceNodeId);

  const navigate = useNavigate();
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
  useEffect(() => {
    // Nodes may have been created/deleted inside the modal.
    if (!nodesOpen) void refreshNodes();
  }, [nodesOpen, refreshNodes]);

  const handleSelectWorkspace = useCallback(
    (nodeId: string | null) => {
      navigate(nodeId ? `/node/${encodeURIComponent(nodeId)}` : "/");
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
    setShowDrawer((prev) => {
      const next = !prev;
      if (next && window.innerWidth < 1360) {
        setSidebarCollapsed(true);
      }
      return next;
    });
  }, []);

  const openFileInDrawer = useCallback(
    (relPath: string) => {
      setShowDrawer(true);
      if (window.innerWidth < 1360) {
        setSidebarCollapsed(true);
      }
      const ownerId = studio.activeSession?.id;
      if (!ownerId) return;
      setRequestedFile({ path: relPath, nonce: Date.now(), sessionId: ownerId });
    },
    [studio.activeSession?.id],
  );

  // A pending "open this file" request belongs to one session only; drop it when
  // the user switches project/session so it can never be replayed against a
  // different workDir.
  useEffect(() => {
    setRequestedFile(null);
  }, [studio.activeSession?.id]);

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

  const activeSession = studio.activeSession;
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
  const defaultNewModel = health?.defaultModel || visibleModels[0]?.id;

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
  }, [activeSession?.id, completedTurnKey, activeSession?.compactedAt]);

  useEffect(() => {
    let cancelled = false;
    void api
      .getSlashCommands(activeSession?.projectId ?? null)
      .then((res) => {
        if (!cancelled) setSlashCommands(res.commands);
      })
      .catch(() => {
        // ignore transient slash-command lookup errors
      });
    return () => {
      cancelled = true;
    };
  }, [activeSession?.projectId, extensionsRevision]);

  const canShowDrawer = Boolean(
    showDrawer &&
      activeSession &&
      activeSession.id !== DRAFT_SESSION_ID &&
      activeSession.workDirExists,
  );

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

  return (
    <div className="app-viewport-fixed flex bg-agy-canvas text-zinc-100 overflow-hidden">
      {mobileSidebarOpen && (
        <div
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
        initialLoading={studio.initialLoading}
        activeSessionId={studio.activeSessionId}
        runningMap={studio.runningMap}
        unreadMap={studio.unreadMap}
        activityMap={studio.activityMap}
        onSelectSession={(id) => studio.selectSession(id)}
        onCreateConversation={async () => {
          try {
            await studio.createConversation({ model: defaultNewModel });
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : "Failed to create conversation",
              "error",
            );
          }
        }}
        onCreateProjectChat={async (projectId) => {
          try {
            const proj = studio.projects.find((p) => p.id === projectId);
            await studio.createProjectChat(projectId, {
              model: proj?.defaultModel || defaultNewModel,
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
        onRemoveProject={async (projectId) => {
          try {
            await studio.removeProject(projectId, false);
            showToast(
              "Đã gỡ Project khỏi danh sách (các phiên cũ được giữ lại ở Conversations).",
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
            showToast("Đã xóa phiên chat.", "info");
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to delete session", "error");
          }
        }}
        onAbortSession={(id) => studio.abortSession(id)}
        onOpenProjectSettings={(projectId) => {
          setSettingsInitialTab("projects");
          setSettingsInitialProjectId(projectId);
          setSettingsOpen(true);
        }}
        onOpenSettings={() => {
          setSettingsInitialTab("global");
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        onOpenLogs={() => {
          setLogsTarget({ tab: "llm" });
          setLogsOpen(true);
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
        nightDiscountActive={nightDiscountActive}
        runningMap={studio.runningMap}
        draft={activeDraft}
        attachedContext={activeAttached}
        pendingFiles={activePendingFiles}
        isSubmitting={isSubmittingActive}
        showDrawer={showDrawer}
        onToggleDrawer={toggleDrawer}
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
          if (!activeSession) return;
          try {
            await studio.updateSession(activeSession.id, patch);
          } catch (err) {
            showToast(err instanceof Error ? err.message : "Failed to update session", "error");
          }
        }}
        onSendPrompt={(prompt, opts) => {
          if (!activeSession) return;
          void studio.sendPrompt(activeSession.id, prompt, {
            ...opts,
            attachedContext: activeAttached,
          });
        }}
        onAbort={() => {
          if (activeSession) studio.abortSession(activeSession.id);
        }}
        onCreateConversation={async () => {
          try {
            await studio.createConversation({ model: defaultNewModel });
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : "Failed to create conversation",
              "error",
            );
          }
        }}
        onOpenAddProject={() => setAddProjectOpen(true)}
        onOpenSettings={() => {
          setSettingsInitialTab("models");
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        onOpenExtensionsSettings={() => {
          setSettingsInitialTab("skills");
          setSettingsInitialProjectId(null);
          setSettingsOpen(true);
        }}
        slashCommands={slashCommands}
        turnLlmCounts={turnLlmCounts}
        contextStats={sessionContextStats}
        isCompacting={Boolean(activeSession && studio.compactingSessionId === activeSession.id)}
        onCompactSession={async () => {
          if (!activeSession) return false;
          const res = await studio.compactSession(activeSession.id);
          return Boolean(res);
        }}
        queue={activeSession ? studio.queueBySession[activeSession.id] ?? [] : []}
        onSendQueuedNow={(messageId) => {
          if (activeSession) void studio.sendQueuedNow(activeSession.id, messageId);
        }}
        onRemoveQueued={(messageId) => {
          if (activeSession) void studio.removeQueuedMessage(activeSession.id, messageId);
        }}
        onEditQueued={(msg) => {
          if (activeSession) void studio.editQueuedMessage(activeSession.id, msg);
        }}
        onRevertTurn={studio.revertTurn}
        onOpenSessionLogs={() => {
          setLogsTarget({ tab: "llm" });
          setLogsOpen(true);
        }}
        onInspectTurn={(turnId) => {
          setLogsTarget({ tab: "trace", turnId });
          setLogsOpen(true);
        }}
        runningTaskCount={
          activeSession && activeSession.id !== DRAFT_SESSION_ID
            ? (studio.tasksBySession[activeSession.id]?.filter((t) => t.status === "running").length ??
                activeSession.runningTaskCount ??
                0)
            : 0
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
        onOpenTasks={() => {
          if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
            void studio.refreshSessionTasks(activeSession.id);
          }
          setTasksOpen(true);
        }}
        onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
        onNotify={showToast}
      />

      {drawerMounted &&
        activeSession &&
        activeSession.id !== DRAFT_SESSION_ID &&
        activeSession.workDirExists && (
        <>
          {drawerOpenVisual && !isMobile && (
            <ResizeHandle
              ariaLabel="Resize workspace drawer"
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
            aria-hidden={!drawerOpenVisual}
            style={{
              width: isMobile
                ? "100%"
                : (drawerOpenVisual ? `${rightWidth}px` : "0px"),
            }}
            className={`absolute inset-0 z-40 md:relative md:inset-auto md:z-auto shrink-0 h-full overflow-hidden border-l border-white/[0.06] bg-agy-sidebar ${
              isResizingRight
                ? "transition-none"
                : "transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] md:transition-[width]"
            } ${
              isMobile
                ? (drawerOpenVisual ? "translate-x-0" : "translate-x-full pointer-events-none")
                : (drawerOpenVisual ? "translate-x-0" : "pointer-events-none")
            } ${
              !drawerVisible ? "invisible pointer-events-none" : ""
            }`}
          >
            <div
              className={`h-full md:transition-opacity md:duration-150 ${
                drawerOpenVisual
                  ? "opacity-100 pointer-events-auto md:delay-75"
                  : "md:opacity-0 pointer-events-none"
              }`}
            >
              <AuxiliaryDrawer
                sessionId={activeSession.id}
                workDir={activeSession.workDir}
                nodeId={activeSession.nodeId ?? null}
                width={rightWidth}
                visible={drawerOpenVisual}
                requestedFile={requestedFile}
                onAttachContext={(ctx) => studio.addAttachedContext(activeSession.id, ctx)}
                onClose={() => setShowDrawer(false)}
                onToast={showToast}
              />
            </div>
          </div>
        </>
      )}

      <ToastViewport toasts={toasts} onDismiss={dismissToast} />

      <AddProjectModal
        open={addProjectOpen}
        nodeId={workspaceNodeId}
        onClose={() => setAddProjectOpen(false)}
        onToast={showToast}
        onConfirm={async (targetPath, name) => {
          const project = await studio.addProject(targetPath, name, workspaceNodeId);
          await studio.createProjectChat(project.id, { model: defaultNewModel });
          showToast(`Đã thêm project "${project.name}".`, "success");
        }}
      />

      <NodesModal
        open={nodesOpen}
        onClose={() => setNodesOpen(false)}
        onToast={showToast}
        onSelectWorkspace={(nid) => handleSelectWorkspace(nid)}
        onNodesChanged={() => void refreshNodes()}
      />

      <SettingsModal
        open={settingsOpen}
        initialTab={settingsInitialTab}
        initialProjectId={settingsInitialProjectId}
        projects={studio.projects}
        activeProjectId={activeSession?.projectId ?? null}
        adapters={adapters}
        models={models}
        nightDiscountActive={nightDiscountActive}
        onRefreshModels={() => refreshMeta(true)}
        onClose={() => setSettingsOpen(false)}
        onToast={showToast}
        onExtensionsChanged={() => setExtensionsRevision((v) => v + 1)}
        onSaved={async () => {
          await refreshMeta();
          await studio.refreshLists();
          setExtensionsRevision((v) => v + 1);
        }}
      />

      <LogInspectorModal
        open={logsOpen}
        activeSessionId={studio.activeSessionId}
        target={logsTarget}
        onClose={() => setLogsOpen(false)}
        onToast={showToast}
      />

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
        onClose={() => setTasksOpen(false)}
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
    </div>
  );
}
