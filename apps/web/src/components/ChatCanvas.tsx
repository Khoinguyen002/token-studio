import {
  getModelContextWindow,
  resolveEffectiveInputTokens,
  type ActiveSessionRuntimeSummary,
  type AdapterId,
  type AdapterStatus,
  type AgyNativeArtifact,
  type AgyNodeQuota,
  type AgyNodeStatus,
  type AgyOrchestratorUpdateBody,
  type AgySessionRuntimeState,
  type AttachedContext,
  type BackgroundTaskSummary,
  type ClaudeCodeStatus,
  type CodexOpenAiStatus,
  type FileNode,
  type MuseStatus,
  type OpenAiCompatStatus,
  type PermissionMode,
  type ProjectRecord,
  type QueuedMessage,
  type ResolvedProviderDefaultThinkingByProvider,
  type ResolvedProviderEnabledModels,
  type ScheduledJobSummary,
  type SendNowPendingState,
  type SessionContextStats,
  type SessionDetail,
  type SessionSummary,
  type SessionTodoItem,
  type SlashCommandItem,
  type StoredTurn,
  type SubagentSummary,
  type TodoStatus,
  type TokenPlanModel,
} from "@studio/protocol";
import { ThinkingOrb } from "thinking-orbs";
import {
  Activity,
  AlertTriangle,
  Archive,
  ArrowLeftRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  ExternalLink,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderGit2,
  GitBranch,
  Hash,
  Loader2,
  MessageSquare,
  Minimize2,
  MoreVertical,
  PanelLeft,
  PanelRight,
  Paperclip,
  Play,
  RotateCw,
  ShieldAlert,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Undo2,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { DRAFT_SESSION_ID, type PendingUploadFile } from "../hooks/useStudioSessions";
import { api, buildApiAssetUrl } from "../lib/api";
import {
  appendDownloadParam,
  mediaBaseName,
  mediaKindFromName,
  previewKindFromMime,
  previewKindFromName,
  workspacePreviewKindFromName,
  type PreviewFileKind,
} from "../lib/media";
import { guardClickAfterDismiss } from "../lib/click-guard";
import { cn } from "../lib/cn";
import {
  collectClaudeCodeModels,
  collectOpenAiCompatModels,
  normalizeDefaultAdapter,
  normalizeDisplayAdapter,
  providerDisplayName,
  resolveClaudeProfileModels,
  resolveOpenAiCompatProfileModels,
} from "../lib/defaultModel";
import {
  AgyArtifactModal,
  AgyElicitationStrip,
  AgyNativeMenuSection,
} from "./chat/AgyPanels";
import { ChatComposer, SANDBOX_MODES } from "./chat/ChatComposer";
import { SessionTodoBar } from "./chat/SessionTodoBar";
import type { RuntimeProviderTab, SettingsDomainSubTab, SettingsTab } from "./SettingsModal";
import {
  formatBytes,
  formatCompactTokens,
  formatIdleDuration,
  formatRelativeAgo,
  type OpenFileOptions,
} from "./chat/formatters";
import {
  ImagePreviewModal,
  type ImagePreviewState,
  type PreviewImageItem,
} from "./chat/ImagePreviewModal";
import {
  classifyArtifactKindFromPath,
  resolveProjectRelFromAbsPath,
} from "./markdown-links";
import {
  computeAnchoredPrependScrollTop,
  hasScrollableDownAncestor,
  hasScrollableUpAncestor,
  resolveNearBottomAfterScroll,
  syncDetachedDistanceOnResize,
} from "./chat/chat-scroll";
import { TurnItem } from "./chat/TurnItem";

// Shader backdrop only for the empty state; keep it out of the main bundle.
const NewConvBackdrop = lazy(() => import("./chat/NewConvBackdrop"));
import { TurnNavDots } from "./chat/TurnNavDots";
import { resolveLiveEnterTurnIds, type TurnEnterTrackerState } from "./chat/turn-enter";
import { ModalShell } from "./ModalShell";
import { PullToRefresh } from "./PullToRefresh";
import type { NotifyFn } from "./ToastViewport";
import { Button, TOOLBAR_BTN } from "./ui/Button";
import { MenuCollapse } from "./ui/MenuCollapse";
import { OverflowTooltip } from "./ui/OverflowTooltip";

interface ChatCanvasProps {
  session: SessionDetail | null;
  activeSessionSummary?: SessionSummary | null;
  isMobile?: boolean;
  initialLoading?: boolean;
  loading: boolean;
  loadingOlderTurns?: boolean;
  onLoadOlderTurns?: () => void;
  projects: ProjectRecord[];
  adapters: AdapterStatus[];
  models: TokenPlanModel[];
  enabledModelsByProvider?: ResolvedProviderEnabledModels | null;
  modelOrderByProvider?: ResolvedProviderEnabledModels;
  defaultThinkingByProvider?: ResolvedProviderDefaultThinkingByProvider | null;
  agyNodeStatus?: AgyNodeStatus | null;
  agyNodeStatusLoading?: boolean;
  onRefreshAgyStatus?: () => void;
  onUpdateAgyOrchestrator?: (patch: AgyOrchestratorUpdateBody) => Promise<void>;
  agyQuota?: AgyNodeQuota | null;
  agyQuotaLoading?: boolean;
  onRefreshAgyQuota?: (force?: boolean, accountId?: string) => void;
  onSyncCachedAgyQuotas?: () => void;
  agyRuntime?: AgySessionRuntimeState | null;
  codexOpenAiStatus?: CodexOpenAiStatus | null;
  codexOpenAiStatusLoading?: boolean;
  onRefreshCodexOpenAiStatus?: (force?: boolean) => void;
  codexOpenAiQuotaLoading?: boolean;
  onRefreshCodexOpenAiQuota?: (force?: boolean, accountId?: string) => void;
  claudeCodeStatus?: ClaudeCodeStatus | null;
  claudeCodeStatusLoading?: boolean;
  onRefreshClaudeCodeStatus?: (force?: boolean) => void;
  claudeCodeQuotaLoading?: boolean;
  onRefreshClaudeCodeQuota?: (force?: boolean, profileId?: string) => void;
  openAiCompatStatus?: OpenAiCompatStatus | null;
  openAiCompatStatusLoading?: boolean;
  onRefreshOpenAiCompatStatus?: (force?: boolean) => void;
  openAiCompatQuotaLoading?: boolean;
  onRefreshOpenAiCompatQuota?: (force?: boolean, profileId?: string) => void;
  museStatus?: MuseStatus | null;
  onRefreshMuseStatus?: () => void;
  nightDiscountActive: boolean;
  runningMap: Record<string, ActiveSessionRuntimeSummary>;
  draft: string;
  attachedContext: AttachedContext[];
  pendingFiles: PendingUploadFile[];
  isSubmitting: boolean;
  showDrawer: boolean;
  onToggleDrawer: () => void;
  onOpenFileInDrawer: (relPath: string, opts?: OpenFileOptions) => void;
  onDraftChange: (val: string) => void;
  onRemoveContext: (idx: number) => void;
  onAddFiles: (files: File[]) => void;
  onRemovePendingFile: (fileId: string) => void;
  onRenameSession: (title: string) => Promise<void>;
  onUpdateSessionPrefs: (patch: {
    adapterId?: AdapterId;
    accountId?: string | null;
    model?: string;
    thinkingLevel?: string | null;
    permissionMode?: PermissionMode;
    projectId?: string | null;
  }) => Promise<boolean | void>;
  onSendPrompt: (
    prompt: string,
    opts: {
      adapterId: AdapterId;
      accountId?: string | null;
      model: string;
      thinkingLevel?: string | null;
      permissionMode: PermissionMode;
      detached?: boolean;
    },
  ) => void;
  onAbort: () => void;
  onRespondPermission?: (requestId: string, optionId: string, allow: boolean) => void;
  onRespondElicitation?: (
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) => void;
  onCreateConversation: () => Promise<void>;
  onOpenAddProject: () => void;
  onOpenSettings: (
    tab?: SettingsTab,
    subTab?: SettingsDomainSubTab,
    provider?: RuntimeProviderTab,
  ) => void;
  onOpenExtensionsSettings?: () => void;
  slashCommands?: SlashCommandItem[];
  slashCommandsLoading?: boolean;
  slashCommandsError?: string;
  onSlashPaletteOpen?: () => void;
  turnLlmCounts: Record<string, number>;
  contextStats?: SessionContextStats | null;
  isCompacting?: boolean;
  onCompactSession?: () => Promise<boolean>;
  queue?: QueuedMessage[];
  pendingSendNow?: SendNowPendingState | null;
  todos?: SessionTodoItem[];
  onUpdateTodo?: (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; note?: string | null },
  ) => Promise<void>;
  onDeleteTodo?: (todoId: string) => Promise<void>;
  onClearTodos?: (scope: "completed" | "all") => Promise<void>;
  onSendQueuedNow?: (messageId: string, opts?: { force?: boolean }) => void;
  onRemoveQueued?: (messageId: string) => void;
  onEditQueued?: (msg: QueuedMessage) => void;
  onRevertTurn?: (sessionId: string, turnId: string) => Promise<boolean>;
  onOpenSessionLogs?: () => void;
  onInspectTurn: (turnId: string) => void;
  focusTurnId?: string | null;
  onFocusTurnHandled?: () => void;
  runningTaskCount?: number;
  activeScheduleCount?: number;
  wakeupPaused?: boolean;
  tasks?: BackgroundTaskSummary[];
  schedules?: ScheduledJobSummary[];
  onRefreshTasks?: () => void;
  onCancelSchedule?: (jobId: string) => Promise<void>;
  onOpenTasks?: (taskId?: string) => void;
  subagents?: SubagentSummary[];
  runningSubagentCount?: number;
  onRefreshSubagents?: () => void;
  onStopSubagent?: (subagentId: string) => Promise<void>;
  onCloseSubagent?: (subagentId: string) => Promise<void>;
  onOpenSubagents?: (subagentId?: string) => void;
  /** Open the workspace drawer on the Terminal tab. */
  onOpenTerminal?: () => void;
  onOpenMobileSidebar?: () => void;
  onNotify: NotifyFn;
}

interface SessionAttachmentItem {
  name: string;
  storedName: string;
  size?: number;
  mtimeMs?: number;
  mimeType?: string;
  previewUrl: string;
}

/** Match `s9006.png` against attachment names (`s9006.png` or `hhh-s9006.png`). */
function matchSessionMedia(items: PreviewImageItem[], ref: string): PreviewImageItem | null {
  const base = mediaBaseName(ref).toLowerCase();
  if (!base) return null;
  return (
    items.find((item) => {
      const n = item.name.toLowerCase();
      return n === base || n.endsWith(`-${base}`);
    }) ?? null
  );
}

function measureTurnRelTop(scroller: HTMLElement, turnId: string): number | null {
  const escaped = CSS.escape(turnId);
  const turnEl =
    scroller.querySelector<HTMLElement>(`[data-turn-anchor="${escaped}"]`) ??
    scroller.querySelector<HTMLElement>(`[data-turn-id="${escaped}"]`);
  if (!turnEl) return null;
  return turnEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function ChatTurnsSkeleton() {
  return (
    <div className="space-y-6 animate-pulse" role="status" aria-busy="true" aria-label="Loading conversation">
      {/* Turn 1 */}
      <div aria-hidden="true" className="space-y-3">
        <div className="flex justify-end">
          <div className="h-10 w-44 sm:w-64 rounded-[18px] rounded-br-md bg-white/[0.06] border border-white/[0.05]" />
        </div>
        <div className="space-y-2.5 max-w-xl">
          <div className="h-3.5 w-24 rounded bg-white/[0.05]" />
          <div className="h-3.5 w-full rounded bg-white/[0.06]" />
          <div className="h-3.5 w-5/6 rounded bg-white/[0.055]" />
          <div className="h-3.5 w-2/3 rounded bg-white/[0.045]" />
        </div>
      </div>

      {/* Turn 2 */}
      <div aria-hidden="true" className="space-y-3">
        <div className="flex justify-end">
          <div className="h-12 w-56 sm:w-80 rounded-[18px] rounded-br-md bg-white/[0.06] border border-white/[0.05]" />
        </div>
        <div className="space-y-2.5 max-w-2xl">
          <div className="h-3.5 w-28 rounded bg-white/[0.05]" />
          <div className="h-20 w-full rounded-xl bg-white/[0.04] border border-white/[0.05]" />
          <div className="h-3.5 w-4/5 rounded bg-white/[0.055]" />
          <div className="h-3.5 w-3/5 rounded bg-white/[0.045]" />
        </div>
      </div>
    </div>
  );
}

function TurnEnterRow({
  turnId,
  animate,
  className,
  children,
}: {
  turnId: string;
  animate: boolean;
  className?: string;
  children: ReactNode;
}) {
  // `animate` is only true on the render where the turn is first appended live.
  const [entering, setEntering] = useState(animate);

  useEffect(() => {
    if (!entering) return;
    // Fallback when animationend never fires (reduced motion, hidden tab).
    const timer = window.setTimeout(() => setEntering(false), 420);
    return () => window.clearTimeout(timer);
  }, [entering]);

  return (
    <div
      data-turn-id={turnId}
      className={cn(className, entering && "turn-enter")}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) setEntering(false);
      }}
    >
      <div className={cn("space-y-3", entering && "turn-enter-clip")}>{children}</div>
    </div>
  );
}

