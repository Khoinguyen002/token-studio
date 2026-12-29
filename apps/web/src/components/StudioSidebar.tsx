import type {
  ActiveSessionRuntimeSummary,
  ProjectRecord,
  RemoteNodeSummary,
  SessionSummary,
} from "@studio/protocol";
import {
  Check,
  ChevronDown,
  Clock,
  Copy,
  FolderPlus,
  Laptop,
  Loader2,
  MoreVertical,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ScrollText,
  Server,
  Settings,
  Square,
  SquarePen,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { BotAvatar } from "bot-avatars";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "../lib/cn";
import { useProviderOrder } from "../hooks/useProviderOrder";
import { sortItemsByProviderOrder } from "../lib/providerOrder";
import { Button, TOOLBAR_BTN } from "./ui/Button";
import { guardClickAfterDismiss } from "../lib/click-guard";
import { canWakeNode, getPowerStateMeta } from "../lib/node-status";
import type { UnreadStatus } from "../hooks/useStudioSessions";
import type { ConcurrencySnapshot, HealthResponse } from "../lib/api";
import type { NotifyFn } from "./ToastViewport";

function DevOpsBotIcon({ running, paused }: { running: boolean; paused: boolean }) {
  return (
    <BotAvatar
      type="mech"
      color="#34d399"
      shading="plastic"
      face="eyes"
      size={22}
      state={running ? "working" : "default"}
      jumpEvery={running ? 4 : 0}
      jumpHeight={16}
      paused={paused}
      theme="dark"
      aria-hidden="true"
    />
  );
}

function ChiefBotIcon({ paused }: { paused: boolean }) {
  return (
    <BotAvatar
      type="hexagon"
      color="#7c6cf0"
      shading="plastic"
      face="eyes"
      size={22}
      state="default"
      paused={paused}
      theme="dark"
      aria-hidden="true"
    />
  );
}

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
  concurrency: ConcurrencySnapshot;
  projects: ProjectRecord[];
  sessions: SessionSummary[];
  resolveModelLabel?: (session: SessionSummary) => string;
  initialLoading?: boolean;
  activeSessionId: string | null;
  runningMap: Record<string, ActiveSessionRuntimeSummary>;
  unreadMap: Record<string, UnreadStatus>;
  activityMap: Record<string, number>;
  onSelectSession: (id: string) => void;
  onPrefetchSession?: (id: string) => void;
  onCreateConversation: () => Promise<void>;
  onCreateProjectChat: (projectId: string) => Promise<void>;
  onOpenAddProject: () => void;
  onRemoveProject: (projectId: string) => Promise<void>;
  onRenameProject: (projectId: string, name: string) => Promise<void>;
  onRenameSession: (id: string, title: string) => Promise<void>;
  onTogglePinSession: (id: string, pinned: boolean) => Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
  onAbortSession: (id: string) => void;
  onOpenProjectSettings: (projectId: string) => void;
  onOpenSettings: () => void;
  onOpenNodes: () => void;
  onOpenLogs: () => void;
  hqPendingApprovalsCount?: number;
  onOpenChiefHq?: () => void;
  onOpenDevOps?: () => void;
  devopsActive?: boolean;
  devopsRunning?: boolean;
  workspaceNodeId: string;
  nodes: RemoteNodeSummary[];
  onSelectWorkspace: (nodeId: string) => void;
  onWakeNode?: (node: RemoteNodeSummary) => void;
  onToast?: NotifyFn;
}

type SidebarMenuState = (
  | { kind: "session"; sessionId: string }
  | { kind: "project"; projectId: string }
) & {
  rowKey: string;
  anchorRect: DOMRect;
  triggerEl: HTMLButtonElement;
};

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

/** Rows shown before the "Show more" toggle kicks in. */
const SESSION_PREVIEW_COUNT = 5;

/**
 * Smooth open/close without measuring heights: animate grid-template-rows
 * between 0fr and 1fr. Content stays mounted (cheap — the sidebar already
 * rendered every row), while `visibility` keeps collapsed rows out of the
 * tab order and a11y tree. Honors prefers-reduced-motion via index.css.
 */
