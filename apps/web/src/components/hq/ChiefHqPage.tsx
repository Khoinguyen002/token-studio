import {
  type AdapterId,
  type AdapterStatus,
  type AgyNodeStatus,
  type AttachedContext,
  type ClaudeCodeStatus,
  type CodexOpenAiStatus,
  type HqApprovalItem,
  type HqProjectLock,
  type HqReplyRef,
  type HqTaskReceipt,
  type HqTaskRecord,
  type HqTrustedAdapterId,
  type OpenAiCompatStatus,
  type PermissionMode,
  type ProjectRecord,
  type RemoteNodeSummary,
  type ResolvedProviderDefaultThinkingByProvider,
  type ResolvedProviderEnabledModels,
  type SessionDetail,
  type SessionSummary,
  type SlashCommandItem,
  type StoredTurn,
  type StudioEvent,
  type TokenPlanModel,
} from "@studio/protocol";
import {
  Archive,
  AtSign,
  ChevronDown,
  CornerUpLeft,
  ExternalLink,
  FileText,
  Laptop,
  Loader2,
  PanelRightClose,
  PanelRightOpen,
  Server,
  Settings,
  ShieldAlert,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ThinkingOrb } from "thinking-orbs";
import { applyEventToTurn, type PendingUploadFile } from "../../hooks/useStudioSessions";
import { api, buildApiAssetUrl, buildWsUrl } from "../../lib/api";
import { previewKindFromMime, previewKindFromName } from "../../lib/media";
import type { NotifyFn } from "../ToastViewport";
import { ActivityBatchView, ActivityOrb, SmoothTextBlock } from "../chat/ActivityBatchView";
import { ChatComposer } from "../chat/ChatComposer";
import { buildTurnTimelineSegments } from "../chat/formatters";
import { ImagePreviewModal, type ImagePreviewState, type PreviewImageItem } from "../chat/ImagePreviewModal";
import { TurnWidgetList } from "../chat/TurnWidgetBlock";
import { extractTurnWidgets } from "../chat/turn-widgets";
import { Button, TOOLBAR_BTN } from "../ui/Button";
import { AnswerPeekSheet } from "./AnswerPeekSheet";
import { HqLiveOpsRail } from "./HqLiveOpsRail";
import { HqSettingsTab } from "./HqSettingsTab";
import type { HqPeekTarget } from "./HqTaskCard";

const HQ_RAIL_STORAGE_KEY = "token_studio_hq_rail_open";
const LAST_NODE_STORAGE_KEY = "token_studio_last_node";
const MAX_UPLOAD_FILES = 8;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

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