export function ChatCanvas({
  session,
  activeSessionSummary = null,
  isMobile = false,
  initialLoading = false,
  loading,
  loadingOlderTurns = false,
  onLoadOlderTurns,
  projects,
  adapters,
  models,
  enabledModelsByProvider = null,
  modelOrderByProvider,
  defaultThinkingByProvider = null,
  agyNodeStatus,
  agyNodeStatusLoading = false,
  onRefreshAgyStatus,
  onUpdateAgyOrchestrator,
  agyQuota,
  agyQuotaLoading = false,
  onRefreshAgyQuota,
  onSyncCachedAgyQuotas,
  agyRuntime,
  codexOpenAiStatus,
  codexOpenAiStatusLoading = false,
  onRefreshCodexOpenAiStatus,
  codexOpenAiQuotaLoading = false,
  onRefreshCodexOpenAiQuota,
  claudeCodeStatus = null,
  claudeCodeStatusLoading = false,
  onRefreshClaudeCodeStatus,
  claudeCodeQuotaLoading = false,
  onRefreshClaudeCodeQuota,
  openAiCompatStatus = null,
  openAiCompatStatusLoading = false,
  onRefreshOpenAiCompatStatus,
  openAiCompatQuotaLoading = false,
  onRefreshOpenAiCompatQuota,
  museStatus = null,
  onRefreshMuseStatus,
  nightDiscountActive,
  runningMap,
  draft,
  attachedContext = [],
  pendingFiles = [],
  isSubmitting,
  showDrawer,
  onToggleDrawer,
  onOpenFileInDrawer,
  onDraftChange,
  onRemoveContext,
  onAddFiles,
  onRemovePendingFile,
  onRenameSession,
  onUpdateSessionPrefs,
  onSendPrompt,
  onAbort,
  onRespondPermission,
  onRespondElicitation,
  onCreateConversation,
  onOpenAddProject,
  onOpenSettings,
  onOpenExtensionsSettings,
  slashCommands = [],
  slashCommandsLoading = false,
  slashCommandsError,
  onSlashPaletteOpen,
  turnLlmCounts = {},
  contextStats,
  isCompacting = false,
  onCompactSession,
  queue = [],
  pendingSendNow = null,
  onSendQueuedNow,
  onRemoveQueued,
  onEditQueued,
  onRevertTurn,
  onOpenSessionLogs,
  onInspectTurn,
  focusTurnId = null,
  onFocusTurnHandled,
  runningTaskCount = 0,
  activeScheduleCount = 0,
  wakeupPaused = false,
  tasks = [],
  schedules = [],
  onRefreshTasks,
  onCancelSchedule,
  onOpenTasks,
  subagents = [],
  runningSubagentCount = 0,
  onRefreshSubagents,
  onStopSubagent,
  onCloseSubagent,
  onOpenSubagents,
  todos = [],
  onUpdateTodo,
  onDeleteTodo,
  onClearTodos,
  onOpenTerminal,
  onOpenMobileSidebar,
  onNotify,
}: ChatCanvasProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [showSummaryPreview, setShowSummaryPreview] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null);
  const [previewAgyArtifact, setPreviewAgyArtifact] = useState<AgyNativeArtifact | null>(null);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [sessionAttachments, setSessionAttachments] = useState<SessionAttachmentItem[]>([]);
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  const [attachmentsError, setAttachmentsError] = useState<string | null>(null);
  const [menuSections, setMenuSections] = useState<{
    agyNative: boolean;
    subagents: boolean;
    tasks: boolean;
    schedules: boolean;
    attachments: boolean;
  }>({ agyNative: false, subagents: false, tasks: false, schedules: false, attachments: false });
  const [cancellingScheduleId, setCancellingScheduleId] = useState<string | null>(null);
  const [stoppingSubagentId, setStoppingSubagentId] = useState<string | null>(null);
  const [closingSubagentId, setClosingSubagentId] = useState<string | null>(null);
  const [showArchivedSubagents, setShowArchivedSubagents] = useState(false);
  const onRefreshTasksRef = useRef(onRefreshTasks);
  useEffect(() => {
    onRefreshTasksRef.current = onRefreshTasks;
  }, [onRefreshTasks]);
  const onRefreshSubagentsRef = useRef(onRefreshSubagents);
  useEffect(() => {
    onRefreshSubagentsRef.current = onRefreshSubagents;
  }, [onRefreshSubagents]);
  const toggleMenuSection = useCallback(
    (key: "agyNative" | "subagents" | "tasks" | "schedules" | "attachments") => {
      setMenuSections((prev) => ({ ...prev, [key]: !prev[key] }));
    },
    [],
  );
  const sessionMediaCacheRef = useRef<Map<string, PreviewImageItem[]>>(new Map());
  const resolvingFileRefsRef = useRef<Set<string>>(new Set());

  const openImagePreview = useCallback((images: PreviewImageItem[], index: number) => {
    if (images.length === 0) return;
    setImagePreview({ images, index });
  }, []);

  /** Resolve media refs against cached session attachments, fetching once on miss. */
  const resolveSessionMedia = useCallback(
    async (sessionId: string, ref: string): Promise<PreviewImageItem | null> => {
      const cached = sessionMediaCacheRef.current.get(sessionId);
      if (cached) {
        const hit = matchSessionMedia(cached, ref);
        if (hit) return hit;
      }
      try {
        const res = await api.listAttachments(sessionId);
        const items: PreviewImageItem[] = res.attachments.map((a) => ({
          src: buildApiAssetUrl(a.previewUrl),
          downloadSrc: buildApiAssetUrl(appendDownloadParam(a.previewUrl)),
          name: a.name,
          size: a.size,
          mimeType: a.mimeType,
          kind: previewKindFromMime(a.mimeType) ?? previewKindFromName(a.name) ?? "binary",
        }));
        sessionMediaCacheRef.current.set(sessionId, items);
        return matchSessionMedia(items, ref);
      } catch {
        return null;
      }
    },
    [],
  );

  const [prevSessionId, setPrevSessionId] = useState(session?.id);
  const [prevCompactedAt, setPrevCompactedAt] = useState(session?.compactedAt);
  if (prevSessionId !== session?.id) {
    setPrevSessionId(session?.id);
    setPrevCompactedAt(session?.compactedAt);
    setImagePreview(null);
    setPreviewAgyArtifact(null);
    setShowSummaryPreview(false);
    setHeaderMenuOpen(false);
    setEditingTitle(false);
    setSessionAttachments([]);
    setAttachmentsLoading(false);
    setAttachmentsError(null);
    setMenuSections({
      agyNative: false,
      subagents: false,
      tasks: false,
      schedules: false,
      attachments: false,
    });
    setCancellingScheduleId(null);
    setStoppingSubagentId(null);
    setClosingSubagentId(null);
    setShowArchivedSubagents(false);
  } else if (prevCompactedAt !== session?.compactedAt) {
    setPrevCompactedAt(session?.compactedAt);
    setShowSummaryPreview(false);
  }

  useEffect(() => {
    const id = session?.id;
    if (!headerMenuOpen || !id || id === DRAFT_SESSION_ID) {
      return;
    }
    let cancelled = false;
    onRefreshTasksRef.current?.();
    onRefreshSubagentsRef.current?.();
    setAttachmentsLoading(true);
    setAttachmentsError(null);
    void api
      .listAttachments(id)
      .then((res) => {
        if (cancelled) return;
        const list = res.attachments ?? [];
        setSessionAttachments(list);
        const mediaItems: PreviewImageItem[] = list.map((a) => ({
          src: buildApiAssetUrl(a.previewUrl),
          downloadSrc: buildApiAssetUrl(appendDownloadParam(a.previewUrl)),
          name: a.name,
          size: a.size,
          mimeType: a.mimeType,
          kind: previewKindFromMime(a.mimeType) ?? previewKindFromName(a.name) ?? "binary",
        }));
        sessionMediaCacheRef.current.set(id, mediaItems);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setAttachmentsError(
          err instanceof Error ? err.message : "Không tải được danh sách tệp.",
        );
      })
      .finally(() => {
        if (!cancelled) setAttachmentsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [headerMenuOpen, session?.id]);

  // Branch hiện tại của workspace để hiển thị cạnh tên project ở header.
  useEffect(() => {
    const id = session?.id;
    if (!id || id === DRAFT_SESSION_ID || session?.kind !== "project" || !session.workDirExists) {
      setGitBranch(null);
      return;
    }
    let cancelled = false;
    void api
      .gitStatus(id)
      .then((res) => {
        if (!cancelled) setGitBranch(res.isGitRepo ? (res.branch ?? null) : null);
      })
      .catch(() => {
        if (!cancelled) setGitBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [session?.id, session?.kind, session?.workDirExists]);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const [revertTarget, setRevertTarget] = useState<StoredTurn | null>(null);
  const [reverting, setReverting] = useState(false);

  const handleRevertTurn = useCallback((turn: StoredTurn) => {
    setRevertTarget(turn);
  }, []);

  // Clickable file badges in markdown: paths open directly, bare names resolve via workspace tree.
  // Media refs (image/video/audio) must never go to Monaco (binary read fails): resolve to a
  // session attachment first, then to a workspace file streamed via /api/workspace/raw.
  const findUploadedMedia = useCallback(
    (ref: string): PreviewImageItem[] => {
      const base = mediaBaseName(ref).toLowerCase();
      if (!base) return [];
      const hits: PreviewImageItem[] = [];
      const seen = new Set<string>();
      for (const turn of session?.turns ?? []) {
        for (const ctx of turn.attachedContext ?? []) {
          if (ctx.kind !== "upload" || !ctx.previewUrl || seen.has(ctx.previewUrl)) continue;
          const name = (ctx.name ?? ctx.path.split(/[\\/]/).pop() ?? "").toLowerCase();
          if (name !== base) continue;
          const kind =
            previewKindFromMime(ctx.mimeType) ?? previewKindFromName(ctx.name ?? base) ?? "binary";
          seen.add(ctx.previewUrl);
          hits.push({
            src: buildApiAssetUrl(ctx.previewUrl),
            downloadSrc: buildApiAssetUrl(appendDownloadParam(ctx.previewUrl)),
            name: ctx.name ?? base,
            size: ctx.size,
            mimeType: ctx.mimeType,
            kind,
          });
        }
      }
      return hits;
    },
    [session?.turns],
  );

  const openWorkspaceMedia = useCallback(
    (relPath: string, kindOverride?: PreviewFileKind) => {
      const id = session?.id;
      if (!id) return;
      const name = relPath.split("/").pop() || relPath;
      setImagePreview({
        images: [
          {
            src: api.workspaceRawUrl(id, relPath),
            downloadSrc: api.workspaceRawUrl(id, relPath, { download: true }),
            name,
            kind: kindOverride ?? workspacePreviewKindFromName(relPath) ?? "binary",
          },
        ],
        index: 0,
      });
    },
    [session?.id],
  );

  /** Markdown `![](local-path)` → preview attachment/workspace media instead of a dead link. */
  const handleOpenMediaRef = useCallback(
    (ref: string, alt?: string) => {
      const id = session?.id;
      const workDir = session?.workDir ?? "";
      const kind = mediaKindFromName(ref);
      if (!id || !kind) return;
      let rel = ref.trim().replace(/^\.\//, "");
      const root = workDir.endsWith("/") ? workDir : `${workDir}/`;
      if (workDir && rel.startsWith(root)) rel = rel.slice(root.length);
      const isExplicitWorkspacePath = rel.includes("/") && !rel.startsWith("/");
      void (async () => {
        if (!isExplicitWorkspacePath) {
          const uploaded = findUploadedMedia(ref);
          if (uploaded.length > 0) {
            openImagePreview(uploaded, 0);
            return;
          }
          const hit = await resolveSessionMedia(id, ref);
          if (hit) {
            openImagePreview([hit], 0);
            return;
          }
        }
        const cleaned = rel.replace(/^\/+/, "");
        if (!cleaned) return;
        openImagePreview(
          [
            {
              src: api.workspaceRawUrl(id, cleaned),
              name: alt?.trim() || cleaned.split("/").pop() || cleaned,
              kind,
            },
          ],
          0,
        );
      })();
    },
    [findUploadedMedia, resolveSessionMedia, openImagePreview, session?.id, session?.workDir],
  );

  const handleOpenFileRef = useCallback(
    async (ref: string) => {
      const sessionId = session?.id;
      const workDir = session?.workDir;
      if (!sessionId || !workDir) return;
      const lineMatch = /^(.*?):(\d+)(?:-(\d+))?$/.exec(ref.trim());
      const rawPath = lineMatch ? lineMatch[1]! : ref.trim();
      const startLine = lineMatch ? Number(lineMatch[2]) : undefined;
      const endLine = lineMatch?.[3] ? Number(lineMatch[3]) : startLine;
      const lineOpts: OpenFileOptions | undefined =
        startLine && Number.isFinite(startLine) ? { startLine, endLine } : undefined;

      if (/[<>|"*?{}]/.test(rawPath)) {
        onNotify(`Tên file không hợp lệ: ${ref}`, "info");
        return;
      }

      let rel = rawPath.replace(/^\.\//, "");
      const root = workDir.endsWith("/") ? workDir : `${workDir}/`;
      if (rel.startsWith(root)) rel = rel.slice(root.length);
      const isAbsoluteNodePath = rel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rel);
      const isExplicitWorkspacePath = rel.includes("/") && !isAbsoluteNodePath;
      const wsPreviewKind = workspacePreviewKindFromName(rawPath);
      const openResolved = (target: string) => {
        if (wsPreviewKind) openWorkspaceMedia(target, wsPreviewKind);
        else onOpenFileInDrawer(target, lineOpts);
      };

      if (wsPreviewKind && !isExplicitWorkspacePath) {
        const uploaded = findUploadedMedia(rawPath);
        if (uploaded.length > 0) {
          openImagePreview(uploaded, 0);
          return;
        }
        const hit = await resolveSessionMedia(sessionId, rawPath);
        if (hit) {
          openImagePreview([hit], 0);
          return;
        }
      }

      if (isAbsoluteNodePath) {
        const normAbs = rel.replace(/\\/g, "/");
        const projPath =
          session?.kind === "project" && session.projectId
            ? projects.find((p) => p.id === session.projectId)?.path
            : undefined;
        const relInProject = resolveProjectRelFromAbsPath(normAbs, projPath);
        if (relInProject) {
          openResolved(relInProject);
          return;
        }
        const artifactNodeId = agyRuntime?.nodeId ?? session?.nodeId;
        if (artifactNodeId) {
          const baseName = normAbs.split("/").pop() || normAbs;
          const absPreviewKind = previewKindFromName(normAbs);
          if (
            absPreviewKind === "image" ||
            absPreviewKind === "video" ||
            absPreviewKind === "audio" ||
            absPreviewKind === "pdf" ||
            absPreviewKind === "spreadsheet" ||
            absPreviewKind === "docx" ||
            absPreviewKind === "binary"
          ) {
            openImagePreview(
              [
                {
                  src: api.nodeAgyArtifactRawUrl(artifactNodeId, normAbs),
                  downloadSrc: api.nodeAgyArtifactRawUrl(artifactNodeId, normAbs, {
                    download: true,
                  }),
                  name: baseName,
                  kind: absPreviewKind,
                },
              ],
              0,
            );
            return;
          }
          setPreviewAgyArtifact({
            id: normAbs,
            path: normAbs,
            name: baseName,
            kind: classifyArtifactKindFromPath(normAbs),
            updatedAt: Date.now(),
          });
          return;
        }
        onNotify(`File nằm ngoài workspace: ${ref}`, "info");
        return;
      }

      if (rel.includes("/")) {
        openResolved(rel);
        return;
      }

      const resolveKey = `${sessionId}:${rawPath}`;
      if (resolvingFileRefsRef.current.has(resolveKey)) return;
      resolvingFileRefsRef.current.add(resolveKey);
      try {
        const res = await api.tree(sessionId, 8);
        const files: string[] = [];
        const walk = (nodes: FileNode[]) => {
          for (const n of nodes) {
            if (n.type === "file") files.push(n.path);
            if (n.children) walk(n.children);
          }
        };
        walk(res.tree);
        const lower = rel.toLowerCase();
        const stem = lower.replace(/\.[^.]+$/, "");
        const baseOf = (p: string) => (p.split("/").pop() ?? "").toLowerCase();
        const exact = files.filter((p) => baseOf(p) === lower);
        const byStem = files.filter((p) => baseOf(p).replace(/\.[^.]+$/, "") === stem);
        const candidates = (exact.length > 0 ? exact : byStem).sort(
          (a, b) => a.length - b.length || a.localeCompare(b),
        );
        const pick = candidates[0];
        if (pick) {
          openResolved(pick);
        } else if (wsPreviewKind) {
          onNotify(
            `Không tìm thấy tệp "${ref}" trong tệp đính kèm hoặc workspace`,
            "info",
          );
        } else {
          onNotify(`Không tìm thấy file khớp "${ref}" trong workspace`, "info");
        }
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Failed to resolve file", "error");
      } finally {
        resolvingFileRefsRef.current.delete(resolveKey);
      }
    },
    [
      session?.id,
      session?.workDir,
      session?.kind,
      session?.projectId,
      session?.nodeId,
      agyRuntime?.nodeId,
      projects,
      onOpenFileInDrawer,
      onNotify,
      findUploadedMedia,
      openImagePreview,
      openWorkspaceMedia,
      resolveSessionMedia,
    ],
  );

  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // Close header kebab on outside click / Escape / session switch
  useEffect(() => {
    if (!headerMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (headerMenuRef.current && !headerMenuRef.current.contains(e.target as Node)) {
        guardClickAfterDismiss();
        setHeaderMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setHeaderMenuOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [headerMenuOpen]);

  const headerRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  useEffect(() => {
    if (!focusTurnId || !session) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const escaped = CSS.escape(focusTurnId);
    const el = scroller.querySelector<HTMLElement>(`[data-turn-id="${escaped}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedTurnId(focusTurnId);
    onFocusTurnHandled?.();
    const timer = window.setTimeout(() => {
      setHighlightedTurnId((curr) => (curr === focusTurnId ? null : curr));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [focusTurnId, session?.id, session?.turns.length, onFocusTurnHandled]);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prevScrollTopRef = useRef(0);
  const prevDistanceFromBottomRef = useRef(0);
  const turnEnterTrackerRef = useRef<TurnEnterTrackerState>({ sessionId: null, turnIds: [] });
  const touchStartYRef = useRef<number | null>(null);
  const scrollCaretTimerRef = useRef<number | null>(null);
  const prependAnchorRef = useRef<{
    sessionId: string;
    anchorTurnId: string;
    anchorRelTop: number;
    seenLoading: boolean;
    wasNearBottomBeforeLoad: boolean;
    userScrolledDuringLoad: boolean;
  } | null>(null);

  useEffect(() => {
    return () => {
      if (scrollCaretTimerRef.current !== null) {
        window.clearTimeout(scrollCaretTimerRef.current);
      }
    };
  }, []);

  const triggerLoadOlderTurns = useCallback(() => {
    if (!session?.hasMoreTurns || loadingOlderTurns || !onLoadOlderTurns) return;
    const firstTurn = session.turns[0];
    if (!firstTurn || firstTurn.seq <= 1) return;
    const wasNearBottomBeforeLoad = isNearBottomRef.current;
    isNearBottomRef.current = false;
    const el = scrollRef.current;
    if (el) {
      const relTop = measureTurnRelTop(el, firstTurn.id);
      prependAnchorRef.current =
        relTop !== null
          ? {
              sessionId: session.id,
              anchorTurnId: firstTurn.id,
              anchorRelTop: relTop,
              seenLoading: false,
              wasNearBottomBeforeLoad,
              userScrolledDuringLoad: false,
            }
          : null;
    } else {
      prependAnchorRef.current = null;
    }
    onLoadOlderTurns();
  }, [session?.id, session?.hasMoreTurns, session?.turns, loadingOlderTurns, onLoadOlderTurns]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const currScrollTop = el.scrollTop;
    const prevTop = prevScrollTopRef.current;
    const nextSticky = resolveNearBottomAfterScroll({
      wasNearBottom: isNearBottomRef.current,
      prevScrollTop: prevTop,
      prevDistanceFromBottom: prevDistanceFromBottomRef.current,
      currScrollTop,
      currScrollHeight: el.scrollHeight,
      currClientHeight: el.clientHeight,
    });
    isNearBottomRef.current = nextSticky.isNearBottom;
    prevScrollTopRef.current = currScrollTop;
    prevDistanceFromBottomRef.current = nextSticky.distanceFromBottom;

    const pendingAnchor = prependAnchorRef.current;
    if (pendingAnchor && pendingAnchor.sessionId === session?.id) {
      if (Math.abs(currScrollTop - prevTop) > 0.5) {
        pendingAnchor.userScrolledDuringLoad = true;
      }
      const liveRelTop = measureTurnRelTop(el, pendingAnchor.anchorTurnId);
      if (liveRelTop !== null) {
        pendingAnchor.anchorRelTop = liveRelTop;
      }
    }

    // Auto-load older turns when scrolling near top
    if (
      !isNearBottomRef.current &&
      currScrollTop < 120 &&
      session?.hasMoreTurns &&
      !loadingOlderTurns &&
      !loading
    ) {
      triggerLoadOlderTurns();
    }

    // Wake suspended contentEditable caret blink timers after scroll settles
    if (scrollCaretTimerRef.current !== null) {
      window.clearTimeout(scrollCaretTimerRef.current);
    }
    scrollCaretTimerRef.current = window.setTimeout(() => {
      scrollCaretTimerRef.current = null;
      const active = document.activeElement;
      if (!(active instanceof HTMLElement) || !active.isContentEditable) return;
      if (active.dataset.composing === "true") return;
      const sel = window.getSelection();
      if (!sel) return;
      if (sel.rangeCount > 0 && sel.isCollapsed && active.contains(sel.anchorNode)) {
        const range = sel.getRangeAt(0).cloneRange();
        sel.removeAllRanges();
        sel.addRange(range);
      } else if (sel.rangeCount === 0) {
        const sentinel = active.querySelector('br[data-sentinel="true"]');
        const range = document.createRange();
        if (sentinel && sentinel.parentNode === active) {
          const idx = Array.prototype.indexOf.call(active.childNodes, sentinel);
          range.setStart(active, Math.max(0, idx));
        } else {
          range.selectNodeContents(active);
          range.collapse(false);
        }
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }, 120);
  };

  // Preserve exact visual scroll position after older turns are prepended at top
  const firstTurnId = session?.turns[0]?.id;
  useLayoutEffect(() => {
    const anchor = prependAnchorRef.current;
    const el = scrollRef.current;
    if (!anchor || !el || !session) return;
    if (anchor.sessionId !== session.id) {
      prependAnchorRef.current = null;
      return;
    }
    if (loadingOlderTurns) {
      anchor.seenLoading = true;
    }
    if (firstTurnId && firstTurnId !== anchor.anchorTurnId) {
      const currRelTop = measureTurnRelTop(el, anchor.anchorTurnId);
      if (currRelTop !== null) {
        const nextScrollTop = computeAnchoredPrependScrollTop({
          currentScrollTop: el.scrollTop,
          prevAnchorRelTop: anchor.anchorRelTop,
          currAnchorRelTop: currRelTop,
        });
        if (nextScrollTop !== null) {
          el.scrollTop = nextScrollTop;
        }
      }
      prevScrollTopRef.current = el.scrollTop;
      prevDistanceFromBottomRef.current = Math.max(
        0,
        el.scrollHeight - el.scrollTop - el.clientHeight,
      );
      prependAnchorRef.current = null;
      return;
    }
    if (anchor.seenLoading && !loadingOlderTurns) {
      if (anchor.wasNearBottomBeforeLoad && !anchor.userScrolledDuringLoad) {
        isNearBottomRef.current = true;
      }
      prependAnchorRef.current = null;
    }
  }, [session?.id, firstTurnId, session?.turns.length, loadingOlderTurns]);

  const pinToBottom = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !isNearBottomRef.current) return;
    const target = Math.max(0, el.scrollHeight - el.clientHeight);
    if (Math.abs(el.scrollTop - target) > 1) {
      el.scrollTop = target;
    }
    prevScrollTopRef.current = el.scrollTop;
    prevDistanceFromBottomRef.current = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
  }, []);

  const handleBeforeTurnJump = useCallback(
    (_turn: StoredTurn, meta: { landsAtBottom: boolean }) => {
      isNearBottomRef.current = meta.landsAtBottom;
    },
    [],
  );

  const handleSendFromCanvas = useCallback(
    (prompt: string, opts: Parameters<ChatCanvasProps["onSendPrompt"]>[1]) => {
      isNearBottomRef.current = true;
      onSendPrompt(prompt, opts);
    },
    [onSendPrompt],
  );

  const lastTurn = session?.turns[session.turns.length - 1];
  const hasLiveTurn = Boolean(
    lastTurn && (lastTurn.status === "running" || lastTurn.status === "queued"),
  );
  const isSwitching = Boolean(
    loading && activeSessionSummary && session && session.id !== activeSessionSummary.id,
  );
  const showChatSkeleton = Boolean(
    isSwitching || (loading && session && session.turns.length === 0),
  );

  const scrollSignal = `${session?.id ?? ""}:${session?.turns.length ?? 0}:${lastTurn?.id ?? ""}:${lastTurn?.blocks?.length ?? 0}:${lastTurn?.thinking.length ?? 0}:${lastTurn?.text.length ?? 0}:${lastTurn?.tools.length ?? 0}`;

  useLayoutEffect(() => {
    isNearBottomRef.current = true;
    prevScrollTopRef.current = 0;
    prevDistanceFromBottomRef.current = 0;
    prependAnchorRef.current = null;
  }, [session?.id]);

  useLayoutEffect(() => {
    pinToBottom();
  }, [scrollSignal, pinToBottom]);

  // Snapshot the turn ids that were rendered last commit. `resolveLiveEnterTurnIds`
  // reads this during render (before the effect updates it) so only newly appended
  // live turns receive the expand animation on their very first render.
  const currentTurnIds = session ? session.turns.map((turn) => turn.id) : [];
  const liveEnterTurnIdList = session
    ? resolveLiveEnterTurnIds(
        turnEnterTrackerRef.current,
        { sessionId: session.id, turnIds: currentTurnIds },
        DRAFT_SESSION_ID,
      )
    : [];
  const liveEnterTurnIds =
    liveEnterTurnIdList.length > 0 ? new Set(liveEnterTurnIdList) : null;

  useLayoutEffect(() => {
    turnEnterTrackerRef.current = {
      sessionId: session?.id ?? null,
      turnIds: session ? session.turns.map((turn) => turn.id) : [],
    };
  }, [session?.id, session?.turns]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0 && !hasScrollableUpAncestor(e.target, el)) {
        if (prependAnchorRef.current) {
          prependAnchorRef.current.userScrolledDuringLoad = true;
        }
        if (el.scrollTop > 0) {
          isNearBottomRef.current = false;
        }
      } else if (e.deltaY > 0 && !hasScrollableDownAncestor(e.target, el)) {
        if (prependAnchorRef.current) {
          prependAnchorRef.current.userScrolledDuringLoad = true;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= 2) {
          isNearBottomRef.current = true;
        }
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
      if (deltaY > 8 && !hasScrollableUpAncestor(e.target, el)) {
        if (prependAnchorRef.current) {
          prependAnchorRef.current.userScrolledDuringLoad = true;
        }
        if (el.scrollTop > 0) {
          isNearBottomRef.current = false;
        }
      } else if (deltaY < -8 && !hasScrollableDownAncestor(e.target, el)) {
        if (prependAnchorRef.current) {
          prependAnchorRef.current.userScrolledDuringLoad = true;
        }
        if (el.scrollHeight - el.scrollTop - el.clientHeight <= 2) {
          isNearBottomRef.current = true;
        }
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
  }, [session?.id]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;

    const ro = new ResizeObserver(() => {
      if (isNearBottomRef.current) {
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
  }, [session?.id, showChatSkeleton, pinToBottom]);

  useEffect(() => {
    if (session && !session.workDirExists) {
      onNotify(`Thư mục làm việc không còn tồn tại trên đĩa: ${session.workDir}`, "error");
    }
  }, [session?.id, session?.workDirExists, session?.workDir, onNotify]);

  if (!session) {
    if (initialLoading || loading) {
      return (
        <main className="flex-1 min-w-0 h-full flex flex-col bg-agy-canvas">
          <header className="relative z-30 shrink-0 border-b border-white/[0.06] bg-agy-canvas/90 backdrop-blur-md pt-[env(safe-area-inset-top,0px)]">
            <div role="status" aria-busy="true" aria-label="Loading title" className="h-11 px-2.5 sm:px-4 flex items-center justify-between gap-2 sm:gap-3 animate-pulse">
              <div className="flex items-center gap-2 min-w-0">
                {onOpenMobileSidebar && (
                  <Button
                    size="icon-md"
                    onClick={onOpenMobileSidebar}
                    title="Open sidebar"
                    aria-label="Open sidebar"
                    className="-ml-1 shrink-0 text-zinc-300 hover:text-zinc-100 md:hidden"
                  >
                    <PanelLeft aria-hidden="true" className="w-4.5 h-4.5" />
                  </Button>
                )}
                <div aria-hidden="true" className="h-4 flex-1 max-w-md rounded bg-white/[0.09]" />
              </div>
              <div aria-hidden="true" className="h-8 w-20 sm:w-28 rounded-lg bg-white/[0.06]" />
            </div>
            <div role="status" aria-busy="true" aria-label="Loading details" className="h-7 px-2.5 sm:px-4 pb-1 flex items-center justify-between gap-2 animate-pulse">
              <div aria-hidden="true" className="h-3 w-28 rounded bg-white/[0.06]" />
              <div aria-hidden="true" className="h-3 w-24 rounded bg-white/[0.05]" />
            </div>
          </header>

          <div className="flex-1 min-h-0 overflow-hidden px-2.5 sm:px-4 py-3 sm:py-4">
            <div className="max-w-3xl mx-auto">
              <ChatTurnsSkeleton />
            </div>
          </div>

          <div className="px-2 sm:px-4 pb-[max(0.375rem,env(safe-area-inset-bottom,0px))] sm:pb-4 pt-1 shrink-0">
            <div role="status" aria-busy="true" aria-label="Loading composer" className="max-w-3xl mx-auto rounded-[20px] border border-white/[0.08] bg-agy-surface/70 p-3 space-y-2.5 animate-pulse">
              <div aria-hidden="true" className="h-5 w-44 rounded bg-white/[0.06]" />
              <div aria-hidden="true" className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="h-8 w-8 rounded-lg bg-white/[0.06]" />
                  <div className="h-8 w-28 rounded-lg bg-white/[0.06]" />
                </div>
                <div className="h-8 w-8 rounded-full bg-white/[0.08]" />
              </div>
            </div>
          </div>
        </main>
      );
    }

    return (
      <main className="flex-1 min-w-0 h-full flex flex-col items-center justify-center bg-agy-canvas p-6 text-center relative overflow-hidden">
        {onOpenMobileSidebar && (
          <div className="absolute top-[calc(0.75rem+env(safe-area-inset-top,0px))] left-3 md:hidden z-20">
            <Button
              variant="secondary"
              size="md"
              onClick={onOpenMobileSidebar}
              className="gap-1.5 text-zinc-300 hover:text-white"
            >
              <PanelLeft aria-hidden="true" className="w-4.5 h-4.5" />
              <span>Menu</span>
            </Button>
          </div>
        )}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute w-[520px] h-[520px] rounded-full bg-white/[0.025] blur-3xl"
        />
        <div className="max-w-md space-y-5 relative z-10">
          <div className="w-12 h-12 rounded-2xl bg-agy-surface border border-white/[0.09] flex items-center justify-center mx-auto shadow-[0_8px_24px_rgba(0,0,0,0.35)] overflow-hidden">
            <img width={48} height={48} src="/icon-192.png?v=9020028" alt="" aria-hidden="true" className="w-12 h-12 object-cover" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-semibold tracking-tight text-zinc-100">K Studio</h1>
            <p className="text-[13px] text-zinc-400 leading-relaxed">
              Không gian làm việc đa phiên song song cho nhiều AI engine — lịch sử bền vững trong SQLite, tách biệt workspace theo từng project.
            </p>
          </div>
          <div className="flex items-center justify-center gap-2.5 pt-1">
            <Button
              variant="primary"
              size="lg"
              onClick={() => void onCreateConversation()}
              className="gap-2 font-semibold"
            >
              <SquarePen aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              <span>New conversation</span>
            </Button>
            <Button
              variant="secondary"
              size="lg"
              onClick={onOpenAddProject}
              className="gap-2"
            >
              <FolderGit2 aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-400" />
              <span>Add project</span>
            </Button>
          </div>
        </div>
      </main>
    );
  }

  const isDraftSession = session.id === DRAFT_SESSION_ID;
  const isRunning = Boolean(runningMap[session.id]);
  const projectRecord = session.projectId
    ? projects.find((p) => p.id === session.projectId)
    : undefined;

  const isAgySession = session.adapterId === "agy-acp";
  const sessionFamily = normalizeDefaultAdapter(session.adapterId);
  const externalOwnerAdapter = session.externalSessionAdapterId ?? lastTurn?.adapterId;
  const externalOwnerAccount = session.externalSessionAccountId ?? lastTurn?.accountId;
  const effectiveExternalOwnerAccount =
    externalOwnerAccount ??
    (session.adapterId === "claude-code" ||
    session.adapterId === "codex" ||
    session.adapterId === "muse"
      ? "default"
      : undefined);
  const effectiveSelectedAccount =
    session.adapterId === "claude-code"
      ? (session.accountId ?? claudeCodeStatus?.defaultProfileId ?? claudeCodeStatus?.profileId)
      : session.adapterId === "codex"
        ? (session.accountId ??
          openAiCompatStatus?.defaultProfileId ??
          openAiCompatStatus?.profileId)
        : session.adapterId === "muse"
          ? (session.accountId ?? museStatus?.defaultAccountId ?? museStatus?.accountId)
          : session.accountId;
  const isAccountScopedProvider =
    session.adapterId === "codex-openai" ||
    session.adapterId === "claude-code" ||
    session.adapterId === "codex" ||
    session.adapterId === "muse";
  const hasMatchingExternalSession = Boolean(
    session.externalSessionId &&
      (!externalOwnerAdapter || normalizeDefaultAdapter(externalOwnerAdapter) === sessionFamily) &&
      (!isAccountScopedProvider ||
        !effectiveExternalOwnerAccount ||
        !effectiveSelectedAccount ||
        effectiveExternalOwnerAccount === effectiveSelectedAccount),
  );

  const latestTurnContextWindow = (() => {
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const t = session.turns[i];
      if (!t) continue;
      if (normalizeDefaultAdapter(t.adapterId) !== sessionFamily) break;
      const cw = t.usage?.contextWindowTokens;
      if (cw && cw > 0) return cw;
    }
    return undefined;
  })();

  const modelContextWindow =
    latestTurnContextWindow ??
    (hasMatchingExternalSession &&
    contextStats?.contextWindowTokens &&
    contextStats.contextWindowTokens > 0
      ? contextStats.contextWindowTokens
      : undefined) ??
    (session.adapterId === "claude-code"
      ? (resolveClaudeProfileModels(claudeCodeStatus, session.accountId).find(
          (m) => m.id === session.model,
        )?.contextWindow ??
        collectClaudeCodeModels(claudeCodeStatus).find((m) => m.id === session.model)
          ?.contextWindow)
      : session.adapterId === "codex"
        ? (resolveOpenAiCompatProfileModels(openAiCompatStatus, session.accountId).find(
            (m) => m.id === session.model,
          )?.contextWindow ??
          collectOpenAiCompatModels(openAiCompatStatus).find((m) => m.id === session.model)
            ?.contextWindow)
        : undefined) ??
    models.find((m) => m.id === session.model)?.contextWindow ??
    getModelContextWindow(session.model);

  const latestTurnContextUsed = (() => {
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const t = session.turns[i];
      const used = t?.usage?.contextUsedTokens;
      if (!t || used === undefined) continue;
      const isTurnLive = t.status === "running" || t.status === "queued";
      if (isTurnLive && used === 0 && i > 0) continue;
      return used;
    }
    return undefined;
  })();

  const latestTurnInputTokens = (() => {
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const t = session.turns[i];
      const u = t?.usage;
      if (!u) continue;
      // Legacy agy-acp multi-step turns only stored cumulative prompt totals without `contextUsedTokens`.
      if ((isAgySession || t.adapterId === "agy-acp") && t.tools.length > 0) {
        return null;
      }
      const eff = resolveEffectiveInputTokens(u.inputTokens, u.cachedTokens, u.cacheWriteTokens);
      if (eff > 0) return eff;
    }
    return 0;
  })();

  const compactedIsLatest = Boolean(
    session.hasCompactedSummary &&
      session.compactedAt &&
      (!contextStats?.lastRequestAt || session.compactedAt >= contextStats.lastRequestAt),
  );
  const currentContextTokens: number | null = compactedIsLatest
    ? Math.ceil((session.compactedSummary?.length ?? 0) / 4)
    : latestTurnContextUsed !== undefined
      ? latestTurnContextUsed
      : contextStats && contextStats.lastContextUsedTokens !== undefined
        ? contextStats.lastContextUsedTokens
        : contextStats && contextStats.lastInputTokens > 0
          ? contextStats.lastInputTokens
          : latestTurnInputTokens;
  const lastActivityAt = contextStats?.lastRequestAt ?? session.lastMessageAt;
  const idleMinutes = Math.max(0, Math.floor((nowMs - lastActivityAt) / 60_000));
  const isColdResumeRisk =
    !isDraftSession &&
    session.adapterId === "codex" &&
    hasMatchingExternalSession &&
    !isRunning &&
    session.turns.length > 0 &&
    !session.hasCompactedSummary &&
    idleMinutes >= 55 &&
    (currentContextTokens ?? 0) >= 30_000;
  const contextUsageRatio =
    modelContextWindow > 0 && currentContextTokens !== null
      ? currentContextTokens / modelContextWindow
      : 0;
  const contextRingCircumference = 2 * Math.PI * 19;
  const hitRate = contextStats?.cacheHitRate ?? null;
  const hitToneCls =
    hitRate === null
      ? "text-zinc-500"
      : hitRate >= 70
        ? "text-emerald-400"
        : hitRate >= 30
          ? "text-amber-300"
          : "text-rose-400";

  const commitTitle = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed && trimmed !== session.title) {
      await onRenameSession(trimmed);
    }
  };

  const headerKind = isSwitching && activeSessionSummary ? activeSessionSummary.kind : session.kind;
  const headerProjectName =
    isSwitching && activeSessionSummary ? activeSessionSummary.projectName : session.projectName;
  const headerTitle =
    isSwitching && activeSessionSummary ? activeSessionSummary.title : session.title;
  const headerModelLabel =
    (session.adapterId === "muse"
      ? "Muse Web"
      : session.adapterId === "codex-openai"
      ? codexOpenAiStatus?.models.find((m) => m.id === session.model)?.label
      : session.adapterId === "agy-acp"
        ? agyNodeStatus?.models.find((m) => m.id === session.model)?.label
        : session.adapterId === "claude-code"
          ? (resolveClaudeProfileModels(claudeCodeStatus, session.accountId).find(
              (m) => m.id === session.model,
            )?.label ??
            collectClaudeCodeModels(claudeCodeStatus).find((m) => m.id === session.model)?.label)
          : (resolveOpenAiCompatProfileModels(openAiCompatStatus, session.accountId).find(
              (m) => m.id === session.model,
            )?.label ??
            collectOpenAiCompatModels(openAiCompatStatus).find((m) => m.id === session.model)
              ?.label ??
            models.find((m) => m.id === session.model)?.label)) ?? session.model;
  // Branch chỉ hiện khi đã load xong session đang xem (lúc chuyển session thì ẩn).
  const headerBranch = isSwitching ? null : (gitBranch ?? projectRecord?.gitBranch ?? null);
  const headerModeId = session.permissionMode === "dontAsk" ? "acceptEdits" : session.permissionMode;
  const headerModeMeta = SANDBOX_MODES.find((m) => m.id === headerModeId) ?? SANDBOX_MODES[1]!;
  const agyRunningTaskCount = agyRuntime?.tasks.filter((t) => t.status === "running").length ?? 0;
  const agyRunningSubagentCount =
    agyRuntime?.subagents.filter((s) => s.status === "running").length ?? 0;
  const agyWakeupActive = Boolean(agyRuntime?.autonomousWakeupActive);
  const agyActivityCount =
    (agyRuntime?.tasks.length ?? 0) +
    (agyRuntime?.subagents.length ?? 0) +
    (agyRuntime?.artifacts.length ?? 0);
  const hasAgyLiveActivity =
    isAgySession && (agyRunningTaskCount > 0 || agyRunningSubagentCount > 0 || agyWakeupActive);
  const agyArtifactNodeId = agyRuntime?.nodeId ?? session.nodeId;
  const StatusIcon = runningTaskCount > 0 ? Activity
    : runningSubagentCount > 0 ? Bot
    : activeScheduleCount > 0 ? Clock
    : hasAgyLiveActivity ? Sparkles
    : null;

  return (
    <main className="flex-1 min-w-0 h-full flex flex-col bg-agy-canvas">
      {/* Minimal Frosted Header */}
      <header
        ref={headerRef}
        className="relative z-30 shrink-0 border-b border-white/[0.06] bg-agy-canvas/90 backdrop-blur-md pt-[env(safe-area-inset-top,0px)]"
      >
        {/* Row 1: identity (project line + title) + primary actions */}
        <div className="px-2.5 sm:px-4 py-1.5 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 sm:gap-x-3">
          <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
          {onOpenMobileSidebar && (
            <Button
              size="icon-md"
              onClick={onOpenMobileSidebar}
              title="Open sidebar"
              aria-label="Open sidebar"
              className={cn(TOOLBAR_BTN, "relative shrink-0 md:hidden")}
            >
              <PanelLeft aria-hidden="true" className="w-4.5 h-4.5" />
              {Object.keys(runningMap).length > 0 && (
                <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-amber-400" />
              )}
            </Button>
          )}
          <div className="min-w-0 flex flex-col gap-0.5">
            {headerKind === "project" && headerProjectName && (
              <div
                title={[
                  headerProjectName,
                  headerBranch ? `git:${headerBranch}` : null,
                  headerModelLabel,
                  headerModeMeta.label,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                className="flex items-center gap-1.5 min-w-0 text-[10.5px] font-mono tracking-wide text-amber-300"
              >
                <span className="truncate">{headerProjectName}</span>
                {headerBranch && (
                  <span
                    className="inline-flex items-center gap-1 shrink-0 min-w-0 text-zinc-500"
                    title={`git:${headerBranch}`}
                  >
                    <GitBranch aria-hidden="true" className="w-3 h-3 shrink-0" />
                    <span className="truncate max-w-24 sm:max-w-40">{headerBranch}</span>
                  </span>
                )}
              </div>
            )}
            <div className={cn("flex items-center gap-1.5 sm:gap-2 min-w-0", editingTitle && "rounded-lg focus-within:ring-2 focus-within:ring-agy-accent/40")}>
            {editingTitle ? (
              <input
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitTitle();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="flex-1 min-w-0 max-w-md bg-agy-surface border border-amber-200/40 rounded-lg px-2.5 py-1.5 sm:py-0.5 text-[14px] md:text-[15px] font-medium text-zinc-100 focus:outline-none"
              />
            ) : (
              <OverflowTooltip
                text={headerTitle}
                ariaLabel={`Session title: ${headerTitle}`}
                className="flex-1 min-h-6 py-0 sm:py-0.5 text-[14px] md:text-[15px] leading-tight font-semibold text-zinc-100 hover:text-white"
              />
            )}
            </div>
          </div>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {!isDraftSession &&
              (session.turns.length > 0 ||
                subagents.length > 0 ||
                runningSubagentCount > 0 ||
                (isAgySession && (agyActivityCount > 0 || agyWakeupActive))) && (
              <div ref={headerMenuRef} className="relative">
                <Button
                  variant="bare"
                  size="md"
                  onClick={() => setHeaderMenuOpen((v) => !v)}
                  title="Context & Compact"
                  aria-label="Context and compact menu"
                  aria-expanded={headerMenuOpen}
                  aria-haspopup="true"
                  style={{ paddingLeft: 8, paddingRight: 8 }}
                  className={cn(
                    TOOLBAR_BTN,
                    "relative px-2 md:px-2",
                    headerMenuOpen && "border-white/[0.14] bg-white/[0.09] text-zinc-100",
                    isColdResumeRisk && "border-amber-400/35 text-amber-200",
                  )}
                >
                  <MoreVertical aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                  {StatusIcon && (
                    <span className="absolute -top-1 -right-1 h-4 w-4 rounded-full bg-amber-400 text-zinc-950 font-medium flex items-center justify-center">
                      <StatusIcon aria-hidden="true" className="w-2.5 h-2.5" />
                    </span>
                  )}
                  {isColdResumeRisk && (
                    <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-400" />
                  )}
                </Button>

                {headerMenuOpen && (
                  <div role="group" aria-label="Context and compact" className="agy-pop-in absolute right-0 top-full mt-1.5 w-72 max-w-[calc(100vw-1.5rem)] max-h-[calc(100dvh-5rem)] overflow-y-auto overscroll-contain rounded-xl bg-agy-canvas border border-white/[0.12] shadow-[0_16px_44px_rgba(0,0,0,0.72)] p-1 z-40 space-y-0.5">
                    {/* Icon-only quick actions */}
                    <div className="flex items-center gap-1 px-1 pt-0.5 pb-1">
                      <Button
                        variant="bare"
                        size="icon-md"
                        onClick={() => {
                          setHeaderMenuOpen(false);
                          setTitleDraft(headerTitle);
                          setEditingTitle(true);
                        }}
                        title="Rename title"
                        aria-label="Rename title"
                        className={cn(TOOLBAR_BTN, "rounded-full")}
                      >
                        <SquarePen aria-hidden="true" className="w-4 h-4" />
                      </Button>
                      {!isDraftSession && (
                        <Button
                          variant="bare"
                          size="icon-md"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            void navigator.clipboard.writeText(session.id).catch(() =>
                              onNotify("Không copy được — trình duyệt chặn clipboard.", "error"),
                            );
                          }}
                          title="Copy session ID"
                          aria-label="Copy session ID"
                          className={cn(TOOLBAR_BTN, "rounded-full")}
                        >
                          <Hash aria-hidden="true" className="w-4 h-4" />
                        </Button>
                      )}
                      {onCompactSession && session.adapterId === "codex" && (
                        <Button
                          variant="bare"
                          size="icon-md"
                          disabled={isRunning || isSubmitting || isCompacting}
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            void onCompactSession();
                          }}
                          title={isColdResumeRisk ? "Compact (cache đã hết hạn)" : "Compact context"}
                          aria-label="Compact context"
                          className={cn(
                            TOOLBAR_BTN,
                            "rounded-full relative",
                            isColdResumeRisk && "border-amber-400/40 text-amber-200",
                          )}
                        >
                          {isCompacting ? (
                            <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-300" />
                          ) : (
                            <Minimize2 aria-hidden="true" className="w-4 h-4" />
                          )}
                          {isColdResumeRisk && !isCompacting && (
                            <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400" />
                          )}
                        </Button>
                      )}
                      {onOpenTerminal && (
                        <Button
                          variant="bare"
                          size="icon-md"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            onOpenTerminal();
                          }}
                          title="Open terminal"
                          aria-label="Open terminal"
                          className={cn(TOOLBAR_BTN, "rounded-full")}
                        >
                          <Terminal aria-hidden="true" className="w-4 h-4" />
                        </Button>
                      )}
                      {onOpenSubagents && (
                        <Button
                          variant="bare"
                          size="icon-md"
                          onClick={() => {
                            setHeaderMenuOpen(false);
                            onOpenSubagents();
                          }}
                          title="Mở Subagents split panel"
                          aria-label="Mở panel Subagents"
                          className={cn(TOOLBAR_BTN, "rounded-full relative")}
                        >
                          <Bot aria-hidden="true" className="w-4 h-4" />
                          {runningSubagentCount > 0 && (
                            <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400" />
                          )}
                        </Button>
                      )}
                    </div>
                    <div className="px-2.5 pb-2 pt-0.5 flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          setHeaderMenuOpen(false);
                          onOpenSessionLogs?.();
                        }}
                        title={
                          currentContextTokens !== null
                            ? `Context: ${formatCompactTokens(currentContextTokens)} / ${formatCompactTokens(modelContextWindow)} · Log Inspector`
                            : `Context window: ${formatCompactTokens(modelContextWindow)} (chưa có snapshot) · Log Inspector`
                        }
                        aria-label="Context usage"
                        className="relative h-11 w-11 shrink-0 rounded-full"
                      >
                        <svg viewBox="0 0 44 44" className="h-11 w-11 -rotate-90" aria-hidden="true">
                          <circle
                            cx="22"
                            cy="22"
                            r="19"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3.5"
                            className="text-white/10"
                          />
                          <circle
                            cx="22"
                            cy="22"
                            r="19"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="3.5"
                            strokeLinecap="round"
                            className="text-amber-300 transition-[stroke-dasharray] duration-300"
                            strokeDasharray={`${
                              Math.min(1, Math.max(0.004, contextUsageRatio)) * contextRingCircumference
                            } ${contextRingCircumference}`}
                          />
                        </svg>
                        <span className="absolute inset-0 flex items-center justify-center text-[10px] font-mono tabular-nums font-medium text-zinc-200">
                          {formatCompactTokens(modelContextWindow)}
                        </span>
                      </button>
                      <div className="min-w-0 space-y-0.5">
                        <div
                          className={cn(
                            "text-[10.5px] font-mono tabular-nums",
                            currentContextTokens === null
                              ? "text-zinc-400"
                              : contextUsageRatio >= 0.9
                                ? "text-rose-300"
                                : contextUsageRatio >= 0.6
                                  ? "text-amber-300"
                                  : "text-zinc-400",
                          )}
                        >
                          {currentContextTokens !== null ? (
                            <>
                              {formatCompactTokens(currentContextTokens)} used ·{" "}
                              {Math.round(contextUsageRatio * 100)}%
                            </>
                          ) : (
                            <span title="Turn cũ chưa ghi snapshot context window">
                              — used · N/A
                            </span>
                          )}
                        </div>
                        {hitRate !== null && (
                          <div className={cn("text-[10px] font-mono tabular-nums", hitToneCls)}>
                            cache {Math.round(hitRate)}%
                          </div>
                        )}
                        {isColdResumeRisk && (
                          <div className="text-[10px] font-mono text-amber-300">
                            idle {formatIdleDuration(idleMinutes)}
                          </div>
                        )}
                      </div>
                    </div>
                    {session.hasCompactedSummary && session.compactedSummary && (
                      <div>
                        <Button
                          variant="bare"
                          size="auto"
                          fullWidth
                          align="start"
                          aria-expanded={showSummaryPreview}
                          onClick={() => setShowSummaryPreview((v) => !v)}
                          className="rounded-lg px-2.5 py-1.5 text-left gap-2 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                        >
                          <FileText aria-hidden="true" className="w-3.5 h-3.5 mt-0.5 self-start shrink-0 text-amber-300" />
                          <div className="flex-1 min-w-0 whitespace-normal">
                            <div className="text-xs font-medium leading-tight">
                              {session.handoverKind === "revert"
                                ? showSummaryPreview
                                  ? "Ẩn context sau revert"
                                  : "Xem context sau revert"
                                : session.handoverKind === "switch"
                                  ? showSummaryPreview
                                    ? "Ẩn ngữ cảnh chuyển provider"
                                    : "Xem ngữ cảnh chuyển provider"
                                  : showSummaryPreview
                                    ? "Ẩn tóm tắt đã nén"
                                    : "Xem tóm tắt đã nén"}
                            </div>
                            <div className="text-[10px] text-zinc-500 mt-0.5 leading-snug">
                              {session.handoverKind === "revert"
                                ? "Revert lúc"
                                : session.handoverKind === "switch"
                                  ? "Chuyển provider lúc"
                                  : "Bản nén lúc"}{" "}
                              {session.compactedAt
                                ? new Date(session.compactedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                                : "—"}
                            </div>
                          </div>
                          <ChevronDown
                            aria-hidden="true"
                            className={cn(
                              "w-3 h-3 mt-1 self-start text-zinc-500 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                              !showSummaryPreview && "-rotate-90",
                            )}
                          />
                        </Button>
                        <MenuCollapse open={showSummaryPreview}>
                          <pre className="mx-1 mb-1 max-h-48 overflow-y-auto overscroll-contain whitespace-pre-wrap text-[10px] font-mono text-zinc-300 bg-black/30 border border-white/[0.06] rounded-lg p-2 leading-relaxed">
                            {session.compactedSummary}
                          </pre>
                        </MenuCollapse>
                      </div>
                    )}

                    {!isDraftSession && (() => {
                      const sortedSchedules = [...schedules].sort((a, b) => {
                        if (a.status === "active" && b.status !== "active") return -1;
                        if (a.status !== "active" && b.status === "active") return 1;
                        return b.createdAt - a.createdAt;
                      });
                      const schedCountText =
                        activeScheduleCount > 0 && activeScheduleCount < schedules.length
                          ? `${activeScheduleCount}/${schedules.length}`
                          : activeScheduleCount > 0 && schedules.length === 0
                            ? String(activeScheduleCount)
                            : String(schedules.length);
                      const menuMediaEntries = sessionAttachments.map((item) => {
                        const kind =
                          previewKindFromMime(item.mimeType) ??
                          previewKindFromName(item.name) ??
                          "binary";
                        const preview: PreviewImageItem = {
                          src: buildApiAssetUrl(item.previewUrl),
                          downloadSrc: buildApiAssetUrl(appendDownloadParam(item.previewUrl)),
                          name: item.name,
                          size: item.size,
                          mimeType: item.mimeType,
                          kind,
                        };
                        return { storedName: item.storedName, preview };
                      });
                      const menuMediaItems = menuMediaEntries.map((x) => x.preview);
                      const mediaIdxByStoredName = new Map(
                        menuMediaEntries.map((x, idx) => [x.storedName, idx]),
                      );

                      return (
                        <>
                          {isAgySession && (
                            <AgyNativeMenuSection
                              runtime={agyRuntime}
                              open={menuSections.agyNative}
                              onToggle={() => toggleMenuSection("agyNative")}
                              onSelectArtifact={(art) => {
                                setHeaderMenuOpen(false);
                                const artPreviewKind = previewKindFromName(art.path);
                                if (
                                  agyArtifactNodeId &&
                                  (artPreviewKind === "video" ||
                                    artPreviewKind === "audio" ||
                                    artPreviewKind === "pdf" ||
                                    artPreviewKind === "spreadsheet" ||
                                    artPreviewKind === "docx" ||
                                    artPreviewKind === "binary")
                                ) {
                                  openImagePreview(
                                    [
                                      {
                                        src: api.nodeAgyArtifactRawUrl(agyArtifactNodeId, art.path),
                                        downloadSrc: api.nodeAgyArtifactRawUrl(
                                          agyArtifactNodeId,
                                          art.path,
                                          { download: true },
                                        ),
                                        name: art.name,
                                        kind: artPreviewKind,
                                      },
                                    ],
                                    0,
                                  );
                                  return;
                                }
                                setPreviewAgyArtifact(art);
                              }}
                            />
                          )}

                          {/* Subagents Section */}
                          {(() => {
                            const openSubagents = subagents.filter(
                              (s) => !s.closed && s.status !== "closed",
                            );
                            const archivedSubagents = subagents.filter(
                              (s) => s.closed || s.status === "closed",
                            );
                            const totalOpen = Math.max(openSubagents.length, runningSubagentCount);
                            const subagentCountText =
                              runningSubagentCount > 0 && runningSubagentCount < totalOpen
                                ? `${runningSubagentCount}/${totalOpen}`
                                : String(totalOpen);
                            const renderSubagentRow = (sub: SubagentSummary) => {
                              const isSubActive =
                                sub.status === "running" || sub.status === "queued";
                              const isSubClosed = sub.closed || sub.status === "closed";
                              const subStatusText =
                                sub.status === "aborted"
                                  ? "stopped"
                                  : sub.status === "completed"
                                    ? "done"
                                    : sub.status === "closed"
                                      ? "archived"
                                      : sub.status;
                              return (
                                <div
                                  key={sub.id}
                                  className="flex items-center gap-1 rounded-lg hover:bg-white/[0.05] pr-1 transition-colors"
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setHeaderMenuOpen(false);
                                      onOpenSubagents?.(sub.id);
                                    }}
                                    className="flex-1 min-w-0 flex items-start gap-2 px-2.5 py-1.5 text-left"
                                  >
                                    <span
                                      className={cn(
                                        "w-1.5 h-1.5 rounded-full shrink-0 mt-[5px]",
                                        sub.status === "running"
                                          ? "bg-amber-400 animate-pulse"
                                          : sub.status === "queued"
                                            ? "bg-amber-300/70"
                                            : sub.status === "completed"
                                              ? "bg-emerald-400"
                                              : sub.status === "error"
                                                ? "bg-rose-400"
                                                : "bg-zinc-500",
                                      )}
                                    />
                                    <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                                      <span
                                        className={cn(
                                          "truncate text-[11.5px] leading-tight",
                                          isSubActive
                                            ? "agy-shimmer-text font-medium"
                                            : isSubClosed
                                              ? "text-zinc-400"
                                              : "text-zinc-300",
                                        )}
                                        title={sub.title || sub.role}
                                      >
                                        {sub.title || sub.role}
                                      </span>
                                      <span className="text-[10px] font-mono leading-tight text-zinc-500 truncate">
                                        {sub.status === "running" ? (
                                          <span className="text-amber-300">running</span>
                                        ) : sub.status === "queued" ? (
                                          <span className="text-amber-200">queued</span>
                                        ) : sub.status === "completed" ? (
                                          <span className="text-emerald-300/80">done</span>
                                        ) : sub.status === "error" ? (
                                          <span className="text-rose-300">error</span>
                                        ) : sub.status === "aborted" ? (
                                          <span className="text-zinc-400">stopped</span>
                                        ) : sub.status === "closed" ? (
                                          <span className="text-zinc-500">archived</span>
                                        ) : (
                                          subStatusText
                                        )}
                                        {` · ${sub.model} · ${sub.turnCount}t`}
                                      </span>
                                    </span>
                                  </button>
                                  {isSubActive && onStopSubagent && (
                                    <button
                                      type="button"
                                      disabled={stoppingSubagentId === sub.id}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if (stoppingSubagentId === sub.id) return;
                                        setStoppingSubagentId(sub.id);
                                        void onStopSubagent(sub.id).finally(() => {
                                          setStoppingSubagentId((cur) =>
                                            cur === sub.id ? null : cur,
                                          );
                                        });
                                      }}
                                      title="Dừng subagent"
                                      aria-label={`Stop subagent ${sub.id}`}
                                      className="p-1.5 rounded-md text-zinc-500 hover:text-rose-200 hover:bg-rose-500/20 shrink-0 transition-colors disabled:opacity-50"
                                    >
                                      {stoppingSubagentId === sub.id ? (
                                        <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Square aria-hidden="true" className="w-3 h-3 fill-current" />
                                      )}
                                    </button>
                                  )}
                                  {!isSubActive && !isSubClosed && onCloseSubagent && (
                                    <button
                                      type="button"
                                      disabled={closingSubagentId === sub.id}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if (closingSubagentId === sub.id) return;
                                        setClosingSubagentId(sub.id);
                                        void onCloseSubagent(sub.id).finally(() => {
                                          setClosingSubagentId((cur) =>
                                            cur === sub.id ? null : cur,
                                          );
                                        });
                                      }}
                                      title="Lưu trữ subagent"
                                      aria-label={`Archive subagent ${sub.id}`}
                                      className="p-1.5 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.08] shrink-0 transition-colors disabled:opacity-50"
                                    >
                                      {closingSubagentId === sub.id ? (
                                        <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Archive aria-hidden="true" className="w-3.5 h-3.5" />
                                      )}
                                    </button>
                                  )}
                                </div>
                              );
                            };
                            return (
                              <div className="mt-1 pt-1 border-t border-white/[0.07]">
                                <div className="flex items-center gap-1 pr-0.5">
                                  <button
                                    type="button"
                                    aria-expanded={menuSections.subagents}
                                    onClick={() => toggleMenuSection("subagents")}
                                    className="flex-1 min-w-0 flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100 transition-colors"
                                  >
                                    <ChevronDown
                                      aria-hidden="true"
                                      className={cn(
                                        "w-3 h-3 text-zinc-500 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                                        !menuSections.subagents && "-rotate-90",
                                      )}
                                    />
                                    <Bot
                                      aria-hidden="true"
                                      className={cn(
                                        "w-3.5 h-3.5 shrink-0",
                                        openSubagents.length > 0 || runningSubagentCount > 0
                                          ? "text-amber-300"
                                          : "text-zinc-500",
                                      )}
                                    />
                                    <span
                                      className={cn(
                                        "flex-1 min-w-0 truncate text-xs font-medium",
                                        openSubagents.length === 0 &&
                                          runningSubagentCount === 0 &&
                                          "text-zinc-500",
                                      )}
                                    >
                                      Subagents
                                    </span>
                                    {runningSubagentCount > 0 && (
                                      <span
                                        title={`${runningSubagentCount} running`}
                                        className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse shrink-0"
                                      />
                                    )}
                                    <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium tabular-nums">
                                      {subagentCountText}
                                    </span>
                                  </button>
                                  {onOpenSubagents && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setHeaderMenuOpen(false);
                                        onOpenSubagents();
                                      }}
                                      title="Mở Subagents split panel"
                                      aria-label="Mở panel Subagents"
                                      className="p-1.5 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.08] shrink-0 transition-colors"
                                    >
                                      <ExternalLink aria-hidden="true" className="w-3 h-3" />
                                    </button>
                                  )}
                                </div>
                                <MenuCollapse open={menuSections.subagents}>
                                  {subagents.length === 0 ? (
                                    <div className="px-2.5 pb-1.5 text-[11px] text-zinc-500">
                                      {runningSubagentCount > 0
                                        ? "Đang tải subagents…"
                                        : "Chưa có subagent nào"}
                                    </div>
                                  ) : (
                                    <div className="max-h-56 overflow-y-auto overscroll-contain space-y-0.5">
                                      {openSubagents.map((sub) => renderSubagentRow(sub))}
                                      {archivedSubagents.length > 0 && (
                                        <div className={openSubagents.length > 0 ? "pt-1 mt-1 border-t border-white/[0.06]" : ""}>
                                          <button
                                            type="button"
                                            aria-expanded={showArchivedSubagents}
                                            onClick={() => setShowArchivedSubagents((v) => !v)}
                                            className="w-full flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[10.5px] text-zinc-500 hover:text-zinc-300 hover:bg-white/[0.04] transition-colors"
                                          >
                                            <ChevronRight
                                              aria-hidden="true"
                                              className={cn(
                                                "w-3 h-3 shrink-0 transition-transform duration-150",
                                                showArchivedSubagents && "rotate-90",
                                              )}
                                            />
                                            <Archive aria-hidden="true" className="w-3 h-3 shrink-0 opacity-80" />
                                            <span className="flex-1 text-left">
                                              Đã lưu trữ ({archivedSubagents.length})
                                            </span>
                                          </button>
                                          {showArchivedSubagents && (
                                            <div className="mt-0.5 space-y-0.5 opacity-80">
                                              {archivedSubagents.map((sub) => renderSubagentRow(sub))}
                                            </div>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                  )}
                                </MenuCollapse>
                              </div>
                            );
                          })()}

                          {/* Background Tasks Section */}
                          <div className="mt-1 pt-1 border-t border-white/[0.07]">
                            <div className="flex items-center gap-1 pr-0.5">
                              <button
                                type="button"
                                aria-expanded={menuSections.tasks}
                                onClick={() => toggleMenuSection("tasks")}
                                className="flex-1 min-w-0 flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100 transition-colors"
                              >
                                <ChevronDown
                                  aria-hidden="true"
                                  className={cn(
                                    "w-3 h-3 text-zinc-500 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                                    !menuSections.tasks && "-rotate-90",
                                  )}
                                />
                                <Activity
                                  aria-hidden="true"
                                  className={cn(
                                    "w-3.5 h-3.5 shrink-0",
                                    tasks.length > 0 ? "text-amber-300" : "text-zinc-500",
                                  )}
                                />
                                <span
                                  className={cn(
                                    "flex-1 min-w-0 truncate text-xs font-medium",
                                    tasks.length === 0 && "text-zinc-500",
                                  )}
                                >
                                  Background Tasks
                                </span>
                                {runningTaskCount > 0 && (
                                  <span
                                    title={`${runningTaskCount} running`}
                                    className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0"
                                  />
                                )}
                                {wakeupPaused && (
                                  <span
                                    title="Wakeups paused"
                                    className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"
                                  />
                                )}
                                <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium tabular-nums">
                                  {tasks.length}
                                </span>
                              </button>
                              {onOpenTasks && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setHeaderMenuOpen(false);
                                    onOpenTasks();
                                  }}
                                  title="Mở Tasks & Schedules drawer"
                                  aria-label="Mở Tasks & Schedules"
                                  className="p-1.5 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.08] shrink-0 transition-colors"
                                >
                                  <ExternalLink aria-hidden="true" className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                            <MenuCollapse open={menuSections.tasks}>
                              {tasks.length === 0 ? (
                                <div className="px-2.5 pb-1.5 text-[11px] text-zinc-500">
                                  Chưa có task nào
                                </div>
                              ) : (
                                <div className="max-h-48 overflow-y-auto overscroll-contain space-y-0.5">
                                  {tasks.map((t) => (
                                    <Button
                                      key={t.id}
                                      variant="bare"
                                      size="auto"
                                      fullWidth
                                      align="start"
                                      onClick={() => {
                                        setHeaderMenuOpen(false);
                                        onOpenTasks?.(t.id);
                                      }}
                                      className="rounded-lg px-2.5 py-1 gap-2 text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-100"
                                    >
                                      <span
                                        className={cn(
                                          "w-1.5 h-1.5 rounded-full shrink-0 mt-[5px]",
                                          t.status === "running"
                                            ? "bg-emerald-400 animate-pulse"
                                            : t.status === "failed"
                                              ? "bg-rose-400"
                                              : t.status === "completed"
                                                ? "bg-zinc-500"
                                                : "bg-amber-400",
                                        )}
                                      />
                                      <span className="flex-1 min-w-0 text-left flex flex-col gap-0.5">
                                        <span
                                          className={cn(
                                            "truncate text-[11.5px] leading-tight",
                                            t.status === "running"
                                              ? "agy-shimmer-text font-medium"
                                              : "text-zinc-300",
                                          )}
                                        >
                                          {t.summary}
                                        </span>
                                        <span className="text-[10px] font-mono leading-tight text-zinc-500">
                                          {t.status === "running" ? (
                                            <span className="text-emerald-300">running</span>
                                          ) : (
                                            t.status
                                          )}
                                          {typeof t.exitCode === "number" ? ` · exit ${t.exitCode}` : ""}
                                        </span>
                                      </span>
                                    </Button>
                                  ))}
                                </div>
                              )}
                            </MenuCollapse>
                          </div>

                          {/* Schedules Section */}
                          <div className="mt-1 pt-1 border-t border-white/[0.07]">
                            <div className="flex items-center gap-1 pr-0.5">
                              <button
                                type="button"
                                aria-expanded={menuSections.schedules}
                                onClick={() => toggleMenuSection("schedules")}
                                className="flex-1 min-w-0 flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100 transition-colors"
                              >
                                <ChevronDown
                                  aria-hidden="true"
                                  className={cn(
                                    "w-3 h-3 text-zinc-500 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                                    !menuSections.schedules && "-rotate-90",
                                  )}
                                />
                                <Clock
                                  aria-hidden="true"
                                  className={cn(
                                    "w-3.5 h-3.5 shrink-0",
                                    schedules.length > 0 || activeScheduleCount > 0
                                      ? "text-amber-300"
                                      : "text-zinc-500",
                                  )}
                                />
                                <span
                                  className={cn(
                                    "flex-1 min-w-0 truncate text-xs font-medium",
                                    schedules.length === 0 &&
                                      activeScheduleCount === 0 &&
                                      "text-zinc-500",
                                  )}
                                >
                                  Schedules
                                </span>
                                {activeScheduleCount > 0 && (
                                  <span
                                    title={`${activeScheduleCount} active`}
                                    className="w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0"
                                  />
                                )}
                                <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium tabular-nums">
                                  {schedCountText}
                                </span>
                              </button>
                              {onOpenTasks && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setHeaderMenuOpen(false);
                                    onOpenTasks();
                                  }}
                                  title="Mở Tasks & Schedules drawer"
                                  aria-label="Mở Tasks & Schedules"
                                  className="p-1.5 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.08] shrink-0 transition-colors"
                                >
                                  <ExternalLink aria-hidden="true" className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                            <MenuCollapse open={menuSections.schedules}>
                              {sortedSchedules.length === 0 ? (
                                <div className="px-2.5 pb-1.5 text-[11px] text-zinc-500">
                                  Chưa có lịch hẹn nào
                                </div>
                              ) : (
                                <div className="max-h-48 overflow-y-auto overscroll-contain space-y-0.5">
                                  {sortedSchedules.map((j) => (
                                    <div
                                      key={j.id}
                                      className="flex items-center gap-1 rounded-lg hover:bg-white/[0.05] pr-1 transition-colors"
                                    >
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setHeaderMenuOpen(false);
                                          onOpenTasks?.();
                                        }}
                                        className="flex-1 min-w-0 flex items-start gap-2 px-2.5 py-1.5 text-left"
                                      >
                                        <span
                                          className={cn(
                                            "w-1.5 h-1.5 rounded-full shrink-0 mt-[5px]",
                                            j.status === "active"
                                              ? "bg-emerald-400"
                                              : j.status === "cancelled"
                                                ? "bg-rose-400"
                                                : "bg-zinc-500",
                                          )}
                                        />
                                        <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                                          <span
                                            className={cn(
                                              "truncate text-[11.5px] leading-tight",
                                              j.status === "active"
                                                ? "text-zinc-200 font-medium"
                                                : "text-zinc-400",
                                            )}
                                            title={j.prompt}
                                          >
                                            {j.prompt}
                                          </span>
                                          <span className="text-[10px] font-mono leading-tight text-zinc-500 truncate">
                                            {j.status === "active" ? (
                                              <span className="text-emerald-300">active</span>
                                            ) : (
                                              j.status
                                            )}
                                            {" · "}
                                            {j.kind === "cron" && j.cronExpr ? j.cronExpr : j.kind}
                                            {j.status === "active" && j.fireAt
                                              ? ` · ${new Date(j.fireAt).toLocaleTimeString([], {
                                                  hour: "2-digit",
                                                  minute: "2-digit",
                                                  second: "2-digit",
                                                })}`
                                              : j.firedCount > 0
                                                ? ` · fired ${j.firedCount}x`
                                                : ""}
                                          </span>
                                        </span>
                                      </button>
                                      {j.status === "active" && onCancelSchedule && (
                                        <button
                                          type="button"
                                          disabled={cancellingScheduleId === j.id}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (cancellingScheduleId === j.id) return;
                                            setCancellingScheduleId(j.id);
                                            void onCancelSchedule(j.id).finally(() => {
                                              setCancellingScheduleId((cur) =>
                                                cur === j.id ? null : cur,
                                              );
                                            });
                                          }}
                                          title="Huỷ schedule"
                                          aria-label={`Cancel schedule ${j.id}`}
                                          className="p-1.5 rounded-md text-zinc-500 hover:text-rose-200 hover:bg-rose-500/20 shrink-0 transition-colors disabled:opacity-50"
                                        >
                                          {cancellingScheduleId === j.id ? (
                                            <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                                          ) : (
                                            <X aria-hidden="true" className="w-3.5 h-3.5" />
                                          )}
                                        </button>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </MenuCollapse>
                          </div>

                          {/* Attachments Section */}
                          <div className="mt-1 pt-1 border-t border-white/[0.07]">
                            <button
                              type="button"
                              aria-expanded={menuSections.attachments}
                              onClick={() => toggleMenuSection("attachments")}
                              className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100 transition-colors"
                            >
                              <ChevronDown
                                aria-hidden="true"
                                className={cn(
                                  "w-3 h-3 text-zinc-500 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                                  !menuSections.attachments && "-rotate-90",
                                )}
                              />
                              <Paperclip
                                aria-hidden="true"
                                className={cn(
                                  "w-3.5 h-3.5 shrink-0",
                                  sessionAttachments.length > 0 ? "text-amber-300" : "text-zinc-500",
                                )}
                              />
                              <span
                                className={cn(
                                  "flex-1 min-w-0 truncate text-xs font-medium",
                                  !attachmentsLoading &&
                                    sessionAttachments.length === 0 &&
                                    "text-zinc-500",
                                )}
                              >
                                Attachments
                              </span>
                              {attachmentsLoading ? (
                                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-zinc-500 shrink-0" />
                              ) : (
                                <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium tabular-nums">
                                  {sessionAttachments.length}
                                </span>
                              )}
                            </button>
                            <MenuCollapse open={menuSections.attachments}>
                              {attachmentsError ? (
                                <div className="px-2.5 pb-1.5 text-[11px] text-rose-300">
                                  {attachmentsError}
                                </div>
                              ) : !attachmentsLoading && sessionAttachments.length === 0 ? (
                                <div className="px-2.5 pb-1.5 text-[11px] text-zinc-500">
                                  Chưa có tệp nào
                                </div>
                              ) : (
                                <div className="max-h-52 overflow-y-auto overscroll-contain space-y-0.5">
                                  {sessionAttachments.map((item) => {
                                    const assetUrl = buildApiAssetUrl(item.previewUrl);
                                    const kind =
                                      previewKindFromMime(item.mimeType) ??
                                      previewKindFromName(item.name) ??
                                      "binary";
                                    const mediaIdx = mediaIdxByStoredName.get(item.storedName);
                                    const metaText = [
                                      formatBytes(item.size),
                                      formatRelativeAgo(item.mtimeMs, nowMs),
                                    ]
                                      .filter(Boolean)
                                      .join(" · ");
                                    const thumb =
                                      kind === "image" ? (
                                        <img
                                          src={assetUrl}
                                          width={28}
                                          height={28}
                                          alt={item.name}
                                          loading="lazy"
                                          className="w-7 h-7 rounded-md object-cover border border-white/[0.1] bg-agy-code shrink-0"
                                        />
                                      ) : kind === "video" || kind === "audio" ? (
                                        <span className="w-7 h-7 rounded-md bg-coastal-900/70 border border-coastal-400/20 flex items-center justify-center shrink-0">
                                          <Play aria-hidden="true" className="w-3 h-3 text-coastal-300" />
                                        </span>
                                      ) : kind === "spreadsheet" ? (
                                        <span className="w-7 h-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center shrink-0">
                                          <FileSpreadsheet aria-hidden="true" className="w-3.5 h-3.5 text-amber-300" />
                                        </span>
                                      ) : kind === "binary" ? (
                                        <span className="w-7 h-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center shrink-0">
                                          <Paperclip aria-hidden="true" className="w-3.5 h-3.5 text-zinc-300" />
                                        </span>
                                      ) : (
                                        <span className="w-7 h-7 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center shrink-0">
                                          <FileText aria-hidden="true" className="w-3.5 h-3.5 text-amber-300" />
                                        </span>
                                      );
                                    const body = (
                                      <>
                                        {thumb}
                                        <span className="flex-1 min-w-0 flex flex-col gap-0.5 text-left">
                                          <span
                                            className="truncate text-[11.5px] leading-tight text-zinc-200"
                                            title={item.name}
                                          >
                                            {item.name}
                                          </span>
                                          {metaText && (
                                            <span className="text-[10px] font-mono leading-tight text-zinc-500">
                                              {metaText}
                                            </span>
                                          )}
                                        </span>
                                      </>
                                    );

                                    return (
                                      <div
                                        key={item.storedName}
                                        className="flex items-center gap-1 rounded-lg hover:bg-white/[0.05] pr-1 transition-colors"
                                      >
                                        {mediaIdx !== undefined ? (
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setHeaderMenuOpen(false);
                                              openImagePreview(menuMediaItems, mediaIdx);
                                            }}
                                            className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 text-left"
                                          >
                                            {body}
                                          </button>
                                        ) : (
                                          <a
                                            href={assetUrl}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            onClick={() => setHeaderMenuOpen(false)}
                                            className="flex-1 min-w-0 flex items-center gap-2 px-2 py-1.5 text-left"
                                          >
                                            {body}
                                          </a>
                                        )}
                                        <a
                                          href={buildApiAssetUrl(`${item.previewUrl}${item.previewUrl.includes("?") ? "&" : "?"}download=1`)}
                                          download={item.name}
                                          title="Tải xuống"
                                          aria-label={`Download ${item.name}`}
                                          className="p-1.5 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.08] shrink-0 transition-colors"
                                        >
                                          <Download aria-hidden="true" className="w-3.5 h-3.5" />
                                        </a>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}
                            </MenuCollapse>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                )}
              </div>
            )}

            <Button
              variant="bare"
              size="md"
              disabled={isDraftSession}
              onClick={onToggleDrawer}
              style={{ paddingLeft: 8, paddingRight: 8 }}
              title={
                isDraftSession
                  ? "Gửi tin nhắn đầu tiên để tạo phiên và mở Workspace"
                  : "Toggle Workspace Drawer (Files, Editor, Terminal, Git)"
              }
              className={cn(
                TOOLBAR_BTN,
                "gap-1.5 transition-colors px-2 md:px-2",
                showDrawer &&
                  !isDraftSession &&
                  "border-amber-400/35 bg-amber-500/15 text-amber-200 hover:bg-amber-500/20 hover:text-amber-100",
              )}
            >
              <PanelRight aria-hidden="true" className="w-4.5 h-4.5 sm:w-3.5 sm:h-3.5" />
              <span className="hidden sm:inline">Workspace</span>
            </Button>
          </div>
        </div>

      </header>

      {/* Turns Stream */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        {!showChatSkeleton && !loading && session.turns.length === 0 && (
          <Suspense fallback={null}>
            <NewConvBackdrop />
          </Suspense>
        )}
        {!showChatSkeleton && !loading && session.turns.length >= 2 && (
          <TurnNavDots
            turns={session.turns}
            scrollRef={scrollRef}
            onBeforeJump={handleBeforeTurnJump}
          />
        )}
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain px-2.5 sm:px-4 md:pl-8 py-2.5 sm:py-4"
        >
        <div
          ref={contentRef}
          className={`max-w-3xl mx-auto ${
            !showChatSkeleton && !loading && session.turns.length === 0
              ? "min-h-full flex flex-col items-center justify-center"
              : "space-y-3.5 sm:space-y-5"
          }`}
        >
          {showChatSkeleton ? (
            <ChatTurnsSkeleton />
          ) : session.turns.length === 0 ? (
            <div className="flex flex-col items-center justify-center text-center select-none pb-8">
              <ThinkingOrb state="breathing" size={64} theme="dark" aria-hidden="true" className="mb-5" />
              <h2 className="text-[22px] md:text-[26px] font-normal tracking-tight text-zinc-200/90">
                Good to see you. What&apos;s next?
              </h2>
            </div>
          ) : (
            <>
              {session.hasMoreTurns && (
                <div className="flex items-center justify-center pb-1">
                  <Button
                    variant="bare"
                    size="auto"
                    disabled={loadingOlderTurns}
                    onClick={triggerLoadOlderTurns}
                    className="gap-2 px-3 py-1 rounded-full text-[11.5px] text-zinc-400 hover:text-zinc-100 bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.07] transition-colors disabled:opacity-60"
                  >
                    {loadingOlderTurns ? (
                      <>
                        <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-amber-400" />
                        <span className="agy-shimmer-text">Loading earlier turns…</span>
                      </>
                    ) : (
                      <span>
                        Load earlier turns
                        {session.totalTurns && session.totalTurns > session.turns.length
                          ? ` (${session.totalTurns - session.turns.length} more)`
                          : ""}
                      </span>
                    )}
                  </Button>
                </div>
              )}
              {session.turns.map((turn, idx) => {
                const prevTurn = idx > 0 ? session.turns[idx - 1] : null;
                const prevFamily = prevTurn ? normalizeDisplayAdapter(prevTurn.adapterId) : null;
                const turnFamily = normalizeDisplayAdapter(turn.adapterId);
                const switchedProviderFromPrev = Boolean(prevFamily && prevFamily !== turnFamily);
                const isLastTurn = idx === session.turns.length - 1;
                const nextTurn = isLastTurn ? null : session.turns[idx + 1];
                const canQuickReply = isLastTurn && !isRunning && !isSubmitting && !isCompacting &&
                  turn.status === "completed" && session.workDirExists;
                const isHistorical =
                  !isLastTurn && turn.status !== "running" && turn.status !== "queued";
                const isAgyTurnSession = session.adapterId === "agy-acp";
                const canResume =
                  isLastTurn &&
                  !isRunning &&
                  !isSubmitting &&
                  !isCompacting &&
                  session.workDirExists &&
                  (turn.status === "aborted" || turn.status === "error");

                return (
                  <TurnEnterRow
                    key={turn.id}
                    turnId={turn.id}
                    animate={Boolean(liveEnterTurnIds?.has(turn.id))}
                    className={cn(
                      "scroll-mt-3 transition-[box-shadow] duration-300",
                      isLastTurn && hasLiveTurn && "[overflow-anchor:none]",
                      highlightedTurnId === turn.id && "ring-1 ring-agy-accent/60 rounded-2xl p-1 -m-1",
                    )}
                  >
                    {switchedProviderFromPrev && (
                      <div
                        role="separator"
                        aria-label={`Chuyển sang ${providerDisplayName(turnFamily)}`}
                        className="flex items-center gap-2.5 py-0.5 text-[11px] text-zinc-500 select-none"
                      >
                        <div className="h-px flex-1 bg-white/[0.07]" />
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-zinc-700 text-zinc-100 text-[11px] font-medium">
                          <ArrowLeftRight aria-hidden="true" className="w-3 h-3" />
                          <span>Chuyển sang {providerDisplayName(turnFamily)}</span>
                        </span>
                        <div className="h-px flex-1 bg-white/[0.07]" />
                      </div>
                    )}
                    <div data-turn-anchor={turn.id}>
                      <TurnItem
                        canQuickReply={canQuickReply}
                        nextTurnPrompt={nextTurn?.prompt}
                        onQuickReply={
                          canQuickReply
                            ? (prompt) =>
                                handleSendFromCanvas(prompt, {
                                  adapterId: session.adapterId,
                                  accountId: session.accountId,
                                  model: session.model || turn.model,
                                  thinkingLevel: session.thinkingLevel,
                                  permissionMode: session.permissionMode ?? turn.permissionMode,
                                  detached: true,
                                })
                            : undefined
                        }
                        turn={turn}
                        workDir={session.workDir}
                        llmCount={turnLlmCounts[turn.id]}
                        canResume={canResume}
                        hasExternalSession={hasMatchingExternalSession}
                        isHistorical={isHistorical}
                        onOpenFile={onOpenFileInDrawer}
                        onOpenFileRef={session ? handleOpenFileRef : undefined}
                        onOpenMediaRef={handleOpenMediaRef}
                        onInspectTurn={onInspectTurn}
                        onResumeTurn={(stoppedTurn) => {
                          const resumePrompt = hasMatchingExternalSession
                            ? "Continue from where you stopped and finish answering my previous request."
                            : stoppedTurn.prompt;
                          handleSendFromCanvas(resumePrompt, {
                            adapterId: session.adapterId,
                            accountId: session.accountId,
                            model: session.model || stoppedTurn.model,
                            thinkingLevel: session.thinkingLevel,
                            permissionMode: session.permissionMode ?? stoppedTurn.permissionMode,
                          });
                        }}
                        onPreviewImages={openImagePreview}
                        onStreamProgress={pinToBottom}
                        onNotify={onNotify}
                        onRevertTurn={
                          onRevertTurn && !isAgyTurnSession ? handleRevertTurn : undefined
                        }
                        onRespondPermission={onRespondPermission}
                        onOpenSubagent={onOpenSubagents}
                        revertDisabled={isRunning || isCompacting}
                      />
                    </div>
                  </TurnEnterRow>
                );
              })}
            </>
          )}
        </div>
        </div>
      </div>
      <PullToRefresh scrollRef={scrollRef} headerRef={headerRef} />

      {/* Antigravity Native pending elicitations */}
      {isAgySession && (
        <AgyElicitationStrip
          runtime={agyRuntime}
          onRespondElicitation={onRespondElicitation}
        />
      )}

      {/* Session Todo Checklist Bar */}
      {onUpdateTodo && onDeleteTodo && onClearTodos && (
        <SessionTodoBar
          todos={todos}
          onUpdateTodo={onUpdateTodo}
          onDeleteTodo={onDeleteTodo}
          onClearTodos={onClearTodos}
        />
      )}

      {/* Muse Intrusion Watcher Banners */}
      {session.adapterId === "muse" && (() => {
        const activeMuseAcc = museStatus?.accounts.find((a) => a.id === effectiveSelectedAccount);
        const watch = activeMuseAcc?.watch;
        if (!activeMuseAcc || !watch) return null;
        if (watch.quarantined) {
          return (
            <div
              role="alert"
              className="mx-3 mb-2 flex items-center justify-between gap-2.5 flex-wrap rounded-xl border border-rose-500/45 bg-rose-950/55 px-3.5 py-2 text-xs text-rose-100"
            >
              <div className="flex items-start gap-2 min-w-0">
                <ShieldAlert aria-hidden="true" className="w-4 h-4 shrink-0 text-rose-300 mt-0.5" />
                <div className="min-w-0 space-y-0.5">
                  <div className="font-semibold text-rose-100">
                    Tài khoản Muse &ldquo;{activeMuseAcc.label}&rdquo; đang bị khóa cách ly
                  </div>
                  <div className="text-[11px] text-rose-200/90 break-words">
                    {watch.quarantineReason ||
                      "Hoạt động bất thường: chat & lease MCP đã bị khóa. Xác nhận để mở khóa."}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenSettings("global", "providers", "muse")}
                className="shrink-0 rounded-lg border border-rose-300/40 bg-rose-500/25 px-2.5 py-1 text-[11px] font-medium text-rose-100 hover:bg-rose-500/35 transition-colors cursor-pointer"
              >
                Mở cài đặt Muse
              </button>
            </div>
          );
        }
        if (watch.status === "coverage_lost") {
          return (
            <div
              role="status"
              className="mx-3 mb-2 flex items-center justify-between gap-2.5 flex-wrap rounded-xl border border-amber-400/35 bg-amber-950/40 px-3 py-1.5 text-[11.5px] text-amber-100"
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 shrink-0 text-amber-300" />
                <span className="truncate">
                  Mất giám sát xâm nhập trên &ldquo;{activeMuseAcc.label}&rdquo;
                  {watch.coverageLostReason ? ` · ${watch.coverageLostReason}` : ""}
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenSettings("global", "providers", "muse")}
                className="shrink-0 rounded-lg border border-amber-300/35 bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-100 hover:bg-amber-500/30 transition-colors cursor-pointer"
              >
                Kiểm tra
              </button>
            </div>
          );
        }
        return null;
      })()}

      {/* Floating Composer */}
      <ChatComposer
        session={session}
        isMobile={isMobile}
        projects={projects}
        adapters={adapters}
        models={models}
        enabledModelsByProvider={enabledModelsByProvider}
        modelOrderByProvider={modelOrderByProvider}
        defaultThinkingByProvider={defaultThinkingByProvider}
        agyNodeStatus={agyNodeStatus}
        agyNodeStatusLoading={agyNodeStatusLoading}
        onRefreshAgyStatus={onRefreshAgyStatus}
        onUpdateAgyOrchestrator={onUpdateAgyOrchestrator}
        agyQuota={agyQuota}
        agyQuotaLoading={agyQuotaLoading}
        onRefreshAgyQuota={onRefreshAgyQuota}
        onSyncCachedAgyQuotas={onSyncCachedAgyQuotas}
        agyRuntime={agyRuntime}
        codexOpenAiStatus={codexOpenAiStatus}
        codexOpenAiStatusLoading={codexOpenAiStatusLoading}
        onRefreshCodexOpenAiStatus={onRefreshCodexOpenAiStatus}
        codexOpenAiQuotaLoading={codexOpenAiQuotaLoading}
        onRefreshCodexOpenAiQuota={onRefreshCodexOpenAiQuota}
        claudeCodeStatus={claudeCodeStatus}
        claudeCodeStatusLoading={claudeCodeStatusLoading}
        onRefreshClaudeCodeStatus={onRefreshClaudeCodeStatus}
        claudeCodeQuotaLoading={claudeCodeQuotaLoading}
        onRefreshClaudeCodeQuota={onRefreshClaudeCodeQuota}
        openAiCompatStatus={openAiCompatStatus}
        openAiCompatStatusLoading={openAiCompatStatusLoading}
        onRefreshOpenAiCompatStatus={onRefreshOpenAiCompatStatus}
        openAiCompatQuotaLoading={openAiCompatQuotaLoading}
        onRefreshOpenAiCompatQuota={onRefreshOpenAiCompatQuota}
        museStatus={museStatus}
        onRefreshMuseStatus={onRefreshMuseStatus}
        nightDiscountActive={nightDiscountActive}
        isRunning={isRunning}
        isSubmitting={isSubmitting}
        isCompacting={isCompacting}
        draft={draft}
        attachedContext={attachedContext}
        pendingFiles={pendingFiles}
        onDraftChange={onDraftChange}
        onRemoveContext={onRemoveContext}
        onAddFiles={onAddFiles}
        onRemovePendingFile={onRemovePendingFile}
        onUpdatePrefs={(p) => onUpdateSessionPrefs(p)}
        onSend={handleSendFromCanvas}
        queue={queue}
        pendingSendNow={pendingSendNow}
        onSendQueuedNow={onSendQueuedNow}
        onRemoveQueued={onRemoveQueued}
        onEditQueued={onEditQueued}
        onAbort={onAbort}
        onOpenAddProject={onOpenAddProject}
        onOpenSettings={onOpenSettings}
        onOpenExtensionsSettings={onOpenExtensionsSettings}
        slashCommands={slashCommands}
        slashCommandsLoading={slashCommandsLoading}
        slashCommandsError={slashCommandsError}
        onSlashPaletteOpen={onSlashPaletteOpen}
        onPreviewImages={openImagePreview}
        onNotify={onNotify}
      />

      {imagePreview && (
        <ImagePreviewModal
          preview={imagePreview}
          onChangeIndex={(nextIndex) =>
            setImagePreview((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setImagePreview(null)}
        />
      )}

      {agyArtifactNodeId && (
        <AgyArtifactModal
          nodeId={agyArtifactNodeId}
          artifact={previewAgyArtifact}
          onOpenFile={handleOpenFileRef}
          onClose={() => setPreviewAgyArtifact(null)}
        />
      )}

      <ModalShell
        open={Boolean(revertTarget)}
        onClose={() => {
          if (!reverting) setRevertTarget(null);
        }}
        ariaLabel="Revert conversation"
        panelClassName="sm:max-w-md bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
      >
        {revertTarget && session && (
          <div className="p-4 sm:p-5 space-y-3">
            <div className="flex items-center gap-2 text-zinc-100">
              <Undo2 aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
              <h3 className="text-sm font-semibold">
                Revert về trước turn #{revertTarget.seq}?
              </h3>
            </div>
            <div className="text-xs text-zinc-400 leading-relaxed space-y-2">
              <p>
                Xoá{" "}
                <span className="text-zinc-200 font-medium">
                  {session.turns.filter((t) => t.seq >= revertTarget.seq).length} turn
                </span>{" "}
                (#{revertTarget.seq} → #{session.turns[session.turns.length - 1]?.seq}). Prompt +
                file đính kèm của turn này sẽ được đưa về ô nhập để sửa & gửi lại. Các turn bị xoá
                được archive dạng markdown trong thư mục archives của phiên.
              </p>
              <p>
                Agent sẽ tiếp tục với thread mới và chỉ nhớ các turn còn lại — không nhớ các turn
                đã xoá.
              </p>
              <p className="text-amber-300/90">
                Lưu ý: file trên đĩa đã bị agent sửa trong các turn bị xoá sẽ KHÔNG được rollback.
              </p>
            </div>
            <div className="max-h-24 overflow-y-auto overscroll-contain rounded-lg border border-white/[0.07] bg-white/[0.03] px-2.5 py-2 text-[11px] text-zinc-300 whitespace-pre-wrap break-words">
              {revertTarget.prompt.slice(0, 600)}
              {revertTarget.prompt.length > 600 ? "…" : ""}
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <Button
                variant="ghost"
                size="md"
                disabled={reverting}
                onClick={() => setRevertTarget(null)}
              >
                Huỷ
              </Button>
              <Button
                variant="destructive"
                size="md"
                disabled={reverting}
                onClick={() => {
                  if (!revertTarget || !session || !onRevertTurn || reverting) return;
                  setReverting(true);
                  void onRevertTurn(session.id, revertTarget.id).then((ok) => {
                    setReverting(false);
                    if (ok) setRevertTarget(null);
                  });
                }}
              >
                {reverting ? (
                  <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Undo2 aria-hidden="true" className="w-3.5 h-3.5" />
                )}
                <span>Revert</span>
              </Button>
            </div>
          </div>
        )}
      </ModalShell>
    </main>
  );
}