function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  return (
    <div
      aria-hidden={!open}
      className={cn(
        "grid transition-[grid-template-rows] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
        open ? "grid-rows-[1fr]" : "grid-rows-[0fr]",
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={cn(
            "transition-[opacity,visibility] duration-200",
            open ? "visible opacity-100" : "invisible opacity-0",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

/** Pill toggle that reveals/hides the rows beyond SESSION_PREVIEW_COUNT. */
function ShowMoreButton({
  expanded,
  hiddenCount,
  onToggle,
}: {
  expanded: boolean;
  hiddenCount: number;
  onToggle: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      fullWidth
      align="start"
      aria-expanded={expanded}
      onClick={onToggle}
      className="text-zinc-500 hover:text-zinc-300"
    >
      <ChevronDown
        aria-hidden="true"
        className={cn(
          "w-3 h-3 shrink-0 transition-transform duration-200",
          expanded && "rotate-180",
        )}
      />
      <span>{expanded ? "Show less" : `Show more (${hiddenCount})`}</span>
    </Button>
  );
}

function StudioMark({ className = "w-5 h-5" }: { className?: string }) {
  return (
    <img
      src="/favicon-dark.svg?v=9020028"
      alt=""
      aria-hidden="true"
      className={`${className} select-none object-contain`}
    />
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
  resolveModelLabel,
  initialLoading = false,
  activeSessionId,
  runningMap,
  unreadMap,
  activityMap,
  onSelectSession,
  onPrefetchSession,
  onCreateConversation,
  onCreateProjectChat,
  onOpenAddProject,
  onRemoveProject,
  onRenameProject,
  onRenameSession,
  onTogglePinSession,
  onDeleteSession,
  onAbortSession,
  onOpenProjectSettings,
  onOpenSettings,
  onOpenNodes,
  onOpenLogs,
  hqPendingApprovalsCount = 0,
  onOpenChiefHq,
  onOpenDevOps,
  devopsActive = false,
  devopsRunning = false,
  workspaceNodeId,
  nodes,
  onSelectWorkspace,
  onWakeNode,
  onToast,
}: StudioSidebarProps) {
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [recentOpen, setRecentOpen] = useState(true);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [showAllConversations, setShowAllConversations] = useState(false);
  const [showAllProjectSessions, setShowAllProjectSessions] = useState<Record<string, boolean>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState("");
  const [openMenu, setOpenMenu] = useState<SidebarMenuState | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [workspaceMenuOpen, setWorkspaceMenuOpen] = useState(false);
  const workspaceMenuRef = useRef<HTMLDivElement | null>(null);
  const prefetchTimerRef = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (prefetchTimerRef.current !== null) {
        window.clearTimeout(prefetchTimerRef.current);
      }
    };
  }, []);
  const workspaceNode = nodes.find((n) => n.id === workspaceNodeId) ?? null;
  const workspaceLabel = workspaceNode?.name ?? workspaceNodeId;

  // Close the workspace menu on outside click / Escape.
  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && workspaceMenuRef.current && !workspaceMenuRef.current.contains(target)) {
        setWorkspaceMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setWorkspaceMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [workspaceMenuOpen]);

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

  const providerOrder = useProviderOrder();
  const concurrencyBadge = useMemo(() => {
    const bp = concurrency.byProvider;
    if (!bp) {
      const busy = concurrency.active >= concurrency.max || concurrency.queued > 0;
      return {
        show: busy,
        queued: concurrency.queued,
        title: `All ${concurrency.max} turn slots busy${concurrency.queued ? ` — ${concurrency.queued} queued` : ""}`,
      };
    }
    const rawEntries: Array<{
      id: "agy-acp" | "codex-openai" | "claude-code" | "codex";
      label: string;
      active: number;
      queued: number;
      max: number;
    }> = [
      { id: "agy-acp", label: "Antigravity", ...bp["agy-acp"] },
      { id: "codex-openai", label: "Codex", ...bp["codex-openai"] },
      ...(bp["claude-code"]
        ? [{ id: "claude-code" as const, label: "Anthropic Compat", ...bp["claude-code"] }]
        : []),
      { id: "codex", label: "OpenAI Compat", ...bp.codex },
    ];
    const entries = sortItemsByProviderOrder(rawEntries, providerOrder, (e) => e.id);
    const saturated = entries.filter((e) => e.active >= e.max || e.queued > 0);
    if (saturated.length === 0 && concurrency.queued === 0) {
      return { show: false, queued: 0, title: "" };
    }
    const title = entries
      .map(
        (e) =>
          `${e.label}: ${e.active}/${e.max}${e.queued > 0 ? ` (${e.queued} queued)` : ""}`,
      )
      .join(" · ");
    return {
      show: true,
      queued: concurrency.queued,
      title,
    };
  }, [concurrency, providerOrder]);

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

  const handleOpenNodes = () => {
    onCloseMobile?.();
    onOpenNodes();
  };

  const menuSession = useMemo(
    () =>
      openMenu?.kind === "session"
        ? (sessions.find((s) => s.id === openMenu.sessionId) ?? null)
        : null,
    [openMenu, sessions],
  );

  const menuProject = useMemo(
    () =>
      openMenu?.kind === "project"
        ? (projects.find((p) => p.id === openMenu.projectId) ?? null)
        : null,
    [openMenu, projects],
  );

  if (openMenu && (collapsed || (!menuSession && !menuProject))) {
    setOpenMenu(null);
  }

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || openMenu.triggerEl.contains(target)) {
        return;
      }
      guardClickAfterDismiss();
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

  const positionMenu = useCallback(() => {
    if (!openMenu) {
      setMenuPos(null);
      return;
    }
    if (!openMenu.triggerEl.isConnected) {
      setOpenMenu(null);
      return;
    }
    // Live rect (not the stale click-time anchor) so the menu follows its row on scroll.
    const anchorRect = openMenu.triggerEl.getBoundingClientRect();
    const gap = 8;
    const margin = 8;
    const rect = menuRef.current?.getBoundingClientRect();
    const menuWidth = rect?.width ?? 176;
    const menuHeight = rect?.height ?? 180;

    const vv = window.visualViewport;
    const vpWidth = vv?.width ?? window.innerWidth;
    const vpHeight = vv?.height ?? window.innerHeight;
    const vpTop = vv?.offsetTop ?? 0;

    let left = anchorRect.right + gap;
    if (left + menuWidth > vpWidth - margin) {
      left = Math.max(margin, anchorRect.left - menuWidth - gap);
    }
    const top = Math.max(
      vpTop + margin,
      Math.min(anchorRect.top - 4, vpTop + vpHeight - menuHeight - margin),
    );
    setMenuPos({ top, left });
  }, [openMenu]);

  useLayoutEffect(() => {
    positionMenu();
  }, [positionMenu, menuSession?.id, menuProject?.id, Boolean(menuSession && runningMap[menuSession.id])]);

  const visibleSessions = useMemo(
    () =>
      sessions.filter(
        (s) => s.hqRole !== "chief" && s.hqRole !== "lead" && s.hqRole !== "devops",
      ),
    [sessions],
  );

  const runningSessions = useMemo(
    () => visibleSessions.filter((s) => Boolean(runningMap[s.id])),
    [visibleSessions, runningMap],
  );

  // Live ordering: pinned first, then running turns, then most recent activity.
  // activityMap ticks on every turn event (tool call, thinking, text...), so rows
  // re-sort while a turn is still running — not only when it finishes.
  const sortLive = useCallback(
    (list: SessionSummary[]) =>
      [...list].sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const ra = runningMap[a.id] ? 1 : 0;
        const rb = runningMap[b.id] ? 1 : 0;
        if (ra !== rb) return rb - ra;
        const aa = Math.max(activityMap[a.id] ?? 0, a.lastMessageAt);
        const ab = Math.max(activityMap[b.id] ?? 0, b.lastMessageAt);
        return ab - aa;
      }),
    [runningMap, activityMap],
  );

  const runningNodeIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of visibleSessions) {
      if (s.nodeId && runningMap[s.id]) set.add(s.nodeId);
    }
    return set;
  }, [visibleSessions, runningMap]);

  const pinnedSessions = useMemo(
    () => sortLive(visibleSessions.filter((s) => s.pinned)),
    [visibleSessions, sortLive],
  );

  const recentSessions = useMemo(
    () => sortLive(visibleSessions.filter((s) => !s.pinned)).slice(0, 5),
    [visibleSessions, sortLive],
  );

  const conversationSessions = useMemo(
    () => sortLive(visibleSessions.filter((s) => s.kind === "conversation")),
    [visibleSessions, sortLive],
  );

  const sessionsByProject = useMemo(() => {
    const map = new Map<string, SessionSummary[]>();
    for (const s of visibleSessions) {
      if (s.kind === "project" && s.projectId) {
        const list = map.get(s.projectId) ?? [];
        list.push(s);
        map.set(s.projectId, list);
      }
    }
    for (const [pid, list] of map) map.set(pid, sortLive(list));
    return map;
  }, [visibleSessions, sortLive]);

  // Projects follow their chats: a project with a running turn floats up, then
  // most recent activity among its sessions. Empty projects keep server order.
  const sortedProjects = useMemo(() => {
    const stats = new Map<string, { running: boolean; activity: number }>();
    for (const proj of projects) {
      let running = false;
      let activity = 0;
      for (const s of sessionsByProject.get(proj.id) ?? []) {
        if (runningMap[s.id]) running = true;
        activity = Math.max(activity, activityMap[s.id] ?? 0, s.lastMessageAt);
      }
      stats.set(proj.id, { running, activity });
    }
    return [...projects].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const sa = stats.get(a.id)!;
      const sb = stats.get(b.id)!;
      if (sa.running !== sb.running) return sa.running ? -1 : 1;
      return sb.activity - sa.activity;
    });
  }, [projects, sessionsByProject, runningMap, activityMap]);

  // If the user jumps to a session hidden behind "Show more" (deep link,
  // search, new chat below 5+ pinned rows), reveal it instead of stranding it.
  const [lastRevealedSessionId, setLastRevealedSessionId] = useState<string | null>(null);
  const activeRevealTarget = activeSessionId
    ? (sessions.find((x) => x.id === activeSessionId) ?? null)
    : null;
  if (activeRevealTarget && lastRevealedSessionId !== activeRevealTarget.id) {
    setLastRevealedSessionId(activeRevealTarget.id);
    if (activeRevealTarget.kind === "conversation") {
      const idx = conversationSessions.findIndex((x) => x.id === activeRevealTarget.id);
      if (idx >= SESSION_PREVIEW_COUNT && !showAllConversations) {
        setShowAllConversations(true);
      }
    } else if (activeRevealTarget.kind === "project" && activeRevealTarget.projectId) {
      const pid = activeRevealTarget.projectId;
      const list = sessionsByProject.get(pid) ?? [];
      const idx = list.findIndex((x) => x.id === activeRevealTarget.id);
      if (idx >= SESSION_PREVIEW_COUNT && !showAllProjectSessions[pid]) {
        setShowAllProjectSessions((prev) => ({ ...prev, [pid]: true }));
      }
    }
  }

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

  const projectRowKey = (projectId: string) => `project-row:${projectId}`;

  const startProjectRename = (proj: ProjectRecord) => {
    setEditingKey(projectRowKey(proj.id));
    setDraftTitle(proj.name);
  };

  const commitProjectRename = async (projectId: string) => {
    const next = draftTitle.trim();
    setEditingKey(null);
    if (!next) return;
    await onRenameProject(projectId, next);
  };

  const handleCopySessionId = async (id: string) => {
    // Copy succeeds silently — a toast for every copy is pure noise.
    const ok = await copyTextToClipboard(id);
    if (!ok) onToast?.("Không thể copy ID đoạn chat.", "error");
  };

  const renderSessionRow = (
    s: SessionSummary,
    options: { sectionKey: string; showOriginBadge?: boolean; showModel?: boolean; hidePinIcon?: boolean },
  ) => {
    const rowKey = `${options.sectionKey}:${s.id}`;
    const isActive = s.id === activeSessionId;
    const isMenuOpen = openMenu?.rowKey === rowKey;
    const rt = runningMap[s.id];
    const unread = unreadMap[s.id];
    const modelLabel = options.showModel ? (resolveModelLabel?.(s) ?? s.model ?? "").trim() : "";

    if (editingKey === rowKey) {
      return (
        <div
          key={rowKey}
          className="px-2 py-1 flex items-center gap-1 rounded-lg bg-agy-elevated border border-amber-400/50 focus-within:ring-2 focus-within:ring-agy-accent/40"
        >
          <input
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitRename(s.id);
              if (e.key === "Escape") setEditingKey(null);
            }}
            className="flex-1 min-w-0 bg-transparent text-xs py-1 md:py-0 text-zinc-100 focus:outline-none"
          />
          <Button
            variant="bare"
            size="icon-sm"
            onClick={() => void commitRename(s.id)}
            aria-label="Save title"
            className="text-amber-300 hover:text-amber-200 hover:bg-amber-500/15"
          >
            <Check aria-hidden="true" className="w-4 h-4 md:w-3.5 md:h-3.5" />
          </Button>
          <Button
            variant="bare"
            size="icon-sm"
            onClick={() => setEditingKey(null)}
            aria-label="Cancel rename"
            className="text-zinc-500 hover:text-zinc-300"
          >
            <X aria-hidden="true" className="w-4 h-4 md:w-3.5 md:h-3.5" />
          </Button>
        </div>
      );
    }

    return (
      <div
        key={rowKey}
        className={`group relative rounded-lg flex items-stretch transition-colors duration-150 ${
          isActive
            ? "bg-white/[0.085] text-zinc-50"
            : isMenuOpen
              ? "bg-white/[0.06] text-zinc-100"
              : unread && !rt
                ? unread === "error"
                  ? "text-rose-300 hover:bg-white/[0.045]"
                  : "text-zinc-100 hover:bg-white/[0.045]"
                : "text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.045]"
        }`}
      >
        <button
          type="button"
          aria-current={isActive ? "true" : undefined}
          className={`flex-1 min-w-0 text-left flex items-center cursor-pointer gap-1.5 pl-2 pr-10 md:pr-8 rounded-lg ${
            options.showOriginBadge ? "py-1.5 min-h-[42px] md:min-h-[46px]" : "min-h-9 py-1.5 md:py-0"
          }`}
          onClick={() => {
            onSelectSession(s.id);
            onCloseMobile?.();
          }}
          onMouseEnter={() => {
            if (!onPrefetchSession || isActive) return;
            if (prefetchTimerRef.current !== null) {
              window.clearTimeout(prefetchTimerRef.current);
            }
            prefetchTimerRef.current = window.setTimeout(() => {
              prefetchTimerRef.current = null;
              onPrefetchSession(s.id);
            }, 150);
          }}
          onMouseLeave={() => {
            if (prefetchTimerRef.current !== null) {
              window.clearTimeout(prefetchTimerRef.current);
              prefetchTimerRef.current = null;
            }
          }}
        >
          <span className="flex-1 min-w-0">
            <span
              className={`text-[13px] md:text-[13.5px] leading-snug flex items-center gap-1.5 min-w-0 ${
                !isActive && unread && !rt ? "font-semibold" : ""
              }`}
            >
              {s.pinned && !options.hidePinIcon && (
                <>
                  <Pin aria-hidden="true" className="w-3 h-3 text-amber-300/80 shrink-0" />
                  <span className="sr-only">Đã ghim</span>
                </>
              )}
              <span className={`truncate ${rt ? "agy-shimmer-text max-w-full" : ""}`}>
                {s.title}
              </span>
            </span>
            {options.showOriginBadge && (
              <span className="flex items-center gap-1.5 mt-0.5 min-w-0 font-normal text-[10.5px] md:text-[11px] text-zinc-500 leading-tight">
                <span
                  className={
                    modelLabel ? "shrink-0 max-w-[42%] truncate" : "min-w-0 truncate"
                  }
                >
                  {s.kind === "project" ? (s.projectName ?? "Project") : "Conversation"}
                </span>
                {modelLabel && (
                  <>
                    <span aria-hidden="true" className="shrink-0">·</span>
                    <span className="min-w-0 truncate text-zinc-400/90" title={modelLabel}>
                      {modelLabel}
                    </span>
                  </>
                )}
                <span aria-hidden="true" className="shrink-0">·</span>
                <span className="shrink-0">{formatRelativeTime(s.lastMessageAt)}</span>
              </span>
            )}
          </span>

          {((s.runningTaskCount ?? 0) > 0 || (s.activeScheduleCount ?? 0) > 0) && (
            <span
              className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10px] leading-none font-mono font-medium tabular-nums"
              title={`${s.runningTaskCount ?? 0} background tasks · ${s.activeScheduleCount ?? 0} schedules`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-zinc-950/65 animate-pulse" />
              {(s.runningTaskCount ?? 0) + (s.activeScheduleCount ?? 0)}
            </span>
          )}

          {!options.showOriginBadge && !rt && (
            <span className="font-normal text-[10.5px] text-zinc-500 shrink-0 tabular-nums">
              {formatRelativeTime(s.lastMessageAt)}
            </span>
          )}
        </button>

        <Button
          size="icon-sm"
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
              kind: "session",
              rowKey,
              sessionId: s.id,
              anchorRect: triggerEl.getBoundingClientRect(),
              triggerEl,
            });
          }}
          className={cn(
            // Never gate the kebab on pointer-events: on touch devices at >= md
            // (tablets, phones in landscape, "desktop site") there is no hover, so
            // `md:pointer-events-none` made it untappable and the tap fell through
            // to the row, opening the session instead of the menu. Opacity alone
            // is enough to hide it on pointer devices: hovering the row reveals it.
            "absolute right-1.5 top-1/2 -translate-y-1/2",
            isMenuOpen
              ? "opacity-100 text-zinc-100"
              : "opacity-100 text-zinc-500 hover:text-zinc-100",
          )}
        >
          <MoreVertical aria-hidden="true" className="w-3.5 h-3.5" />
        </Button>
      </div>
    );
  };

  const expandedContentHidden = (collapsed && !isMobile) || (isMobile && !mobileOpen);

  return (
    <aside
      style={{ width: isMobile ? "min(320px, 86vw)" : `${collapsed ? 54 : width}px` }}
      className={`absolute inset-y-0 left-0 z-50 md:relative md:inset-auto md:z-auto shrink-0 h-full bg-agy-sidebar border-r border-white/[0.06] overflow-hidden select-none shadow-2xl md:shadow-none transition-transform duration-200 ease-out md:transition-[width] pt-[env(safe-area-inset-top,0px)] pb-[env(safe-area-inset-bottom,0px)] ${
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
        <Button
          size="icon-md"
          tabIndex={collapsed ? 0 : -1}
          onClick={onToggleCollapsed}
          title="Expand Sidebar"
          aria-label="Expand Sidebar"
        >
          <PanelLeftOpen aria-hidden="true" className="w-4 h-4" />
        </Button>

        <Button
          size="icon-md"
          tabIndex={collapsed ? 0 : -1}
          onClick={onToggleCollapsed}
          title={`Node: ${workspaceLabel}`}
          aria-label={`Node: ${workspaceLabel}`}
        >
          {workspaceNode?.isVps ? (
            <Server aria-hidden="true" className="w-4 h-4 text-amber-300" />
          ) : (
            <Laptop aria-hidden="true" className="w-4 h-4 text-amber-300" />
          )}
        </Button>

        {onOpenDevOps && (
          <Button
            size="icon-md"
            variant="secondary"
            tabIndex={collapsed ? 0 : -1}
            onClick={onOpenDevOps}
            title={`@devops · ${workspaceLabel}`}
            aria-label={`@devops · ${workspaceLabel}`}
            className={cn(
              "relative",
              devopsActive && "ring-1 ring-emerald-400/50 bg-emerald-500/12 text-emerald-200",
            )}
          >
            <DevOpsBotIcon running={devopsRunning} paused={!collapsed || isMobile} />
            {devopsRunning && (
              <span
                aria-hidden="true"
                className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
              />
            )}
          </Button>
        )}

        {onOpenChiefHq && (
          <Button
            size="icon-md"
            variant="secondary"
            tabIndex={collapsed ? 0 : -1}
            onClick={onOpenChiefHq}
            title={`Chief HQ · ${workspaceLabel}`}
            aria-label={`Chief HQ · ${workspaceLabel}`}
            className="relative"
          >
            <ChiefBotIcon paused={!collapsed || isMobile} />
            {hqPendingApprovalsCount > 0 && (
              <span className="absolute -top-1 -right-1 text-[9px] font-mono tabular-nums px-1 rounded-full bg-amber-400 text-zinc-950 font-semibold">
                {hqPendingApprovalsCount}
              </span>
            )}
          </Button>
        )}

        <Button
          size="icon-md"
          variant="secondary"
          tabIndex={collapsed ? 0 : -1}
          onClick={() => void handleCreateConversation()}
          title="New Conversation"
          aria-label="New Conversation"
        >
          <SquarePen aria-hidden="true" className="w-4 h-4" />
        </Button>

        <Button
          size="icon-md"
          tabIndex={collapsed ? 0 : -1}
          onClick={handleOpenAddProject}
          title="Add Project"
          aria-label="Add Project"
        >
          <FolderPlus aria-hidden="true" className="w-4 h-4" />
        </Button>

        {runningSessions.length > 0 && (
          <Button
            variant="bare"
            size="icon-md"
            tabIndex={collapsed ? 0 : -1}
            onClick={onToggleCollapsed}
            title={`${runningSessions.length} session(s) running`}
            aria-label={`${runningSessions.length} phiên đang chạy`}
            className="mt-1 relative border border-amber-300/20 bg-amber-500/12 text-amber-200 hover:bg-amber-500/20"
          >
            <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
            <span className="absolute -top-1 -right-1 text-[9px] font-mono tabular-nums px-1 rounded-full bg-amber-400 text-zinc-950 font-semibold">
              {runningSessions.length}
            </span>
          </Button>
        )}

        <div className="mt-auto flex flex-col items-center gap-2">
          {concurrencyBadge.show && (
            <div
              title={concurrencyBadge.title}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono tabular-nums font-medium"
            >
              <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
              {concurrencyBadge.queued > 0 && <span>{concurrencyBadge.queued}</span>}
            </div>
          )}
          <Button
            size="icon-md"
            tabIndex={collapsed ? 0 : -1}
            onClick={handleOpenLogs}
            title="Logs & LLM Wire Inspector"
            aria-label="Logs & LLM Wire Inspector"
          >
            <ScrollText aria-hidden="true" className="w-4 h-4" />
          </Button>
          <Button
            size="icon-md"
            tabIndex={collapsed ? 0 : -1}
            onClick={handleOpenSettings}
            title="Settings"
            aria-label="Settings"
            className="relative"
          >
            <Settings aria-hidden="true" className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {/* Expanded Sidebar Content */}
      <div
        aria-hidden={expandedContentHidden}
        inert={expandedContentHidden}
        style={{ width: isMobile ? "100%" : `${width}px` }}
        className={`h-full flex flex-col transition-opacity duration-150 ${
          collapsed && !isMobile
            ? "opacity-0 pointer-events-none"
            : "opacity-100 pointer-events-auto delay-75"
        }`}
      >
      {/* Brand Header — Pure Hub node switcher lives here */}
      <div ref={workspaceMenuRef} className="relative shrink-0">
        <div className="h-[52px] md:h-11 px-3 md:px-3.5 pt-2 md:pt-0 flex items-center justify-between">
          <StudioMark className="w-4.5 h-4.5 shrink-0" />
          <div className="flex items-center gap-2 md:gap-2.5">
            {concurrencyBadge.show && (
              <span
                title={concurrencyBadge.title}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono tabular-nums font-medium shrink-0"
              >
                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                <span>Queue{concurrencyBadge.queued > 0 ? ` ${concurrencyBadge.queued}` : ""}</span>
              </span>
            )}
            {onOpenDevOps && (
              <Button
                size="icon-md"
                variant="secondary"
                onClick={onOpenDevOps}
                title={`@devops · ${workspaceLabel}`}
                aria-label={`@devops · ${workspaceLabel}`}
                className={cn(
                  "relative",
                  devopsActive && "ring-1 ring-emerald-400/50 bg-emerald-500/12 text-emerald-200",
                )}
              >
                <DevOpsBotIcon running={devopsRunning} paused={collapsed && !isMobile} />
                {devopsRunning && (
                  <span
                    aria-hidden="true"
                    className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
                  />
                )}
              </Button>
            )}
            {onOpenChiefHq && (
              <Button
                size="icon-md"
                variant="secondary"
                onClick={onOpenChiefHq}
                title={`Chief HQ · ${workspaceLabel}`}
                aria-label={`Chief HQ · ${workspaceLabel}`}
                className="relative"
              >
                <ChiefBotIcon paused={collapsed && !isMobile} />
                {hqPendingApprovalsCount > 0 && (
                  <span className="absolute -top-1 -right-1 text-[9px] font-mono tabular-nums px-1 rounded-full bg-amber-400 text-zinc-950 font-semibold">
                    {hqPendingApprovalsCount}
                  </span>
                )}
              </Button>
            )}
            <Button
              size="icon-md"
              variant="secondary"
              onClick={() => void handleCreateConversation()}
              title="New Conversation"
              aria-label="New Conversation"
            >
              <SquarePen aria-hidden="true" className="w-4 h-4" />
            </Button>
            <Button
              size="icon-md"
              onClick={() => (isMobile && onCloseMobile ? onCloseMobile() : onToggleCollapsed())}
              title={isMobile ? "Close Sidebar" : "Collapse Sidebar"}
              aria-label={isMobile ? "Close Sidebar" : "Collapse Sidebar"}
              className={cn(TOOLBAR_BTN, "text-zinc-400")}
            >
              <PanelLeftClose aria-hidden="true" className="w-4 h-4" />
            </Button>
          </div>
        </div>
        <div className="px-2.5 md:px-3 pt-1.5 pb-2 md:pb-3">
          <Button
            variant="secondary"
            size="md"
            fullWidth
            align="between"
            onClick={() => setWorkspaceMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={workspaceMenuOpen}
            title={`Node: ${workspaceLabel}`}
            className={cn("gap-2", workspaceMenuOpen && "bg-agy-elevated border-white/[0.14]")}
          >
            <span className="flex items-center gap-2 min-w-0">
              {workspaceNode?.isVps ? (
                <Server aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
              ) : (
                <Laptop aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
              )}
              <span className="truncate font-semibold text-[13px] text-zinc-100">
                {workspaceLabel}
              </span>
              {workspaceNode && !workspaceNode.online && (
                <span title="Offline" className="w-1.5 h-1.5 rounded-full bg-zinc-600 shrink-0" />
              )}
              {!wsConnected && (
                <span
                  title="Reconnecting…"
                  className="w-1.5 h-1.5 rounded-full shrink-0 bg-amber-400 animate-pulse"
                />
              )}
            </span>
            <ChevronDown
              aria-hidden="true"
              className={cn(
                "w-3.5 h-3.5 text-zinc-500 shrink-0 transition-transform duration-150",
                workspaceMenuOpen && "rotate-180",
              )}
            />
          </Button>
        </div>

        {workspaceMenuOpen && (
          <div className="agy-pop-in absolute left-2.5 right-2.5 md:left-3 md:right-3 top-full mt-1 rounded-xl bg-agy-canvas border border-white/[0.12] shadow-[0_16px_44px_rgba(0,0,0,0.72)] p-1 z-50 space-y-px">
            {nodes.map((n) => {
              const pm = getPowerStateMeta(n);
              const wakeable = canWakeNode(n);
              return (
                <div
                  key={n.id}
                  className={cn(
                    "w-full rounded-full px-2.5 py-2 text-left flex items-center gap-2.5 transition-colors",
                    workspaceNodeId === n.id
                      ? "bg-white/[0.08] text-zinc-100"
                      : "text-zinc-300 hover:bg-white/[0.05]",
                  )}
                >
                  <button
                    type="button"
                    className="flex-1 min-w-0 text-left flex items-center cursor-pointer gap-2.5 rounded-full -my-2 py-2 -ml-2.5 pl-2.5"
                    onClick={() => {
                      setWorkspaceMenuOpen(false);
                      onSelectWorkspace(n.id);
                    }}
                  >
                    <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", pm.dotClass)} />
                    <span className="flex-1 min-w-0">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={cn(
                            "text-xs font-medium truncate",
                            runningNodeIds.has(n.id) && "agy-shimmer-text max-w-full",
                          )}
                        >
                          {n.name}
                        </span>
                        {n.isVps && (
                          <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-mono tabular-nums font-medium shrink-0">
                            VPS
                          </span>
                        )}
                        {n.powerState && n.powerState !== "active" && n.powerState !== "offline" && (
                          <span
                            className={cn(
                              "px-1.5 py-px rounded-full text-[9.5px] font-mono tabular-nums font-medium shrink-0",
                              pm.badgeClass,
                            )}
                          >
                            {pm.label}
                          </span>
                        )}
                      </span>
                      <span className="block text-[10.5px] text-zinc-500 truncate">
                        {n.hostname || n.id}
                        {n.platform ? <> <span aria-hidden="true">·</span> {n.platform}</> : ""}
                      </span>
                    </span>
                  </button>
                  {wakeable && onWakeNode && (
                    <Button
                      size="icon-xs"
                      variant="subtle"
                      title={`Wake ${n.name}`}
                      aria-label={`Wake ${n.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setWorkspaceMenuOpen(false);
                        onWakeNode(n);
                      }}
                    >
                      <Zap aria-hidden="true" className="w-3 h-3 text-amber-300" />
                    </Button>
                  )}
                  {workspaceNodeId === n.id && (
                    <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  )}
                </div>
              );
            })}
            {nodes.length === 0 && (
              <p className="px-2.5 py-2 text-[11px] text-zinc-500 leading-relaxed">
                Chưa có node trên sf hub. Bấm Manage nodes bên dưới để kết nối máy.
              </p>
            )}
            <div className="mt-1 pt-1 border-t border-white/[0.07]">
              <Button
                align="start"
                variant="ghost"
                size="sm"
                fullWidth
                onClick={() => {
                  setWorkspaceMenuOpen(false);
                  handleOpenNodes();
                }}
                className="gap-2"
              >
                <Laptop aria-hidden="true" className="w-3.5 h-3.5" />
                <span>Manage nodes…</span>
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Scrollable Navigation */}
      <div
        onScroll={() => {
          if (openMenu) positionMenu();
        }}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-1.5 pb-2 md:pb-3 space-y-2.5 md:space-y-3.5 [&>section+section]:pt-2.5 md:[&>section+section]:pt-3.5 [&>section+section]:border-t [&>section+section]:border-white/[0.08] scrollbar-none [&::-webkit-scrollbar]:hidden"
      >
        {initialLoading && sessions.length === 0 && projects.length === 0 ? (
          <div className="space-y-3 pt-1 animate-pulse" role="status" aria-busy="true" aria-label="Loading sessions">
            <div aria-hidden="true" className="space-y-1.5">
              <div className="h-3 w-16 rounded bg-white/[0.06] mx-2" />
              <div className="h-10 rounded-lg bg-white/[0.045]" />
              <div className="h-10 rounded-lg bg-white/[0.04]" />
            </div>
            <div aria-hidden="true" className="space-y-1.5">
              <div className="h-3 w-20 rounded bg-white/[0.06] mx-2" />
              <div className="h-8 rounded-lg bg-white/[0.04]" />
              <div className="h-8 rounded-lg bg-white/[0.035]" />
              <div className="h-8 rounded-lg bg-white/[0.03]" />
            </div>
          </div>
        ) : (
          <>
        {/* Pinned Chats (Collapsible) */}
        {pinnedSessions.length > 0 && (
          <section className="space-y-0.5">
            <Button
              align="between"
              variant="ghost"
              size="sm"
              fullWidth
              onClick={() => setPinnedOpen((v) => !v)}
              className="font-medium text-zinc-500 hover:text-zinc-300"
            >
              <span className="flex items-center gap-1.5">
                <Pin aria-hidden="true" className="w-3 h-3 text-amber-300/90" />
                <span>Pinned ({pinnedSessions.length})</span>
              </span>
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "w-3 h-3 transition-transform duration-200",
                  !pinnedOpen && "-rotate-90",
                )}
              />
            </Button>
            <Collapse open={pinnedOpen}>
              <div className="space-y-0.5">
                {pinnedSessions.map((s) =>
                  renderSessionRow(s, {
                    sectionKey: "pinned",
                    showOriginBadge: true,
                    hidePinIcon: true,
                  }),
                )}
              </div>
            </Collapse>
          </section>
        )}

        {/* Recent Chats (Collapsible) — running chats sort to the top live */}
        {recentSessions.length > 0 && (
          <section className="space-y-0.5">
            <Button
              align="between"
              variant="ghost"
              size="sm"
              fullWidth
              onClick={() => setRecentOpen((v) => !v)}
              className="font-medium text-zinc-500 hover:text-zinc-300"
            >
              <span className="flex items-center gap-1.5">
                <Clock aria-hidden="true" className="w-3 h-3" />
                <span>Recent</span>
              </span>
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  "w-3 h-3 transition-transform duration-200",
                  !recentOpen && "-rotate-90",
                )}
              />
            </Button>
            <Collapse open={recentOpen}>
              <div className="space-y-0.5">
                {recentSessions.map((s) =>
                  renderSessionRow(s, { sectionKey: "recent", showOriginBadge: true, showModel: true }),
                )}
              </div>
            </Collapse>
          </section>
        )}

        {/* Conversations */}
        <section className="space-y-0.5">
          <div className="px-1.5 min-h-8 md:min-h-0 flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-500">
              Conversations {conversationSessions.length > 0 ? `(${conversationSessions.length})` : ""}
            </span>
            <Button
              size="icon-sm"
              onClick={() => void handleCreateConversation()}
              title="New Conversation"
              aria-label="New Conversation"
              className="text-zinc-500 hover:text-zinc-100"
            >
              <Plus aria-hidden="true" className="w-3.5 h-3.5" />
            </Button>
          </div>
          {conversationSessions.length === 0 ? (
            <p className="px-1.5 py-0.5 text-[11.5px] text-zinc-500">
              Chưa có cuộc hội thoại độc lập.
            </p>
          ) : (
            <div className="space-y-0.5">
              {conversationSessions
                .slice(0, SESSION_PREVIEW_COUNT)
                .map((s) => renderSessionRow(s, { sectionKey: "conversations" }))}
              {conversationSessions.length > SESSION_PREVIEW_COUNT && (
                <>
                  <Collapse open={showAllConversations}>
                    <div className="space-y-0.5">
                      {conversationSessions
                        .slice(SESSION_PREVIEW_COUNT)
                        .map((s) => renderSessionRow(s, { sectionKey: "conversations" }))}
                    </div>
                  </Collapse>
                  <ShowMoreButton
                    expanded={showAllConversations}
                    hiddenCount={conversationSessions.length - SESSION_PREVIEW_COUNT}
                    onToggle={() => setShowAllConversations((v) => !v)}
                  />
                </>
              )}
            </div>
          )}
        </section>

        {/* Projects */}
        <section className="space-y-1">
          <div className="px-1.5 min-h-8 md:min-h-0 flex items-center justify-between">
            <span className="text-[11px] font-medium text-zinc-500">
              Projects {projects.length > 0 ? `(${projects.length})` : ""}
            </span>
            <Button
              size="sm"
              onClick={handleOpenAddProject}
              title="Add Local Project Folder"
              className="gap-1"
            >
              <Plus aria-hidden="true" className="w-3 h-3" />
              <span>Add</span>
            </Button>
          </div>

          {projects.length === 0 ? (
            <Button
              variant="secondary"
              size="lg"
              fullWidth
              onClick={handleOpenAddProject}
              className="border-dashed border-white/[0.1] text-zinc-500 hover:text-zinc-200"
            >
              + Add a project folder
            </Button>
          ) : (
            <div className="space-y-0.5">
              {sortedProjects.map((proj) => {
                const projSessions = sessionsByProject.get(proj.id) ?? [];
                const isExpanded = expandedProjects[proj.id] ?? true;
                const activeInProj = projSessions.filter((s) => Boolean(runningMap[s.id])).length;
                const rowKey = projectRowKey(proj.id);
                const isMenuOpen = openMenu?.rowKey === rowKey;

                if (editingKey === rowKey) {
                  return (
                    <div
                      key={proj.id}
                      className="px-2 py-1 flex items-center gap-1 rounded-lg bg-agy-elevated border border-amber-400/50 focus-within:ring-2 focus-within:ring-agy-accent/40"
                    >
                      <input
                        autoFocus
                        onFocus={(e) => e.currentTarget.select()}
                        value={draftTitle}
                        onChange={(e) => setDraftTitle(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void commitProjectRename(proj.id);
                          if (e.key === "Escape") setEditingKey(null);
                        }}
                        className="flex-1 min-w-0 bg-transparent text-xs py-1 md:py-0 text-zinc-100 focus:outline-none"
                      />
                      <Button
                        variant="bare"
                        size="icon-sm"
                        onClick={() => void commitProjectRename(proj.id)}
                        aria-label="Save project name"
                        className="text-amber-300 hover:text-amber-200 hover:bg-amber-500/15"
                      >
                        <Check aria-hidden="true" className="w-4 h-4 md:w-3.5 md:h-3.5" />
                      </Button>
                      <Button
                        variant="bare"
                        size="icon-sm"
                        onClick={() => setEditingKey(null)}
                        aria-label="Cancel rename"
                        className="text-zinc-500 hover:text-zinc-300"
                      >
                        <X aria-hidden="true" className="w-4 h-4 md:w-3.5 md:h-3.5" />
                      </Button>
                    </div>
                  );
                }

                return (
                  <div key={proj.id} className="space-y-0.5">
                    <div
                      className={cn(
                        "group px-1.5 min-h-9 md:min-h-0 py-1 md:py-1.5 rounded-lg flex items-center gap-1.5 text-[13px] md:text-[13.5px] text-zinc-200 transition-colors",
                        isMenuOpen ? "bg-white/[0.06]" : "hover:bg-white/[0.045]",
                      )}
                    >
                      <button
                        type="button"
                        className="flex-1 min-w-0 text-left flex items-center cursor-pointer gap-1.5 rounded-lg self-stretch -my-1 py-1 md:-my-1.5 md:py-1.5 -ml-1.5 pl-1.5"
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedProjects((prev) => ({ ...prev, [proj.id]: !isExpanded }))
                        }
                      >
                        <ChevronDown
                          aria-hidden="true"
                          className={cn(
                            "w-3.5 h-3.5 text-zinc-500 shrink-0 transition-transform duration-200",
                            !isExpanded && "-rotate-90",
                          )}
                        />
                        <span
                          className={`flex-1 truncate font-medium ${proj.exists ? "" : "text-rose-400"}`}
                          title={proj.exists ? proj.path : `Missing folder: ${proj.path}`}
                        >
                          {proj.name}
                        </span>
                        {activeInProj > 0 && (
                          <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono tabular-nums font-medium shrink-0">
                            {activeInProj}
                          </span>
                        )}
                      </button>
                      {/* Only the two primary actions stay inline; rename /
                          settings / remove live in the kebab menu. */}
                      <div className="flex items-center gap-0.5 shrink-0">
                        <Button
                          size="icon-sm"
                          title={`New chat in ${proj.name}`}
                          aria-label={`New chat in ${proj.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedProjects((prev) => ({ ...prev, [proj.id]: true }));
                            void handleCreateProjectChat(proj.id);
                          }}
                          className="text-zinc-500 hover:text-zinc-100"
                        >
                          <Plus aria-hidden="true" className="w-3.5 h-3.5" />
                        </Button>
                        <Button
                          size="icon-sm"
                          title="Project actions"
                          aria-label="Project actions"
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
                              kind: "project",
                              rowKey,
                              projectId: proj.id,
                              anchorRect: triggerEl.getBoundingClientRect(),
                              triggerEl,
                            });
                          }}
                          className={cn(
                            isMenuOpen
                              ? "opacity-100 text-zinc-100"
                              : "opacity-100 text-zinc-500 hover:text-zinc-100",
                          )}
                        >
                          <MoreVertical aria-hidden="true" className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    </div>

                    <Collapse open={isExpanded}>
                      <div className="ml-2.5 pl-1.5 border-l border-white/[0.06] space-y-0.5">
                        {projSessions.length === 0 ? (
                          <Button
                            align="start"
                            variant="ghost"
                            size="sm"
                            fullWidth
                            onClick={() => void handleCreateProjectChat(proj.id)}
                            className="text-zinc-500 hover:text-zinc-200"
                          >
                            + New chat
                          </Button>
                        ) : (
                          <>
                            {projSessions
                              .slice(0, SESSION_PREVIEW_COUNT)
                              .map((s) =>
                                renderSessionRow(s, { sectionKey: `project:${proj.id}` }),
                              )}
                            {projSessions.length > SESSION_PREVIEW_COUNT && (
                              <>
                                <Collapse open={showAllProjectSessions[proj.id] ?? false}>
                                  <div className="space-y-0.5">
                                    {projSessions
                                      .slice(SESSION_PREVIEW_COUNT)
                                      .map((s) =>
                                        renderSessionRow(s, { sectionKey: `project:${proj.id}` }),
                                      )}
                                  </div>
                                </Collapse>
                                <ShowMoreButton
                                  expanded={showAllProjectSessions[proj.id] ?? false}
                                  hiddenCount={projSessions.length - SESSION_PREVIEW_COUNT}
                                  onToggle={() =>
                                    setShowAllProjectSessions((prev) => ({
                                      ...prev,
                                      [proj.id]: !(prev[proj.id] ?? false),
                                    }))
                                  }
                                />
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </Collapse>
                  </div>
                );
              })}
            </div>
          )}
        </section>
          </>
        )}
      </div>

      {/* Bottom Utility Dock (AGY Studio style) */}
      <div className="px-2 py-1.5 md:p-2.5 border-t border-white/[0.06] space-y-0.5 md:space-y-1 shrink-0 bg-agy-sidebar">
        <Button
          align="between"
          variant="ghost"
          size="md"
          fullWidth
          onClick={handleOpenSettings}
          className="gap-2"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Settings aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
            <span className="truncate">Settings</span>
          </span>
        </Button>
      </div>
      </div>

      {openMenu &&
        (menuSession || menuProject) &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={menuSession ? "Conversation actions" : "Project actions"}
            style={{
              top: menuPos ? `${menuPos.top}px` : `${Math.max(8, openMenu.anchorRect.top - 4)}px`,
              left: menuPos ? `${menuPos.left}px` : `${openMenu.anchorRect.right + 8}px`,
            }}
            onClick={(e) => e.stopPropagation()}
            className="agy-pop-in fixed z-50 w-44 rounded-xl bg-agy-canvas border border-white/[0.12] shadow-[0_16px_44px_rgba(0,0,0,0.72)] p-1 space-y-px select-none"
          >
            {menuSession ? (
              <>
            {runningMap[menuSession.id] && (
              <Button
                align="start"
                variant="bare"
                size="sm"
                fullWidth
                role="menuitem"
                onClick={() => {
                  setOpenMenu(null);
                  onAbortSession(menuSession.id);
                }}
                className="gap-2 text-rose-300 hover:bg-rose-500/15 hover:text-rose-200"
              >
                <Square aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3 fill-current shrink-0" />
                <span>Stop</span>
              </Button>
            )}

            <Button

              align="start"
              size="sm"
              fullWidth
              role="menuitem"
              onClick={() => {
                setOpenMenu(null);
                void onTogglePinSession(menuSession.id, !menuSession.pinned);
              }}
              className="gap-2 text-zinc-200 hover:text-amber-300"
            >
              {menuSession.pinned ? (
                <PinOff aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
              ) : (
                <Pin aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
              )}
              <span>{menuSession.pinned ? "Unpin" : "Pin"}</span>
            </Button>

            <Button

              align="start"
              size="sm"
              fullWidth
              role="menuitem"
              onClick={() => {
                const targetRowKey = openMenu.rowKey;
                setOpenMenu(null);
                startRename(menuSession, targetRowKey);
              }}
              className="gap-2 text-zinc-200 hover:text-zinc-50"
            >
              <Pencil aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
              <span>Rename</span>
            </Button>

            <Button

              align="start"
              size="sm"
              fullWidth
              role="menuitem"
              onClick={() => {
                const targetId = menuSession.id;
                setOpenMenu(null);
                void handleCopySessionId(targetId);
              }}
              className="gap-2 text-zinc-200 hover:text-zinc-50"
            >
              <Copy aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
              <span>Copy ID</span>
            </Button>

            <div className="my-1 border-t border-white/[0.07]" />

            <Button

              align="start"
              variant="bare"
              size="sm"
              fullWidth
              role="menuitem"
              onClick={() => {
                const targetId = menuSession.id;
                setOpenMenu(null);
                void onDeleteSession(targetId);
              }}
              className="gap-2 text-rose-400 hover:bg-rose-500/15 hover:text-rose-300"
            >
              <Trash2 aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
              <span>Delete</span>
            </Button>
              </>
            ) : menuProject ? (
              <>
                <Button
                  align="start"
                  size="sm"
                  fullWidth
                  role="menuitem"
                  onClick={() => {
                    const proj = menuProject;
                    setOpenMenu(null);
                    startProjectRename(proj);
                  }}
                  className="gap-2 text-zinc-200 hover:text-zinc-50"
                >
                  <Pencil aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span>Rename</span>
                </Button>

                <Button
                  align="start"
                  size="sm"
                  fullWidth
                  role="menuitem"
                  onClick={() => {
                    const id = menuProject.id;
                    setOpenMenu(null);
                    handleOpenProjectSettings(id);
                  }}
                  className="gap-2 text-zinc-200 hover:text-zinc-50"
                >
                  <Settings aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span>Settings</span>
                </Button>

                <div className="my-1 border-t border-white/[0.07]" />

                <Button
                  align="start"
                  variant="bare"
                  size="sm"
                  fullWidth
                  role="menuitem"
                  onClick={() => {
                    const id = menuProject.id;
                    setOpenMenu(null);
                    void onRemoveProject(id);
                  }}
                  className="gap-2 text-rose-400 hover:bg-rose-500/15 hover:text-rose-300"
                >
                  <Trash2 aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span>Remove</span>
                </Button>
              </>
            ) : null}
          </div>,
          document.body,
        )}
    </aside>
  );
}
