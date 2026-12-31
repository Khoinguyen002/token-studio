import {
  applyThinkingStatus,
  appendTurnBlockDelta,
  appendTurnToolBlock,
  upsertTurnWidgetBlock,
  mergeUsageMetrics,
  type ActiveSessionRuntimeSummary,
  type AdapterId,
  type AgySessionRuntimeState,
  type BackgroundTaskSummary,
  type ScheduledJobSummary,
  type WakeupPausedState,
  type AttachedContext,
  type CompactSessionResult,
  type HqNodeSessionsResponse,
  type MuseAuditAlert,
  type MuseAuditSummary,
  type PermissionMode,
  type ProjectRecord,
  type QueuedMessage,
  type SendNowPendingState,
  type SessionDetail,
  type SessionSummary,
  type SessionTodoItem,
  type StoredTurn,
  type StudioEvent,
  type SubagentSummary,
  type TodoStatus,
} from "@studio/protocol";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { NotifyFn } from "../components/ToastViewport";
import { api, buildWsUrl, type ConcurrencySnapshot } from "../lib/api";
import {
  normalizeDefaultAdapter,
  normalizePermissionModeForAdapter,
} from "../lib/defaultModel";
import { reportClientLog, setClientTelemetryContext } from "../lib/telemetry";
import { createSendTracer } from "../lib/sendTrace";

const sendTracer = createSendTracer(reportClientLog);

export type UnreadStatus = "completed" | "error";

export const DRAFT_SESSION_ID = "__draft__";

export interface PendingUploadFile {
  id: string;
  file: File;
  name: string;
  mimeType: string;
  size: number;
  previewUrl?: string;
}

const MAX_UPLOAD_FILES = 8;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const ACTIVITY_SORT_THROTTLE_MS = 5_000;

interface PendingDeltaChunk {
  kind: "thinking" | "text";
  delta: string;
  blockId?: string;
}

interface PendingDeltaBatch {
  sessionId: string;
  turnId: string;
  chunks: PendingDeltaChunk[];
  maxSeq: number;
}

const ACTIVE_SESSION_STORAGE_KEY = "token_studio_active_session_id";
const INITIAL_TURN_LIMIT = 12;
const OLDER_TURN_PAGE_SIZE = 15;

function sortSubagentSummaries(list: SubagentSummary[]): SubagentSummary[] {
  const rank = (s: SubagentSummary): number => {
    if (s.status === "running" || s.status === "queued") return 0;
    if (!s.closed && s.status !== "closed") return 1;
    return 2;
  };
  return [...list].sort((a, b) => {
    const ar = rank(a);
    const br = rank(b);
    if (ar !== br) return ar - br;
    return b.lastMessageAt - a.lastMessageAt || b.createdAt - a.createdAt;
  });
}

function mergeSubagentLists(
  fetched: SubagentSummary[],
  current: SubagentSummary[],
): SubagentSummary[] {
  if (current.length === 0) return sortSubagentSummaries(fetched);
  const currentById = new Map(current.map((s) => [s.id, s]));
  const merged = fetched.map((s) => {
    const cur = currentById.get(s.id);
    return cur && cur.updatedAt > s.updatedAt ? cur : s;
  });
  return sortSubagentSummaries(merged);
}

function applyDeltaChunkToTurn(turn: StoredTurn, chunk: PendingDeltaChunk): StoredTurn {
  const existingBlocks = turn.blocks ?? [];
  const res = appendTurnBlockDelta(
    existingBlocks,
    chunk.kind,
    chunk.delta,
    chunk.blockId,
    Date.now(),
  );
  if (chunk.kind === "thinking") {
    const sep =
      res.startedNewBlock &&
      turn.thinking.length > 0 &&
      !turn.thinking.endsWith("\n") &&
      !chunk.delta.startsWith("\n")
        ? "\n\n"
        : "";
    return { ...turn, thinking: turn.thinking + sep + chunk.delta, blocks: res.blocks };
  }
  const sep =
    res.startedNewBlock &&
    turn.text.length > 0 &&
    !turn.text.endsWith("\n") &&
    !chunk.delta.startsWith("\n")
      ? "\n\n"
      : "";
  return { ...turn, text: turn.text + sep + chunk.delta, blocks: res.blocks };
}

export function applyEventToTurn(turn: StoredTurn, event: StudioEvent): StoredTurn {
  if ("eventSeq" in event && event.eventSeq && turn.liveEventSeq && event.eventSeq <= turn.liveEventSeq) {
    return turn;
  }
  const nextSeq =
    "eventSeq" in event && event.eventSeq
      ? Math.max(turn.liveEventSeq ?? 0, event.eventSeq)
      : turn.liveEventSeq;

  switch (event.type) {
    case "turn_status":
      return {
        ...turn,
        status: event.status,
        statusNote: event.status === "running" ? undefined : turn.statusNote,
        liveEventSeq: nextSeq,
      };
    case "status":
      return {
        ...turn,
        statusNote: event.message.trim() ? event.message : undefined,
        liveEventSeq: nextSeq,
      };
    case "thinking_status":
      return { ...turn, blocks: applyThinkingStatus(turn.blocks ?? [], event), liveEventSeq: nextSeq };
    case "thinking_delta":
      return {
        ...applyDeltaChunkToTurn(turn, {
          kind: "thinking",
          delta: event.delta,
          blockId: event.blockId,
        }),
        liveEventSeq: nextSeq,
      };
    case "turn_widget":
      return {
        ...turn,
        blocks: upsertTurnWidgetBlock(turn.blocks ?? [], event.widget, Date.now()),
        liveEventSeq: nextSeq,
      };
    case "text_delta":
      return {
        ...applyDeltaChunkToTurn(turn, {
          kind: "text",
          delta: event.delta,
          blockId: event.blockId,
        }),
        liveEventSeq: nextSeq,
      };
    case "tool_call": {
      const now = Date.now();
      if (turn.tools.some((t) => t.id === event.toolCallId)) {
        return {
          ...turn,
          tools: turn.tools.map((t) =>
            t.id === event.toolCallId ? { ...t, input: event.input } : t,
          ),
          liveEventSeq: nextSeq,
        };
      }
      return {
        ...turn,
        tools: [
          ...turn.tools,
          { id: event.toolCallId, name: event.toolName, input: event.input, startedAt: now },
        ],
        blocks: appendTurnToolBlock(turn.blocks ?? [], event.toolCallId, now),
        liveEventSeq: nextSeq,
      };
    }
    case "tool_result": {
      const now = Date.now();
      return {
        ...turn,
        tools: turn.tools.map((t) =>
          t.id === event.toolCallId
            ? { ...t, output: event.output, isError: event.isError, finishedAt: now }
            : t,
        ),
        liveEventSeq: nextSeq,
      };
    }
    case "permission_request":
      if (turn.permissions.some((p) => p.requestId === event.requestId)) {
        return { ...turn, liveEventSeq: nextSeq };
      }
      return {
        ...turn,
        permissions: [
          ...turn.permissions,
          {
            requestId: event.requestId,
            toolName: event.toolName,
            summary: event.summary,
            decision: event.decision,
            options: event.options,
          },
        ],
        liveEventSeq: nextSeq,
      };
    case "permission_resolved":
      return {
        ...turn,
        permissions: turn.permissions.map((p) =>
          p.requestId === event.requestId
            ? { ...p, decision: event.decision, resolvedOptionId: event.optionId }
            : p,
        ),
        liveEventSeq: nextSeq,
      };
    case "usage":
      return {
        ...turn,
        usage: mergeUsageMetrics(turn.usage, event.usage),
        liveEventSeq: nextSeq,
      };
    case "error":
      return { ...turn, error: event.message, liveEventSeq: nextSeq };
    case "turn_done": {
      const finishedAt = Date.now();
      const blocks = turn.blocks?.map((b) =>
        b.type === "thinking" && b.finishedAt === undefined ? { ...b, finishedAt } : b,
      );
      return {
        ...turn,
        blocks,
        status:
          event.status ??
          (event.aborted ? "aborted" : turn.error ? "error" : "completed"),
        durationMs: event.durationMs,
        statusNote: undefined,
        finishedAt,
        liveEventSeq: nextSeq,
      };
    }
    case "turn_updated": {
      if ((turn.revision ?? 0) >= event.revision) {
        return turn;
      }
      return {
        ...turn,
        text: event.text,
        blocks: event.blocks,
        revision: event.revision,
      };
    }
    default:
      return turn;
  }
}

export interface UseStudioSessionsOptions {
  onMuseWatchStatus?: (event: { accountId: string; watch: MuseAuditSummary }) => void;
  onMuseAuditAlert?: (event: {
    accountId: string;
    accountLabel: string;
    alert: MuseAuditAlert;
    quarantined: boolean;
  }) => void;
}

