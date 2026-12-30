import type {
  ActiveSessionRuntimeSummary,
  HqNodeSessionsResponse,
  HqRole,
  ProjectRecord,
  SessionSummary,
} from "@studio/protocol";
import { BotAvatar } from "bot-avatars";
import { ArrowUpRight, Check, FolderPlus, Loader2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { guardClickAfterDismiss } from "../../lib/click-guard";
import { cn } from "../../lib/cn";
import { Button } from "../ui/Button";

export function ChiefBotIcon({
  running = false,
  paused,
  size = 22,
}: {
  running?: boolean;
  paused: boolean;
  size?: number;
}) {
  return (
    <BotAvatar
      type="hexagon"
      color="#7c6cf0"
      shading="plastic"
      face="eyes"
      size={size}
      state={running ? "working" : "default"}
      jumpEvery={running ? 4 : 0}
      jumpHeight={16}
      paused={paused}
      theme="dark"
      aria-hidden="true"
    />
  );
}

export function DevOpsBotIcon({
  running = false,
  paused,
  size = 22,
}: {
  running?: boolean;
  paused: boolean;
  size?: number;
}) {
  return (
    <BotAvatar
      type="mech"
      color="#34d399"
      shading="plastic"
      face="eyes"
      size={size}
      state={running ? "working" : "default"}
      jumpEvery={running ? 4 : 0}
      jumpHeight={16}
      paused={paused}
      theme="dark"
      aria-hidden="true"
    />
  );
}

export function LeadBotIcon({
  running = false,
  paused,
  size = 20,
}: {
  running?: boolean;
  paused: boolean;
  size?: number;
}) {
  return (
    <BotAvatar
      type="droid"
      color="#cabca5"
      shading="plastic"
      face="eyes"
      size={size}
      state={running ? "working" : "default"}
      jumpEvery={running ? 4 : 0}
      jumpHeight={16}
      paused={paused}
      theme="dark"
      aria-hidden="true"
    />
  );
}

export interface HqLauncherAnchor {
  triggerEl: HTMLButtonElement;
  placement: "right" | "bottom";
}

export interface HqLauncherState {
  chiefRunning: boolean;
  devopsRunning: boolean;
  leadsByProject: Map<string, SessionSummary>;
  isLeadRunning: (projectId: string) => boolean;
  anyHqRunning: boolean;
}

export function computeHqLauncherState(params: {
  hqSessions: HqNodeSessionsResponse | null | undefined;
  runningMap: Record<string, ActiveSessionRuntimeSummary>;
  activeHqRole?: HqRole | null;
  activeSessionId?: string | null;
  activeSessionProjectId?: string | null;
}): HqLauncherState {
  const { hqSessions, runningMap, activeHqRole, activeSessionId, activeSessionProjectId } = params;
  const activeIsRunning = Boolean(activeSessionId && runningMap[activeSessionId]);

  const leadsByProject = new Map<string, SessionSummary>();
  for (const lead of hqSessions?.leads ?? []) {
    if (lead.projectId && !leadsByProject.has(lead.projectId)) {
      leadsByProject.set(lead.projectId, lead);
    }
  }

  const chiefRunning = Boolean(hqSessions?.chief && runningMap[hqSessions.chief.id]);
  const devopsRunning = Boolean(
    (hqSessions?.devops && runningMap[hqSessions.devops.id]) ||
      (activeHqRole === "devops" && activeIsRunning),
  );
  const isLeadRunning = (projectId: string): boolean => {
    const tracked = leadsByProject.get(projectId);
    if (tracked && runningMap[tracked.id]) return true;
    return activeHqRole === "lead" && activeSessionProjectId === projectId && activeIsRunning;
  };

  let anyLeadRunning = activeHqRole === "lead" && activeIsRunning;
  if (!anyLeadRunning) {
    for (const lead of leadsByProject.values()) {
      if (runningMap[lead.id]) {
        anyLeadRunning = true;
        break;
      }
    }
  }

  return {
    chiefRunning,
    devopsRunning,
    leadsByProject,
    isLeadRunning,
    anyHqRunning: chiefRunning || devopsRunning || anyLeadRunning,
  };
}

export function sortProjectsForHqLauncher(
  projects: ProjectRecord[],
  opts: {
    activeSessionProjectId?: string | null;
    leadsByProject: Map<string, SessionSummary>;
    isLeadRunning: (projectId: string) => boolean;
  },
): ProjectRecord[] {
  const { activeSessionProjectId, leadsByProject, isLeadRunning } = opts;
  return projects
    .map((project, index) => ({ project, index }))
    .sort((a, b) => {
      const aActive = activeSessionProjectId === a.project.id;
      const bActive = activeSessionProjectId === b.project.id;
      if (aActive !== bActive) return aActive ? -1 : 1;

      const aRunning = isLeadRunning(a.project.id);
      const bRunning = isLeadRunning(b.project.id);
      if (aRunning !== bRunning) return aRunning ? -1 : 1;

      const aLead = leadsByProject.get(a.project.id);
      const bLead = leadsByProject.get(b.project.id);
      const aHasLead = Boolean(aLead);
      const bHasLead = Boolean(bLead);
      if (aHasLead !== bHasLead) return aHasLead ? -1 : 1;
      if (aLead && bLead && aLead.lastMessageAt !== bLead.lastMessageAt) {
        return bLead.lastMessageAt - aLead.lastMessageAt;
      }

      return a.index - b.index;
    })
    .map((entry) => entry.project);
}

function formatRelativeTimeCompact(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  return `${Math.floor(diffHr / 24)}d`;
}

function formatSessionMeta(session: SessionSummary | null | undefined, emptyLabel: string): string {
  if (!session || session.turnCount <= 0) return emptyLabel;
  return `${session.turnCount} turns · ${formatRelativeTimeCompact(session.lastMessageAt)}`;
}

export function HqLauncherButton({
  open,
  workspaceLabel,
  hqPendingApprovalsCount,
  anyHqRunning,
  activeHqRole,
  paused,
  tabIndex,
  onClick,
}: {
  open: boolean;
  workspaceLabel: string;
  hqPendingApprovalsCount: number;
  anyHqRunning: boolean;
  activeHqRole?: HqRole | null;
  paused: boolean;
  tabIndex?: number;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
}) {
  const isHqSessionActive = activeHqRole === "devops" || activeHqRole === "lead";
  const label = `HQ · ${workspaceLabel}`;
  return (
    <Button
      size="icon-md"
      variant="secondary"
      tabIndex={tabIndex}
      aria-haspopup="menu"
      aria-expanded={open}
      title={label}
      aria-label={label}
      onClick={onClick}
      className={cn(
        "relative",
        open && "bg-agy-elevated border-white/[0.16]",
        !open && isHqSessionActive && "ring-1 ring-agy-accent/55 border-agy-accent/40",
      )}
    >
      <ChiefBotIcon running={anyHqRunning} paused={paused} />
      {hqPendingApprovalsCount > 0 && (
        <span className="absolute -top-1 -right-1 text-[9px] font-mono tabular-nums px-1 rounded-full bg-amber-400 text-zinc-950 font-semibold">
          {hqPendingApprovalsCount}
        </span>
      )}
      {anyHqRunning && (
        <span
          aria-hidden="true"
          className="absolute bottom-0.5 right-0.5 w-2 h-2 rounded-full bg-emerald-400 animate-pulse ring-2 ring-agy-sidebar"
        />
      )}
    </Button>
  );
}

export function HqLauncherPopover({
  anchor,
  workspaceLabel,
  projects,
  hqSessions,
  runningMap,
  activeSessionId,
  activeHqRole,
  activeSessionProjectId,
  hqPendingApprovalsCount,
  onClose,
  onAfterSelect,
  onOpenChiefHq,
  onOpenDevOps,
  onOpenProjectLead,
  onOpenAddProject,
}: {
  anchor: HqLauncherAnchor;
  workspaceLabel: string;
  projects: ProjectRecord[];
  hqSessions: HqNodeSessionsResponse | null | undefined;
  runningMap: Record<string, ActiveSessionRuntimeSummary>;
  activeSessionId: string | null;
  activeHqRole?: HqRole | null;
  activeSessionProjectId?: string | null;
  hqPendingApprovalsCount: number;
  onClose: () => void;
  onAfterSelect?: () => void;
  onOpenChiefHq?: () => void;
  onOpenDevOps?: () => Promise<void> | void;
  onOpenProjectLead?: (projectId: string) => Promise<void> | void;
  onOpenAddProject: () => void;
}) {
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const state = useMemo(
    () =>
      computeHqLauncherState({
        hqSessions,
        runningMap,
        activeHqRole,
        activeSessionId,
        activeSessionProjectId,
      }),
    [hqSessions, runningMap, activeHqRole, activeSessionId, activeSessionProjectId],
  );

  const orderedProjects = useMemo(
    () =>
      sortProjectsForHqLauncher(projects, {
        activeSessionProjectId,
        leadsByProject: state.leadsByProject,
        isLeadRunning: state.isLeadRunning,
      }),
    [projects, activeSessionProjectId, state],
  );

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || anchor.triggerEl.contains(target)) {
        return;
      }
      guardClickAfterDismiss();
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        anchor.triggerEl.focus();
      }
    };
    const onResize = () => onClose();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [anchor, onClose]);

  useLayoutEffect(() => {
    if (!anchor.triggerEl.isConnected) {
      onClose();
      return;
    }
    const anchorRect = anchor.triggerEl.getBoundingClientRect();
    const popRect = popoverRef.current?.getBoundingClientRect();
    const popWidth = popRect?.width ?? 292;
    const popHeight = popRect?.height ?? 320;
    const gap = 8;
    const margin = 8;

    const vv = window.visualViewport;
    const vpLeft = vv?.offsetLeft ?? 0;
    const vpTop = vv?.offsetTop ?? 0;
    const vpWidth = vv?.width ?? window.innerWidth;
    const vpHeight = vv?.height ?? window.innerHeight;

    let left: number;
    let top: number;
    if (anchor.placement === "right") {
      left = anchorRect.right + gap;
      if (left + popWidth > vpLeft + vpWidth - margin) {
        left = anchorRect.left - popWidth - gap;
      }
      left = Math.max(vpLeft + margin, Math.min(left, vpLeft + vpWidth - popWidth - margin));
      top = Math.max(
        vpTop + margin,
        Math.min(anchorRect.top - 4, vpTop + vpHeight - popHeight - margin),
      );
    } else {
      top = anchorRect.bottom + gap;
      if (top + popHeight > vpTop + vpHeight - margin) {
        const aboveTop = anchorRect.top - popHeight - gap;
        if (aboveTop >= vpTop + margin) {
          top = aboveTop;
        } else {
          top = Math.max(vpTop + margin, vpTop + vpHeight - popHeight - margin);
        }
      }
      left = Math.max(
        vpLeft + margin,
        Math.min(anchorRect.left, vpLeft + vpWidth - popWidth - margin),
      );
    }
    setPos({ top, left });
  }, [anchor, orderedProjects.length, onClose]);

  const handleOpenChief = () => {
    if (!onOpenChiefHq || busyKey) return;
    onClose();
    onAfterSelect?.();
    onOpenChiefHq();
  };

  const handleOpenDevOps = async () => {
    if (!onOpenDevOps || busyKey) return;
    setBusyKey("devops");
    try {
      await onOpenDevOps();
      if (mountedRef.current) {
        onClose();
        onAfterSelect?.();
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleOpenLead = async (projectId: string) => {
    if (!onOpenProjectLead || busyKey) return;
    const key = `lead:${projectId}`;
    setBusyKey(key);
    try {
      await onOpenProjectLead(projectId);
      if (mountedRef.current) {
        onClose();
        onAfterSelect?.();
      }
    } finally {
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleAddProject = () => {
    onClose();
    onAfterSelect?.();
    onOpenAddProject();
  };

  const devopsActive = activeHqRole === "devops";
  const devopsSession = hqSessions?.devops ?? null;

  return createPortal(
    <div
      ref={popoverRef}
      role="menu"
      aria-label={`HQ · ${workspaceLabel}`}
      style={{
        position: "fixed",
        top: pos ? `${pos.top}px` : "-9999px",
        left: pos ? `${pos.left}px` : "-9999px",
        visibility: pos ? "visible" : "hidden",
      }}
      className="agy-pop-in z-[70] w-[292px] max-w-[calc(100vw-16px)] rounded-2xl bg-agy-canvas border border-white/[0.12] shadow-[0_18px_50px_rgba(0,0,0,0.75)] p-1.5 text-zinc-100"
    >
      <div className="px-2.5 pt-1.5 pb-1.5 flex items-center justify-between gap-2">
        <span className="text-[10.5px] font-semibold uppercase tracking-wide text-zinc-400 truncate">
          HQ · {workspaceLabel}
        </span>
        {state.anyHqRunning && (
          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-400 text-zinc-950 px-1.5 py-px text-[10px] font-semibold shrink-0">
            <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-current opacity-80 animate-pulse" />
            <span>Đang chạy</span>
          </span>
        )}
      </div>

      <div className="space-y-0.5">
        {onOpenChiefHq && (
          <button
            type="button"
            role="menuitem"
            disabled={busyKey !== null}
            onClick={handleOpenChief}
            className="w-full rounded-xl px-2.5 py-2 flex items-center gap-2.5 text-left transition-colors hover:bg-white/[0.06] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:opacity-50"
          >
            <div className="w-7 h-7 rounded-full bg-agy-surface border border-white/[0.08] flex items-center justify-center shrink-0">
              <ChiefBotIcon running={state.chiefRunning} paused={false} size={20} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[12.5px] font-medium text-zinc-100 truncate">Chief HQ</span>
                <span className="rounded-full bg-zinc-700 text-zinc-100 px-1.5 py-px text-[10px] font-medium shrink-0">
                  L1
                </span>
              </div>
              <p className="text-[11px] text-zinc-400 truncate">Điều phối toàn node</p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {state.chiefRunning && (
                <span
                  aria-label="Đang chạy"
                  className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
                />
              )}
              {hqPendingApprovalsCount > 0 && (
                <span className="rounded-full bg-amber-400 text-zinc-950 px-1.5 py-px text-[10px] font-mono tabular-nums font-semibold">
                  {hqPendingApprovalsCount}
                </span>
              )}
              <ArrowUpRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500" />
            </div>
          </button>
        )}

        {onOpenDevOps && (
          <button
            type="button"
            role="menuitem"
            disabled={busyKey !== null}
            onClick={() => void handleOpenDevOps()}
            className={cn(
              "w-full rounded-xl px-2.5 py-2 flex items-center gap-2.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:opacity-50",
              devopsActive ? "bg-agy-elevated" : "hover:bg-white/[0.06]",
            )}
          >
            <div className="w-7 h-7 rounded-full bg-agy-surface border border-white/[0.08] flex items-center justify-center shrink-0">
              <DevOpsBotIcon running={state.devopsRunning} paused={false} size={20} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-[12.5px] font-medium text-zinc-100 truncate">@devops</span>
                <span className="rounded-full bg-zinc-700 text-zinc-100 px-1.5 py-px text-[10px] font-medium shrink-0">
                  L2-Ops
                </span>
              </div>
              <p className="text-[11px] text-zinc-400 truncate">
                {formatSessionMeta(devopsSession, "Deploy & verify toàn node")}
              </p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {busyKey === "devops" ? (
                <Loader2 aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400 animate-spin" />
              ) : (
                <>
                  {state.devopsRunning && (
                    <span
                      aria-label="Đang chạy"
                      className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
                    />
                  )}
                  {devopsActive && <Check aria-hidden="true" className="w-3.5 h-3.5 text-agy-accent" />}
                </>
              )}
            </div>
          </button>
        )}
      </div>

      {onOpenProjectLead && (
        <>
          <div className="my-1.5 border-t border-white/[0.07]" />
          <div className="px-2.5 pb-1 flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-zinc-400">
              Project Leads
            </span>
            <span className="rounded-full bg-zinc-700 text-zinc-100 px-1.5 py-px text-[10px] font-mono tabular-nums font-medium">
              {orderedProjects.length}
            </span>
          </div>

          {orderedProjects.length === 0 ? (
            <div className="px-2.5 py-3 text-center space-y-2">
              <p className="text-[11.5px] text-zinc-400">Chưa có project nào trên node này.</p>
              <Button size="sm" variant="secondary" onClick={handleAddProject} className="gap-1.5">
                <FolderPlus aria-hidden="true" className="w-3.5 h-3.5" />
                <span>Thêm project</span>
              </Button>
            </div>
          ) : (
            <div className="max-h-[260px] overflow-y-auto overscroll-contain space-y-0.5 pr-0.5">
              {orderedProjects.map((project) => {
                const leadSession = state.leadsByProject.get(project.id) ?? null;
                const leadRunning = state.isLeadRunning(project.id);
                const leadActive = activeHqRole === "lead" && activeSessionProjectId === project.id;
                const isBusy = busyKey === `lead:${project.id}`;
                return (
                  <button
                    key={project.id}
                    type="button"
                    role="menuitem"
                    disabled={busyKey !== null}
                    onClick={() => void handleOpenLead(project.id)}
                    className={cn(
                      "w-full rounded-xl px-2.5 py-1.5 flex items-center gap-2.5 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:opacity-50",
                      leadActive ? "bg-agy-elevated" : "hover:bg-white/[0.06]",
                    )}
                  >
                    <div className="w-6.5 h-6.5 rounded-full bg-agy-surface border border-white/[0.08] flex items-center justify-center shrink-0">
                      <LeadBotIcon running={leadRunning} paused={false} size={18} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-medium text-zinc-100 truncate">
                        {project.name}
                      </div>
                      <div className="text-[10.5px] text-zinc-400 truncate">
                        {formatSessionMeta(leadSession, "Chưa có hội thoại · L2")}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {isBusy ? (
                        <Loader2 aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400 animate-spin" />
                      ) : (
                        <>
                          {leadRunning && (
                            <span
                              aria-label="Đang chạy"
                              className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"
                            />
                          )}
                          {leadActive && (
                            <Check aria-hidden="true" className="w-3.5 h-3.5 text-agy-accent" />
                          )}
                        </>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}