export function ChiefHqPage({
  routeNodeId = null,
  onToast,
}: {
  routeNodeId?: string | null;
  onToast: NotifyFn;
}) {
  const navigate = useNavigate();

  const [loading, setLoading] = useState(true);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(routeNodeId);
  const [nodes, setNodes] = useState<RemoteNodeSummary[]>([]);
  const [chiefSession, setChiefSession] = useState<SessionSummary | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [turns, setTurns] = useState<StoredTurn[]>([]);
  const [activeTasks, setActiveTasks] = useState<HqTaskRecord[]>([]);
  const [recentTasks, setRecentTasks] = useState<HqTaskRecord[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<HqApprovalItem[]>([]);
  const [locks, setLocks] = useState<HqProjectLock[]>([]);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);

  // Composer & provider live states
  const [draft, setDraft] = useState("");
  const [attachedContext, setAttachedContext] = useState<AttachedContext[]>([]);
  const [pendingFiles, setPendingFiles] = useState<PendingUploadFile[]>([]);
  const [adapters, setAdapters] = useState<AdapterStatus[]>([]);
  const [models, setModels] = useState<TokenPlanModel[]>([]);
  const [enabledModelsByProvider, setEnabledModelsByProvider] =
    useState<ResolvedProviderEnabledModels | null>(null);
  const [modelOrderByProvider, setModelOrderByProvider] =
    useState<ResolvedProviderEnabledModels | undefined>(undefined);
  const [defaultThinkingByProvider, setDefaultThinkingByProvider] =
    useState<ResolvedProviderDefaultThinkingByProvider | null>(null);
  const [nightDiscountActive, setNightDiscountActive] = useState(false);
  const [agyStatus, setAgyStatus] = useState<AgyNodeStatus | null>(null);
  const [agyLoading, setAgyLoading] = useState(false);
  const [codexOpenAiStatus, setCodexOpenAiStatus] = useState<CodexOpenAiStatus | null>(null);
  const [codexOpenAiLoading, setCodexOpenAiLoading] = useState(false);
  const [claudeCodeStatus, setClaudeCodeStatus] = useState<ClaudeCodeStatus | null>(null);
  const [claudeCodeLoading, setClaudeCodeLoading] = useState(false);
  const [openAiCompatStatus, setOpenAiCompatStatus] = useState<OpenAiCompatStatus | null>(null);
  const [openAiCompatLoading, setOpenAiCompatLoading] = useState(false);
  const [slashCommands, setSlashCommands] = useState<SlashCommandItem[]>([]);
  const [slashLoading, setSlashLoading] = useState(false);
  const [slashError, setSlashError] = useState<string | undefined>(undefined);

  const [sending, setSending] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [activeToolName, setActiveToolName] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);

  const [replyRef, setReplyRef] = useState<HqReplyRef | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [nodeMenuOpen, setNodeMenuOpen] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null);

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

  const chiefSessionIdRef = useRef<string | null>(null);
  chiefSessionIdRef.current = chiefSession?.id ?? null;
  const activeNodeIdRef = useRef<string | null>(activeNodeId);
  activeNodeIdRef.current = activeNodeId;
  const projectIdsRef = useRef<Set<string>>(new Set());
  projectIdsRef.current = useMemo(() => new Set(projects.map((p) => p.id)), [projects]);
  const bootstrapSeqRef = useRef(0);
  const approvalsSeqRef = useRef(0);
  const prefsSeqRef = useRef(0);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const nodeMenuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const pendingFilesRef = useRef<PendingUploadFile[]>([]);
  pendingFilesRef.current = pendingFiles;

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const activeNode = useMemo(
    () => (activeNodeId ? (nodes.find((n) => n.id === activeNodeId) ?? null) : null),
    [activeNodeId, nodes],
  );

  const selectedProject = useMemo(
    () => (selectedProjectId ? (projects.find((p) => p.id === selectedProjectId) ?? null) : null),
    [projects, selectedProjectId],
  );

  const loadBootstrap = useCallback(
    async (opts?: { nodeId?: string | null; silent?: boolean }) => {
      const seq = ++bootstrapSeqRef.current;
      if (!opts?.silent) setLoading(true);
      try {
        const targetNodeId = opts?.nodeId !== undefined ? opts.nodeId : routeNodeId;
        const res = await api.hqBootstrap({ nodeId: targetNodeId, limit: 30 });
        if (seq !== bootstrapSeqRef.current) return;
        setActiveNodeId(res.nodeId);
        setNodes(res.nodes ?? []);
        setChiefSession(res.chiefSession);
        setSetupRequired(Boolean(res.setupRequired));
        setSetupMessage(res.setupMessage ?? null);
        setTurns(res.turns);
        setActiveTasks(res.activeTasks);
        setRecentTasks(res.recentTasks);
        setPendingApprovals(res.pendingApprovals);
        setLocks(res.locks);
        setProjects(res.projects);
        setSelectedProjectId((prev) =>
          prev && res.projects.some((p) => p.id === prev) ? prev : null,
        );
        const running = res.turns.some((t) => t.status === "running" || t.status === "queued");
        setStreaming(running);
        if (res.nodeId) {
          try {
            window.localStorage.setItem(LAST_NODE_STORAGE_KEY, res.nodeId);
          } catch {
            // ignore
          }
          if (!routeNodeId) {
            navigate(`/node/${encodeURIComponent(res.nodeId)}/hq`, { replace: true });
          }
        }
      } catch (err) {
        if (seq !== bootstrapSeqRef.current) return;
        onToast(err instanceof Error ? err.message : "Không tải được Chief HQ", "error");
      } finally {
        if (seq === bootstrapSeqRef.current && !opts?.silent) setLoading(false);
      }
    },
    [navigate, onToast, routeNodeId],
  );

  const refreshAgyStatus = useCallback(async (force = false) => {
    setAgyLoading(true);
    try {
      const res = await api.getAgyHubStatus(force);
      setAgyStatus(res.status);
    } catch {
      // ignore
    } finally {
      setAgyLoading(false);
    }
  }, []);

  const refreshCodexOpenAiStatus = useCallback(async (force = false) => {
    setCodexOpenAiLoading(true);
    try {
      const res = await api.getCodexOpenAiStatus(force);
      setCodexOpenAiStatus(res.status);
    } catch {
      // ignore
    } finally {
      setCodexOpenAiLoading(false);
    }
  }, []);

  const refreshClaudeCodeStatus = useCallback(async (force = false) => {
    setClaudeCodeLoading(true);
    try {
      const res = await api.getClaudeCodeStatus(force);
      setClaudeCodeStatus(res.status);
    } catch {
      // ignore
    } finally {
      setClaudeCodeLoading(false);
    }
  }, []);

  const refreshOpenAiCompatStatus = useCallback(async (force = false) => {
    setOpenAiCompatLoading(true);
    try {
      const res = await api.getOpenAiCompatStatus(force);
      setOpenAiCompatStatus(res.status);
    } catch {
      // ignore
    } finally {
      setOpenAiCompatLoading(false);
    }
  }, []);

  const loadSlashCommands = useCallback(
    async (nodeId: string | null, refresh = false) => {
      if (!nodeId) return;
      setSlashLoading(true);
      setSlashError(undefined);
      try {
        const res = await api.getSlashCommands(null, { nodeId, refresh });
        setSlashCommands(res.commands ?? []);
      } catch (err) {
        setSlashError(err instanceof Error ? err.message : "Failed to load commands");
      } finally {
        setSlashLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadBootstrap({ nodeId: routeNodeId });
  }, [loadBootstrap, routeNodeId]);

  useEffect(() => {
    let cancelled = false;
    void Promise.allSettled([
      api.adapters(),
      api.models(false),
      api.health(),
    ]).then(([adaptersRes, modelsRes, healthRes]) => {
      if (cancelled) return;
      if (adaptersRes.status === "fulfilled") {
        setAdapters(adaptersRes.value.adapters ?? []);
      }
      if (modelsRes.status === "fulfilled") {
        setModels(modelsRes.value.models ?? []);
        setEnabledModelsByProvider(modelsRes.value.enabledModelsByProvider ?? null);
        setNightDiscountActive(Boolean(modelsRes.value.nightDiscountActive));
      }
      if (healthRes.status === "fulfilled") {
        setModelOrderByProvider(healthRes.value.modelOrderByProvider);
        setDefaultThinkingByProvider(healthRes.value.defaultThinkingByProvider ?? null);
      }
    });
    void refreshAgyStatus(false);
    void refreshCodexOpenAiStatus(false);
    void refreshClaudeCodeStatus(false);
    void refreshOpenAiCompatStatus(false);
    return () => {
      cancelled = true;
    };
  }, [
    refreshAgyStatus,
    refreshClaudeCodeStatus,
    refreshCodexOpenAiStatus,
    refreshOpenAiCompatStatus,
  ]);

  useEffect(() => {
    if (activeNodeId) {
      void loadSlashCommands(activeNodeId, false);
    }
  }, [activeNodeId, loadSlashCommands]);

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

  useEffect(() => {
    if (!nodeMenuOpen && !projectMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (nodeMenuRef.current && !nodeMenuRef.current.contains(e.target as Node)) {
        setNodeMenuOpen(false);
      }
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [nodeMenuOpen, projectMenuOpen]);

  useEffect(() => {
    return () => {
      for (const f of pendingFilesRef.current) {
        if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
      }
    };
  }, []);

  const refreshTasksSnapshot = useCallback(async () => {
    try {
      const nodeId = activeNodeIdRef.current;
      const res = await api.hqTasks({ ...(nodeId ? { nodeId } : {}), limit: 80 });
      setActiveTasks(res.tasks.filter((t) => !TERMINAL_TASK_STATUSES.has(t.status)));
      setRecentTasks(res.tasks.filter((t) => TERMINAL_TASK_STATUSES.has(t.status)).slice(0, 20));
    } catch {
      // ignore transient refresh errors
    }
  }, []);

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
        const nodeId = activeNodeIdRef.current;
        const seq = ++approvalsSeqRef.current;
        void api
          .hqApprovals({ status: "pending", ...(nodeId ? { nodeId } : {}) })
          .then((res) => {
            if (seq !== approvalsSeqRef.current) return;
            setPendingApprovals(res.approvals);
          })
          .catch(() => {
            if (seq !== approvalsSeqRef.current) return;
            const approval = ev.approval;
            const belongsHere =
              !nodeId ||
              approval.chiefSessionId === chiefSessionIdRef.current ||
              (approval.projectId !== null && projectIdsRef.current.has(approval.projectId));
            if (!belongsHere) return;
            setPendingApprovals((prev) => {
              const rest = prev.filter((a) => a.id !== approval.id);
              return approval.status === "pending" ? [approval, ...rest] : rest;
            });
          });
        return;
      }

      if (ev.type === "hq_lock_updated") {
        const nodeId = activeNodeIdRef.current;
        setLocks((prev) => {
          const belongsHere =
            !nodeId ||
            projectIdsRef.current.has(ev.projectId) ||
            prev.some((l) => l.projectId === ev.projectId);
          if (!belongsHere) return prev;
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
            attachedContext: ev.attachedContext,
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

      // Same live reducer as a normal conversation: thinking/text deltas,
      // tool calls/results, widgets, status and turn_done all land in
      // turn.blocks/tools so the timeline below renders identically.
      if (ev.type === "tool_call") setActiveToolName(ev.toolName);
      if (ev.type === "tool_result") setActiveToolName(null);
      if (ev.type === "turn_done" || ev.type === "error") {
        setStreaming(false);
        setActiveToolName(null);
      }
      if (!("turnId" in ev)) return;
      let found = false;
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== ev.turnId) return t;
          found = true;
          return applyEventToTurn(t, ev);
        }),
      );
      if (!found && ev.type === "turn_done") void loadBootstrap({ silent: true });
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
        if (!closed) reconnectTimer = window.setTimeout(connect, 2500);
      };
      ws.onerror = () => ws?.close();
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [loadBootstrap, refreshTasksSnapshot]);

  const handleAddFiles = useCallback(
    (files: File[]) => {
      if (!files.length) return;
      const room = Math.max(0, MAX_UPLOAD_FILES - pendingFilesRef.current.length);
      if (room <= 0) {
        onToast(`Tối đa ${MAX_UPLOAD_FILES} tệp mỗi lượt gửi.`, "warning");
        return;
      }
      const additions: PendingUploadFile[] = [];
      for (const file of files.slice(0, room)) {
        if (file.size > MAX_UPLOAD_BYTES) {
          onToast(`"${file.name}" vượt quá 10 MB.`, "warning");
          continue;
        }
        const isImg = file.type.startsWith("image/");
        additions.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          name: file.name,
          mimeType: file.type,
          size: file.size,
          previewUrl: isImg ? URL.createObjectURL(file) : undefined,
        });
      }
      if (!additions.length) return;
      setPendingFiles((prev) => {
        const avail = Math.max(0, MAX_UPLOAD_FILES - prev.length);
        if (avail <= 0) {
          for (const a of additions) if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
          return prev;
        }
        const accepted = additions.slice(0, avail);
        for (const extra of additions.slice(avail)) {
          if (extra.previewUrl) URL.revokeObjectURL(extra.previewUrl);
        }
        return [...prev, ...accepted];
      });
    },
    [onToast],
  );

  const handleRemovePendingFile = useCallback((fileId: string) => {
    setPendingFiles((prev) => {
      const target = prev.find((f) => f.id === fileId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((f) => f.id !== fileId);
    });
  }, []);

  const handleUpdatePrefs = useCallback(
    async (patch: {
      adapterId?: AdapterId;
      accountId?: string | null;
      model?: string;
      thinkingLevel?: string | null;
      permissionMode?: PermissionMode;
      projectId?: string | null;
    }) => {
      if (!chiefSession) return;
      if (patch.projectId !== undefined) {
        setSelectedProjectId(patch.projectId);
      }
      const nextAdapter = patch.adapterId ?? chiefSession.adapterId;
      if (nextAdapter === "muse") {
        onToast("Chief (L1) không được dùng Muse.", "warning");
        return;
      }
      const nextAccount =
        patch.accountId !== undefined ? patch.accountId : (chiefSession.accountId ?? null);
      const nextModel = patch.model ?? chiefSession.model;
      const nextThinking =
        patch.thinkingLevel !== undefined
          ? patch.thinkingLevel
          : (chiefSession.thinkingLevel ?? null);
      const prevPrefs = {
        adapterId: chiefSession.adapterId,
        accountId: chiefSession.accountId,
        model: chiefSession.model,
        thinkingLevel: chiefSession.thinkingLevel,
      };

      setChiefSession((prev) =>
        prev
          ? {
              ...prev,
              adapterId: nextAdapter,
              accountId: nextAccount ?? undefined,
              model: nextModel,
              thinkingLevel: nextThinking ?? undefined,
            }
          : prev,
      );

      if (
        patch.adapterId !== undefined ||
        patch.accountId !== undefined ||
        patch.model !== undefined ||
        patch.thinkingLevel !== undefined
      ) {
        const profileId = activeNodeId ? `chief:${activeNodeId}` : "chief";
        const seq = ++prefsSeqRef.current;
        try {
          await api.hqPatchProfileModel(profileId, {
            role: "chief",
            projectId: null,
            adapterId: nextAdapter as Exclude<HqTrustedAdapterId, "muse">,
            accountId: nextAccount,
            model: nextModel,
            thinkingLevel: nextThinking,
          });
        } catch (err) {
          if (seq === prefsSeqRef.current) {
            setChiefSession((prev) => (prev ? { ...prev, ...prevPrefs } : prev));
          }
          onToast(err instanceof Error ? err.message : "Lưu model Chief thất bại", "error");
        }
      }
    },
    [activeNodeId, chiefSession, onToast],
  );

  const handleSend = useCallback(
    async (
      promptText: string,
      opts?: {
        adapterId: AdapterId;
        accountId?: string | null;
        model: string;
        thinkingLevel?: string | null;
        permissionMode: PermissionMode;
      },
    ) => {
      if (!chiefSession || loading) return;
      const trimmed = promptText.trim();
      const filesSnapshot = pendingFilesRef.current;
      if (!trimmed && filesSnapshot.length === 0 && attachedContext.length === 0) return;
      if (opts?.adapterId === "muse") {
        onToast("Chief (L1) không được dùng Muse.", "error");
        return;
      }

      setSending(true);
      let uploadedAttachments: AttachedContext[] = [];
      let mergedAttached: AttachedContext[] = [...attachedContext];
      try {
        if (filesSnapshot.length > 0) {
          const uploadRes = await api.uploadAttachments(
            chiefSession.id,
            filesSnapshot.map((f) => f.file),
          );
          uploadedAttachments = uploadRes.attachments ?? [];
          mergedAttached = [...mergedAttached, ...uploadedAttachments];
        }

        const usedAdapter = (opts?.adapterId ?? chiefSession.adapterId) as HqTrustedAdapterId;
        const usedModel = opts?.model ?? chiefSession.model;
        const usedAccount =
          opts?.accountId !== undefined ? opts.accountId : (chiefSession.accountId ?? null);
        const usedThinking =
          opts?.thinkingLevel !== undefined
            ? opts.thinkingLevel
            : (chiefSession.thinkingLevel ?? null);

        const res = await api.hqSendMessage({
          nodeId: activeNodeId ?? undefined,
          prompt: trimmed,
          projectId: selectedProjectId ?? undefined,
          replyRef,
          attachedContext: mergedAttached.length > 0 ? mergedAttached : undefined,
          adapterId: usedAdapter,
          accountId: usedAccount,
          model: usedModel,
          thinkingLevel: usedThinking,
        });

        for (const f of filesSnapshot) {
          if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
        }
        setPendingFiles([]);
        setDraft("");
        setAttachedContext([]);
        setReplyRef(null);
        setSelectedProjectId(null);

        let turnAlreadyTerminal = false;
        const sentPrompt = trimmed || "Xem tệp đính kèm và xử lý giúp tao.";
        setTurns((prev) => {
          const existing = prev.find((t) => t.id === res.turnId);
          if (existing) {
            turnAlreadyTerminal =
              existing.status === "completed" ||
              existing.status === "error" ||
              existing.status === "aborted";
            return prev.map((t) =>
              t.id === res.turnId
                ? {
                    ...t,
                    prompt: t.prompt || sentPrompt,
                    attachedContext:
                      t.attachedContext ??
                      (mergedAttached.length > 0 ? mergedAttached : undefined),
                    hqReplyRef: t.hqReplyRef ?? replyRef,
                  }
                : t,
            );
          }
          return [
            ...prev,
            {
              id: res.turnId,
              sessionId: res.sessionId,
              seq: res.seq,
              trigger: "user",
              prompt: sentPrompt,
              attachedContext: mergedAttached.length > 0 ? mergedAttached : undefined,
              adapterId: usedAdapter,
              accountId: usedAccount ?? undefined,
              model: usedModel,
              thinkingLevel: usedThinking ?? undefined,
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
        if (!turnAlreadyTerminal) {
          setStreaming(true);
        }
      } catch (err) {
        if (uploadedAttachments.length > 0) {
          for (const f of filesSnapshot) {
            if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
          }
          setPendingFiles([]);
          setAttachedContext((prev) => [...prev, ...uploadedAttachments]);
        }
        onToast(err instanceof Error ? err.message : "Gửi lệnh tới Chief thất bại", "error");
      } finally {
        setSending(false);
      }
    },
    [activeNodeId, attachedContext, chiefSession, loading, onToast, replyRef, selectedProjectId],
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
      const res = await api.hqArchiveOld(activeNodeId);
      onToast(res.message ?? "Đã dọn ngữ cảnh Chief HQ.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Dọn bàn thất bại", "error");
    } finally {
      setArchiving(false);
    }
  }, [activeNodeId, archiving, onToast]);

  const handleDecideApproval = useCallback(
    async (approvalId: string, decision: "approve" | "reject") => {
      try {
        await api.hqDecideApproval(approvalId, decision, undefined, activeNodeId);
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
    [activeNodeId, onToast],
  );

  const handleDeployTask = useCallback(
    async (taskId: string) => {
      try {
        const res = await api.hqTaskDeploy(taskId, activeNodeId ? { nodeId: activeNodeId } : undefined);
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
    [activeNodeId, onToast],
  );

  const handleCancelTask = useCallback(
    async (taskId: string) => {
      try {
        await api.hqTaskCancel(taskId, activeNodeId);
        onToast("Đã huỷ tác vụ.", "info");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Huỷ tác vụ thất bại", "error");
      }
    },
    [activeNodeId, onToast],
  );

  const handleReleaseLock = useCallback(
    async (projectId: string) => {
      try {
        await api.hqReleaseLock(projectId, activeNodeId);
        onToast("Đã gỡ khoá ghi.", "success");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Gỡ khoá thất bại", "error");
      }
    },
    [activeNodeId, onToast],
  );

  const handleReplyCard = useCallback((ref: HqReplyRef) => {
    setReplyRef(ref);
    if (ref.projectId) setSelectedProjectId(ref.projectId);
    setPeekTarget(null);
    setMobileRailOpen(false);
  }, []);

  const handleOpenIde = useCallback(() => {
    if (activeNodeId) {
      navigate(`/node/${encodeURIComponent(activeNodeId)}`);
    } else {
      navigate("/");
    }
  }, [activeNodeId, navigate]);

  const handleOpenTurnInIde = useCallback(
    (params: { nodeId: string | null; sessionId: string; turnId: string }) => {
      const nodeId = params.nodeId ?? activeNodeId;
      if (!nodeId) {
        onToast("Không tìm thấy node để mở phiên trong IDE.", "error");
        return;
      }
      navigate(
        `/node/${encodeURIComponent(nodeId)}?session=${encodeURIComponent(params.sessionId)}&turn=${encodeURIComponent(params.turnId)}`,
      );
    },
    [activeNodeId, navigate, onToast],
  );

  const openImagePreview = useCallback((images: PreviewImageItem[], index: number) => {
    setImagePreview({ images, index });
  }, []);

  const hqHandlers = useMemo(
    () => ({
      onPeek: (target: HqPeekTarget) => setPeekTarget(target),
      onReplyCard: handleReplyCard,
      onDecideApproval: handleDecideApproval,
      onDeployTask: handleDeployTask,
    }),
    [handleDecideApproval, handleDeployTask, handleReplyCard],
  );

  const chiefSessionDetail: SessionDetail | null = useMemo(() => {
    if (!chiefSession) return null;
    return {
      ...chiefSession,
      turns,
      totalTurns: Math.max(chiefSession.turnCount, turns.length),
      hasMoreTurns: false,
    };
  }, [chiefSession, turns]);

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

  const composerTopSlot = (
    <div className="px-2.5 sm:px-3 pt-2 pb-0.5 flex flex-wrap items-center gap-1.5">
      {replyRef && (
        <span className="inline-flex items-center gap-1.5 max-w-full rounded-full bg-agy-elevated px-2.5 py-1 text-[11px] text-zinc-200">
          <CornerUpLeft aria-hidden="true" className="w-3 h-3 text-agy-accent shrink-0" />
          <span className="truncate max-w-[260px]">{replyRef.label}</span>
          <button
            type="button"
            onClick={() => setReplyRef(null)}
            aria-label="Bỏ tham chiếu"
            className="rounded-full p-0.5 text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.1] cursor-pointer"
          >
            <X aria-hidden="true" className="w-3 h-3" />
          </button>
        </span>
      )}
      {projects.length > 0 && (
        <div ref={projectMenuRef} className="relative">
          <button
            type="button"
            onClick={() => setProjectMenuOpen((v) => !v)}
            className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
              selectedProject
                ? "bg-coastal-500 text-white font-semibold"
                : "bg-white/[0.06] text-zinc-300 hover:bg-white/[0.1] hover:text-zinc-100"
            }`}
          >
            <AtSign aria-hidden="true" className="w-3 h-3 shrink-0" />
            <span className="truncate max-w-[160px]">
              {selectedProject ? selectedProject.name : "Tự động chọn project"}
            </span>
            {selectedProject ? (
              <span
                role="button"
                tabIndex={0}
                aria-label="Bỏ chọn project"
                onClick={(e) => {
                  e.stopPropagation();
                  setSelectedProjectId(null);
                  setProjectMenuOpen(false);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.stopPropagation();
                    setSelectedProjectId(null);
                    setProjectMenuOpen(false);
                  }
                }}
                className="rounded-full p-0.5 hover:bg-white/20"
              >
                <X aria-hidden="true" className="w-3 h-3" />
              </span>
            ) : (
              <ChevronDown aria-hidden="true" className="w-3 h-3 opacity-70" />
            )}
          </button>
          {projectMenuOpen && (
            <div className="absolute left-0 bottom-full mb-1.5 w-60 rounded-2xl border border-white/[0.12] bg-agy-elevated shadow-[0_16px_40px_rgba(0,0,0,0.6)] p-1 z-40">
              <button
                type="button"
                onClick={() => {
                  setSelectedProjectId(null);
                  setProjectMenuOpen(false);
                }}
                className={`w-full text-left rounded-xl px-2.5 py-1.5 text-xs cursor-pointer ${
                  !selectedProjectId
                    ? "bg-white/[0.1] text-zinc-100"
                    : "text-zinc-300 hover:bg-white/[0.06]"
                }`}
              >
                Tự động (Chief tự định tuyến)
              </button>
              {projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setSelectedProjectId(p.id);
                    setProjectMenuOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2 text-left rounded-xl px-2.5 py-1.5 text-xs cursor-pointer ${
                    selectedProjectId === p.id
                      ? "bg-white/[0.1] text-zinc-100"
                      : "text-zinc-300 hover:bg-white/[0.06]"
                  }`}
                >
                  <span className="truncate font-medium">{p.name}</span>
                  <span className="truncate font-mono text-[10px] text-zinc-500 max-w-[45%]">
                    {p.path}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div className="app-viewport-fixed flex flex-col bg-agy-canvas text-zinc-100 overflow-hidden">
      {/* Topbar 44px */}
      <header className="shrink-0 h-11 px-3 md:px-4 flex items-center justify-between gap-2 border-b border-white/[0.06] bg-agy-sidebar">
        <div className="flex items-center gap-2 min-w-0">
          <img
            src="/favicon-dark.svg?v=9020028"
            alt=""
            aria-hidden="true"
            className="w-4.5 h-4.5 shrink-0 select-none object-contain"
          />
          <span className="text-[13.5px] font-semibold text-zinc-100 whitespace-nowrap">
            Chief HQ
          </span>

          {/* Node Switcher (L1 scoped per node) */}
          {nodes.length > 0 && (
            <div ref={nodeMenuRef} className="relative">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setNodeMenuOpen((v) => !v)}
                className="gap-1.5 h-7 px-2.5 text-xs"
              >
                {activeNode?.isVps ? (
                  <Server aria-hidden="true" className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                ) : (
                  <Laptop aria-hidden="true" className="w-3.5 h-3.5 text-amber-300 shrink-0" />
                )}
                <span className="truncate max-w-[140px]">
                  {activeNode?.name ?? activeNodeId ?? "Node"}
                </span>
                <ChevronDown aria-hidden="true" className="w-3 h-3 text-zinc-400 shrink-0" />
              </Button>
              {nodeMenuOpen && (
                <div className="agy-pop-in absolute left-0 top-full mt-1 w-60 rounded-xl border border-white/[0.12] bg-agy-canvas shadow-[0_16px_44px_rgba(0,0,0,0.72)] p-1 z-50 space-y-px">
                  {nodes.map((n) => (
                    <button
                      key={n.id}
                      type="button"
                      onClick={() => {
                        setNodeMenuOpen(false);
                        navigate(`/node/${encodeURIComponent(n.id)}/hq`);
                      }}
                      className={`w-full flex items-center gap-2 rounded-full px-2.5 py-2 text-left text-xs transition-colors cursor-pointer ${
                        n.id === activeNodeId
                          ? "bg-white/[0.1] text-zinc-100"
                          : "text-zinc-300 hover:bg-white/[0.06]"
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                          n.online ? "bg-emerald-400" : "bg-zinc-600"
                        }`}
                      />
                      <span className="truncate font-medium flex-1">{n.name}</span>
                      {n.isVps && (
                        <span className="rounded-full bg-amber-400 px-1.5 py-px text-[9.5px] font-semibold text-zinc-950">
                          VPS
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {streaming && (
            <span className="hidden sm:inline-flex items-center gap-1.5 rounded-full bg-coastal-500 px-2 py-0.5 text-[10.5px] font-semibold text-white">
              <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />
              <span>Đang xử lý…</span>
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
                      "Chief (L1), Project Lead (L2) và @devops không dùng Muse. Vui lòng cấu hình ít nhất một adapter tin cậy."}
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
                <div className="flex min-h-[55vh] flex-col items-center justify-center space-y-5 text-center">
                  <ThinkingOrb state="breathing" size={64} theme="dark" aria-hidden="true" />
                  <div className="space-y-1.5">
                    <h1 className="text-lg font-semibold text-zinc-100">
                      Chief HQ{activeNode ? ` · ${activeNode.name}` : ""}
                    </h1>
                    <p className="text-xs text-zinc-400">
                      Nói việc cần làm trên node này.
                    </p>
                  </div>
                  <div className="flex flex-wrap justify-center gap-2">
                    {[
                      "Project trên node này + trạng thái lock?",
                      "Tác vụ HQ đang chạy / chờ duyệt?",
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
                      const isLastGlobal = turn.id === turns[turns.length - 1]?.id;
                      const displayPrompt = stripInternalHeaders(turn.prompt);
                      const isRunning = turn.status === "running" || turn.status === "queued";
                      const uploads = (turn.attachedContext ?? []).filter(
                        (a) => a.kind === "upload",
                      );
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
                            {uploads.length > 0 && (
                              <div className="flex flex-wrap justify-end gap-1.5 max-w-[88%]">
                                {uploads.map((att, attIdx) => {
                                  const rawUrl = att.previewUrl
                                    ? buildApiAssetUrl(att.previewUrl)
                                    : null;
                                  const kind =
                                    previewKindFromMime(att.mimeType) !== "binary"
                                      ? previewKindFromMime(att.mimeType)
                                      : previewKindFromName(att.name || att.path);
                                  if (kind === "image" && rawUrl) {
                                    return (
                                      <button
                                        key={`${att.path}-${attIdx}`}
                                        type="button"
                                        onClick={() =>
                                          openImagePreview(
                                            uploads
                                              .filter((u) => Boolean(u.previewUrl))
                                              .map((u) => ({
                                                src: buildApiAssetUrl(u.previewUrl!),
                                                downloadSrc: buildApiAssetUrl(u.previewUrl!),
                                                name: u.name || u.path,
                                                mimeType: u.mimeType,
                                                size: u.size,
                                                kind: previewKindFromMime(u.mimeType) ?? undefined,
                                              })),
                                            attIdx,
                                          )
                                        }
                                        className="rounded-xl overflow-hidden border border-white/[0.1] bg-agy-surface cursor-pointer"
                                      >
                                        <img
                                          src={rawUrl}
                                          alt={att.name || "attachment"}
                                          className="h-20 w-20 object-cover"
                                        />
                                      </button>
                                    );
                                  }
                                  return (
                                    <span
                                      key={`${att.path}-${attIdx}`}
                                      className="inline-flex items-center gap-1.5 rounded-full bg-agy-elevated px-2.5 py-1 text-[11px] font-medium text-zinc-200"
                                    >
                                      <FileText aria-hidden="true" className="w-3 h-3 text-agy-accent shrink-0" />
                                      <span className="truncate max-w-[180px]">
                                        {att.name || att.path}
                                      </span>
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                            <div className="max-w-[88%] rounded-2xl rounded-br-md bg-agy-elevated px-3.5 py-2.5 text-[13.5px] leading-relaxed text-zinc-100 whitespace-pre-wrap break-words">
                              {displayPrompt}
                            </div>
                          </div>

                          {/* Chief response + interactive Cards */}
                          <div className="space-y-2.5 max-w-full">
                            {(() => {
                              const segments = buildTurnTimelineSegments(turn);
                              if (segments.length === 0) {
                                return isRunning ? (
                                  <div className="py-1 min-h-[28px] flex items-center gap-2">
                                    <ActivityOrb state={turn.status === "queued" ? "breathing" : "working"} />
                                    <span className="agy-shimmer-text text-[13.5px] font-medium tracking-[-0.01em]">
                                      {turn.status === "queued"
                                        ? "Waiting for available slot"
                                        : activeToolName
                                          ? `Đang gọi ${activeToolName}…`
                                          : "Working"}
                                    </span>
                                  </div>
                                ) : null;
                              }
                              return segments.map((seg, segIdx) => {
                                const isLastSegment = segIdx === segments.length - 1;
                                if (seg.kind === "text") {
                                  return (
                                    <div key={`${turn.id}:m:${seg.id}`} className="pb-2">
                                      <SmoothTextBlock
                                        blockKey={`${turn.id}:m:${seg.id}`}
                                        text={seg.text}
                                        active={isRunning && isLastSegment}
                                      />
                                    </div>
                                  );
                                }
                                return (
                                  <div key={`${turn.id}:a:${seg.id}`} className="pb-2">
                                    <ActivityBatchView
                                      sessionId={turn.sessionId}
                                      turnId={turn.id}
                                      batch={seg}
                                      workDir={chiefSession?.workDir ?? ""}
                                      isLive={isRunning}
                                      isActiveBatch={isRunning && isLastSegment}
                                      onOpenFile={() => {}}
                                    />
                                  </div>
                                );
                              });
                            })()}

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

          {chiefSessionDetail && !setupRequired && (
            <ChatComposer
              session={chiefSessionDetail}
              projects={projects}
              adapters={adapters.filter((a) => a.id !== "muse")}
              models={models}
              enabledModelsByProvider={enabledModelsByProvider}
              modelOrderByProvider={modelOrderByProvider}
              defaultThinkingByProvider={defaultThinkingByProvider}
              agyNodeStatus={agyStatus}
              agyNodeStatusLoading={agyLoading}
              onRefreshAgyStatus={() => void refreshAgyStatus(true)}
              codexOpenAiStatus={codexOpenAiStatus}
              codexOpenAiStatusLoading={codexOpenAiLoading}
              onRefreshCodexOpenAiStatus={(force) => void refreshCodexOpenAiStatus(force)}
              claudeCodeStatus={claudeCodeStatus}
              claudeCodeStatusLoading={claudeCodeLoading}
              onRefreshClaudeCodeStatus={(force) => void refreshClaudeCodeStatus(force)}
              openAiCompatStatus={openAiCompatStatus}
              openAiCompatStatusLoading={openAiCompatLoading}
              onRefreshOpenAiCompatStatus={(force) => void refreshOpenAiCompatStatus(force)}
              nightDiscountActive={nightDiscountActive}
              isRunning={streaming}
              isSubmitting={sending || loading}
              isCompacting={false}
              draft={draft}
              attachedContext={attachedContext}
              pendingFiles={pendingFiles}
              onDraftChange={setDraft}
              onRemoveContext={(idx) =>
                setAttachedContext((prev) => prev.filter((_, i) => i !== idx))
              }
              onAddFiles={handleAddFiles}
              onRemovePendingFile={handleRemovePendingFile}
              onUpdatePrefs={handleUpdatePrefs}
              onSend={(p, opts) => void handleSend(p, opts)}
              onAbort={handleStop}
              onOpenAddProject={() => handleOpenIde()}
              onOpenSettings={() => setSettingsOpen(true)}
              slashCommands={slashCommands}
              slashCommandsLoading={slashLoading}
              slashCommandsError={slashError}
              onSlashPaletteOpen={() => void loadSlashCommands(activeNodeId, false)}
              onPreviewImages={openImagePreview}
              onNotify={onToast}
              excludeMuse
              hidePermissionPicker
              topSlot={composerTopSlot}
              placeholderOverride={`Ra lệnh cho Chief HQ${activeNode ? ` · ${activeNode.name}` : ""}… (gõ / để mở lệnh, dán hoặc kéo thả tệp)`}
            />
          )}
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

      {/* Image / File Preview Modal */}
      {imagePreview && (
        <ImagePreviewModal
          preview={imagePreview}
          onChangeIndex={(nextIndex) =>
            setImagePreview((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setImagePreview(null)}
        />
      )}

      {/* Inline HQ Settings Modal */}
      {settingsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-[2px]"
          onClick={() => {
            setSettingsOpen(false);
            void loadBootstrap({ nodeId: activeNodeId, silent: true });
          }}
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
                onClick={() => {
                  setSettingsOpen(false);
                  void loadBootstrap({ nodeId: activeNodeId, silent: true });
                }}
              >
                <X aria-hidden="true" className="w-4 h-4" />
              </Button>
            </header>
            <div className="flex-1 min-h-0 overflow-y-auto p-4">
              <HqSettingsTab
                projects={projects}
                nodes={nodes}
                activeNodeId={activeNodeId}
                onToast={onToast}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
