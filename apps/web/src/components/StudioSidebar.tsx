import type {
  ActiveSessionRuntimeSummary,
  ProjectRecord,
  SessionSummary,
} from "@studio/protocol";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FolderPlus,
  Loader2,
  MessageSquare,
  MoonStar,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Settings,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { UnreadStatus } from "../hooks/useStudioSessions";
import type { HealthResponse } from "../lib/api";
import type { NotifyFn } from "./ToastViewport";

interface StudioSidebarProps {
  collapsed: boolean;
  width: number;
  isResizing?: boolean;
  isMobile?: boolean;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  onToggleCollapsed: () => void;
  health: HealthResponse | null;
  wsConnected: boolean;
  concurrency: { active: number; queued: number; max: number };
  projects: ProjectRecord[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  runningMap: Record<string, ActiveSessionRuntimeSummary>;
  unreadMap: Record<string, UnreadStatus>;
  onSelectSession: (id: string) => void;
  onCreateConversation: () => Promise<void>;
  onCreateProjectChat: (projectId: string) => Promise<void>;
  onOpenAddProject: () => void;
  onRemoveProject: (projectId: string) => Promise<void>;
  onRenameSession: (id: string, title: string) => Promise<void>;
  onTogglePinSession: (id: string, pinned: boolean) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
  onAbortSession: (id: string) => void;
  onOpenProjectSettings: (projectId: string) => void;
  onOpenSettings: () => void;
  onOpenLogs: () => void;
  onToast?: NotifyFn;
}

interface SessionMenuState {
  rowKey: string;
  sessionId: string;
  anchorRect: DOMRect;
  triggerEl: HTMLButtonElement;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d`;
  return new Date(ts).toLocaleDateString();
}

function StudioMark({ className = "w-5 h-5" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <defs>
        <linearGradient id="agy-mark-grad" x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fde68a" />
          <stop offset="50%" stopColor="#f59e0b" />
          <stop offset="100%" stopColor="#d97706" />
        </linearGradient>
      </defs>
      <path
        d="M12 3.2L19.6 18.8C19.9 19.4 19.3 20 18.7 19.7L13.2 16.9C12.4 16.5 11.6 16.5 10.8 16.9L5.3 19.7C4.7 20 4.1 19.4 4.4 18.8L12 3.2Z"
        stroke="url(#agy-mark-grad)"
        strokeWidth="1.8"
        strokeLinejoin="round"
        fill="url(#agy-mark-grad)"
        fillOpacity="0.16"
      />
    </svg>
  );
}

export function StudioSidebar({
  collapsed,
  width,
  isResizing = false,
  isMobile = false,
  mobileOpen = false,
  onCloseMobile,
  onToggleCollapsed,
  health,
  wsConnected,
  concurrency,
  projects,
  sessions,
  activeSessionId,
  runningMap,
  unreadMap,
  onSelectSession,
  onCreateConversation,
  onCreateProjectChat,
  onOpenAddProject,
  onRemoveProject,
  onRenameSession,
  onTogglePinSession,
  onDeleteSession,
  onAbortSession,
  onOpenProjectSettings,
  onOpenSettings,
  onOpenLogs,
  onToast,
}: StudioSidebarProps) {
  const [recentOpen, setRecentOpen] = useState(true);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [openMenu, setOpenMenu] = useState<SessionMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const handleCreateConversation = async () => {
    onCloseMobile?.();
    await onCreateConversation();
  };

  const handleCreateProjectChat = async (projectId: string) => {
    onCloseMobile?.();
    await onCreateProjectChat(projectId);
  };

  const handleOpenAddProject = () => {
    onCloseMobile?.();
    onOpenAddProject();
  };

  const handleOpenSettings = () => {
    onCloseMobile?.();
    onOpenSettings();
  };

  const handleOpenProjectSettings = (projectId: string) => {
    onCloseMobile?.();
    onOpenProjectSettings(projectId);
  };

  const handleOpenLogs = () => {
    onCloseMobile?.();
    onOpenLogs();
  };

  const menuSession = useMemo(
    () => (openMenu ? (sessions.find((s) => s.id === openMenu.sessionId) ?? null) : null),
    [openMenu, sessions],
  );

  useEffect(() => {
    if (collapsed && openMenu) {
      setOpenMenu(null);
    }
  }, [collapsed, openMenu]);

  useEffect(() => {
    if (openMenu && !menuSession) {
      setOpenMenu(null);
    }
  }, [openMenu, menuSession]);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || openMenu.triggerEl.contains(target)) {
        return;
      }
      setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    const onResize = () => setOpenMenu(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [openMenu]);

  useLayoutEffect(() => {
    if (!openMenu) {
      setMenuPos(null);
      return;
    }
    const gap = 8;
    const margin = 8;
    const rect = menuRef.current?.getBoundingClientRect();
    const menuWidth = rect?.width ?? 176;
    const menuHeight = rect?.height ?? 180;

    let left = openMenu.anchorRect.right + gap;
    if (left + menuWidth > window.innerWidth - margin) {
      left = Math.max(margin, openMenu.anchorRect.left - menuWidth - gap);
    }
    const top = Math.max(
      margin,
      Math.min(openMenu.anchorRect.top - 4, window.innerHeight - menuHeight - margin),
    );
    setMenuPos({ top, left });
  }, [openMenu, menuSession?.id, Boolean(menuSession && runningMap[menuSession.id])]);

  const runningSessions = useMemo(
    () => sessions.filter((s) => Boolean(runningMap[s.id])),
    [sessions, runningMap],
  );

  const recentSessions = useMemo(
    () =>
      [...sessions]
        .sort((a, b) => b.lastMessageAt - a.lastMessageAt)
        .slice(0, 5),
    [sessions],
  );

  const conversationSessions = useMemo(
    () => sessions.filter((s) => s.kind === "conversation"),
    [sessions],
  );

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, SessionSummary[]>();
    for (const s of sessions) {
      if (s.kind === "project" && s.projectId) {
        const list = map.get(s.projectId) ?? [];
        list.push(s);
        map.set(s.projectId, list);
      }
    }
    return map;
  }, [sessions]);

  const startRename = (s: SessionSummary, rowKey: string) => {
    setEditingKey(rowKey);
    setDraftTitle(s.title);
  };

  const commitRename = async (id: string) => {
    const next = draftTitle.trim();
    setEditingKey(null);
    if (!next) return;
    await onRenameSession(id, next);
  };

  const handleCopySessionId = async (id: string) => {
    const ok = await copyTextToClipboard(id);
    if (ok) {
      onToast?.(`Đã copy ID: ${id}`, "success");
    } else {
      onToast?.("Không thể copy ID đoạn chat.", "error");
    }
  };

  const renderSessionRow = (
    s: SessionSummary,
    options: { sectionKey: string; showOriginBadge?: boolean },
  ) => {
    const rowKey = `${options.sectionKey}:${s.id}`;
    const isActive = s.id === activeSessionId;
    const isMenuOpen = openMenu?.rowKey === rowKey;
    const rt = runningMap[s.id];
    const unread = unreadMap[s.id];

    if (editingKey === rowKey) {
      return (
        <div
          key={rowKey}
          className="px-2 py-1 flex items-center gap-1 rounded-lg bg-agy-elevated border border-amber-400/50"
        >
          <input
            autoFocus
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitRename(s.id);
              if (e.key === "Escape") setEditingKey(null);
            }}
            className="flex-1 min-w-0 bg-transparent text-xs text-zinc-100 focus:outline-none"
          />
          <button
            type="button"
            onClick={() => void commitRename(s.id)}
            aria-label="Save title"
            className="p-0.5 text-emerald-400 hover:text-emerald-300"
          >
            <Check className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => setEditingKey(null)}
            aria-label="Cancel rename"
            className="p-0.5 text-zinc-500 hover:text-zinc-300"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      );
    }

    return (
      <div
        key={rowKey}
        role="button"
        tabIndex={0}
        onClick={() => {
          onSelectSession(s.id);
          onCloseMobile?.();
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectSession(s.id);
            onCloseMobile?.();
          }
        }}
        className={`group relative px-2.5 rounded-lg cursor-pointer flex items-center gap-2 transition-colors duration-150 ${
          options.showOriginBadge ? "py-1.5 min-h-[44px] md:min-h-[46px]" : "h-8 md:h-9"
        } ${
          isActive
            ? "bg-white/[0.085] text-zinc-50 font-medium"
            : isMenuOpen
              ? "bg-white/[0.06] text-zinc-100"
              : "text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.045]"
        }`}
      >
        <div className="shrink-0 flex items-center justify-center w-3.5 h-3.5">
          {rt ? (
            <Loader2 className="w-3.5 h-3.5 text-amber-400 animate-spin" />
          ) : unread === "error" ? (
            <span className="w-2 h-2 rounded-full bg-rose-400" title="Finished with error" />
          ) : unread === "completed" ? (
            <span className="w-2 h-2 rounded-full bg-amber-400" title="Completed" />
          ) : s.pinned ? (
            <Pin className="w-3 h-3 text-amber-400/90" />
          ) : (
            <MessageSquare
              className={`w-3.5 h-3.5 ${isActive ? "text-zinc-300" : "text-zinc-500"}`}
            />
          )}
        </div>

        <div className="flex-1 min-w-0">
          <div className="text-[12.5px] md:text-[13.5px] truncate leading-snug">{s.title}</div>
          {options.showOriginBadge && (
            <div className="flex items-center gap-1.5 mt-0.5 text-[10.5px] md:text-[11px] text-zinc-500">
              <span className="truncate max-w-28">
                {s.kind === "project" ? (s.projectName ?? "Project") : "Conversation"}
              </span>
              <span>·</span>
              <span>{formatRelativeTime(s.lastMessageAt)}</span>
            </div>
          )}
        </div>

        {!options.showOriginBadge && !rt && (
          <span
            className={`text-[10.5px] text-zinc-600 shrink-0 tabular-nums transition-opacity duration-150 ${
              isMenuOpen ? "opacity-0" : "group-hover:opacity-0 group-focus-within:opacity-0"
            }`}
          >
            {formatRelativeTime(s.lastMessageAt)}
          </span>
        )}

        <button
          type="button"
          title="Actions"
          aria-label="Conversation actions"
          aria-haspopup="menu"
          aria-expanded={isMenuOpen}
          onClick={(e) => {
            e.stopPropagation();
            if (isMenuOpen) {
              setOpenMenu(null);
              return;
            }
            const triggerEl = e.currentTarget;
            setOpenMenu({
              rowKey,
              sessionId: s.id,
              anchorRect: triggerEl.getBoundingClientRect(),
              triggerEl,
            });
          }}
          className={`absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 sm:p-1 rounded-md border shadow-sm transition-all duration-150 ${
            isMenuOpen
              ? "opacity-100 pointer-events-auto bg-agy-elevated border-white/[0.14] text-zinc-100"
              : "opacity-80 sm:opacity-0 pointer-events-auto sm:pointer-events-none group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:opacity-100 group-focus-within:pointer-events-auto bg-agy-elevated/95 backdrop-blur-xs border-white/[0.06] text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.1]"
          }`}
        >
          <MoreVertical className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  };

  return (
    <aside
      style={{ width: isMobile ? "min(320px, 86vw)" : `${collapsed ? 54 : width}px` }}
      className={`fixed inset-y-0 left-0 z-50 md:relative md:inset-auto md:z-auto shrink-0 h-full bg-agy-sidebar border-r border-white/[0.06] overflow-hidden select-none shadow-2xl md:shadow-none transition-transform duration-200 ease-out md:transition-[width] pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] ${
        mobileOpen ? "translate-x-0" : "-translate-x-full md:translate-x-0"
      } ${
        isResizing
          ? "md:transition-none"
          : "md:transition-[width] md:duration-200 md:ease-[cubic-bezier(0.22,1,0.36,1)]"
      }`}
    >
      {/* Collapsed Icon Rail */}
      <div
        aria-hidden={!collapsed || isMobile}
        className={`hidden md:flex absolute inset-y-0 left-0 w-[54px] flex-col items-center py-3 gap-2 transition-opacity duration-150 ${
          collapsed
            ? "opacity-100 pointer-events-auto delay-75"
            : "opacity-0 pointer-events-none"
        }`}
      >
        <button
          type="button"
          tabIndex={collapsed ? 0 : -1}
          onClick={onToggleCollapsed}
          title="Expand Sidebar"
          aria-label="Expand Sidebar"
          className="p-2 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>

        <button
          type="button"
          tabIndex={collapsed ? 0 : -1}
          onClick={() => void handleCreateConversation()}
          title="New Conversation"
          aria-label="New Conversation"
          className="p-2 rounded-lg bg-agy-surface text-zinc-200 border border-white/[0.08] hover:bg-agy-elevated transition-colors"
        >
          <SquarePen className="w-4 h-4" />
        </button>

        <button
          type="button"
          tabIndex={collapsed ? 0 : -1}
          onClick={handleOpenAddProject}
          title="Add Project"
          aria-label="Add Project"
          className="p-2 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
        >
          <FolderPlus className="w-4 h-4" />
        </button>

        {runningSessions.length > 0 && (
          <button
            type="button"
            tabIndex={collapsed ? 0 : -1}
            onClick={onToggleCollapsed}
            title={`${runningSessions.length} session(s) running`}
            className="mt-1 relative p-2 rounded-lg bg-amber-500/12 text-amber-200 border border-amber-300/20"
          >
            <Loader2 className="w-4 h-4 animate-spin" />
            <span className="absolute -top-1 -right-1 text-[9px] font-mono px-1 rounded-full bg-amber-400 text-zinc-950 font-semibold">
              {runningSessions.length}
            </span>
          </button>
        )}

        <div className="mt-auto flex flex-col items-center gap-2">
          <div
            title={`Concurrency: ${concurrency.active}/${concurrency.max}${concurrency.queued ? ` (${concurrency.queued} queued)` : ""}`}
            className="text-[10px] font-mono text-zinc-400 px-1.5 py-0.5 rounded-md bg-agy-surface border border-white/[0.07]"
          >
            {concurrency.active}/{concurrency.max}
          </div>
          <button
            type="button"
            tabIndex={collapsed ? 0 : -1}
            onClick={handleOpenLogs}
            title="Logs & LLM Wire Inspector"
            aria-label="Logs & LLM Wire Inspector"
            className="p-2 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
          >
            <ScrollText className="w-4 h-4" />
          </button>
          <button
            type="button"
            tabIndex={collapsed ? 0 : -1}
            onClick={handleOpenSettings}
            title="Settings"
            aria-label="Settings"
            className="relative p-2 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
          >
            <Settings className="w-4 h-4" />
            {health && !health.apiKeyConfigured && (
              <span className="absolute top-1.5 right-1.5 w-1.5 h-1.5 rounded-full bg-rose-400" />
            )}
          </button>
        </div>
      </div>

      {/* Expanded Sidebar Content */}
      <div
        aria-hidden={collapsed && !isMobile}
        style={{ width: isMobile ? "100%" : `${width}px` }}
        className={`h-full flex flex-col transition-opacity duration-150 ${
          collapsed && !isMobile
            ? "opacity-0 pointer-events-none"
            : "opacity-100 pointer-events-auto delay-75"
        }`}
      >
      {/* Brand Header */}
      <div className="h-12 px-3.5 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <StudioMark className="w-4.5 h-4.5 shrink-0" />
          <span className="font-semibold text-[13.5px] md:text-[14.5px] tracking-tight text-zinc-100 truncate">
            Token Studio
          </span>
          {!wsConnected && (
            <span
              title="Reconnecting..."
              className="w-1.5 h-1.5 rounded-full shrink-0 bg-amber-400 animate-pulse"
            />
          )}
        </div>
        <div className="flex items-center gap-1">
          {onCloseMobile && (
            <button
              type="button"
              onClick={onCloseMobile}
              title="Close Sidebar"
              aria-label="Close Sidebar"
              className="md:hidden p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={onToggleCollapsed}
            title="Collapse Sidebar"
            aria-label="Collapse Sidebar"
            className="hidden md:block p-1.5 rounded-lg text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06] transition-colors"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Primary Action */}
      <div className="px-3 pb-3 shrink-0">
        <button
          type="button"
          onClick={() => void handleCreateConversation()}
          className="w-full py-2 px-3 rounded-xl bg-agy-surface hover:bg-agy-elevated border border-white/[0.08] text-[12.5px] md:text-[13.5px] font-medium text-zinc-100 flex items-center gap-2 transition-colors duration-150"
        >
          <SquarePen className="w-3.5 h-3.5 text-zinc-300" />
          <span>New conversation</span>
        </button>
      </div>

      {/* Scrollable Navigation */}
      <div
        onScroll={() => {
          if (openMenu) setOpenMenu(null);
        }}
        className="flex-1 min-h-0 overflow-y-auto px-2.5 pb-3 space-y-5"
      >
        {/* Running Now */}
        {runningSessions.length > 0 && (
          <section className="space-y-1">
            <div className="px-2 flex items-center gap-1.5 text-[11px] font-medium text-amber-300">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse" />
              <span>Running ({runningSessions.length})</span>
            </div>
            <div className="space-y-0.5">
              {runningSessions.map((s) =>
                renderSessionRow(s, { sectionKey: "running", showOriginBadge: true }),
              )}
            </div>
          </section>
        )}

        {/* Recent Chats (Collapsible) */}
        {recentSessions.length > 0 && (
          <section className="space-y-1">
            <button
              type="button"
              onClick={() => setRecentOpen((v) => !v)}
              className="w-full px-2 py-0.5 flex items-center justify-between text-[11px] font-medium text-zinc-500 hover:text-zinc-300 transition-colors"
            >
              <span className="flex items-center gap-1.5">
                <Clock className="w-3 h-3" />
                <span>Recent</span>
              </span>
              {recentOpen ? (
                <ChevronDown className="w-3 h-3" />
              ) : (
                <ChevronRight className="w-3 h-3" />
              )}
            </button>
            {recentOpen && (
              <div className="space-y-0.5">
                {recentSessions.map((s) =>
                  renderSessionRow(s, { sectionKey: "recent", showOriginBadge: true }),
                )}
              </div>
            )}
          </section>
        )}

        {/* Conversations */}
        <section className="space-y-1">
          <div className="px-2 flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-500">
              Conversations {conversationSessions.length > 0 ? `(${conversationSessions.length})` : ""}
            </span>
            <button
              type="button"
              onClick={() => void onCreateConversation()}
              title="New Conversation"
              aria-label="New Conversation"
              className="p-0.5 rounded-md text-zinc-500 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          </div>
          {conversationSessions.length === 0 ? (
            <p className="px-2 py-1 text-[11.5px] text-zinc-600">
              Chưa có cuộc hội thoại độc lập.
            </p>
          ) : (
            <div className="space-y-0.5">
              {conversationSessions.map((s) =>
                renderSessionRow(s, { sectionKey: "conversations" }),
              )}
            </div>
          )}
        </section>

        {/* Projects */}
        <section className="space-y-1.5">
          <div className="px-2 flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-500">
              Projects {projects.length > 0 ? `(${projects.length})` : ""}
            </span>
            <button
              type="button"
              onClick={onOpenAddProject}
              title="Add Local Project Folder"
              className="flex items-center gap-1 text-[11px] px-1.5 py-0.5 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
            >
              <Plus className="w-3 h-3" />
              <span>Add</span>
            </button>
          </div>

          {projects.length === 0 ? (
            <button
              type="button"
              onClick={onOpenAddProject}
              className="w-full px-3 py-2.5 rounded-xl border border-dashed border-white/[0.1] text-xs text-zinc-500 hover:text-zinc-200 hover:border-white/[0.18] hover:bg-white/[0.02] transition-colors"
            >
              + Add a project folder
            </button>
          ) : (
            <div className="space-y-1">
              {projects.map((proj) => {
                const projSessions = sessionsByProject.get(proj.id) ?? [];
                const isExpanded = expandedProjects[proj.id] ?? true;
                const activeInProj = projSessions.filter((s) => Boolean(runningMap[s.id])).length;

                return (
                  <div key={proj.id} className="space-y-0.5">
                    <div
                      onClick={() =>
                        setExpandedProjects((prev) => ({ ...prev, [proj.id]: !isExpanded }))
                      }
                      className="group px-2 py-1.5 rounded-lg hover:bg-white/[0.045] cursor-pointer flex items-center gap-1.5 text-[12.5px] md:text-[13.5px] text-zinc-200 transition-colors"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      )}
                      <span
                        className={`flex-1 truncate font-medium ${proj.exists ? "" : "text-rose-400"}`}
                        title={proj.exists ? proj.path : `Missing folder: ${proj.path}`}
                      >
                        {proj.name}
                      </span>
                      {activeInProj > 0 && (
                        <span className="text-[10px] font-mono px-1.5 py-px rounded-full bg-amber-500/20 text-amber-300 shrink-0">
                          {activeInProj}
                        </span>
                      )}
                      <div className="flex items-center gap-0.5 opacity-80 sm:opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
                        <button
                          type="button"
                          title={`New chat in ${proj.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedProjects((prev) => ({ ...prev, [proj.id]: true }));
                            void handleCreateProjectChat(proj.id);
                          }}
                          className="p-1 sm:p-0.5 rounded-md hover:bg-white/[0.08] text-zinc-400 hover:text-zinc-100"
                        >
                          <Plus className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          title={`Project settings for ${proj.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenProjectSettings(proj.id);
                          }}
                          className="p-1 sm:p-0.5 rounded-md hover:bg-white/[0.08] text-zinc-400 hover:text-zinc-100"
                        >
                          <Settings className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          title="Remove project from list"
                          onClick={(e) => {
                            e.stopPropagation();
                            void onRemoveProject(proj.id);
                          }}
                          className="p-1 sm:p-0.5 rounded-md hover:bg-rose-500/20 text-zinc-500 hover:text-rose-300"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="ml-3.5 pl-2.5 border-l border-white/[0.06] space-y-0.5">
                        {projSessions.length === 0 ? (
                          <button
                            type="button"
                            onClick={() => void handleCreateProjectChat(proj.id)}
                            className="w-full text-left px-2 py-1 text-[11.5px] text-zinc-500 hover:text-zinc-200 rounded-md hover:bg-white/[0.04] transition-colors"
                          >
                            + New chat
                          </button>
                        ) : (
                          projSessions.map((s) =>
                            renderSessionRow(s, { sectionKey: `project:${proj.id}` }),
                          )
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Bottom Utility Dock (AGY Studio style) */}
      <div className="p-2.5 border-t border-white/[0.06] space-y-1 shrink-0 bg-agy-sidebar">
        <div className="px-2 pb-1 flex items-center justify-between text-[11px] text-zinc-500">
          <span className="font-mono">
            Slots <strong className="text-zinc-300 font-medium">{concurrency.active}</strong>/{concurrency.max}
            {concurrency.queued > 0 && (
              <span className="text-amber-300"> (+{concurrency.queued}q)</span>
            )}
          </span>
          {health?.nightDiscountActive && (
            <span
              title="Alibaba Token Plan Night Discount (21:00-07:00 VN): -50% to -60% Credits"
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-500/12 text-amber-300 border border-amber-400/20 text-[10px]"
            >
              <MoonStar className="w-2.5 h-2.5" />
              Night
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={handleOpenLogs}
          title="Open System Logs & LLM Wire Request Inspector"
          className="w-full px-2.5 py-1.5 rounded-lg hover:bg-white/[0.05] text-zinc-400 hover:text-zinc-100 text-xs flex items-center gap-2 transition-colors"
        >
          <ScrollText className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          <span className="truncate">Observability & Logs</span>
        </button>

        <button
          type="button"
          onClick={handleOpenSettings}
          className="w-full px-2.5 py-1.5 rounded-lg hover:bg-white/[0.05] text-zinc-400 hover:text-zinc-100 text-xs flex items-center justify-between gap-2 transition-colors"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Settings className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <span className="truncate">Settings</span>
          </span>
          {health && !health.apiKeyConfigured && (
            <span
              title="Server TOKEN_PLAN_API_KEY not configured"
              className="w-1.5 h-1.5 rounded-full shrink-0 bg-rose-400 animate-pulse"
            />
          )}
        </button>
      </div>
      </div>

      {openMenu &&
        menuSession &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Conversation actions"
            style={{
              top: menuPos ? `${menuPos.top}px` : `${Math.max(8, openMenu.anchorRect.top - 4)}px`,
              left: menuPos ? `${menuPos.left}px` : `${openMenu.anchorRect.right + 8}px`,
            }}
            onClick={(e) => e.stopPropagation()}
            className="agy-pop-in fixed z-50 w-44 rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.65)] p-1 space-y-0.5 select-none"
          >
            {runningMap[menuSession.id] && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpenMenu(null);
                  onAbortSession(menuSession.id);
                }}
                className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs text-rose-300 hover:bg-rose-500/15 hover:text-rose-200 flex items-center gap-2 transition-colors"
              >
                <Square className="w-3 h-3 fill-current shrink-0" />
                <span>Stop</span>
              </button>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpenMenu(null);
                void onTogglePinSession(menuSession.id, !menuSession.pinned);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs text-zinc-200 hover:bg-white/[0.08] hover:text-amber-300 flex items-center gap-2 transition-colors"
            >
              {menuSession.pinned ? (
                <PinOff className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <Pin className="w-3.5 h-3.5 shrink-0" />
              )}
              <span>{menuSession.pinned ? "Unpin" : "Pin"}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetRowKey = openMenu.rowKey;
                setOpenMenu(null);
                startRename(menuSession, targetRowKey);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs text-zinc-200 hover:bg-white/[0.08] hover:text-zinc-50 flex items-center gap-2 transition-colors"
            >
              <Pencil className="w-3.5 h-3.5 shrink-0" />
              <span>Rename</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetId = menuSession.id;
                setOpenMenu(null);
                void handleCopySessionId(targetId);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs text-zinc-200 hover:bg-white/[0.08] hover:text-zinc-50 flex items-center gap-2 transition-colors"
            >
              <Copy className="w-3.5 h-3.5 shrink-0" />
              <span>Copy ID</span>
            </button>

            <div className="my-1 border-t border-white/[0.07]" />

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const targetId = menuSession.id;
                setOpenMenu(null);
                void onDeleteSession(targetId);
              }}
              className="w-full px-2.5 py-1.5 rounded-lg text-left text-xs text-rose-400 hover:bg-rose-500/15 hover:text-rose-300 flex items-center gap-2 transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5 shrink-0" />
              <span>Delete</span>
            </button>
          </div>,
          document.body,
        )}
    </aside>
  );
}