export function useStudioSessions(
  onToast: NotifyFn,
  workspaceNodeId: string,
  options?: UseStudioSessionsOptions,
) {
  // Each remote node workspace remembers its own last active session.
  const storageKey = `${ACTIVE_SESSION_STORAGE_KEY}:node:${workspaceNodeId}`;
  const [allProjects, setAllProjects] = useState<ProjectRecord[]>([]);
  // Workspace scoping for projects (strictly bound to workspaceNodeId in Pure Hub mode).
  const projects = useMemo(
    () => allProjects.filter((p) => p.nodeId === workspaceNodeId),
    [allProjects, workspaceNodeId],
  );
  const [allSessions, setAllSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(() =>
    sessionStorage.getItem(storageKey),
  );
  const [activeSession, setActiveSession] = useState<SessionDetail | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingSession, setLoadingSession] = useState(false);
  const [loadingOlderTurns, setLoadingOlderTurns] = useState(false);

  const [runningMap, setRunningMap] = useState<Record<string, ActiveSessionRuntimeSummary>>({});
  const [unreadMap, setUnreadMap] = useState<Record<string, UnreadStatus>>({});
  // Last live-activity timestamp per session (any turn event: tool call, thinking,
  // text...). Drives the sidebar's running-first sort while a turn is still in flight.
  const [activityMap, setActivityMap] = useState<Record<string, number>>({});
  const activityRef = useRef<Record<string, number>>({});
  const lastActivityFlushRef = useRef(0);
  const activityFlushTimerRef = useRef<number | null>(null);
  const [concurrency, setConcurrency] = useState<ConcurrencySnapshot>({
    active: 0,
    queued: 0,
    max: 10,
  });
  const [wsConnected, setWsConnected] = useState(false);
  const [wsReconnectNonce, setWsReconnectNonce] = useState(0);
  const hqPendingApprovalIdsRef = useRef<Set<string>>(new Set());
  const hqApprovalsSeqRef = useRef(0);
  const [hqPendingApprovalsCount, setHqPendingApprovalsCount] = useState(0);
  const hqSessionsSeqRef = useRef(0);
  const [hqSessions, setHqSessions] = useState<HqNodeSessionsResponse | null>(null);
  const refreshHqSessions = useCallback(() => {
    const seq = ++hqSessionsSeqRef.current;
    void api
      .hqSessions(workspaceNodeId)
      .then((res) => {
        if (seq !== hqSessionsSeqRef.current) return;
        setHqSessions(res);
      })
      .catch(() => {
        // Keep last verified per-node HQ sessions snapshot on transient error.
      });
  }, [workspaceNodeId]);
  const refreshHqSessionsRef = useRef(refreshHqSessions);
  refreshHqSessionsRef.current = refreshHqSessions;
  const upsertHqSession = useCallback(
    (session: SessionSummary) => {
      if (session.nodeId && session.nodeId !== workspaceNodeId) return;
      if (session.hqRole !== "chief" && session.hqRole !== "devops" && session.hqRole !== "lead") {
        return;
      }
      setHqSessions((prev) => {
        const base: HqNodeSessionsResponse =
          prev && prev.nodeId === workspaceNodeId
            ? prev
            : { nodeId: workspaceNodeId, chief: null, devops: null, leads: [] };
        if (session.hqRole === "chief") {
          return { ...base, chief: session };
        }
        if (session.hqRole === "devops") {
          return { ...base, devops: session };
        }
        if (!session.projectId) return base;
        const leads = [
          session,
          ...base.leads.filter((l) => l.projectId !== session.projectId && l.id !== session.id),
        ];
        return { ...base, leads };
      });
    },
    [workspaceNodeId],
  );
  const sessionCacheRef = useRef<Map<string, SessionDetail>>(new Map());
  const sessionCacheVersionRef = useRef<Map<string, number>>(new Map());
  const prefetchInFlightRef = useRef<Set<string>>(new Set());
  const putSessionCache = useCallback((detail: SessionDetail) => {
    const cache = sessionCacheRef.current;
    if (cache.has(detail.id)) cache.delete(detail.id);
    cache.set(detail.id, detail);
    if (cache.size > 15) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }, []);

  useEffect(() => {
    if (activeSession && activeSession.id !== DRAFT_SESSION_ID) {
      putSessionCache(activeSession);
    }
  }, [activeSession, putSessionCache]);

  // Per-session prompt drafts, attached editor context, and pending file uploads
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [attachedBySession, setAttachedBySession] = useState<Record<string, AttachedContext[]>>({});
  const [pendingFilesBySession, setPendingFilesBySession] = useState<
    Record<string, PendingUploadFile[]>
  >({});
  const [submittingSessionId, setSubmittingSessionId] = useState<string | null>(null);
  const [compactingSessionId, setCompactingSessionId] = useState<string | null>(null);
  const [queueBySession, setQueueBySession] = useState<Record<string, QueuedMessage[]>>({});
  const [pendingSendNowBySession, setPendingSendNowBySession] = useState<
    Record<string, SendNowPendingState | null>
  >({});
  const [subagentsBySession, setSubagentsBySession] = useState<Record<string, SubagentSummary[]>>(
    {},
  );
  const [todosBySession, setTodosBySession] = useState<Record<string, SessionTodoItem[]>>({});
  const [tasksBySession, setTasksBySession] = useState<Record<string, BackgroundTaskSummary[]>>({});
  const [schedulesBySession, setSchedulesBySession] = useState<Record<string, ScheduledJobSummary[]>>({});
  const [wakeupPausedBySession, setWakeupPausedBySession] = useState<
    Record<string, WakeupPausedState | null>
  >({});
  const [agyRuntimeBySession, setAgyRuntimeBySession] = useState<
    Record<string, AgySessionRuntimeState | null>
  >({});
  const [workspaceRefreshNonce, setWorkspaceRefreshNonce] = useState(0);

  const wsRef = useRef<WebSocket | null>(null);
  const rawSubscribersRef = useRef<Set<(ev: StudioEvent) => void>>(new Set());
  const subscribeRawEvents = useCallback((fn: (ev: StudioEvent) => void) => {
    rawSubscribersRef.current.add(fn);
    return () => {
      rawSubscribersRef.current.delete(fn);
    };
  }, []);
  const workspaceRefreshTimerRef = useRef<number | null>(null);
  const mutatingToolCallIdsRef = useRef<Set<string>>(new Set());
  const scheduleWorkspaceRefresh = useCallback(() => {
    if (workspaceRefreshTimerRef.current !== null) return;
    workspaceRefreshTimerRef.current = window.setTimeout(() => {
      workspaceRefreshTimerRef.current = null;
      setWorkspaceRefreshNonce((n) => n + 1);
    }, 400);
  }, []);
  const activeSessionIdRef = useRef<string | null>(activeSessionId);
  const explicitSelectionRef = useRef(false);
  const activeSessionRef = useRef<SessionDetail | null>(activeSession);
  const allSessionsRef = useRef<SessionSummary[]>(allSessions);
  const projectsRef = useRef<ProjectRecord[]>(projects);
  const pendingFilesRef = useRef<Record<string, PendingUploadFile[]>>(pendingFilesBySession);
  const draftsRef = useRef<Record<string, string>>(drafts);
  const sendingSessionIdsRef = useRef<Set<string>>(new Set());
  const subagentsBySessionRef = useRef<Record<string, SubagentSummary[]>>(subagentsBySession);
  const subagentsLoadedRef = useRef<Set<string>>(new Set());
  const subagentsReqSeqRef = useRef<Record<string, number>>({});
  const sendNowSeqRef = useRef<Record<string, number>>({});
  const refreshSubagentsRef = useRef<(sessionId: string) => Promise<void>>(async () => {});
  const creatingDraftRef = useRef(false);
  const loadingOlderRef = useRef(false);
  const olderTurnsAbortRef = useRef<AbortController | null>(null);
  const olderTurnsSeqRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const hydratingSessionIdRef = useRef<string | null>(null);
  const hydrationBufferRef = useRef<StudioEvent[]>([]);
  const pendingDeltaRef = useRef<PendingDeltaBatch | null>(null);
  const pendingOptimisticRef = useRef<Map<string, StoredTurn>>(new Map());
  const forceWsReconnectRef = useRef<() => void>(() => {});
  const onMuseWatchStatusRef = useRef(options?.onMuseWatchStatus);
  const onMuseAuditAlertRef = useRef(options?.onMuseAuditAlert);
  const rafRef = useRef<number | null>(null);

  activeSessionIdRef.current = activeSessionId;
  activeSessionRef.current = activeSession;
  allSessionsRef.current = allSessions;
  projectsRef.current = allProjects;
  pendingFilesRef.current = pendingFilesBySession;
  draftsRef.current = drafts;
  subagentsBySessionRef.current = subagentsBySession;
  onMuseWatchStatusRef.current = options?.onMuseWatchStatus;
  onMuseAuditAlertRef.current = options?.onMuseAuditAlert;

  // Workspace scoping: Pure Hub shows only the active remote node's sessions.
  // The raw list stays intact so WS events belonging to other workspaces never
  // leak into this view.
  const sessions = useMemo(
    () => allSessions.filter((s) => s.nodeId === workspaceNodeId),
    [allSessions, workspaceNodeId],
  );

  // Clean up pending timers and blob preview URLs on unmount
  useEffect(() => {
    return () => {
      if (activityFlushTimerRef.current !== null) {
        window.clearTimeout(activityFlushTimerRef.current);
        activityFlushTimerRef.current = null;
      }
      if (workspaceRefreshTimerRef.current !== null) {
        window.clearTimeout(workspaceRefreshTimerRef.current);
        workspaceRefreshTimerRef.current = null;
      }
      for (const list of Object.values(pendingFilesRef.current)) {
        for (const item of list) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
    };
  }, []);

  const flushPendingDeltas = useCallback(() => {
    rafRef.current = null;
    const batch = pendingDeltaRef.current;
    if (!batch) return;
    pendingDeltaRef.current = null;

    setActiveSession((prev) => {
      if (!prev || prev.id !== batch.sessionId) return prev;
      return {
        ...prev,
        turns: prev.turns.map((t) => {
          if (t.id !== batch.turnId) return t;
          if (t.liveEventSeq && batch.maxSeq <= t.liveEventSeq) {
            if (batch.chunks.length > 0) {
              reportClientLog({
                level: "warn",
                event: "ui.delta.seq_skip",
                summary: `Skipped ${batch.chunks.length} buffered delta(s) (maxSeq=${batch.maxSeq} <= liveEventSeq=${t.liveEventSeq})`,
                sessionId: batch.sessionId,
                turnId: batch.turnId,
                data: { maxSeq: batch.maxSeq, liveEventSeq: t.liveEventSeq, chunkCount: batch.chunks.length },
              });
            }
            return t;
          }
          let updated = t;
          for (const chunk of batch.chunks) {
            updated = applyDeltaChunkToTurn(updated, chunk);
          }
          return {
            ...updated,
            liveEventSeq: Math.max(updated.liveEventSeq ?? 0, batch.maxSeq),
          };
        }),
      };
    });
  }, []);

  const scheduleDeltaFlush = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(flushPendingDeltas);
  }, [flushPendingDeltas]);

  const refreshLists = useCallback(async () => {
    const [projRes, sessRes, healthRes] = await Promise.all([
      api.listProjects(),
      api.listSessions({ view: "all", nodeId: workspaceNodeId, limit: 300 }),
      api.health(),
    ]);
    projectsRef.current = projRes.projects;
    setAllProjects(projRes.projects);
    setAllSessions(sessRes.sessions);
    setConcurrency(healthRes.concurrency);
    const nextRunning: Record<string, ActiveSessionRuntimeSummary> = {};
    for (const active of healthRes.activeSessions) {
      nextRunning[active.sessionId] = active;
    }
    setRunningMap(nextRunning);
    return {
      projects: projRes.projects.filter((p) => p.nodeId === workspaceNodeId),
      sessions: sessRes.sessions.filter((s) => s.nodeId === workspaceNodeId),
    };
  }, [workspaceNodeId]);

  const cancelOlderTurnsLoad = useCallback(() => {
    olderTurnsSeqRef.current += 1;
    olderTurnsAbortRef.current?.abort();
    olderTurnsAbortRef.current = null;
    loadingOlderRef.current = false;
    setLoadingOlderTurns(false);
  }, []);

  useEffect(() => {
    return () => {
      olderTurnsAbortRef.current?.abort();
    };
  }, []);

  const loadSessionDetail = useCallback(
    async (sessionId: string, opts?: { background?: boolean; silentError?: boolean }) => {
      const background = Boolean(opts?.background);
      fetchAbortRef.current?.abort();
      const ac = new AbortController();
      fetchAbortRef.current = ac;

      hydratingSessionIdRef.current = sessionId;
      hydrationBufferRef.current = [];
      if (!background) {
        cancelOlderTurnsLoad();
        setLoadingSession(true);
      }

      try {
        const res = await api.getSession(sessionId, ac.signal, {
          turnLimit: INITIAL_TURN_LIMIT,
          compactTools: true,
          includeMeta: true,
        });
        if (ac.signal.aborted || activeSessionIdRef.current !== sessionId) return null;

        if (res.agyRuntime !== undefined) {
          setAgyRuntimeBySession((prev) => ({ ...prev, [sessionId]: res.agyRuntime ?? null }));
        }

        // Replay any buffered WS events with eventSeq strictly > liveEventSeq
        let hydrated = res.session;
        const buffered = hydrationBufferRef.current;
        hydrationBufferRef.current = [];
        hydratingSessionIdRef.current = null;

        for (const ev of buffered) {
          if ("sessionId" in ev && ev.sessionId !== hydrated.id) continue;
          if (ev.type === "turn_start") {
            if (!hydrated.turns.some((t) => t.id === ev.turnId)) {
              const nextTurns = [
                ...hydrated.turns,
                {
                  id: ev.turnId,
                  sessionId: hydrated.id,
                  seq: ev.seq ?? hydrated.turns.length + 1,
                  trigger: ev.trigger,
                  prompt: ev.prompt ?? "",
                  attachedContext: ev.attachedContext,
                  adapterId: ev.adapterId,
                  model: ev.model,
                  permissionMode: ev.permissionMode ?? hydrated.permissionMode,
                  thinking: "",
                  text: "",
                  tools: [],
                  permissions: [],
                  status: ev.status ?? "running",
                  startedAt: ev.timestamp,
                  liveEventSeq: ev.eventSeq,
                },
              ];
              hydrated = {
                ...hydrated,
                activeStatus: ev.status ?? "running",
                activeTurnId: ev.turnId,
                totalTurns:
                  hydrated.totalTurns !== undefined
                    ? Math.max(hydrated.totalTurns + 1, nextTurns.length)
                    : undefined,
                turns: nextTurns,
              };
            }
          } else if ("turnId" in ev) {
            hydrated = {
              ...hydrated,
              turns: hydrated.turns.map((t) =>
                t.id === ev.turnId ? applyEventToTurn(t, ev) : t,
              ),
            };
          }
        }

        // Preserve any locally submitted optimistic turns that have not yet been
        // acknowledged by the server (prevents WS-reconnect hydration from wiping them).
        const pendingForSession = [...pendingOptimisticRef.current.values()].filter(
          (t) => t.sessionId === sessionId && !hydrated.turns.some((h) => h.id === t.id),
        );
        if (pendingForSession.length > 0) {
          hydrated = {
            ...hydrated,
            activeStatus: hydrated.activeStatus ?? "running",
            activeTurnId: hydrated.activeTurnId ?? pendingForSession[pendingForSession.length - 1]!.id,
            turns: [...hydrated.turns, ...pendingForSession],
          };
        }

        putSessionCache(hydrated);
        setActiveSession(hydrated);
        sendNowSeqRef.current[sessionId] = (sendNowSeqRef.current[sessionId] ?? 0) + 1;
        setPendingSendNowBySession((prev) => ({
          ...prev,
          [sessionId]: hydrated.pendingSendNow ?? null,
        }));

        if (res.queue !== undefined) {
          setQueueBySession((prev) => ({ ...prev, [sessionId]: res.queue! }));
        } else {
          void api
            .listQueue(sessionId)
            .then((r) => {
              if (!ac.signal.aborted) {
                setQueueBySession((prev) => ({ ...prev, [sessionId]: r.items }));
              }
            })
            .catch(() => {});
        }
        if (res.todos !== undefined) {
          setTodosBySession((prev) => ({ ...prev, [sessionId]: res.todos! }));
        } else {
          void api
            .listSessionTodos(sessionId)
            .then((r) => {
              if (!ac.signal.aborted) {
                setTodosBySession((prev) => ({ ...prev, [sessionId]: r.items }));
              }
            })
            .catch(() => {});
        }
        if (res.tasks !== undefined || res.schedules !== undefined || res.wakeupPaused !== undefined) {
          if (res.tasks !== undefined) {
            setTasksBySession((prev) => ({ ...prev, [sessionId]: res.tasks! }));
          }
          if (res.schedules !== undefined) {
            setSchedulesBySession((prev) => ({ ...prev, [sessionId]: res.schedules! }));
          }
          if (res.wakeupPaused !== undefined) {
            setWakeupPausedBySession((prev) => ({ ...prev, [sessionId]: res.wakeupPaused ?? null }));
          }
        } else {
          void api
            .listSessionTasks(sessionId)
            .then((r) => {
              if (!ac.signal.aborted) {
                setTasksBySession((prev) => ({ ...prev, [sessionId]: r.tasks }));
                setSchedulesBySession((prev) => ({ ...prev, [sessionId]: r.schedules }));
                setWakeupPausedBySession((prev) => ({ ...prev, [sessionId]: r.wakeupPaused }));
              }
            })
            .catch(() => {});
        }
        if (hydrated.sessionType !== "sub") {
          const applySubagents = (incoming: SubagentSummary[]) => {
            subagentsLoadedRef.current.add(sessionId);
            const merged = mergeSubagentLists(
              incoming,
              subagentsBySessionRef.current[sessionId] ?? [],
            );
            subagentsBySessionRef.current = {
              ...subagentsBySessionRef.current,
              [sessionId]: merged,
            };
            const runningCount = merged.filter(
              (s) => s.status === "running" || s.status === "queued",
            ).length;
            setSubagentsBySession((prev) => ({ ...prev, [sessionId]: merged }));
            setAllSessions((ss) =>
              ss.map((s) =>
                s.id === sessionId
                  ? { ...s, subagentCount: merged.length, runningSubagentCount: runningCount }
                  : s,
              ),
            );
            setActiveSession((act) =>
              act && act.id === sessionId
                ? { ...act, subagentCount: merged.length, runningSubagentCount: runningCount }
                : act,
            );
          };
          if (res.subagents !== undefined) {
            applySubagents(res.subagents);
          } else {
            const reqSeq = (subagentsReqSeqRef.current[sessionId] =
              (subagentsReqSeqRef.current[sessionId] ?? 0) + 1);
            void api
              .listSubagents(sessionId)
              .then((r) => {
                if (!ac.signal.aborted && subagentsReqSeqRef.current[sessionId] === reqSeq) {
                  applySubagents(r.subagents);
                }
              })
              .catch(() => {});
          }
        }
        return hydrated;
      } catch (err) {
        if ((err as Error).name === "AbortError") return null;
        if (hydratingSessionIdRef.current === sessionId) {
          hydratingSessionIdRef.current = null;
          hydrationBufferRef.current = [];
        }
        if (!background && !opts?.silentError) {
          onToast(err instanceof Error ? err.message : "Failed to load session", "error");
        }
        return null;
      } finally {
        if (!background && !ac.signal.aborted) {
          setLoadingSession(false);
        }
      }
    },
    [cancelOlderTurnsLoad, onToast, putSessionCache],
  );

  const prefetchSession = useCallback(
    (sessionId: string) => {
      if (!sessionId || sessionId === DRAFT_SESSION_ID || sessionId === activeSessionIdRef.current) {
        return;
      }
      if (sessionCacheRef.current.has(sessionId) || prefetchInFlightRef.current.has(sessionId)) {
        return;
      }
      prefetchInFlightRef.current.add(sessionId);
      const startVersion = sessionCacheVersionRef.current.get(sessionId) ?? 0;
      void api
        .getSession(sessionId, undefined, {
          turnLimit: INITIAL_TURN_LIMIT,
          compactTools: true,
          includeMeta: true,
        })
        .then((res) => {
          const curVersion = sessionCacheVersionRef.current.get(sessionId) ?? 0;
          if (curVersion !== startVersion) return;
          putSessionCache(res.session);
        })
        .catch(() => {})
        .finally(() => {
          prefetchInFlightRef.current.delete(sessionId);
        });
    },
    [putSessionCache],
  );

  const loadOlderTurns = useCallback(async () => {
    const current = activeSessionRef.current;
    if (!current || current.id === DRAFT_SESSION_ID || !current.hasMoreTurns) return;
    if (loadingOlderRef.current) return;
    const earliestSeq = current.turns[0]?.seq;
    if (earliestSeq === undefined || earliestSeq <= 1) return;

    const targetSessionId = current.id;
    const reqSeq = ++olderTurnsSeqRef.current;
    olderTurnsAbortRef.current?.abort();
    const ac = new AbortController();
    olderTurnsAbortRef.current = ac;
    loadingOlderRef.current = true;
    setLoadingOlderTurns(true);
    try {
      const page = await api.listOlderTurns(
        targetSessionId,
        earliestSeq,
        OLDER_TURN_PAGE_SIZE,
        ac.signal,
        { compactTools: true },
      );
      if (ac.signal.aborted || olderTurnsSeqRef.current !== reqSeq) return;
      setActiveSession((prev) => {
        if (!prev || prev.id !== targetSessionId || olderTurnsSeqRef.current !== reqSeq) {
          return prev;
        }
        const existingIds = new Set(prev.turns.map((t) => t.id));
        const uniqueOlder = page.turns.filter((t) => !existingIds.has(t.id));
        return {
          ...prev,
          turns: [...uniqueOlder, ...prev.turns],
          hasMoreTurns: page.hasMore,
          totalTurns: Math.max(prev.totalTurns ?? 0, page.totalTurns),
        };
      });
    } catch (err) {
      if (
        ac.signal.aborted ||
        olderTurnsSeqRef.current !== reqSeq ||
        (err as Error).name === "AbortError"
      ) {
        return;
      }
      onToast(err instanceof Error ? err.message : "Failed to load earlier turns", "error");
    } finally {
      if (olderTurnsSeqRef.current === reqSeq) {
        olderTurnsAbortRef.current = null;
        loadingOlderRef.current = false;
        setLoadingOlderTurns(false);
      }
    }
  }, [onToast]);

  const selectSession = useCallback(
    (sessionId: string | null) => {
      cancelOlderTurnsLoad();
      explicitSelectionRef.current = true;
      activeSessionIdRef.current = sessionId;
      setActiveSessionId(sessionId);
      if (sessionId) {
        sessionStorage.setItem(storageKey, sessionId);
        setUnreadMap((prev) => {
          if (!prev[sessionId]) return prev;
          const next = { ...prev };
          delete next[sessionId];
          return next;
        });
        const cached = sessionCacheRef.current.get(sessionId);
        if (cached) {
          putSessionCache(cached);
          setActiveSession(cached);
          setLoadingSession(false);
          void loadSessionDetail(sessionId, { background: true });
        } else {
          void loadSessionDetail(sessionId);
        }
      } else {
        sessionStorage.removeItem(storageKey);
        setActiveSession(null);
      }
    },
    [cancelOlderTurnsLoad, loadSessionDetail, putSessionCache, storageKey],
  );

  useEffect(() => {
    setClientTelemetryContext({
      sessionId: activeSessionId ?? undefined,
      turnId: activeSession?.activeTurnId ?? activeSession?.turns[activeSession.turns.length - 1]?.id,
    });
  }, [activeSessionId, activeSession?.activeTurnId, activeSession?.turns.length]);

  // Initial load (parallelize stored session detail with sidebar lists)
  useEffect(() => {
    let active = true;
    const stored = sessionStorage.getItem(storageKey);
    const startedStored = Boolean(stored && !explicitSelectionRef.current);
    let detailPromise: Promise<SessionDetail | null> | null = null;
    if (startedStored && stored) {
      activeSessionIdRef.current = stored;
      setActiveSessionId(stored);
      detailPromise = loadSessionDetail(stored, { silentError: true }).catch(() => null);
    }
    void Promise.all([refreshLists(), detailPromise ?? Promise.resolve(null)])
      .then(async ([{ sessions: loaded }, loadedStored]) => {
        if (!active || explicitSelectionRef.current) return;
        const storedInList = Boolean(stored && loaded.some((s) => s.id === stored));
        const storedIsLiveHqSession = Boolean(
          stored &&
            loadedStored &&
            loadedStored.id === stored &&
            (loadedStored.hqRole === "devops" ||
              (loadedStored.hqRole === "lead" && Boolean(loadedStored.projectId))) &&
            !loadedStored.archived &&
            (!loadedStored.nodeId || loadedStored.nodeId === workspaceNodeId),
        );
        const storedValid = storedInList || storedIsLiveHqSession;
        if (startedStored && storedValid) return;
        const target =
          (storedValid && stored ? stored : loaded[0]?.id) ?? null;
        if (target) {
          if (target !== activeSessionIdRef.current) {
            activeSessionIdRef.current = target;
            setActiveSessionId(target);
            await loadSessionDetail(target);
          }
        } else if (startedStored) {
          activeSessionIdRef.current = null;
          setActiveSessionId(null);
          setActiveSession(null);
        }
      })
      .catch((err) => {
        onToast(err instanceof Error ? err.message : "Failed to load sessions", "error");
      })
      .finally(() => {
        if (active) setInitialLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refreshLists, loadSessionDetail, onToast, storageKey, workspaceNodeId]);

  // Multiplexed Agent WebSocket with auto-reconnect + app-level heartbeat + zero-loss hydration
  useEffect(() => {
    let closed = false;
    let reconnectTimer: number | null = null;
    let disconnectToastTimer: number | null = null;
    let heartbeatTimer: number | null = null;
    let pongTimeoutTimer: number | null = null;
    let lastServerActivityAt = Date.now();
    let attempt = 0;
    let hadConnected = false;

    const HEARTBEAT_INTERVAL_MS = 20_000;
    const HEARTBEAT_PONG_TIMEOUT_MS = 8_000;
    const WAKE_STALE_THRESHOLD_MS = 15_000;
    const WAKE_PONG_TIMEOUT_MS = 5_000;

    const clearDisconnectToast = () => {
      if (disconnectToastTimer !== null) {
        window.clearTimeout(disconnectToastTimer);
        disconnectToastTimer = null;
      }
    };

    const clearPongTimeout = () => {
      if (pongTimeoutTimer !== null) {
        window.clearTimeout(pongTimeoutTimer);
        pongTimeoutTimer = null;
      }
    };

    const clearHeartbeat = () => {
      if (heartbeatTimer !== null) {
        window.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      clearPongTimeout();
    };

    const dropAndReconnect = (ws: WebSocket, reason: string) => {
      clearHeartbeat();
      if (wsRef.current !== ws) return;
      reportClientLog({
        level: "warn",
        event: "ui.ws.heartbeat_timeout",
        summary: `Agent WS stale (${reason}) — reconnecting`,
        data: { idleMs: Date.now() - lastServerActivityAt, attempt },
      });
      try {
        ws.close();
      } catch {
        // ignore close errors on dead socket
      }
      if (wsRef.current === ws) wsRef.current = null;
      setWsConnected(false);
      setClientTelemetryContext({ wsConnected: false });
      if (!closed) {
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, 250);
      }
    };

    const sendAppPing = (timeoutMs: number, reason: string) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (pongTimeoutTimer !== null) return;
      try {
        ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
      } catch {
        dropAndReconnect(ws, `${reason}_send_error`);
        return;
      }
      pongTimeoutTimer = window.setTimeout(() => {
        pongTimeoutTimer = null;
        if (closed) return;
        dropAndReconnect(ws, reason);
      }, timeoutMs);
    };

    const scheduleReconnectNow = () => {
      if (closed) return;
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.CONNECTING) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        if (Date.now() - lastServerActivityAt > WAKE_STALE_THRESHOLD_MS) {
          sendAppPing(WAKE_PONG_TIMEOUT_MS, "wake_stale");
        }
        return;
      }
      attempt = 0;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      connect();
    };

    const connect = () => {
      if (closed) return;
      clearHeartbeat();
      const ws = new WebSocket(buildWsUrl("/ws/agent"));
      wsRef.current = ws;

      ws.onopen = () => {
        if (wsRef.current !== ws || closed) {
          ws.close();
          return;
        }
        const wasReconnect = hadConnected;
        hadConnected = true;
        attempt = 0;
        lastServerActivityAt = Date.now();
        clearDisconnectToast();
        setWsConnected(true);
        setClientTelemetryContext({ wsConnected: true });
        heartbeatTimer = window.setInterval(() => {
          if (closed || wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastServerActivityAt >= HEARTBEAT_INTERVAL_MS - 1_000) {
            sendAppPing(HEARTBEAT_PONG_TIMEOUT_MS, "heartbeat_timeout");
          }
        }, HEARTBEAT_INTERVAL_MS);
        if (wasReconnect) {
          // Reconnects are routine (idle proxy timeouts, mobile network blips):
          // resync silently instead of toasting "connected" every time.
          setWsReconnectNonce((n) => n + 1);
          void refreshLists();
          if (activeSessionIdRef.current && activeSessionIdRef.current !== DRAFT_SESSION_ID) {
            void loadSessionDetail(activeSessionIdRef.current);
          }
        }
      };

      ws.onclose = (ev) => {
        if (wsRef.current !== ws) return;
        clearHeartbeat();
        wsRef.current = null;
        setWsConnected(false);
        setClientTelemetryContext({ wsConnected: false });
        if (closed) return;
        reportClientLog({
          level: ev.code === 1000 || ev.code === 1001 ? "info" : "warn",
          event: "ui.ws.close",
          summary: `Agent WS disconnected (code=${ev.code}, clean=${ev.wasClean}${ev.reason ? `, ${ev.reason}` : ""})`,
          data: { code: ev.code, reason: ev.reason || undefined, wasClean: ev.wasClean, attempt },
        });
        // Only nag the user if we are still down ~8s later: short blips (idle
        // timeouts, proxy hiccups) heal by themselves and should stay silent.
        if (hadConnected && disconnectToastTimer === null) {
          disconnectToastTimer = window.setTimeout(() => {
            disconnectToastTimer = null;
            if (closed) return;
            if (wsRef.current?.readyState === WebSocket.OPEN) return;
            if (document.visibilityState === "visible") {
              onToast("Mất kết nối WebSocket, đang tự động kết nối lại...", "warning");
            }
          }, 8000);
        }
        const delay = Math.min(8000, 600 * Math.pow(1.6, attempt));
        attempt += 1;
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      };

      ws.onmessage = (raw) => {
        lastServerActivityAt = Date.now();
        clearPongTimeout();
        let event: StudioEvent | { type: "pong" };
        try {
          event = JSON.parse(String(raw.data)) as StudioEvent | { type: "pong" };
        } catch (err) {
          reportClientLog({
            level: "warn",
            event: "ui.ws.parse_error",
            summary: `Failed to parse /ws/agent frame: ${err instanceof Error ? err.message : String(err)}`,
            data: { preview: String(raw.data ?? "").slice(0, 200) },
          });
          return;
        }
        if (event.type === "pong") return;

        for (const listener of rawSubscribersRef.current) {
          try {
            listener(event);
          } catch {
            // isolate drawer listener errors
          }
        }

        if (event.type === "turn_start" && event.clientTurnId) {
          pendingOptimisticRef.current.delete(event.clientTurnId);
          sendTracer.ack(event.clientTurnId, event.turnId);
        }

        if (event.type === "concurrency_updated") {
          setConcurrency({
            active: event.active,
            queued: event.queued,
            max: event.max,
            ...(event.byProvider ? { byProvider: event.byProvider } : {}),
          });
          return;
        }

        if (event.type === "session_updated") {
          setAllSessions((prev) =>
            prev.map((s) =>
              s.id === event.sessionId
                ? {
                    ...s,
                    title: event.title ?? s.title,
                    updatedAt: event.updatedAt,
                    lastMessageAt: event.lastMessageAt,
                  }
                : s,
            ),
          );
          setActiveSession((prev) =>
            prev && prev.id === event.sessionId
              ? {
                  ...prev,
                  title: event.title ?? prev.title,
                  updatedAt: event.updatedAt,
                  lastMessageAt: event.lastMessageAt,
                }
              : prev,
          );
          return;
        }

        if (event.type === "queue_updated") {
          setQueueBySession((prev) => ({ ...prev, [event.sessionId]: event.items }));
          return;
        }

        if (event.type === "session_todos_updated") {
          setTodosBySession((prev) => ({ ...prev, [event.sessionId]: event.items }));
          return;
        }

        if (event.type === "muse_watch_status") {
          onMuseWatchStatusRef.current?.({
            accountId: event.accountId,
            watch: event.watch,
          });
          return;
        }

        if (event.type === "muse_audit_alert") {
          onMuseAuditAlertRef.current?.({
            accountId: event.accountId,
            accountLabel: event.accountLabel,
            alert: event.alert,
            quarantined: event.quarantined,
          });
          return;
        }

        if (event.type === "send_now_updated") {
          sendNowSeqRef.current[event.sessionId] =
            (sendNowSeqRef.current[event.sessionId] ?? 0) + 1;
          setPendingSendNowBySession((prev) => ({
            ...prev,
            [event.sessionId]: event.phase
              ? {
                  messageId: event.messageId ?? prev[event.sessionId]?.messageId ?? "",
                  requestedAt: prev[event.sessionId]?.requestedAt ?? Date.now(),
                  phase: event.phase,
                  waitingTools: event.waitingTools ?? [],
                }
              : null,
          }));
          return;
        }

        if (event.type === "subagent_updated") {
          const parentId = event.parentSessionId;
          const prevList = subagentsBySessionRef.current[parentId] ?? [];
          const filtered = prevList.filter((s) => s.id !== event.subagent.id);
          const next = sortSubagentSummaries([event.subagent, ...filtered]);
          subagentsBySessionRef.current = {
            ...subagentsBySessionRef.current,
            [parentId]: next,
          };
          const runningCount = next.filter(
            (s) => s.status === "running" || s.status === "queued",
          ).length;
          setSubagentsBySession((prev) => ({ ...prev, [parentId]: next }));

          const isLoaded = subagentsLoadedRef.current.has(parentId);
          if (!isLoaded && activeSessionIdRef.current === parentId) {
            void refreshSubagentsRef.current(parentId);
          }
          setAllSessions((ss) =>
            ss.map((s) =>
              s.id === parentId
                ? {
                    ...s,
                    subagentCount: isLoaded ? next.length : Math.max(s.subagentCount ?? 0, next.length),
                    runningSubagentCount: isLoaded
                      ? runningCount
                      : Math.max(s.runningSubagentCount ?? 0, runningCount),
                  }
                : s,
            ),
          );
          setActiveSession((act) =>
            act && act.id === parentId
              ? {
                  ...act,
                  subagentCount: isLoaded ? next.length : Math.max(act.subagentCount ?? 0, next.length),
                  runningSubagentCount: isLoaded
                    ? runningCount
                    : Math.max(act.runningSubagentCount ?? 0, runningCount),
                }
              : act,
          );
          return;
        }

        if (event.type === "task_updated") {
          const sid = event.sessionId;
          setTasksBySession((prev) => {
            const list = prev[sid] ?? [];
            const filtered = list.filter((t) => t.id !== event.task.id);
            const next = [event.task, ...filtered].sort((a, b) => {
              const ar = a.status === "running" ? 0 : 1;
              const br = b.status === "running" ? 0 : 1;
              if (ar !== br) return ar - br;
              return b.startedAt - a.startedAt;
            });
            const runningCount = next.filter((t) => t.status === "running").length;
            setAllSessions((ss) =>
              ss.map((s) => (s.id === sid ? { ...s, runningTaskCount: runningCount } : s)),
            );
            setActiveSession((act) =>
              act && act.id === sid ? { ...act, runningTaskCount: runningCount } : act,
            );
            return { ...prev, [sid]: next };
          });
          return;
        }

        if (event.type === "schedule_updated") {
          const sid = event.sessionId;
          setSchedulesBySession((prev) => {
            const list = prev[sid] ?? [];
            const filtered = list.filter((j) => j.id !== event.job.id);
            const next = [event.job, ...filtered].sort((a, b) => {
              const aa = a.status === "active" ? 0 : 1;
              const ba = b.status === "active" ? 0 : 1;
              if (aa !== ba) return aa - ba;
              return b.createdAt - a.createdAt;
            });
            const activeCount = next.filter((j) => j.status === "active").length;
            setAllSessions((ss) =>
              ss.map((s) => (s.id === sid ? { ...s, activeScheduleCount: activeCount } : s)),
            );
            setActiveSession((act) =>
              act && act.id === sid ? { ...act, activeScheduleCount: activeCount } : act,
            );
            return { ...prev, [sid]: next };
          });
          return;
        }

        if (event.type === "wakeup_paused") {
          setWakeupPausedBySession((prev) => ({
            ...prev,
            [event.sessionId]:
              event.pendingCount > 0
                ? { reason: event.reason, pendingCount: event.pendingCount }
                : null,
          }));
          return;
        }

        if (event.type === "agy_runtime_updated") {
          setAgyRuntimeBySession((prev) => ({
            ...prev,
            [event.sessionId]: event.runtime,
          }));
          return;
        }

        if (event.type === "turns_reverted") {
          setAllSessions((prev) =>
            prev.map((s) =>
              s.id === event.sessionId
                ? { ...s, turnCount: event.turnCount, updatedAt: event.updatedAt }
                : s,
            ),
          );
          if (activeSessionIdRef.current === event.sessionId) {
            void loadSessionDetail(event.sessionId);
          }
          return;
        }

        if (event.type === "hq_task_updated") {
          refreshHqSessionsRef.current();
          return;
        }
        if (event.type === "hq_lock_updated") {
          return;
        }
        if (event.type === "hq_approval_updated") {
          const seq = ++hqApprovalsSeqRef.current;
          void api
            .hqApprovals({ status: "pending", nodeId: workspaceNodeId })
            .then((res) => {
              if (seq !== hqApprovalsSeqRef.current) return;
              const ids = new Set(res.approvals.map((a) => a.id));
              hqPendingApprovalIdsRef.current = ids;
              setHqPendingApprovalsCount(ids.size);
            })
            .catch(() => {
              // Keep last verified per-node count rather than merging unverified Hub-wide events.
            });
          return;
        }

        const sid = event.sessionId;

        // Sidebar live-sort: record latest turn activity per session in a ref,
        // and flush to React state globally at most once every 5s so parallel
        // streaming sessions don't ping-pong their row positions every second.
        // Flush immediately on turn_start / turn_done lifecycle boundaries.
        {
          const now = Date.now();
          const isLifecycle = event.type === "turn_start" || event.type === "turn_done";
          activityRef.current[sid] = now;
          const elapsed = now - lastActivityFlushRef.current;
          if (isLifecycle || elapsed >= ACTIVITY_SORT_THROTTLE_MS) {
            if (activityFlushTimerRef.current !== null) {
              window.clearTimeout(activityFlushTimerRef.current);
              activityFlushTimerRef.current = null;
            }
            lastActivityFlushRef.current = now;
            setActivityMap({ ...activityRef.current });
          } else if (activityFlushTimerRef.current === null) {
            const delay = ACTIVITY_SORT_THROTTLE_MS - elapsed;
            activityFlushTimerRef.current = window.setTimeout(() => {
              activityFlushTimerRef.current = null;
              lastActivityFlushRef.current = Date.now();
              setActivityMap({ ...activityRef.current });
            }, delay);
          }
        }

        // Route live errors & status advisories directly to Toast notifications
        if (event.type === "error" && event.message) {
          onToast(event.message, "error");
        } else if (event.type === "status" && event.message) {
          onToast(event.message, "warning");
        }

        // Buffer events while hydrating this session
        if (hydratingSessionIdRef.current === sid) {
          hydrationBufferRef.current.push(event);
        }

        // Update global runningMap & sidebar summary for ALL sessions (including background)
        if (event.type === "turn_start") {
          if (!event.trigger || event.trigger === "user") {
            setWakeupPausedBySession((prev) => (prev[sid] ? { ...prev, [sid]: null } : prev));
          }
          setAllSessions((prev) => {
            const match = prev.find((s) => s.id === sid);
            if (match) {
              setRunningMap((rm) => ({
                ...rm,
                [sid]: {
                  sessionId: sid,
                  turnId: event.turnId,
                  workDir: match.workDir,
                  permissionMode: event.permissionMode ?? match.permissionMode,
                  status: event.status ?? "running",
                },
              }));
            }
            if (event.adapterId !== "agy-acp") {
              setAgyRuntimeBySession((prevRt) =>
                prevRt[sid] ? { ...prevRt, [sid]: null } : prevRt,
              );
            }
            return prev.map((s) =>
              s.id === sid
                ? {
                    ...s,
                    activeStatus: event.status ?? "running",
                    activeTurnId: event.turnId,
                    adapterId: event.adapterId,
                    accountId: event.accountId !== undefined ? event.accountId : s.accountId,
                    model: event.model,
                    permissionMode: event.permissionMode ?? s.permissionMode,
                    turnCount: Math.max(s.turnCount, event.seq ?? s.turnCount + 1),
                    lastMessageAt: event.timestamp,
                  }
                : s,
            );
          });
        } else if (event.type === "turn_status") {
          setRunningMap((rm) =>
            rm[sid] ? { ...rm, [sid]: { ...rm[sid], status: event.status } } : rm,
          );
          setAllSessions((prev) =>
            prev.map((s) => (s.id === sid ? { ...s, activeStatus: event.status } : s)),
          );
        } else if (event.type === "turn_done") {
          setRunningMap((rm) => {
            if (!rm[sid]) return rm;
            const next = { ...rm };
            delete next[sid];
            return next;
          });
          setAllSessions((prev) =>
            prev.map((s) => {
              if (s.id !== sid) return s;
              const switchedProvider =
                s.externalSessionAdapterId &&
                normalizeDefaultAdapter(s.adapterId) !==
                  normalizeDefaultAdapter(s.externalSessionAdapterId);
              const switchedCodexAccount =
                !switchedProvider &&
                (s.adapterId === "codex-openai" ||
                  s.adapterId === "claude-code" ||
                  s.adapterId === "codex") &&
                s.externalSessionAccountId &&
                s.accountId &&
                s.externalSessionAccountId !== s.accountId;
              const nextExtId = event.externalSessionId
                ? event.externalSessionId
                : switchedProvider || switchedCodexAccount
                  ? undefined
                  : s.externalSessionId;
              return {
                ...s,
                activeStatus: undefined,
                activeTurnId: undefined,
                externalSessionId: nextExtId,
                externalSessionAdapterId: event.externalSessionId
                  ? s.adapterId
                  : nextExtId
                    ? s.externalSessionAdapterId
                    : undefined,
                externalSessionAccountId: event.externalSessionId
                  ? s.accountId
                  : nextExtId
                    ? s.externalSessionAccountId
                    : undefined,
              };
            }),
          );
          sendNowSeqRef.current[sid] = (sendNowSeqRef.current[sid] ?? 0) + 1;
          setPendingSendNowBySession((prev) => (prev[sid] ? { ...prev, [sid]: null } : prev));
          // Mark unread badge if a background session completed or errored (ignore child subagents)
          if (activeSessionIdRef.current !== sid && allSessionsRef.current.some((s) => s.id === sid)) {
            const badge: UnreadStatus = event.status === "error" ? "error" : "completed";
            setUnreadMap((prev) => ({ ...prev, [sid]: badge }));
          } else if (
            activeSessionIdRef.current === sid &&
            !event.externalSessionId &&
            (event.status === "error" || event.status === "aborted")
          ) {
            // Hydrate any pending switch/revert handover summary persisted by server
            void loadSessionDetail(sid);
          }
        } else if (event.type === "turn_updated") {
          sessionCacheVersionRef.current.set(
            sid,
            (sessionCacheVersionRef.current.get(sid) ?? 0) + 1,
          );
          if (
            pendingDeltaRef.current &&
            pendingDeltaRef.current.sessionId === sid &&
            pendingDeltaRef.current.turnId === event.turnId
          ) {
            pendingDeltaRef.current = null;
          }
          const cached = sessionCacheRef.current.get(sid);
          if (cached) {
            putSessionCache({
              ...cached,
              lastMessageAt: Math.max(cached.lastMessageAt, event.updatedAt),
              updatedAt: Math.max(cached.updatedAt, event.updatedAt),
              turns: cached.turns.map((t) =>
                t.id === event.turnId ? applyEventToTurn(t, event) : t,
              ),
            });
          }
          setAllSessions((prev) =>
            prev.map((s) =>
              s.id === sid
                ? {
                    ...s,
                    lastMessageAt: Math.max(s.lastMessageAt, event.updatedAt),
                    updatedAt: Math.max(s.updatedAt, event.updatedAt),
                  }
                : s,
            ),
          );
          if (activeSessionIdRef.current === sid) {
            setActiveSession((prev) => {
              if (!prev || prev.id !== sid) return prev;
              return {
                ...prev,
                lastMessageAt: Math.max(prev.lastMessageAt, event.updatedAt),
                updatedAt: Math.max(prev.updatedAt, event.updatedAt),
                turns: prev.turns.map((t) =>
                  t.id === event.turnId ? applyEventToTurn(t, event) : t,
                ),
              };
            });
          } else if (allSessionsRef.current.some((s) => s.id === sid)) {
            setUnreadMap((prev) => ({ ...prev, [sid]: "completed" }));
          }
          return;
        }

        // Performance: ignore high-frequency deltas for background sessions (will hydrate from server on click)
        if (activeSessionIdRef.current !== sid) {
          return;
        }

        if (event.type === "tool_call") {
          if (
            /(node_write|node_edit|node_mkdir|node_delete|node_exec|node_sandbox_exec|node_push_attachment|write_to_file|replace_file_content|multi_replace_file_content|run_command|\bEdit\b|\bWrite\b|\bBash\b)/i.test(
              event.toolName,
            )
          ) {
            if (mutatingToolCallIdsRef.current.size > 200) {
              mutatingToolCallIdsRef.current.clear();
            }
            mutatingToolCallIdsRef.current.add(event.toolCallId);
          }
        } else if (event.type === "tool_result") {
          const tracked = mutatingToolCallIdsRef.current.delete(event.toolCallId);
          if (
            tracked ||
            /(node_write|node_edit|node_mkdir|node_delete|node_exec|node_sandbox_exec|node_push_attachment|write_to_file|replace_file_content|multi_replace_file_content|run_command|\bEdit\b|\bWrite\b|\bBash\b)/i.test(
              event.toolName ?? "",
            )
          ) {
            scheduleWorkspaceRefresh();
          }
        } else if (event.type === "turn_done") {
          scheduleWorkspaceRefresh();
        }

        // Batch high-frequency text/thinking deltas via requestAnimationFrame while preserving block order
        if (event.type === "text_delta" || event.type === "thinking_delta") {
          const seq = event.eventSeq ?? 0;
          const kind = event.type === "text_delta" ? "text" : "thinking";
          const existing = pendingDeltaRef.current;
          if (existing && existing.sessionId === sid && existing.turnId === event.turnId) {
            const lastChunk = existing.chunks[existing.chunks.length - 1];
            if (
              lastChunk &&
              lastChunk.kind === kind &&
              lastChunk.blockId === event.blockId
            ) {
              lastChunk.delta += event.delta;
            } else {
              existing.chunks.push({ kind, delta: event.delta, blockId: event.blockId });
            }
            existing.maxSeq = Math.max(existing.maxSeq, seq);
          } else {
            if (existing) flushPendingDeltas();
            pendingDeltaRef.current = {
              sessionId: sid,
              turnId: event.turnId,
              chunks: [{ kind, delta: event.delta, blockId: event.blockId }],
              maxSeq: seq,
            };
          }
          scheduleDeltaFlush();
          return;
        }

        // Flush any buffered deltas before applying structural turn events
        if (pendingDeltaRef.current) {
          flushPendingDeltas();
        }

        setActiveSession((prev) => {
          if (!prev || prev.id !== sid) return prev;

          if (event.type === "turn_start") {
            const nextSessionMeta = {
              adapterId: event.adapterId,
              accountId:
                event.accountId !== undefined
                  ? event.accountId
                  : normalizeDefaultAdapter(event.adapterId) !==
                      normalizeDefaultAdapter(prev.adapterId)
                    ? undefined
                    : prev.accountId,
              model: event.model,
              permissionMode: event.permissionMode ?? prev.permissionMode,
            };
            const existsById = prev.turns.some((t) => t.id === event.turnId);
            if (existsById) {
              return {
                ...prev,
                ...nextSessionMeta,
                activeStatus: event.status ?? "running",
                activeTurnId: event.turnId,
              };
            }
            // Reconcile optimistic turn 1-1 via clientTurnId
            if (event.clientTurnId) {
              const optIdx = prev.turns.findIndex((t) => t.id === event.clientTurnId);
              if (optIdx !== -1) {
                const updatedTurns = [...prev.turns];
                const existing = updatedTurns[optIdx]!;
                updatedTurns[optIdx] = {
                  ...existing,
                  id: event.turnId,
                  seq: event.seq ?? existing.seq,
                  adapterId: event.adapterId,
                  accountId: event.accountId ?? existing.accountId,
                  model: event.model,
                  attachedContext: existing.attachedContext ?? event.attachedContext,
                  status: event.status ?? "running",
                  liveEventSeq: event.eventSeq,
                };
                return {
                  ...prev,
                  ...nextSessionMeta,
                  activeStatus: event.status ?? "running",
                  activeTurnId: event.turnId,
                  turns: updatedTurns,
                };
              }
            }
            const appended: StoredTurn = {
              id: event.turnId,
              sessionId: sid,
              seq: event.seq ?? prev.turns.length + 1,
              trigger: event.trigger,
              prompt: event.prompt ?? "",
              attachedContext: event.attachedContext,
              adapterId: event.adapterId,
              accountId: event.accountId,
              model: event.model,
              permissionMode: event.permissionMode ?? prev.permissionMode,
              thinking: "",
              text: "",
              tools: [],
              permissions: [],
              status: event.status ?? "running",
              startedAt: event.timestamp,
              liveEventSeq: event.eventSeq,
            };
            return {
              ...prev,
              ...nextSessionMeta,
              activeStatus: event.status ?? "running",
              activeTurnId: event.turnId,
              turnCount: Math.max(prev.turnCount, appended.seq),
              totalTurns:
                prev.totalTurns !== undefined
                  ? Math.max(prev.totalTurns + 1, prev.turns.length + 1)
                  : undefined,
              turns: [...prev.turns, appended],
            };
          }

          if (event.type === "turn_done") {
            const completedCleanly =
              event.status === "completed" || (!event.status && !event.aborted);
            const finishedTurn = prev.turns.find((t) => t.id === event.turnId);
            const priorTurnBeforeFinished =
              finishedTurn && prev.turns.length > 1
                ? prev.turns[prev.turns.findIndex((t) => t.id === finishedTurn.id) - 1]
                : undefined;
            const prevOwnerAdapter =
              prev.externalSessionAdapterId ?? priorTurnBeforeFinished?.adapterId;
            const prevOwnerAccount =
              prev.externalSessionAccountId ?? priorTurnBeforeFinished?.accountId;
            const switchedProvider = Boolean(
              finishedTurn &&
                prevOwnerAdapter &&
                normalizeDefaultAdapter(finishedTurn.adapterId) !==
                  normalizeDefaultAdapter(prevOwnerAdapter),
            );
            const switchedCodexAccount = Boolean(
              !switchedProvider &&
                finishedTurn &&
                (finishedTurn.adapterId === "codex-openai" ||
                  finishedTurn.adapterId === "claude-code" ||
                  finishedTurn.adapterId === "codex") &&
                prevOwnerAccount &&
                finishedTurn.accountId &&
                finishedTurn.accountId !== prevOwnerAccount,
            );
            const nextExtId = event.externalSessionId
              ? event.externalSessionId
              : switchedProvider || switchedCodexAccount
                ? undefined
                : prev.externalSessionId;
            return {
              ...prev,
              activeStatus: undefined,
              activeTurnId: undefined,
              externalSessionId: nextExtId,
              externalSessionAdapterId: event.externalSessionId
                ? (finishedTurn?.adapterId ?? prev.adapterId)
                : nextExtId
                  ? prev.externalSessionAdapterId
                  : undefined,
              externalSessionAccountId: event.externalSessionId
                ? (finishedTurn?.accountId ?? prev.accountId)
                : nextExtId
                  ? prev.externalSessionAccountId
                  : undefined,
              hasCompactedSummary: completedCleanly ? false : prev.hasCompactedSummary,
              compactedSummary: completedCleanly ? undefined : prev.compactedSummary,
              handoverKind: completedCleanly ? undefined : prev.handoverKind,
              turns: prev.turns.map((t) =>
                t.id === event.turnId ? applyEventToTurn(t, event) : t,
              ),
            };
          }

          if ("turnId" in event) {
            return {
              ...prev,
              activeStatus:
                event.type === "turn_status" ? event.status : prev.activeStatus,
              turns: prev.turns.map((t) =>
                t.id === event.turnId ? applyEventToTurn(t, event) : t,
              ),
            };
          }

          return prev;
        });
      };
    };

    forceWsReconnectRef.current = scheduleReconnectNow;

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        scheduleReconnectNow();
      }
    };
    const handleOnline = () => {
      scheduleReconnectNow();
    };
    document.addEventListener("visibilitychange", handleVisibility);
    window.addEventListener("online", handleOnline);

    connect();

    return () => {
      closed = true;
      forceWsReconnectRef.current = () => {};
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("online", handleOnline);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      clearDisconnectToast();
      clearHeartbeat();
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [flushPendingDeltas, scheduleDeltaFlush, refreshLists, loadSessionDetail, scheduleWorkspaceRefresh]);

  // ---- Actions ----

  const createDraftSession = useCallback(
    (opts: {
      kind: "conversation" | "project";
      projectId?: string | null;
      project?: ProjectRecord;
      title?: string;
      adapterId?: AdapterId;
      accountId?: string | null;
      model?: string;
      thinkingLevel?: string | null;
      permissionMode?: PermissionMode;
    }): SessionDetail => {
      const currentActive = activeSessionRef.current;
      const project =
        opts.project ??
        (opts.projectId
          ? projectsRef.current.find((p) => p.id === opts.projectId)
          : undefined);
      const now = Date.now();
      const nextAdapterId: AdapterId =
        opts.adapterId ?? (opts.model ? "codex" : (currentActive?.adapterId ?? "codex"));
      const normalizedAdapter = normalizeDefaultAdapter(nextAdapterId);
      const sameAdapterAsCurrent =
        currentActive != null &&
        normalizeDefaultAdapter(currentActive.adapterId) === normalizedAdapter;
      const nextModel =
        opts.model ?? (sameAdapterAsCurrent ? currentActive?.model : undefined) ?? "glm-5.3";
      const nextAccountId =
        opts.accountId !== undefined
          ? (opts.accountId ?? undefined)
          : sameAdapterAsCurrent
            ? currentActive?.accountId
            : undefined;
      const nextThinkingLevel =
        normalizedAdapter === "codex" || normalizedAdapter === "muse"
          ? undefined
          : opts.thinkingLevel !== undefined
            ? (opts.thinkingLevel ?? undefined)
            : sameAdapterAsCurrent && !opts.model
              ? currentActive?.thinkingLevel
              : undefined;
      const nextPermissionMode = normalizePermissionModeForAdapter(
        normalizedAdapter,
        opts.permissionMode ??
          (normalizedAdapter === "muse"
            ? "acceptEdits"
            : (currentActive?.permissionMode ?? "acceptEdits")),
      );
      return {
        id: DRAFT_SESSION_ID,
        kind: project ? "project" : "conversation",
        projectId: project ? project.id : null,
        projectName: project?.name,
        workDir: project ? project.path : "",
        workDirExists: project ? project.exists : true,
        isScratch: !project,
        nodeId: project ? (project.nodeId ?? null) : workspaceNodeId,
        title: opts.title ?? (project ? "New Project Chat" : "New Conversation"),
        adapterId: nextAdapterId,
        accountId: nextAccountId,
        model: nextModel,
        thinkingLevel: nextThinkingLevel,
        permissionMode: nextPermissionMode,
        pinned: false,
        archived: false,
        createdAt: now,
        updatedAt: now,
        lastMessageAt: now,
        turnCount: 0,
        turns: [],
      };
    },
    [workspaceNodeId],
  );

  const createConversation = useCallback(
    async (opts?: {
      workDir?: string;
      title?: string;
      adapterId?: AdapterId;
      accountId?: string | null;
      model?: string;
      thinkingLevel?: string | null;
      permissionMode?: PermissionMode;
    }) => {
      fetchAbortRef.current?.abort();
      const draftSession = createDraftSession({
        kind: "conversation",
        projectId: null,
        ...opts,
      });
      explicitSelectionRef.current = true;
      activeSessionIdRef.current = DRAFT_SESSION_ID;
      activeSessionRef.current = draftSession;
      setActiveSessionId(DRAFT_SESSION_ID);
      setActiveSession(draftSession);
      return draftSession;
    },
    [createDraftSession],
  );

  const createProjectChat = useCallback(
    async (
      projectId: string,
      opts?: {
        project?: ProjectRecord;
        title?: string;
        adapterId?: AdapterId;
        accountId?: string | null;
        model?: string;
        thinkingLevel?: string | null;
        permissionMode?: PermissionMode;
      },
    ) => {
      fetchAbortRef.current?.abort();
      const draftSession = createDraftSession({
        kind: "project",
        projectId,
        ...opts,
      });
      explicitSelectionRef.current = true;
      activeSessionIdRef.current = DRAFT_SESSION_ID;
      activeSessionRef.current = draftSession;
      setActiveSessionId(DRAFT_SESSION_ID);
      setActiveSession(draftSession);
      return draftSession;
    },
    [createDraftSession],
  );

  const addProject = useCallback(
    async (targetPath: string, name?: string, nodeId?: string | null) => {
      const targetNodeId = nodeId ?? workspaceNodeId;
      const { project } = await api.createProject({ path: targetPath, name, nodeId: targetNodeId });
      if (!projectsRef.current.some((p) => p.id === project.id)) {
        projectsRef.current = [project, ...projectsRef.current];
      }
      await refreshLists();
      return project;
    },
    [refreshLists, workspaceNodeId],
  );

  const removeProject = useCallback(
    async (projectId: string, deleteSessions = false) => {
      await api.deleteProject(projectId, deleteSessions);
      const { sessions: nextSessions } = await refreshLists();
      if (activeSessionIdRef.current === DRAFT_SESSION_ID) {
        setActiveSession((prev) =>
          prev && prev.projectId === projectId
            ? {
                ...prev,
                kind: "conversation",
                projectId: null,
                projectName: undefined,
                workDir: "",
                workDirExists: true,
                isScratch: true,
                title: "New Conversation",
              }
            : prev,
        );
      } else if (
        activeSessionIdRef.current &&
        !nextSessions.some((s) => s.id === activeSessionIdRef.current)
      ) {
        selectSession(nextSessions[0]?.id ?? null);
      } else if (activeSessionIdRef.current) {
        void loadSessionDetail(activeSessionIdRef.current);
      }
    },
    [refreshLists, selectSession, loadSessionDetail],
  );

  const renameProject = useCallback(async (projectId: string, name: string) => {
    const { project } = await api.updateProject(projectId, { name });
    setAllProjects((prev) => prev.map((p) => (p.id === projectId ? project : p)));
    // Session summaries embed projectName (origin badge) — keep them in sync.
    setAllSessions((prev) =>
      prev.map((s) => (s.projectId === projectId ? { ...s, projectName: project.name } : s)),
    );
    setActiveSession((prev) =>
      prev && prev.projectId === projectId ? { ...prev, projectName: project.name } : prev,
    );
    return project;
  }, []);

  const updateSession = useCallback(
    async (
      sessionId: string,
      patch: {
        title?: string;
        pinned?: boolean;
        archived?: boolean;
        adapterId?: AdapterId;
        accountId?: string | null;
        model?: string;
        thinkingLevel?: string | null;
        permissionMode?: PermissionMode;
        workDir?: string;
        projectId?: string | null;
      },
    ) => {
      if (sessionId === DRAFT_SESSION_ID) {
        let updatedDraft: SessionDetail | null = null;
        setActiveSession((prev) => {
          if (!prev || prev.id !== DRAFT_SESSION_ID) return prev;
          let next: SessionDetail = {
            ...prev,
            title: patch.title ?? prev.title,
            adapterId: patch.adapterId ?? prev.adapterId,
            accountId:
              patch.accountId !== undefined
                ? (patch.accountId ?? undefined)
                : patch.adapterId && patch.adapterId !== prev.adapterId
                  ? undefined
                  : prev.accountId,
            model: patch.model ?? prev.model,
            thinkingLevel:
              patch.thinkingLevel !== undefined
                ? (patch.thinkingLevel ?? undefined)
                : prev.thinkingLevel,
            permissionMode: patch.permissionMode ?? prev.permissionMode,
          };
          if (patch.projectId !== undefined) {
            if (patch.projectId === null) {
              next = {
                ...next,
                kind: "conversation",
                projectId: null,
                projectName: undefined,
                workDir: "",
                workDirExists: true,
                isScratch: true,
              };
            } else {
              const proj = projectsRef.current.find((p) => p.id === patch.projectId);
              if (proj) {
                next = {
                  ...next,
                  kind: "project",
                  projectId: proj.id,
                  projectName: proj.name,
                  workDir: proj.path,
                  workDirExists: proj.exists,
                  isScratch: false,
                  nodeId: proj.nodeId ?? null,
                };
              }
            }
          }
          updatedDraft = next;
          return next;
        });
        return updatedDraft ?? activeSessionRef.current!;
      }

      const { session } = await api.updateSession(sessionId, patch);
      setAllSessions((prev) => prev.map((s) => (s.id === sessionId ? session : s)));
      setActiveSession((prev) =>
        prev && prev.id === sessionId ? { ...prev, ...session } : prev,
      );
      if (patch.projectId !== undefined || patch.workDir !== undefined) {
        void refreshLists();
      }
      return session;
    },
    [refreshLists],
  );

  const clearPendingFilesFor = useCallback(
    (sessionId: string, options?: { revoke?: boolean }): PendingUploadFile[] => {
      const detached = pendingFilesRef.current[sessionId] ?? [];
      if (sessionId in pendingFilesRef.current) {
        const nextRef = { ...pendingFilesRef.current };
        delete nextRef[sessionId];
        pendingFilesRef.current = nextRef;
      }
      if (options?.revoke !== false) {
        for (const item of detached) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      }
      setPendingFilesBySession((prev) => {
        const existing = prev[sessionId];
        if (!existing || existing.length === 0) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      return detached;
    },
    [],
  );

  const addPendingFiles = useCallback(
    (sessionId: string, incoming: File[]) => {
      if (incoming.length === 0) return;
      const current = pendingFilesRef.current[sessionId] ?? [];
      const accepted: PendingUploadFile[] = [];

      for (const file of incoming) {
        if (current.length + accepted.length >= MAX_UPLOAD_FILES) {
          onToast(`Tối đa ${MAX_UPLOAD_FILES} tệp đính kèm cho mỗi tin nhắn.`, "warning");
          break;
        }
        if (file.size > MAX_UPLOAD_BYTES) {
          onToast(`Tệp "${file.name}" vượt quá giới hạn 10 MB.`, "warning");
          continue;
        }
        const mimeType = file.type || "application/octet-stream";
        const previewUrl = mimeType.startsWith("image/") ? URL.createObjectURL(file) : undefined;
        accepted.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          name: file.name || `pasted-${Date.now()}.png`,
          mimeType,
          size: file.size,
          previewUrl,
        });
      }

      if (accepted.length === 0) return;
      setPendingFilesBySession((prev) => ({
        ...prev,
        [sessionId]: [...(prev[sessionId] ?? []), ...accepted],
      }));
    },
    [onToast],
  );

  const removePendingFile = useCallback((sessionId: string, fileId: string) => {
    setPendingFilesBySession((prev) => {
      const list = prev[sessionId];
      if (!list) return prev;
      const target = list.find((f) => f.id === fileId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return {
        ...prev,
        [sessionId]: list.filter((f) => f.id !== fileId),
      };
    });
  }, []);

  const deleteSession = useCallback(
    async (sessionId: string) => {
      await api.deleteSession(sessionId);
      sessionCacheRef.current.delete(sessionId);
      setAllSessions((prev) => prev.filter((s) => s.id !== sessionId));
      if (activityRef.current[sessionId] !== undefined) {
        const next = { ...activityRef.current };
        delete next[sessionId];
        activityRef.current = next;
        setActivityMap(next);
      }
      setRunningMap((prev) => {
        if (!prev[sessionId]) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setAttachedBySession((prev) => {
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      clearPendingFilesFor(sessionId);
      setQueueBySession((prev) => {
        if (!prev[sessionId]) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setPendingSendNowBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setSubagentsBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setTodosBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      if (activeSessionIdRef.current === sessionId) {
        const remaining = sessions.filter((s) => s.id !== sessionId);
        selectSession(remaining[0]?.id ?? null);
      }
      void refreshLists();
    },
    [sessions, selectSession, refreshLists, clearPendingFilesFor],
  );

  const sendPrompt = useCallback(
    async (
      sessionId: string,
      promptText: string,
      opts: {
        adapterId: AdapterId;
        accountId?: string | null;
        model: string;
        thinkingLevel?: string | null;
        permissionMode: PermissionMode;
        attachedContext?: AttachedContext[];
        detached?: boolean;
      },
    ): Promise<boolean> => {
      const pendingFiles = opts.detached ? [] : (pendingFilesRef.current[sessionId] ?? []);
      const trace = sendTracer.start(sessionId, pendingFiles.map((f) => f.file));
      if (
        creatingDraftRef.current ||
        submittingSessionId === sessionId ||
        sendingSessionIdsRef.current.has(sessionId)
      ) {
        trace.stage("busy");
        trace.finish("failed");
        return false;
      }

      const effectivePrompt =
        promptText.trim() ||
        (pendingFiles.length > 0 ? "Phân tích các tệp đính kèm giúp mình." : "");
      if (!effectivePrompt) {
        trace.stage("empty");
        trace.finish("failed");
        return false;
      }

      // Snapshot composer state and clear it synchronously in the submit frame
      // (before any await or optimistic turn render). The turn must never appear
      // in the conversation while the old text is still sitting in the input.
      const draftSnapshot = draftsRef.current[sessionId] ?? "";
      const trimmedDraftSnapshot = draftSnapshot.trim();
      const promptTrimmed = promptText.trim();
      const clearsDraft = opts.detached
        ? false
        : trimmedDraftSnapshot.length > 0
          ? effectivePrompt === trimmedDraftSnapshot ||
            promptTrimmed.startsWith(`${trimmedDraftSnapshot}\n`)
          : draftSnapshot.length > 0 && promptTrimmed === "" && pendingFiles.length > 0;
      const draftToRestore = clearsDraft ? draftSnapshot : "";
      const attachedSnapshot = opts.attachedContext ?? [];
      const pendingFilesSnapshot = pendingFiles;
      // Draft value left in the input right after the synchronous clear — anything
      // different (and non-empty) is a new message the user typed while in flight.
      const clearedDraftBaseline = clearsDraft ? "" : draftSnapshot;
      const draftBaselineTrimmed = clearedDraftBaseline.trim();
      const hasUserTypedNewDraft = (key: string): boolean => {
        const cur = (draftsRef.current[key] ?? "").trim();
        return cur.length > 0 && cur !== draftBaselineTrimmed;
      };

      const revokePendingFiles = (files: PendingUploadFile[]) => {
        for (const item of files) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
      };

      const restoreComposerOnFailure = (key: string) => {
        // Only roll back when the user has not typed a new message meanwhile.
        if (hasUserTypedNewDraft(key)) {
          revokePendingFiles(pendingFilesSnapshot);
          return;
        }
        const curDraft = draftsRef.current[key] ?? "";
        if (draftToRestore && curDraft !== draftToRestore) {
          draftsRef.current = { ...draftsRef.current, [key]: draftToRestore };
          setDrafts((prev) =>
            (prev[key] ?? "").trim().length > 0 ? prev : { ...prev, [key]: draftToRestore },
          );
        }
        if (pendingFilesSnapshot.length > 0) {
          const curFiles = pendingFilesRef.current[key] ?? [];
          if (curFiles.length > 0) {
            revokePendingFiles(pendingFilesSnapshot);
          } else {
            pendingFilesRef.current = { ...pendingFilesRef.current, [key]: pendingFilesSnapshot };
            setPendingFilesBySession((prev) =>
              (prev[key]?.length ?? 0) > 0 ? prev : { ...prev, [key]: pendingFilesSnapshot },
            );
          }
        }
        if (attachedSnapshot.length > 0) {
          setAttachedBySession((prev) =>
            (prev[key]?.length ?? 0) > 0 ? prev : { ...prev, [key]: attachedSnapshot },
          );
        }
      };

      sendingSessionIdsRef.current.add(sessionId);
      setSubmittingSessionId(sessionId);

      if (clearsDraft) {
        draftsRef.current = { ...draftsRef.current, [sessionId]: "" };
        setDrafts((prev) => ((prev[sessionId] ?? "") === "" ? prev : { ...prev, [sessionId]: "" }));
      }
      if (attachedSnapshot.length > 0) {
        setAttachedBySession((prev) =>
          (prev[sessionId]?.length ?? 0) === 0 ? prev : { ...prev, [sessionId]: [] },
        );
      }
      if (pendingFilesSnapshot.length > 0) {
        // Detach now (input clears instantly) but keep blob URLs alive for rollback.
        clearPendingFilesFor(sessionId, { revoke: false });
      }

      // Session busy -> queue the message (auto-sends when the active turn ends).
      if (runningMap[sessionId]) {
        try {
          let uploaded: AttachedContext[] = [];
          if (pendingFiles.length > 0) {
            trace.stage("upload_start");
            const up = await api.uploadAttachments(sessionId, pendingFiles.map((f) => f.file));
            trace.stage("upload_done");
            uploaded = up.attachments;
          }
          const merged = [...attachedSnapshot, ...uploaded];
          trace.stage("queue_start");
          await api.enqueueMessage(sessionId, {
            prompt: effectivePrompt,
            attachedContext: merged.length > 0 ? merged : undefined,
            adapterId: opts.adapterId,
            accountId: opts.accountId ?? null,
            model: opts.model,
            thinkingLevel: opts.thinkingLevel ?? null,
            permissionMode: opts.permissionMode,
          });
          trace.finish("queued");
          revokePendingFiles(pendingFilesSnapshot);
          onToast("Đã xếp hàng — tin nhắn sẽ tự gửi khi turn hiện tại xong.", "success");
          return true;
        } catch (err) {
          trace.finish("failed");
          restoreComposerOnFailure(sessionId);
          onToast(err instanceof Error ? err.message : "Không thể xếp hàng tin nhắn.", "error");
          return false;
        } finally {
          sendingSessionIdsRef.current.delete(sessionId);
          setSubmittingSessionId((prev) => (prev === sessionId ? null : prev));
        }
      }

      let targetSessionId = sessionId;
      let createdSession: SessionSummary | null = null;
      let optimisticInserted = false;
      let uploadedAttachments: AttachedContext[] = [];
      const isDraft = sessionId === DRAFT_SESSION_ID;
      const clientTurnId = trace.traceId;

      // Wake a stale/disconnected WS in the background so streaming arrives promptly,
      // but never block message submission on WS health (HTTP POST is authoritative).
      const currentWs = wsRef.current;
      if (!currentWs || currentWs.readyState !== WebSocket.OPEN) {
        forceWsReconnectRef.current();
      }

      if (isDraft) creatingDraftRef.current = true;

      try {
        if (isDraft) {
          const draftMeta = activeSessionRef.current;
          const customTitle =
            draftMeta?.title &&
            draftMeta.title !== "New Conversation" &&
            draftMeta.title !== "New Project Chat"
              ? draftMeta.title
              : undefined;

          trace.stage("session_start");
          const { session } = await api.createSession({
            kind: draftMeta?.kind ?? "conversation",
            projectId: draftMeta?.projectId ?? undefined,
            nodeId: draftMeta?.nodeId ?? workspaceNodeId,
            title: customTitle,
            adapterId: opts.adapterId,
            accountId:
              opts.accountId === null
                ? undefined
                : (opts.accountId ?? draftMeta?.accountId),
            model: opts.model,
            thinkingLevel:
              opts.thinkingLevel === null
                ? undefined
                : (opts.thinkingLevel ?? draftMeta?.thinkingLevel),
            permissionMode: opts.permissionMode,
          });
          trace.created(session.id);
          createdSession = session;
          targetSessionId = session.id;

          // Migrate anything the user typed/attached while the session was being
          // created to the real session ID (the submitted snapshot was already
          // cleared synchronously above, so this is usually a no-op).
          const draftAfterCreate = draftsRef.current[DRAFT_SESSION_ID] ?? "";
          const nextDraftRef = { ...draftsRef.current };
          if (nextDraftRef[targetSessionId] === undefined) {
            nextDraftRef[targetSessionId] = draftAfterCreate;
          }
          delete nextDraftRef[DRAFT_SESSION_ID];
          draftsRef.current = nextDraftRef;
          setDrafts((prev) => {
            const next = { ...prev };
            if (next[DRAFT_SESSION_ID] !== undefined && next[targetSessionId] === undefined) {
              next[targetSessionId] = next[DRAFT_SESSION_ID]!;
            }
            delete next[DRAFT_SESSION_ID];
            return next;
          });
          setAttachedBySession((prev) => {
            const next = { ...prev };
            if (next[DRAFT_SESSION_ID] !== undefined && next[targetSessionId] === undefined) {
              next[targetSessionId] = next[DRAFT_SESSION_ID]!;
            }
            delete next[DRAFT_SESSION_ID];
            return next;
          });
          {
            const movedNow = pendingFilesRef.current[DRAFT_SESSION_ID];
            if (movedNow && movedNow.length > 0) {
              const nextFilesRef = { ...pendingFilesRef.current };
              nextFilesRef[targetSessionId] = [...(nextFilesRef[targetSessionId] ?? []), ...movedNow];
              delete nextFilesRef[DRAFT_SESSION_ID];
              pendingFilesRef.current = nextFilesRef;
              setPendingFilesBySession((prev) => {
                const moved = prev[DRAFT_SESSION_ID];
                if (!moved || moved.length === 0) return prev;
                const next = { ...prev };
                next[targetSessionId] = [...(next[targetSessionId] ?? []), ...moved];
                delete next[DRAFT_SESSION_ID];
                return next;
              });
            }
          }

          setAllSessions((prev) => [session, ...prev]);
          if (session.projectId) {
            setAllProjects((prev) =>
              prev.map((p) =>
                p.id === session.projectId ? { ...p, sessionCount: p.sessionCount + 1 } : p,
              ),
            );
          }
          sessionStorage.setItem(storageKey, session.id);
          activeSessionIdRef.current = session.id;
          setActiveSessionId(session.id);
        }

        if (pendingFiles.length > 0) {
          trace.stage("upload_start");
          const uploadRes = await api.uploadAttachments(
            targetSessionId,
            pendingFiles.map((f) => f.file),
          );
          trace.stage("upload_done");
          uploadedAttachments = uploadRes.attachments;
        }

        const mergedContext: AttachedContext[] = [...attachedSnapshot, ...uploadedAttachments];
        const now = Date.now();

        const optimistic: StoredTurn = {
          id: clientTurnId,
          sessionId: targetSessionId,
          seq: isDraft ? 1 : (activeSessionRef.current?.turns.length ?? 0) + 1,
          prompt: effectivePrompt,
          attachedContext: mergedContext.length > 0 ? mergedContext : undefined,
          adapterId: opts.adapterId,
          accountId: opts.accountId ?? undefined,
          model: opts.model,
          thinkingLevel: opts.thinkingLevel ?? undefined,
          permissionMode: opts.permissionMode,
          thinking: "",
          text: "",
          tools: [],
          permissions: [],
          status: "running",
          startedAt: now,
        };

        // Track optimistic turn until server acknowledges via HTTP or WS turn_start.
        pendingOptimisticRef.current.set(clientTurnId, optimistic);
        optimisticInserted = true;

        if (createdSession) {
          const freshDetail: SessionDetail = {
            ...createdSession,
            activeStatus: "running",
            activeTurnId: clientTurnId,
            turnCount: 1,
            turns: [optimistic],
          };
          setActiveSession(freshDetail);
        } else {
          setActiveSession((prev) => {
            if (!prev || prev.id !== targetSessionId) return prev;
            return {
              ...prev,
              activeStatus: "running",
              activeTurnId: clientTurnId,
              turns: [...prev.turns, optimistic],
            };
          });
        }

        const submitPayload = {
          clientTurnId,
          prompt: effectivePrompt,
          adapterId: opts.adapterId,
          accountId: opts.accountId,
          model: opts.model,
          thinkingLevel: opts.thinkingLevel,
          permissionMode: opts.permissionMode,
          attachedContext: mergedContext.length > 0 ? mergedContext : undefined,
        };

        const postWithTimeout = async () => {
          const ac = new AbortController();
          const timer = window.setTimeout(() => ac.abort(), 25_000);
          try {
            return await api.startTurn(targetSessionId, submitPayload, ac.signal);
          } finally {
            window.clearTimeout(timer);
          }
        };

        const isTransientError = (err: unknown): boolean => {
          if (!err || typeof err !== "object") return true;
          const e = err as { status?: number; name?: string };
          if (e.name === "AbortError" || e.name === "TypeError") return true;
          if (typeof e.status === "number") {
            return e.status === 502 || e.status === 503 || e.status === 504;
          }
          return true;
        };

        trace.stage("ws_send");
        let startRes;
        try {
          startRes = await postWithTimeout();
        } catch (firstErr) {
          if (!isTransientError(firstErr)) throw firstErr;
          // Safe to retry with the exact same clientTurnId: server deduplicates.
          await new Promise((resolve) => window.setTimeout(resolve, 800));
          startRes = await postWithTimeout();
        }
        trace.sent();
        pendingOptimisticRef.current.delete(clientTurnId);
        sendTracer.ack(clientTurnId, startRes.turnId);

        // Reconcile optimistic turn immediately if WS turn_start hasn't landed yet.
        setActiveSession((prev) => {
          if (!prev || prev.id !== targetSessionId) return prev;
          if (prev.turns.some((t) => t.id === startRes.turnId)) return prev;
          const optIdx = prev.turns.findIndex((t) => t.id === clientTurnId);
          if (optIdx === -1) return prev;
          const updatedTurns = [...prev.turns];
          updatedTurns[optIdx] = {
            ...updatedTurns[optIdx]!,
            id: startRes.turnId,
            seq: startRes.seq,
            status: startRes.status,
          };
          return {
            ...prev,
            activeStatus: prev.activeStatus ?? startRes.status,
            activeTurnId: prev.activeTurnId === clientTurnId ? startRes.turnId : prev.activeTurnId,
            turns: updatedTurns,
          };
        });

        // Composer state was already cleared synchronously at submit time — the
        // snapshot's blob previews can be released once the server accepted.
        revokePendingFiles(pendingFilesSnapshot);

        if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
          forceWsReconnectRef.current();
        }
        return true;
      } catch (err) {
        trace.finish("failed");
        pendingOptimisticRef.current.delete(clientTurnId);

        if (optimisticInserted) {
          setActiveSession((prev) => {
            if (!prev || prev.id !== targetSessionId) return prev;
            const filtered = prev.turns.filter((t) => t.id !== clientTurnId);
            if (filtered.length === prev.turns.length) return prev;
            return {
              ...prev,
              activeStatus: prev.activeTurnId === clientTurnId ? undefined : prev.activeStatus,
              activeTurnId: prev.activeTurnId === clientTurnId ? undefined : prev.activeTurnId,
              turns: filtered,
            };
          });
        } else if (createdSession) {
          setActiveSession((prev) =>
            prev && prev.id === targetSessionId
              ? prev
              : { ...createdSession!, turns: [] },
          );
        }

        const rollbackKey = createdSession ? targetSessionId : sessionId;
        if (createdSession && sessionId !== rollbackKey) {
          const leftoverDraft = draftsRef.current[sessionId] ?? "";
          const targetDraft = draftsRef.current[rollbackKey] ?? "";
          if (leftoverDraft.trim().length > 0 && targetDraft.trim().length === 0) {
            // User kept typing into the draft composer while the session was being
            // created — keep that new text on the created session instead of dropping it.
            draftsRef.current = { ...draftsRef.current, [rollbackKey]: leftoverDraft, [sessionId]: "" };
            setDrafts((prev) => ({
              ...prev,
              [rollbackKey]:
                (prev[rollbackKey] ?? "").trim().length > 0 ? prev[rollbackKey]! : leftoverDraft,
              [sessionId]: "",
            }));
          }
        }
        const userTypedNewContent =
          hasUserTypedNewDraft(rollbackKey) ||
          (rollbackKey !== sessionId && hasUserTypedNewDraft(sessionId));

        // If attachments already uploaded before startTurn failed, promote them to
        // attachedContext so retrying doesn't re-upload duplicates or lose them.
        if (uploadedAttachments.length > 0) {
          const canRestoreDraft = !userTypedNewContent;
          if (canRestoreDraft && draftToRestore) {
            draftsRef.current = { ...draftsRef.current, [rollbackKey]: draftToRestore };
            setDrafts((prev) =>
              (prev[rollbackKey] ?? "").trim().length > 0
                ? prev
                : { ...prev, [rollbackKey]: draftToRestore },
            );
          }
          setAttachedBySession((prev) => {
            const cur = prev[rollbackKey] ?? [];
            const merged = [...(canRestoreDraft ? attachedSnapshot : cur)];
            for (const item of cur) {
              if (!merged.some((c) => c.path === item.path)) merged.push(item);
            }
            for (const add of uploadedAttachments) {
              if (!merged.some((c) => c.path === add.path)) merged.push(add);
            }
            return { ...prev, [rollbackKey]: merged };
          });
          revokePendingFiles(pendingFilesSnapshot);
        } else {
          restoreComposerOnFailure(rollbackKey);
        }

        const msg =
          (err as Error)?.name === "AbortError"
            ? "Gửi tin nhắn quá thời gian chờ — nội dung vẫn được giữ lại, thử gửi lại nhé."
            : err instanceof Error
              ? err.message
              : "Không thể gửi tin nhắn / tải tệp lên.";
        onToast(msg, "error");
        return false;
      } finally {
        if (isDraft) creatingDraftRef.current = false;
        sendingSessionIdsRef.current.delete(sessionId);
        setSubmittingSessionId((prev) => (prev === sessionId ? null : prev));
      }
    },
    [runningMap, submittingSessionId, onToast, clearPendingFilesFor, workspaceNodeId, storageKey],
  );

  const abortSession = useCallback((sessionId: string) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "abort_turn", sessionId }));
    } else {
      void api.abortSession(sessionId);
    }
  }, []);

  const respondPermission = useCallback(
    (sessionId: string, requestId: string, optionId: string, allow: boolean) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        onToast("WebSocket đang mất kết nối — không thể gửi phản hồi quyền.", "warning");
        return;
      }
      ws.send(
        JSON.stringify({
          type: "permission_response",
          sessionId,
          requestId,
          optionId,
          allow,
        }),
      );
    },
    [onToast],
  );

  const respondElicitation = useCallback(
    (
      sessionId: string,
      requestId: string,
      action: "accept" | "decline" | "cancel",
      content?: Record<string, unknown>,
    ) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        onToast("WebSocket đang mất kết nối — không thể gửi phản hồi.", "warning");
        return;
      }
      ws.send(
        JSON.stringify({
          type: "elicitation_response",
          sessionId,
          requestId,
          action,
          ...(content ? { content } : {}),
        }),
      );
    },
    [onToast],
  );

  const compactSession = useCallback(
    async (sessionId: string, model?: string): Promise<CompactSessionResult | null> => {
      if (compactingSessionId === sessionId) return null;
      setCompactingSessionId(sessionId);
      try {
        const result = await api.compactSession(sessionId, model);
        setActiveSession((prev) => (prev?.id === sessionId ? result.session : prev));
        setAllSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  externalSessionId: result.session.externalSessionId,
                  compactedAt: result.session.compactedAt,
                  compactedUpToSeq: result.session.compactedUpToSeq,
                  hasCompactedSummary: result.session.hasCompactedSummary,
                  updatedAt: result.session.updatedAt,
                }
              : s,
          ),
        );
        onToast(
          `Đã nén ${result.compactedTurns} lượt bằng ${result.compactModel} (~${result.estimatedSummaryTokens.toLocaleString()} tokens).`,
          "success",
        );
        return result;
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể nén context phiên này.",
          "error",
        );
        return null;
      } finally {
        setCompactingSessionId((prev) => (prev === sessionId ? null : prev));
      }
    },
    [compactingSessionId, onToast],
  );

  const sendQueuedNow = useCallback(
    async (sessionId: string, messageId: string, opts?: { force?: boolean }): Promise<boolean> => {
      const seqBefore = sendNowSeqRef.current[sessionId] ?? 0;
      try {
        const res = await api.sendQueuedNow(sessionId, messageId, opts);
        if (res.state === "draining" && (sendNowSeqRef.current[sessionId] ?? 0) === seqBefore) {
          setPendingSendNowBySession((prev) => ({
            ...prev,
            [sessionId]: {
              messageId,
              requestedAt: prev[sessionId]?.requestedAt ?? Date.now(),
              phase: "draining",
              waitingTools: res.waitingTools ?? [],
            },
          }));
        } else if (res.abortedActive) {
          onToast("Đã dừng turn hiện tại — gửi ngay tin nhắn đã chọn.", "warning");
        }
        return true;
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thể gửi ngay tin nhắn.", "error");
        return false;
      }
    },
    [onToast],
  );

  const removeQueuedMessage = useCallback(
    async (sessionId: string, messageId: string): Promise<void> => {
      try {
        await api.removeQueuedMessage(sessionId, messageId);
        setQueueBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter((m) => m.id !== messageId),
        }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thể xoá tin nhắn khỏi hàng đợi.", "error");
      }
    },
    [onToast],
  );

  const editQueuedMessage = useCallback(
    async (sessionId: string, msg: QueuedMessage): Promise<void> => {
      try {
        await api.removeQueuedMessage(sessionId, msg.id);
        setQueueBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter((m) => m.id !== msg.id),
        }));
        setDrafts((prev) => {
          const cur = prev[sessionId] ?? "";
          return {
            ...prev,
            [sessionId]: cur.trim() ? `${cur}\n\n${msg.prompt}` : msg.prompt,
          };
        });
        if (msg.attachedContext && msg.attachedContext.length > 0) {
          setAttachedBySession((prev) => {
            const cur = prev[sessionId] ?? [];
            const add = msg.attachedContext!.filter((a) => !cur.some((c) => c.path === a.path));
            return { ...prev, [sessionId]: [...cur, ...add] };
          });
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thể sửa tin nhắn trong hàng đợi.", "error");
      }
    },
    [onToast],
  );

  const addSessionTodo = useCallback(
    async (sessionId: string, content: string): Promise<void> => {
      try {
        const res = await api.createSessionTodo(sessionId, { content });
        setTodosBySession((prev) => ({ ...prev, [sessionId]: res.items }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thêm được mục checklist.", "error");
        throw err;
      }
    },
    [onToast],
  );

  const updateSessionTodo = useCallback(
    async (
      sessionId: string,
      todoId: string,
      patch: { content?: string; status?: TodoStatus; note?: string | null; position?: number },
    ): Promise<void> => {
      try {
        const res = await api.updateSessionTodo(sessionId, todoId, patch);
        setTodosBySession((prev) => ({ ...prev, [sessionId]: res.items }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không cập nhật được mục checklist.", "error");
        throw err;
      }
    },
    [onToast],
  );

  const deleteSessionTodo = useCallback(
    async (sessionId: string, todoId: string): Promise<void> => {
      try {
        const res = await api.deleteSessionTodo(sessionId, todoId);
        setTodosBySession((prev) => ({ ...prev, [sessionId]: res.items }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không xóa được mục checklist.", "error");
        throw err;
      }
    },
    [onToast],
  );

  const clearSessionTodos = useCallback(
    async (sessionId: string, scope: "completed" | "all"): Promise<void> => {
      try {
        const res = await api.clearSessionTodos(sessionId, scope);
        setTodosBySession((prev) => ({ ...prev, [sessionId]: res.items }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không xóa được checklist.", "error");
        throw err;
      }
    },
    [onToast],
  );

  const revertTurn = useCallback(
    async (sessionId: string, turnId: string): Promise<boolean> => {
      try {
        const res = await api.revertSession(sessionId, turnId);
        setActiveSession((prev) => (prev?.id === sessionId ? res.session : prev));
        setAllSessions((prev) =>
          prev.map((s) =>
            s.id === sessionId
              ? {
                  ...s,
                  turnCount: res.session.turnCount,
                  externalSessionId: res.session.externalSessionId,
                  compactedAt: res.session.compactedAt,
                  compactedUpToSeq: res.session.compactedUpToSeq,
                  hasCompactedSummary: res.session.hasCompactedSummary,
                  handoverKind: res.session.handoverKind,
                  updatedAt: res.session.updatedAt,
                  lastMessageAt: res.session.lastMessageAt,
                }
              : s,
          ),
        );
        // Restore the reverted prompt + its attachments into the composer.
        setDrafts((prev) => {
          const cur = prev[sessionId] ?? "";
          return {
            ...prev,
            [sessionId]: cur.trim() ? `${cur}\n\n${res.restoredPrompt}` : res.restoredPrompt,
          };
        });
        if (res.restoredAttachments.length > 0) {
          setAttachedBySession((prev) => {
            const cur = prev[sessionId] ?? [];
            const add = res.restoredAttachments.filter((a) => !cur.some((c) => c.path === a.path));
            return { ...prev, [sessionId]: [...cur, ...add] };
          });
        }
        onToast(
          `Đã revert ${res.revertedTurns} turn — prompt & file đính kèm đã về ô nhập. Archive: ${res.archivePath}`,
          "success",
        );
        return true;
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thể revert hội thoại.", "error");
        return false;
      }
    },
    [onToast],
  );

  const setDraft = useCallback((sessionId: string, value: string) => {
    draftsRef.current = { ...draftsRef.current, [sessionId]: value };
    setDrafts((prev) => ({ ...prev, [sessionId]: value }));
  }, []);

  const addAttachedContext = useCallback((sessionId: string, ctx: AttachedContext) => {
    setAttachedBySession((prev) => ({
      ...prev,
      [sessionId]: [...(prev[sessionId] ?? []), ctx],
    }));
  }, []);

  const removeAttachedContext = useCallback((sessionId: string, idx: number) => {
    setAttachedBySession((prev) => ({
      ...prev,
      [sessionId]: (prev[sessionId] ?? []).filter((_, i) => i !== idx),
    }));
  }, []);

  const refreshSessionTasks = useCallback(async (sessionId: string) => {
    const res = await api.listSessionTasks(sessionId);
    setTasksBySession((prev) => ({ ...prev, [sessionId]: res.tasks }));
    setSchedulesBySession((prev) => ({ ...prev, [sessionId]: res.schedules }));
    setWakeupPausedBySession((prev) => ({ ...prev, [sessionId]: res.wakeupPaused }));
    const runningCount = res.tasks.filter((t) => t.status === "running").length;
    const activeCount = res.schedules.filter((j) => j.status === "active").length;
    setAllSessions((ss) =>
      ss.map((s) =>
        s.id === sessionId
          ? { ...s, runningTaskCount: runningCount, activeScheduleCount: activeCount }
          : s,
      ),
    );
  }, []);

  const killBackgroundTask = useCallback(
    async (sessionId: string, taskId: string) => {
      const { task } = await api.killTask(taskId);
      setTasksBySession((prev) => {
        const list = prev[sessionId] ?? [];
        const next = [task, ...list.filter((t) => t.id !== task.id)].sort((a, b) => {
          const ar = a.status === "running" ? 0 : 1;
          const br = b.status === "running" ? 0 : 1;
          if (ar !== br) return ar - br;
          return b.startedAt - a.startedAt;
        });
        const runningCount = next.filter((t) => t.status === "running").length;
        setAllSessions((ss) =>
          ss.map((s) => (s.id === sessionId ? { ...s, runningTaskCount: runningCount } : s)),
        );
        setActiveSession((act) =>
          act && act.id === sessionId ? { ...act, runningTaskCount: runningCount } : act,
        );
        return { ...prev, [sessionId]: next };
      });
    },
    [],
  );

  const sendBackgroundTaskInput = useCallback(async (taskId: string, input: string) => {
    await api.sendTaskInput(taskId, input);
  }, []);

  const cancelScheduledJob = useCallback(async (sessionId: string, jobId: string) => {
    const { schedule } = await api.cancelSchedule(jobId);
    setSchedulesBySession((prev) => {
      const list = prev[sessionId] ?? [];
      const next = [schedule, ...list.filter((j) => j.id !== schedule.id)].sort((a, b) => {
        const aa = a.status === "active" ? 0 : 1;
        const ba = b.status === "active" ? 0 : 1;
        if (aa !== ba) return aa - ba;
        return b.createdAt - a.createdAt;
      });
      const activeCount = next.filter((j) => j.status === "active").length;
      setAllSessions((ss) =>
        ss.map((s) => (s.id === sessionId ? { ...s, activeScheduleCount: activeCount } : s)),
      );
      setActiveSession((act) =>
        act && act.id === sessionId ? { ...act, activeScheduleCount: activeCount } : act,
      );
      return { ...prev, [sessionId]: next };
    });
  }, []);

  const resumeSessionWakeups = useCallback(async (sessionId: string) => {
    await api.resumeWakeups(sessionId);
    setWakeupPausedBySession((prev) => ({ ...prev, [sessionId]: null }));
  }, []);

  const refreshSubagents = useCallback(async (sessionId: string) => {
    const reqSeq = (subagentsReqSeqRef.current[sessionId] =
      (subagentsReqSeqRef.current[sessionId] ?? 0) + 1);
    const res = await api.listSubagents(sessionId);
    if (subagentsReqSeqRef.current[sessionId] !== reqSeq) return;
    subagentsLoadedRef.current.add(sessionId);
    const merged = mergeSubagentLists(
      res.subagents,
      subagentsBySessionRef.current[sessionId] ?? [],
    );
    subagentsBySessionRef.current = {
      ...subagentsBySessionRef.current,
      [sessionId]: merged,
    };
    const runningCount = merged.filter(
      (s) => s.status === "running" || s.status === "queued",
    ).length;
    setSubagentsBySession((prev) => ({ ...prev, [sessionId]: merged }));
    setAllSessions((ss) =>
      ss.map((s) =>
        s.id === sessionId
          ? { ...s, subagentCount: merged.length, runningSubagentCount: runningCount }
          : s,
      ),
    );
    setActiveSession((act) =>
      act && act.id === sessionId
        ? { ...act, subagentCount: merged.length, runningSubagentCount: runningCount }
        : act,
    );
  }, []);
  refreshSubagentsRef.current = refreshSubagents;

  useEffect(() => {
    let cancelled = false;
    const seq = ++hqApprovalsSeqRef.current;
    setHqSessions((prev) => (prev?.nodeId === workspaceNodeId ? prev : null));
    refreshHqSessions();
    api
      .hqApprovals({ status: "pending", nodeId: workspaceNodeId })
      .then((res) => {
        if (cancelled || seq !== hqApprovalsSeqRef.current) return;
        const ids = new Set(res.approvals.map((a) => a.id));
        hqPendingApprovalIdsRef.current = ids;
        setHqPendingApprovalsCount(ids.size);
      })
      .catch(() => {
        // ignore if HQ approvals unavailable
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceNodeId, refreshHqSessions]);

  return {
    projects,
    sessions,
    activeSessionId,
    activeSession,
    initialLoading,
    loadingSession,
    loadingOlderTurns,
    runningMap,
    unreadMap,
    activityMap,
    concurrency,
    wsConnected,
    wsReconnectNonce,
    hqPendingApprovalsCount,
    hqSessions,
    refreshHqSessions,
    upsertHqSession,
    drafts,
    attachedBySession,
    pendingFilesBySession,
    submittingSessionId,
    compactingSessionId,
    queueBySession,
    pendingSendNowBySession,
    subagentsBySession,
    todosBySession,
    tasksBySession,
    schedulesBySession,
    wakeupPausedBySession,
    agyRuntimeBySession,
    workspaceRefreshNonce,
    refreshLists,
    refreshSubagents,
    subscribeRawEvents,
    refreshSessionTasks,
    killBackgroundTask,
    sendBackgroundTaskInput,
    cancelScheduledJob,
    resumeSessionWakeups,
    selectSession,
    prefetchSession,
    loadOlderTurns,
    createConversation,
    createProjectChat,
    addProject,
    removeProject,
    renameProject,
    updateSession,
    deleteSession,
    compactSession,
    sendPrompt,
    abortSession,
    respondPermission,
    respondElicitation,
    sendQueuedNow,
    removeQueuedMessage,
    editQueuedMessage,
    addSessionTodo,
    updateSessionTodo,
    deleteSessionTodo,
    clearSessionTodos,
    revertTurn,
    setDraft,
    addAttachedContext,
    removeAttachedContext,
    addPendingFiles,
    removePendingFile,
  };
}
