import {
  describeClaudePricing,
  describeOpenAiCompatPricing,
  resolveEffortSpec,
  toEffectiveEffortSpecFromModel,
  toEffortOptions,
} from "@studio/protocol";
import chatGptLogo from "@lobehub/icons-static-svg/icons/openai.svg";
import antigravityLogo from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import museLogo from "@lobehub/icons-static-svg/icons/muse-color.svg";
import type {
  AcpConfigSelectOption,
  AdapterId,
  AdapterStatus,
  AgyAccountSummary,
  AgyNodeModelOption,
  AgyNodeQuota,
  AgyNodeStatus,
  AgyOrchestratorUpdateBody,
  AgySessionRuntimeState,
  AttachedContext,
  ClaudeCodeModelOption,
  ClaudeCodeProfileSummary,
  ClaudeCodeQuota,
  ClaudeCodeStatus,
  CodexOpenAiAccountSummary,
  CodexOpenAiModelOption,
  CodexOpenAiStatus,
  OpenAiCompatModelOption,
  OpenAiCompatProfileSummary,
  OpenAiCompatQuota,
  OpenAiCompatStatus,
  PermissionMode,
  ProjectRecord,
  QueuedMessage,
  ResolvedProviderDefaultThinkingByProvider,
  ResolvedProviderEnabledModels,
  SendNowPendingState,
  SessionDetail,
  SlashCommandItem,
  TokenPlanModel,
} from "@studio/protocol";
import {
  ArrowRight,
  ArrowUp,
  Bot,
  Camera,
  Check,
  ChevronDown,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  Image as ImageIcon,
  ListPlus,
  Loader2,
  Lock,
  MessageSquare,
  Paperclip,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { BorderBeam } from "border-beam";
import { MetalFx, useMetalBend } from "metal-fx";
import { ThinkingOrb } from "thinking-orbs";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DRAFT_SESSION_ID, type PendingUploadFile } from "../../hooks/useStudioSessions";
import { usePrefersReducedMotion } from "../../hooks/useAmbientEffects";
import {
  formatClaudeContextShort,
  formatClaudeQuotaAccountSummary,
  formatClaudeQuotaAmount,
  formatClaudeQuotaExpiry,
  formatClaudeQuotaHeadline,
  formatClaudeQuotaReset,
  getClaudeProviderSolidBadgeStyle,
} from "../../lib/claudeCodeUi";
import {
  formatOpenAiCompatContextShort,
  formatOpenAiCompatQuotaAccountSummary,
  formatOpenAiCompatQuotaAmount,
  formatOpenAiCompatQuotaExpiry,
  formatOpenAiCompatQuotaHeadline,
  formatOpenAiCompatQuotaReset,
  getOpenAiCompatProviderSolidBadgeStyle,
} from "../../lib/openaiCompatUi";
import {
  applyEnabledModelOrder,
  resolveClaudeProfile,
  resolveClaudeProfileModels,
  resolveOpenAiCompatProfile,
  resolveOpenAiCompatProfileModels,
} from "../../lib/defaultModel";
import { MusePanel, MuseQuotaBox, MuseSetupModal, type MuseStatusPayload } from "./MusePanel";
import {
  reconcileMuseQuotaState,
  resolveVisibleMuseQuota,
  shouldAutoRefreshMuseQuotas,
} from "./muse-quota";
import type { MuseQuotaSnapshot } from "../../lib/api";
import { api, buildApiAssetUrl } from "../../lib/api";
import { guardClickAfterDismiss } from "../../lib/click-guard";
import { cn } from "../../lib/cn";
import {
  appendDownloadParam,
  mediaBaseName,
  previewKindFromMime,
  previewKindFromName,
} from "../../lib/media";
import {
  collapseAgyModelsForPicker,
  formatOrchestratorButtonLabel,
  formatOrchestratorCompactSummary,
  isAgyOrchestratorModel,
  resolveOrchestratorAcpModel,
} from "../../lib/agy-orchestrator";
import { isAndroidApp } from "../../lib/notifications";
import { useAccountOrder } from "../../hooks/useAccountOrder";
import { usePinnedModels } from "../../hooks/usePinnedModels";
import { useProviderOrder } from "../../hooks/useProviderOrder";
import { sortItemsByAccountOrder } from "../../lib/accountOrder";
import { promotePinnedModel } from "../../lib/pinnedModels";
import { sortItemsByProviderOrder, type ProviderOrderId } from "../../lib/providerOrder";
import { AgyOrchestratorConfigPanel } from "../AgyOrchestratorConfigPanel";
import { ModalShell } from "../ModalShell";
import type { RuntimeProviderTab, SettingsDomainSubTab, SettingsTab } from "../SettingsModal";
import type { NotifyFn } from "../ToastViewport";
import { Button, TOOLBAR_BTN } from "../ui/Button";
import { OverflowTooltip } from "../ui/OverflowTooltip";
import {
  AgyAccountQuotaCircles,
  CodexAccountQuotaCircles,
  GatewayProfileQuotaCircle,
  MuseAccountQuotaCircle,
} from "../ui/QuotaCircle";
import { TabRail } from "../ui/TabRail";
import { CameraCaptureModal } from "./CameraCaptureModal";
import { formatBytes, formatRelativeAgo } from "./formatters";
import type { PreviewImageItem } from "./ImagePreviewModal";
import { extractUserPromptHistory, stepPromptHistory } from "./input-history";
import { SlashTokenInput, type SlashTokenInputHandle } from "./SlashTokenInput";

export interface ChatComposerProps {
  session: SessionDetail;
  isMobile?: boolean;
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
  museStatus?: MuseStatusPayload | null;
  onRefreshMuseStatus?: () => void;
  nightDiscountActive: boolean;
  isRunning: boolean;
  isSubmitting: boolean;
  isCompacting: boolean;
  draft: string;
  attachedContext: AttachedContext[];
  pendingFiles: PendingUploadFile[];
  queue?: QueuedMessage[];
  pendingSendNow?: SendNowPendingState | null;
  onSendQueuedNow?: (messageId: string, opts?: { force?: boolean }) => void;
  onRemoveQueued?: (messageId: string) => void;
  onEditQueued?: (msg: QueuedMessage) => void;
  onDraftChange: (v: string) => void;
  onRemoveContext: (idx: number) => void;
  onAddFiles: (files: File[]) => void;
  onRemovePendingFile: (fileId: string) => void;
  onUpdatePrefs: (patch: {
    adapterId?: AdapterId;
    accountId?: string | null;
    model?: string;
    thinkingLevel?: string | null;
    permissionMode?: PermissionMode;
    projectId?: string | null;
  }) => void | Promise<boolean | void>;
  onSend: (
    prompt: string,
    opts: {
      adapterId: AdapterId;
      accountId?: string | null;
      model: string;
      thinkingLevel?: string | null;
      permissionMode: PermissionMode;
    },
  ) => void;
  onAbort: () => void;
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
  onPreviewImages: (images: PreviewImageItem[], index: number) => void;
  onNotify: NotifyFn;
  excludeMuse?: boolean;
  hidePermissionPicker?: boolean;
  topSlot?: ReactNode;
  placeholderOverride?: string;
}

function normalizeComposerAdapter(id: AdapterId): AdapterId {
  if (id === "muse") return "muse";
  if (id === "agy-acp") return "agy-acp";
  if (id === "codex-openai") return "codex-openai";
  if (id === "claude-code") return "claude-code";
  return "codex";
}

type SubagentModelTarget =
  | { mode: "inherit" }
  | {
      mode: "explicit";
      adapterId: "agy-acp" | "codex-openai" | "claude-code" | "codex" | "muse";
      accountId?: string;
      accountLabel?: string;
      model: string;
      modelLabel: string;
      thinkingLevel?: string | null;
    };

function isSubagentSlashItem(item: SlashCommandItem): boolean {
  const cmd = item.command.toLowerCase();
  return (
    cmd === "/subagent" ||
    cmd === "/sub" ||
    (item.aliases ?? []).some((a) => a.toLowerCase() === "subagent")
  );
}

function hasSubagentSlashToken(text: string): boolean {
  return /(?:^|\s)\/(?:subagent|sub)(?=\s|$|[.,!?;:])/i.test(text);
}

function formatSubagentTargetDirective(target: SubagentModelTarget): string {
  if (target.mode === "inherit") {
    return "[Subagent target selected in UI: inherit parent session provider/model/account/thinkingLevel — omit adapterId, model, accountId in studio_subagent:spawn_subagent]";
  }
  const parts = [`adapterId="${target.adapterId}"`];
  if (target.accountId) parts.push(`accountId="${target.accountId}"`);
  parts.push(`model="${target.model}"`);
  if (target.thinkingLevel) parts.push(`thinkingLevel="${target.thinkingLevel}"`);
  return `[Subagent target selected in UI: ${parts.join(", ")} — pass these exact values to studio_subagent:spawn_subagent]`;
}

export const MUSE_PERMISSION_MODES: Array<{
  id: PermissionMode;
  label: string;
  desc: string;
  icon: typeof Shield;
  tone: string;
}> = [
  {
    id: "plan",
    label: "Read-only",
    desc: "Chỉ đọc file & điều phối subagent, không sửa code",
    icon: Lock,
    tone: "text-zinc-300",
  },
  {
    id: "acceptEdits",
    label: "Sandbox",
    desc: "Tự sửa/xoá file & chạy npm/pnpm trong Docker không mạng",
    icon: Shield,
    tone: "text-amber-200/80",
  },
];

export const SANDBOX_MODES: Array<{
  id: PermissionMode;
  label: string;
  desc: string;
  icon: typeof Shield;
  tone: string;
}> = [
  {
    id: "plan",
    label: "Read-only",
    desc: "Chỉ đọc file & tìm kiếm, không sửa code",
    icon: Lock,
    tone: "text-zinc-300",
  },
  {
    id: "acceptEdits",
    label: "Workspace",
    desc: "Sửa file trong dự án & chạy lệnh có mạng (khóa ghi ngoài dự án)",
    icon: Shield,
    tone: "text-amber-200/80",
  },
  {
    id: "bypassPermissions",
    label: "Full access",
    desc: "Tắt sandbox, toàn quyền đọc/ghi máy & shell",
    icon: ShieldAlert,
    tone: "text-amber-300/90",
  },
];

export const AGY_PERMISSION_MODES: Array<{
  id: PermissionMode;
  acpValue?: string;
  label: string;
  desc: string;
  icon: typeof Shield;
  tone: string;
}> = [
  {
    id: "plan",
    acpValue: "plan",
    label: "Plan",
    desc: "Phân tích & lập kế hoạch trước khi sửa code hoặc chạy lệnh",
    icon: Lock,
    tone: "text-zinc-300",
  },
  {
    id: "default",
    acpValue: "default",
    label: "Default",
    desc: "Hỏi xác nhận trước khi sửa file & chạy lệnh theo cấu hình",
    icon: Shield,
    tone: "text-zinc-300",
  },
  {
    id: "acceptEdits",
    acpValue: "accept-edits",
    label: "Accept edits",
    desc: "Tự động duyệt sửa file trong workspace, hỏi khi chạy lệnh",
    icon: Pencil,
    tone: "text-coastal-300",
  },
  {
    id: "auto",
    acpValue: "auto",
    label: "Auto",
    desc: "Tự động duyệt sửa file & lệnh an toàn (sandbox); hỏi trước hành động rủi ro",
    icon: Sparkles,
    tone: "text-amber-200/90",
  },
  {
    id: "bypassPermissions",
    label: "Turbo",
    desc: "Tự động chạy mọi lệnh & sửa file không hỏi xác nhận (không sandbox)",
    icon: Zap,
    tone: "text-amber-300",
  },
];

function formatQuotaReset(resetTime?: string): string | null {
  if (!resetTime) return null;
  const targetMs = Date.parse(resetTime);
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - Date.now();
  if (diffMs <= 0) return "soon";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `in ${Math.max(1, mins)}m`;
  const hours = Math.floor(diffMs / 3_600_000);
  const remMins = Math.floor((diffMs % 3_600_000) / 60_000);
  if (hours < 24) return remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
  const days = Math.floor(diffMs / 86_400_000);
  const remHours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  return remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

function shortQuotaWindowLabel(bucket: { id: string; name: string; window?: string }): string {
  const win = (bucket.window ?? "").toLowerCase();
  const combined = `${bucket.id} ${bucket.name}`.toLowerCase();
  if (win === "5h" || combined.includes("5h") || combined.includes("five hour")) return "5h";
  if (win === "weekly" || combined.includes("weekly")) return "Weekly";
  return bucket.window || bucket.name;
}

function ProviderLogo({ src, className }: { src: string; className: string }) {
  if (src === chatGptLogo) {
    return (
      <span
        aria-hidden="true"
        className={cn("inline-block bg-current", className)}
        style={{
          mask: `url("${src}") center / contain no-repeat`,
          WebkitMask: `url("${src}") center / contain no-repeat`,
        }}
      />
    );
  }
  return <img width={16} height={16} aria-hidden="true" src={src} alt="" className={className} />;
}

function InlineEffortSelect({
  value,
  options,
  selected,
  disabled = false,
  ariaLabel,
  onChange,
}: {
  value: string;
  options: Array<{ value: string; name: string; description?: string }>;
  selected: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: (nextValue: string) => void;
}) {
  return (
    <div
      className={cn(
        "relative inline-flex items-center rounded-full border transition-colors focus-within:ring-2 focus-within:ring-agy-accent/40",
        selected
          ? "border-white/[0.1] bg-white/[0.06] text-coastal-300 hover:bg-white/[0.11] hover:border-white/[0.16]"
          : "border-transparent bg-transparent text-zinc-400 hover:border-white/[0.09] hover:bg-white/[0.07] hover:text-zinc-200",
        disabled && "pointer-events-none",
      )}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <select
        aria-label={ariaLabel}
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="appearance-none bg-transparent pl-2 pr-5 h-[26px] md:h-[22px] text-[11px] font-medium text-current cursor-pointer focus:outline-none [color-scheme:dark] disabled:cursor-not-allowed"
      >
        {options.map((level) => (
          <option
            key={level.value}
            value={level.value}
            title={level.description}
            className="bg-agy-surface text-zinc-100"
          >
            {level.name}
          </option>
        ))}
      </select>
      <ChevronDown aria-hidden="true" className="w-3 h-3 pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 opacity-70" />
    </div>
  );
}

export const ChatComposer = memo(function ChatComposer({
  session,
  isMobile = false,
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
  claudeCodeStatus,
  claudeCodeStatusLoading = false,
  onRefreshClaudeCodeStatus,
  claudeCodeQuotaLoading = false,
  onRefreshClaudeCodeQuota,
  openAiCompatStatus,
  openAiCompatStatusLoading = false,
  onRefreshOpenAiCompatStatus,
  openAiCompatQuotaLoading = false,
  onRefreshOpenAiCompatQuota,
  museStatus: museStatusProp = null,
  onRefreshMuseStatus,
  nightDiscountActive,
  isRunning,
  isSubmitting,
  isCompacting,
  draft,
  attachedContext = [],
  pendingFiles = [],
  queue = [],
  pendingSendNow = null,
  onSendQueuedNow,
  onRemoveQueued,
  onEditQueued,
  onDraftChange,
  onRemoveContext,
  onAddFiles,
  onRemovePendingFile,
  onUpdatePrefs,
  onSend,
  onAbort,
  onOpenAddProject,
  onOpenSettings,
  onOpenExtensionsSettings,
  slashCommands = [],
  slashCommandsLoading = false,
  slashCommandsError,
  onSlashPaletteOpen,
  onPreviewImages,
  onNotify,
  excludeMuse = false,
  hidePermissionPicker = false,
  topSlot,
  placeholderOverride,
}: ChatComposerProps) {
  const [adapterId, setAdapterId] = useState<AdapterId>(
    normalizeComposerAdapter(session.adapterId),
  );
  const [accountId, setAccountId] = useState<string | undefined>(session.accountId);
  const [model, setModel] = useState<string>(session.model);
  const [thinkingLevel, setThinkingLevel] = useState<string | undefined>(session.thinkingLevel);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(session.permissionMode);
  const [openMenu, setOpenMenu] = useState<
    "model" | "subagent-model" | "mode" | "project" | "attach" | null
  >(null);
  const isSubagentPicker = openMenu === "subagent-model";
  const isModelModalOpen = openMenu === "model" || openMenu === "subagent-model";
  const [modelTab, setModelTab] = useState<AdapterId>("codex");
  const providerOrder = useProviderOrder();
  const { accountOrderByProvider } = useAccountOrder();
  const { pinnedModels } = usePinnedModels();
  const [composerFocused, setComposerFocused] = useState(false);
  const prefersReducedMotion = usePrefersReducedMotion();
  const sendMetalRef = useRef<HTMLDivElement>(null);
  useMetalBend(sendMetalRef);

  const [subagentTarget, setSubagentTarget] = useState<SubagentModelTarget | null>(null);
  const subagentReturnCaretRef = useRef<number | null>(null);
  const [subagentCodexAccountId, setSubagentCodexAccountId] = useState<string | undefined>(undefined);
  const [subagentAgyAccountId, setSubagentAgyAccountId] = useState<string | undefined>(undefined);
  const [subagentClaudeProfileId, setSubagentClaudeProfileId] = useState<string | undefined>(
    undefined,
  );
  const [subagentOpenAiCompatProfileId, setSubagentOpenAiCompatProfileId] = useState<
    string | undefined
  >(undefined);
  const [subagentMuseAccountId, setSubagentMuseAccountId] = useState<string | undefined>(undefined);
  const [orchestratorConfigOpen, setOrchestratorConfigOpen] = useState(false);
  const [claudeSearch, setClaudeSearch] = useState("");
  const [openAiCompatSearch, setOpenAiCompatSearch] = useState("");

  const dismissEditorKeyboard = () => {
    editorRef.current?.blur();
    const active = document.activeElement;
    if (active instanceof HTMLElement) {
      active.blur();
    }
  };

  // Restore after the picker closes and the model chip has been committed.
  useLayoutEffect(() => {
    if (isSubagentPicker || subagentReturnCaretRef.current === null) return;
    const caret = subagentReturnCaretRef.current;
    subagentReturnCaretRef.current = null;
    editorRef.current?.focusAndSetCaret(caret);
  }, [isSubagentPicker]);

  useEffect(() => {
    if (!isModelModalOpen) {
      setOrchestratorConfigOpen(false);
      setClaudeSearch("");
      setOpenAiCompatSearch("");
      return;
    }
    dismissEditorKeyboard();
    const raf = window.requestAnimationFrame(() => dismissEditorKeyboard());
    return () => window.cancelAnimationFrame(raf);
  }, [isModelModalOpen]);

  const [pickerNowMs, setPickerNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!isModelModalOpen) return;
    setPickerNowMs(Date.now());
    const timer = window.setInterval(() => setPickerNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [isModelModalOpen]);

  useEffect(() => {
    setSubagentTarget(null);
    setSubagentCodexAccountId(undefined);
    setSubagentAgyAccountId(undefined);
    setSubagentClaudeProfileId(undefined);
    setSubagentOpenAiCompatProfileId(undefined);
    setSubagentMuseAccountId(undefined);
  }, [session.id]);

  useEffect(() => {
    if (subagentTarget && !hasSubagentSlashToken(draft)) {
      setSubagentTarget(null);
    }
  }, [draft, subagentTarget]);
  const [dragActive, setDragActive] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashHighlightIdx, setSlashHighlightIdx] = useState(0);
  const [queueCollapsed, setQueueCollapsed] = useState(false);

  const onAddFilesRef = useRef(onAddFiles);
  onAddFilesRef.current = onAddFiles;
  const nativeImageEnabledRef = useRef(!isSubmitting && !isCompacting);
  nativeImageEnabledRef.current = !isSubmitting && !isCompacting;

  // Nhận ảnh trực tiếp từ Android (Gboard/Samsung dán inline hoặc Android Share Sheet).
  useEffect(() => {
    if (!isAndroidApp()) return;
    const onNativeImage = (e: Event) => {
      if (!nativeImageEnabledRef.current) return;
      const file = nativeDetailToFile((e as CustomEvent<unknown>).detail);
      if (file) onAddFilesRef.current([file]);
    };
    window.addEventListener("studio-native-image", onNativeImage);
    window.TokenStudioAndroid?.onWebImageBridgeReady?.();
    return () => {
      window.removeEventListener("studio-native-image", onNativeImage);
    };
  }, []);

  const editorRef = useRef<SlashTokenInputHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);

  // Direct camera capture: touch devices and the Android app open the native
  // camera through <input capture> (better optics/flash, and the WebView
  // denies getUserMedia); desktop falls back to a webcam preview modal.
  const openCamera = () => {
    setOpenMenu(null);
    const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
    if (isAndroidApp() || coarsePointer || !navigator.mediaDevices?.getUserMedia) {
      cameraInputRef.current?.click();
    } else {
      setCameraOpen(true);
    }
  };
  const composerId = useId();
  const projectMenuId = `${composerId}-project`;
  const attachMenuId = `${composerId}-attach`;
  const modeMenuId = `${composerId}-mode`;
  const providerPanelId = `${composerId}-providers`;
  const projectTriggerRef = useRef<HTMLButtonElement>(null);
  const attachTriggerRef = useRef<HTMLButtonElement>(null);
  const modeTriggerRef = useRef<HTMLButtonElement>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);
  const historyCursorRef = useRef<number | null>(null);
  const historyStashRef = useRef<string>("");

  const userPromptHistory = useMemo(
    () => extractUserPromptHistory(session.turns),
    [session.turns],
  );

  useEffect(() => {
    historyCursorRef.current = null;
    historyStashRef.current = "";
  }, [session.id]);

  const [prevSessionSync, setPrevSessionSync] = useState(
    `${session.id}:${session.adapterId}:${session.accountId ?? ""}:${session.model}:${session.thinkingLevel ?? ""}:${session.permissionMode}`,
  );
  const nextSessionSync = `${session.id}:${session.adapterId}:${session.accountId ?? ""}:${session.model}:${session.thinkingLevel ?? ""}:${session.permissionMode}`;
  if (prevSessionSync !== nextSessionSync) {
    setPrevSessionSync(nextSessionSync);
    setAdapterId(normalizeComposerAdapter(session.adapterId));
    setAccountId(session.accountId);
    setModel(session.model);
    setThinkingLevel(session.thinkingLevel);
    setPermissionMode(session.permissionMode);
  }

  // Close custom popovers on outside click (including elsewhere inside composer) or Escape
  useEffect(() => {
    if (!openMenu || isModelModalOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const activeContainer =
        openMenu === "project"
          ? projectMenuRef.current
          : openMenu === "attach"
            ? attachMenuRef.current
            : modeMenuRef.current;
      if (target && (!activeContainer || !activeContainer.contains(target))) {
        guardClickAfterDismiss();
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const trigger = openMenu === "project" ? projectTriggerRef.current
        : openMenu === "attach" ? attachTriggerRef.current : modeTriggerRef.current;
      const panelId = trigger?.getAttribute("aria-controls");
      if (panelId && document.getElementById(panelId)?.contains(document.activeElement)) {
        trigger?.focus({ preventScroll: true });
      }
      setOpenMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const isMuse = adapterId === "muse";
  const isMuseSubagentSession = isMuse && session.sessionType === "sub";
  useEffect(() => {
    if (isMuseSubagentSession && openMenu === "mode") {
      setOpenMenu(null);
    }
  }, [isMuseSubagentSession, openMenu]);
  const isAgyAcp = adapterId === "agy-acp";
  const isCodexOpenAi = adapterId === "codex-openai";
  const isClaudeCode = adapterId === "claude-code";
  const isTokenPlan = !isMuse && !isAgyAcp && !isCodexOpenAi && !isClaudeCode;
  const isOpenAiCompat = isTokenPlan;
  const [museSetupOpen, setMuseSetupOpen] = useState(false);
  const [museStatus, setMuseStatus] = useState<MuseStatusPayload | null>(museStatusProp);
  const [museStatusLoading, setMuseStatusLoading] = useState(false);
  const [museQuotaById, setMuseQuotaById] = useState<Record<string, MuseQuotaSnapshot | null>>({});
  const [museQuotaLoadingById, setMuseQuotaLoadingById] = useState<Record<string, boolean>>({});
  const [museQuotaErrorById, setMuseQuotaErrorById] = useState<Record<string, string | null>>({});
  const museQuotaReqSeqRef = useRef<Record<string, number>>({});
  const museStatusReqSeqRef = useRef(0);
  const museStatusRef = useRef<MuseStatusPayload | null>(museStatusProp);
  museStatusRef.current = museStatus;
  const museQuotaByIdRef = useRef<Record<string, MuseQuotaSnapshot | null>>({});
  museQuotaByIdRef.current = museQuotaById;
  const museQuotaErrorByIdRef = useRef<Record<string, string | null>>({});
  museQuotaErrorByIdRef.current = museQuotaErrorById;
  const museQuotaLoadingByIdRef = useRef<Record<string, boolean>>({});
  museQuotaLoadingByIdRef.current = museQuotaLoadingById;
  const museMountedRef = useRef(true);

  useEffect(() => {
    museMountedRef.current = true;
    return () => {
      museMountedRef.current = false;
    };
  }, []);

  const reconcileLocalMuseStatus = (next: MuseStatusPayload, bumpStatusSeq = true) => {
    if (bumpStatusSeq) museStatusReqSeqRef.current += 1;
    const prevAccounts = museStatusRef.current?.accounts ?? [];
    const reconciled = reconcileMuseQuotaState<MuseQuotaSnapshot>({
      prevAccounts,
      nextAccounts: next.accounts ?? [],
      prevQuotaById: museQuotaByIdRef.current,
      prevErrorById: museQuotaErrorByIdRef.current,
      prevLoadingById: museQuotaLoadingByIdRef.current,
      reqSeqById: museQuotaReqSeqRef.current,
    });
    museStatusRef.current = next;
    museQuotaReqSeqRef.current = reconciled.reqSeqById;
    museQuotaByIdRef.current = reconciled.quotaById;
    museQuotaErrorByIdRef.current = reconciled.errorById;
    museQuotaLoadingByIdRef.current = reconciled.loadingById;
    setMuseStatus(next);
    setMuseQuotaById(reconciled.quotaById);
    setMuseQuotaErrorById(reconciled.errorById);
    setMuseQuotaLoadingById(reconciled.loadingById);
    return reconciled.quotaById;
  };

  useEffect(() => {
    if (!museStatusProp) return;
    reconcileLocalMuseStatus(museStatusProp, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [museStatusProp]);

  const applyLocalMuseStatus = (next: MuseStatusPayload) => {
    reconcileLocalMuseStatus(next, true);
  };

  const refreshMuseQuota = (force = false, targetAccountId?: string) => {
    const resolvedId =
      targetAccountId ??
      museStatus?.defaultAccountId ??
      museStatus?.accountId ??
      museStatus?.accounts?.[0]?.id;
    if (!resolvedId) return;
    const seq = (museQuotaReqSeqRef.current[resolvedId] ?? 0) + 1;
    museQuotaReqSeqRef.current[resolvedId] = seq;
    setMuseQuotaLoadingById((prev) => ({ ...prev, [resolvedId]: true }));
    setMuseQuotaErrorById((prev) => ({ ...prev, [resolvedId]: null }));
    api
      .museQuota(force, { accountId: resolvedId })
      .then((res) => {
        if (!museMountedRef.current || museQuotaReqSeqRef.current[resolvedId] !== seq) return;
        if (res.quota) {
          setMuseQuotaById((prev) => ({ ...prev, [resolvedId]: res.quota }));
        }
        setMuseQuotaErrorById((prev) => ({
          ...prev,
          [resolvedId]: res.ok ? null : res.error || "Không tải được hạn mức Muse.",
        }));
      })
      .catch((err) => {
        if (!museMountedRef.current || museQuotaReqSeqRef.current[resolvedId] !== seq) return;
        setMuseQuotaErrorById((prev) => ({
          ...prev,
          [resolvedId]: err instanceof Error ? err.message : "Không tải được hạn mức Muse.",
        }));
      })
      .finally(() => {
        if (museMountedRef.current && museQuotaReqSeqRef.current[resolvedId] === seq) {
          setMuseQuotaLoadingById((prev) => ({ ...prev, [resolvedId]: false }));
        }
      });
  };

  const refreshAllMuseQuotas = (
    force = false,
    accountsSnapshot?: MuseStatusPayload["accounts"],
  ) => {
    const configured = (accountsSnapshot ?? museStatus?.accounts ?? []).filter(
      (a) => a.authConfigured && !a.watch?.quarantined,
    );
    if (configured.length === 0) return;
    const seqSnapshot: Record<string, number> = {};
    setMuseQuotaLoadingById((prev) => {
      const next = { ...prev };
      for (const a of configured) next[a.id] = true;
      return next;
    });
    setMuseQuotaErrorById((prev) => {
      const next = { ...prev };
      for (const a of configured) next[a.id] = null;
      return next;
    });
    for (const a of configured) {
      const seq = (museQuotaReqSeqRef.current[a.id] ?? 0) + 1;
      museQuotaReqSeqRef.current[a.id] = seq;
      seqSnapshot[a.id] = seq;
    }
    api
      .museQuota(force, { all: true })
      .then((res) => {
        if (!museMountedRef.current) return;
        if (res.quotas) {
          setMuseQuotaById((prev) => {
            const next = { ...prev };
            for (const [id, q] of Object.entries(res.quotas!)) {
              if (museQuotaReqSeqRef.current[id] !== seqSnapshot[id]) continue;
              if (q.quota) next[id] = q.quota;
            }
            return next;
          });
          setMuseQuotaErrorById((prev) => {
            const next = { ...prev };
            for (const [id, q] of Object.entries(res.quotas!)) {
              if (museQuotaReqSeqRef.current[id] !== seqSnapshot[id]) continue;
              next[id] = q.ok ? null : q.error || "Không tải được hạn mức Muse.";
            }
            return next;
          });
        }
      })
      .catch((err) => {
        if (!museMountedRef.current) return;
        const msg = err instanceof Error ? err.message : "Không tải được hạn mức Muse.";
        setMuseQuotaErrorById((prev) => {
          const next = { ...prev };
          for (const a of configured) {
            if (museQuotaReqSeqRef.current[a.id] !== seqSnapshot[a.id]) continue;
            next[a.id] = msg;
          }
          return next;
        });
      })
      .finally(() => {
        if (!museMountedRef.current) return;
        setMuseQuotaLoadingById((prev) => {
          const next = { ...prev };
          for (const a of configured) {
            if (museQuotaReqSeqRef.current[a.id] === seqSnapshot[a.id]) next[a.id] = false;
          }
          return next;
        });
      });
  };

  const refreshMuseStatus = (fetchQuotaForAccountId?: string) => {
    const statusSeq = ++museStatusReqSeqRef.current;
    setMuseStatusLoading(true);
    api
      .museStatus()
      .then((res) => {
        if (!museMountedRef.current || museStatusReqSeqRef.current !== statusSeq) return;
        const mergedQuotas = reconcileLocalMuseStatus(res, false);
        if (fetchQuotaForAccountId) {
          if (
            res.accounts.some(
              (a) =>
                a.id === fetchQuotaForAccountId &&
                a.authConfigured &&
                !a.watch?.quarantined,
            )
          ) {
            refreshMuseQuota(false, fetchQuotaForAccountId);
          }
          return;
        }
        const eligibleToRefresh = shouldAutoRefreshMuseQuotas<MuseQuotaSnapshot>(
          res.accounts,
          mergedQuotas,
          Date.now(),
        );
        if (eligibleToRefresh.length === 0) return;
        const configured = res.accounts.filter((a) => a.authConfigured && !a.watch?.quarantined);
        if (configured.length > 1) {
          refreshAllMuseQuotas(false, configured);
        } else if (configured.length === 1) {
          refreshMuseQuota(false, configured[0]!.id);
        }
      })
      .catch(() => {
        // keep prior status
      })
      .finally(() => {
        if (museMountedRef.current && museStatusReqSeqRef.current === statusSeq) {
          setMuseStatusLoading(false);
        }
      });
  };

  useEffect(() => {
    if (isModelModalOpen && modelTab === "muse") {
      refreshMuseStatus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isModelModalOpen, modelTab]);
  const lastTurn =
    session.turns.length > 0 ? session.turns[session.turns.length - 1] : undefined;
  const threadOwnerAdapter = normalizeComposerAdapter(
    session.externalSessionAdapterId ?? lastTurn?.adapterId ?? session.adapterId,
  );
  const threadOwnerAccount = session.externalSessionAccountId ?? lastTurn?.accountId;
  const viewingOtherProviderWithHistory =
    session.turnCount > 0 && normalizeComposerAdapter(modelTab) !== threadOwnerAdapter;

  const commitPrefsUpdate = (patch: Parameters<ChatComposerProps["onUpdatePrefs"]>[0]) => {
    const res = onUpdatePrefs(patch);
    if (res && typeof (res as Promise<boolean | void>).then === "function") {
      void (res as Promise<boolean | void>).then((ok) => {
        if (ok === false) {
          setAdapterId(normalizeComposerAdapter(session.adapterId));
          setAccountId(session.accountId);
          setModel(session.model);
          setThinkingLevel(session.thinkingLevel);
          setPermissionMode(session.permissionMode);
        }
      });
    }
  };

  const codexAccounts: CodexOpenAiAccountSummary[] = useMemo(
    () =>
      sortItemsByAccountOrder(
        codexOpenAiStatus?.accounts ?? [],
        accountOrderByProvider["codex-openai"],
        (a) => a.id,
      ),
    [codexOpenAiStatus?.accounts, accountOrderByProvider],
  );
  const agyAccounts: AgyAccountSummary[] = useMemo(
    () =>
      sortItemsByAccountOrder(
        agyNodeStatus?.accounts ?? [],
        accountOrderByProvider["agy-acp"],
        (a) => a.id,
      ),
    [agyNodeStatus?.accounts, accountOrderByProvider],
  );
  const museAccounts = useMemo(
    () =>
      sortItemsByAccountOrder(
        museStatus?.accounts ?? [],
        accountOrderByProvider.muse,
        (a) => a.id,
      ),
    [museStatus?.accounts, accountOrderByProvider],
  );
  const sessionMuseAccountId =
    (isMuse && accountId && museAccounts.some((a) => a.id === accountId)
      ? accountId
      : undefined) ??
    museAccounts[0]?.id ?? museStatus?.defaultAccountId ?? museStatus?.accountId ?? undefined;
  const activeMuseAccountId =
    isSubagentPicker &&
    subagentMuseAccountId &&
    museAccounts.some((a) => a.id === subagentMuseAccountId)
      ? subagentMuseAccountId
      : sessionMuseAccountId;
  const sessionMuseAccount =
    museAccounts.find((a) => a.id === sessionMuseAccountId) ?? museAccounts[0] ?? null;
  const activeMuseAccount =
    museAccounts.find((a) => a.id === activeMuseAccountId) ?? museAccounts[0] ?? null;
  const sessionCodexAccountId =
    (isCodexOpenAi && accountId && codexAccounts.some((a) => a.id === accountId)
      ? accountId
      : undefined) ??
    codexAccounts[0]?.id ?? codexOpenAiStatus?.defaultAccountId ?? codexOpenAiStatus?.accountId;
  const activeCodexAccountId =
    isSubagentPicker &&
    subagentCodexAccountId &&
    codexAccounts.some((a) => a.id === subagentCodexAccountId)
      ? subagentCodexAccountId
      : sessionCodexAccountId;
  const activeCodexAccount =
    codexAccounts.find((a) => a.id === activeCodexAccountId) ?? codexAccounts[0] ?? null;
  const sessionAgyAccountId =
    (isAgyAcp && accountId && agyAccounts.some((a) => a.id === accountId)
      ? accountId
      : undefined) ??
    agyAccounts[0]?.id ?? agyNodeStatus?.defaultAccountId ?? agyNodeStatus?.accountId;
  const activeAgyAccountId =
    isSubagentPicker &&
    subagentAgyAccountId &&
    agyAccounts.some((a) => a.id === subagentAgyAccountId)
      ? subagentAgyAccountId
      : sessionAgyAccountId;
  const activeAgyAccount =
    agyAccounts.find((a) => a.id === activeAgyAccountId) ?? agyAccounts[0] ?? null;

  const displayedCodexQuota = activeCodexAccount?.quota ??
    (codexAccounts.length <= 1 || activeCodexAccountId === codexOpenAiStatus?.accountId
      ? codexOpenAiStatus?.quota : null);
  const displayedAgyQuota = activeAgyAccount?.quota ??
    (agyAccounts.length <= 1 || activeAgyAccountId === agyNodeStatus?.accountId
      ? agyQuota : null);

  const shortAccountLabel = (
    label?: string | null,
    email?: string | null,
    fallbackId?: string,
  ): string => {
    if (label?.trim()) return label.trim();
    if (email?.trim()) {
      const at = email.indexOf("@");
      return at > 0 ? email.slice(0, at) : email;
    }
    return fallbackId === "default" || !fallbackId ? "Default" : fallbackId;
  };

  const codexOpenAiModels: CodexOpenAiModelOption[] = useMemo(() => {
    const raw =
      activeCodexAccount && activeCodexAccount.models.length > 0
        ? activeCodexAccount.models
        : (codexOpenAiStatus?.models ?? []);
    const overrides = defaultThinkingByProvider?.["codex-openai"];
    if (!overrides) return raw;
    return raw.map((m) => {
      const override = overrides[m.id]?.trim().toLowerCase();
      if (!override) return m;
      const levels = m.thinkingLevels ?? [];
      const matched = levels.find((l) => l.value.toLowerCase() === override);
      if (!matched) return m;
      return { ...m, defaultThinkingLevel: matched.value };
    });
  }, [activeCodexAccount, codexOpenAiStatus?.models, defaultThinkingByProvider]);
  const visibleCodexOpenAiModels = useMemo(
    () =>
      promotePinnedModel(
        applyEnabledModelOrder(
          codexOpenAiModels,
          enabledModelsByProvider?.["codex-openai"],
          modelOrderByProvider?.["codex-openai"] ?? undefined,
        ),
        pinnedModels["codex-openai"],
      ),
    [codexOpenAiModels, enabledModelsByProvider, modelOrderByProvider, pinnedModels],
  );
  const claudeProfiles: ClaudeCodeProfileSummary[] = useMemo(
    () =>
      sortItemsByAccountOrder(
        claudeCodeStatus?.profiles ?? [],
        accountOrderByProvider["claude-code"],
        (p) => p.id,
      ),
    [claudeCodeStatus?.profiles, accountOrderByProvider],
  );
  const sessionClaudeProfileId =
    (isClaudeCode && accountId && claudeProfiles.some((p) => p.id === accountId)
      ? accountId
      : undefined) ??
    claudeProfiles[0]?.id ?? claudeCodeStatus?.defaultProfileId ?? claudeCodeStatus?.profileId;
  const activeClaudeProfileId =
    isSubagentPicker &&
    subagentClaudeProfileId &&
    claudeProfiles.some((p) => p.id === subagentClaudeProfileId)
      ? subagentClaudeProfileId
      : sessionClaudeProfileId;
  const sessionClaudeProfile = resolveClaudeProfile(claudeCodeStatus, sessionClaudeProfileId);
  const activeClaudeProfile = resolveClaudeProfile(claudeCodeStatus, activeClaudeProfileId);
  const displayedClaudeQuota: ClaudeCodeQuota | null =
    activeClaudeProfile?.quota ??
    (claudeProfiles.length <= 1 || activeClaudeProfileId === claudeCodeStatus?.profileId
      ? (claudeCodeStatus?.quota ?? null)
      : null);

  const claudeCodeModels: ClaudeCodeModelOption[] = activeClaudeProfile
    ? resolveClaudeProfileModels(claudeCodeStatus, activeClaudeProfile.id)
    : (claudeCodeStatus?.models ?? []);
  const claudeProfileEnabledIds = activeClaudeProfile
    ? activeClaudeProfile.enabledModels
    : enabledModelsByProvider?.["claude-code"];
  const visibleClaudeCodeModels = useMemo(
    () =>
      promotePinnedModel(
        applyEnabledModelOrder(claudeCodeModels, claudeProfileEnabledIds),
        pinnedModels["claude-code"],
        { accountId: activeClaudeProfileId },
      ),
    [claudeCodeModels, claudeProfileEnabledIds, pinnedModels, activeClaudeProfileId],
  );
  const filteredVisibleClaudeModels = useMemo(() => {
    const q = claudeSearch.trim().toLowerCase();
    if (!q) return visibleClaudeCodeModels;
    return visibleClaudeCodeModels.filter(
      (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
    );
  }, [visibleClaudeCodeModels, claudeSearch]);

  const openAiCompatProfiles: OpenAiCompatProfileSummary[] = useMemo(
    () =>
      sortItemsByAccountOrder(
        openAiCompatStatus?.profiles ?? [],
        accountOrderByProvider.codex,
        (p) => p.id,
      ),
    [openAiCompatStatus?.profiles, accountOrderByProvider],
  );
  const sessionOpenAiCompatProfileId =
    (isOpenAiCompat && accountId && openAiCompatProfiles.some((p) => p.id === accountId)
      ? accountId
      : undefined) ??
    openAiCompatProfiles[0]?.id ?? openAiCompatStatus?.defaultProfileId ?? openAiCompatStatus?.profileId;
  const activeOpenAiCompatProfileId =
    isSubagentPicker &&
    subagentOpenAiCompatProfileId &&
    openAiCompatProfiles.some((p) => p.id === subagentOpenAiCompatProfileId)
      ? subagentOpenAiCompatProfileId
      : sessionOpenAiCompatProfileId;
  const sessionOpenAiCompatProfile = resolveOpenAiCompatProfile(
    openAiCompatStatus,
    sessionOpenAiCompatProfileId,
  );
  const activeOpenAiCompatProfile = resolveOpenAiCompatProfile(
    openAiCompatStatus,
    activeOpenAiCompatProfileId,
  );
  const displayedOpenAiCompatQuota: OpenAiCompatQuota | null =
    activeOpenAiCompatProfile?.quota ??
    (openAiCompatProfiles.length <= 1 ||
    activeOpenAiCompatProfileId === openAiCompatStatus?.profileId
      ? (openAiCompatStatus?.quota ?? null)
      : null);

  const openAiCompatModels: OpenAiCompatModelOption[] = useMemo(() => {
    if (activeOpenAiCompatProfile) {
      return resolveOpenAiCompatProfileModels(openAiCompatStatus, activeOpenAiCompatProfile.id);
    }
    if (openAiCompatStatus?.models && openAiCompatStatus.models.length > 0) {
      return openAiCompatStatus.models;
    }
    return models.map((m) => {
      const spec = resolveEffortSpec({
        modelId: m.id,
        engine: "codex",
        providerId: "alibaba",
      });
      return {
        id: m.id,
        label: m.label,
        vendor: m.vendor,
        tier: m.tier,
        description: m.notes,
        contextWindow: m.contextWindow,
        supportsVision: m.capabilities.includes("vision"),
        supportsReasoningEffort: spec.supported,
        thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
        ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
        nightDiscountPercent: m.nightDiscountPercent,
        source: m.source,
      };
    });
  }, [activeOpenAiCompatProfile, openAiCompatStatus, models]);

  const openAiCompatProfileEnabledIds = activeOpenAiCompatProfile
    ? activeOpenAiCompatProfile.enabledModels
    : enabledModelsByProvider?.codex;
  const visibleOpenAiCompatModels = useMemo(
    () =>
      promotePinnedModel(
        applyEnabledModelOrder(openAiCompatModels, openAiCompatProfileEnabledIds),
        pinnedModels.codex,
        { accountId: activeOpenAiCompatProfileId },
      ),
    [openAiCompatModels, openAiCompatProfileEnabledIds, pinnedModels, activeOpenAiCompatProfileId],
  );
  const filteredVisibleOpenAiCompatModels = useMemo(() => {
    const q = openAiCompatSearch.trim().toLowerCase();
    if (!q) return visibleOpenAiCompatModels;
    return visibleOpenAiCompatModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.vendor ?? "").toLowerCase().includes(q),
    );
  }, [visibleOpenAiCompatModels, openAiCompatSearch]);
  const useLiveAgyRuntime = Boolean(
    agyRuntime?.connected &&
      (!agyNodeStatus ||
        !agyNodeStatus.models.length ||
        agyRuntime.updatedAt >= agyNodeStatus.fetchedAt),
  );
  const agyAccountModelsSource =
    activeAgyAccount && activeAgyAccount.models.length > 0
      ? activeAgyAccount.models
      : (agyNodeStatus?.models ?? []);
  const agyModels: AgyNodeModelOption[] = useMemo(() => {
    const statusById = new Map(agyAccountModelsSource.map((m) => [m.id, m]));
    const overrides = defaultThinkingByProvider?.["agy-acp"];
    const liveModelOpt = useLiveAgyRuntime
      ? agyRuntime?.configOptions.find(
          (o) => o.category === "model" || o.id.toLowerCase() === "model",
        )
      : undefined;
    const liveThoughtOpt = useLiveAgyRuntime
      ? agyRuntime?.configOptions.find(
          (o) =>
            o.category === "thought_level" ||
            ["thought_level", "thinking_level", "reasoning", "effort"].includes(o.id.toLowerCase()),
        )
      : undefined;
    if (liveModelOpt?.options && liveModelOpt.options.length > 0) {
      return liveModelOpt.options.map((o) => {
        const statusMeta = statusById.get(o.value);
        const isLiveActive =
          agyRuntime?.activeModel === o.value &&
          liveThoughtOpt?.options &&
          liveThoughtOpt.options.length > 0;
        const levels = isLiveActive
          ? liveThoughtOpt!.options!
          : (statusMeta?.thinkingLevels ?? agyNodeStatus?.thinkingLevels ?? []);
        const baseDefault = isLiveActive
          ? (typeof liveThoughtOpt?.currentValue === "string"
              ? liveThoughtOpt.currentValue
              : statusMeta?.defaultThinkingLevel)
          : statusMeta?.defaultThinkingLevel;
        const override = overrides?.[o.value]?.trim().toLowerCase();
        const overrideMatch = override
          ? levels.find((l) => l.value.toLowerCase() === override)?.value
          : undefined;
        const resolvedDefault = overrideMatch ?? baseDefault;
        return {
          id: o.value,
          label: o.name,
          description: o.description ?? statusMeta?.description,
          thinkingLevels: levels,
          defaultThinkingLevel: resolvedDefault,
        };
      });
    }
    return agyAccountModelsSource.map((m) => {
      const override = overrides?.[m.id]?.trim().toLowerCase();
      if (!override) return m;
      const levels = Array.isArray(m.thinkingLevels)
        ? m.thinkingLevels
        : (agyNodeStatus?.thinkingLevels ?? []);
      const matched = levels.find((l) => l.value.toLowerCase() === override);
      if (!matched) return m;
      return { ...m, defaultThinkingLevel: matched.value };
    });
  }, [
    useLiveAgyRuntime,
    agyRuntime?.configOptions,
    agyRuntime?.activeModel,
    agyAccountModelsSource,
    defaultThinkingByProvider,
    agyNodeStatus?.thinkingLevels,
  ]);

  const visibleAgyModels = useMemo(
    () =>
      promotePinnedModel(
        applyEnabledModelOrder(agyModels, enabledModelsByProvider?.["agy-acp"], modelOrderByProvider?.["agy-acp"] ?? undefined),
        pinnedModels["agy-acp"],
        {
          matchFn: (m, pin) =>
            isAgyOrchestratorModel(pin.model)
              ? isAgyOrchestratorModel(m.id)
              : m.id === pin.model,
        },
      ),
    [agyModels, enabledModelsByProvider, modelOrderByProvider, pinnedModels],
  );

  const getModelThinkingLevels = (m?: AgyNodeModelOption | null): AcpConfigSelectOption[] => {
    if (!m) return [];
    if (Array.isArray(m.thinkingLevels)) return m.thinkingLevels;
    return agyNodeStatus?.thinkingLevels ?? [];
  };

  const resolveConfiguredThinking = (
    adapterKey: "codex" | "codex-openai" | "agy-acp" | "claude-code",
    modelId: string,
    levels: Array<{ value: string }>,
    fallback?: string,
    useGlobalOverride = true,
  ): string | undefined => {
    const override = useGlobalOverride
      ? defaultThinkingByProvider?.[adapterKey]?.[modelId]?.trim().toLowerCase()
      : undefined;
    if (override) {
      const matched = levels.find((l) => l.value.toLowerCase() === override);
      if (matched) return matched.value;
    }
    const fallbackNeedle = fallback?.trim().toLowerCase();
    if (fallbackNeedle) {
      const matchedFallback = levels.find(
        (l) => l.value.toLowerCase() === fallbackNeedle,
      );
      if (matchedFallback) return matchedFallback.value;
    }
    return undefined;
  };

  const activeAgyModelMeta = agyModels.find((m) => m.id === model);
  const activeCodexOpenAiModelMeta = codexOpenAiModels.find((m) => m.id === model);
  const activeClaudeCodeModelMeta = claudeCodeModels.find((m) => m.id === model);
  const activeOpenAiCompatModelMeta = openAiCompatModels.find((m) => m.id === model);
  const activeClaudeEffortSpec = activeClaudeCodeModelMeta
    ? toEffectiveEffortSpecFromModel(activeClaudeCodeModelMeta, {
        engine: "claude-code",
        providerId: activeClaudeProfile?.providerId ?? claudeCodeStatus?.providerId,
      })
    : null;
  const activeOpenAiCompatEffortSpec = activeOpenAiCompatModelMeta
    ? toEffectiveEffortSpecFromModel(activeOpenAiCompatModelMeta, {
        engine: "codex",
        providerId: activeOpenAiCompatProfile?.providerId ?? openAiCompatStatus?.providerId,
      })
    : null;
  const activeModelThinkingLevels: Array<{ value: string; name: string; description?: string }> =
    isAgyAcp
      ? getModelThinkingLevels(activeAgyModelMeta)
      : isCodexOpenAi
        ? (activeCodexOpenAiModelMeta?.thinkingLevels ?? [])
        : isClaudeCode
          ? (activeClaudeEffortSpec?.supported ? toEffortOptions(activeClaudeEffortSpec.levels) : [])
          : isOpenAiCompat
            ? (activeOpenAiCompatEffortSpec?.supported
                ? toEffortOptions(activeOpenAiCompatEffortSpec.levels)
                : [])
            : [];
  const activeConfiguredDefaultThinking = isAgyAcp
    ? resolveConfiguredThinking(
        "agy-acp",
        model,
        activeModelThinkingLevels,
        activeAgyModelMeta?.defaultThinkingLevel,
      )
    : isCodexOpenAi
      ? resolveConfiguredThinking(
          "codex-openai",
          model,
          activeModelThinkingLevels,
          activeCodexOpenAiModelMeta?.defaultThinkingLevel,
        )
      : isClaudeCode
        ? resolveConfiguredThinking(
            "claude-code",
            model,
            activeModelThinkingLevels,
            activeClaudeEffortSpec?.defaultLevel,
            claudeProfiles.length === 0,
          )
        : isOpenAiCompat
          ? resolveConfiguredThinking(
              "codex",
              model,
              activeModelThinkingLevels,
              activeOpenAiCompatEffortSpec?.defaultLevel,
              openAiCompatProfiles.length === 0,
            )
          : undefined;
  const agyOverrideNeedle = defaultThinkingByProvider?.["agy-acp"]?.[model]
    ?.trim()
    .toLowerCase();
  const agyHasConfiguredOverride = Boolean(
    isAgyAcp &&
      agyOverrideNeedle &&
      activeModelThinkingLevels.some((l) => l.value.toLowerCase() === agyOverrideNeedle),
  );
  const rawThinkingValue = isAgyAcp
    ? (thinkingLevel ??
      (useLiveAgyRuntime && agyRuntime?.activeModel === model && !agyHasConfiguredOverride
        ? agyRuntime?.activeThinkingLevel
        : undefined) ??
      activeConfiguredDefaultThinking ??
      agyNodeStatus?.defaultThinkingLevel ??
      activeModelThinkingLevels[0]?.value)
    : isCodexOpenAi
      ? (thinkingLevel ??
        activeConfiguredDefaultThinking ??
        activeModelThinkingLevels[0]?.value)
      : isClaudeCode
        ? (thinkingLevel ??
          activeConfiguredDefaultThinking ??
          activeModelThinkingLevels[0]?.value)
        : isOpenAiCompat
          ? (thinkingLevel ??
            activeConfiguredDefaultThinking ??
            activeModelThinkingLevels[0]?.value)
          : undefined;
  const activeThinkingValue =
    activeModelThinkingLevels.length > 0
      ? (activeModelThinkingLevels.find((t) => t.value === rawThinkingValue)?.value ??
         activeConfiguredDefaultThinking ??
         activeModelThinkingLevels[0]?.value)
      : undefined;
  const activeThinkingLabel = activeThinkingValue
    ? (activeModelThinkingLevels.find((t) => t.value === activeThinkingValue)?.name ??
       activeThinkingValue)
    : undefined;

  const selectAgyModel = (
    targetModel: AgyNodeModelOption,
    chosenThinking?: string,
    overrideAccountId?: string,
  ) => {
    const levels = getModelThinkingLevels(targetModel);
    const defaultEffort = resolveConfiguredThinking(
      "agy-acp",
      targetModel.id,
      levels,
      targetModel.defaultThinkingLevel,
    );
    const switchingModel = !isAgyAcp || targetModel.id !== model;
    const nextThinking =
      levels.length === 0
        ? null
        : (chosenThinking && levels.some((l) => l.value === chosenThinking)
            ? chosenThinking
            : switchingModel
              ? (defaultEffort ??
                 levels.find((l) => l.value === "high")?.value ??
                 levels[0]?.value)
              : thinkingLevel && levels.some((l) => l.value === thinkingLevel)
                ? thinkingLevel
                : (defaultEffort ??
                   levels.find((l) => l.value === "high")?.value ??
                   levels[0]?.value)) ?? null;
    const nextAccountId = overrideAccountId ?? activeAgyAccountId;
    if (isSubagentPicker) {
      const targetAcc = agyAccounts.find((a) => a.id === nextAccountId) ?? activeAgyAccount;
      setSubagentTarget({
        mode: "explicit",
        adapterId: "agy-acp",
        ...(nextAccountId ? { accountId: nextAccountId } : {}),
        ...(targetAcc ? { accountLabel: shortAccountLabel(targetAcc.label, targetAcc.email, targetAcc.id) } : {}),
        model: targetModel.id,
        modelLabel: targetModel.label,
        thinkingLevel: nextThinking,
      });
      setOpenMenu(null);
      return;
    }
    setAdapterId("agy-acp");
    setAccountId(nextAccountId);
    setModel(targetModel.id);
    setThinkingLevel(nextThinking ?? undefined);
    commitPrefsUpdate({
      adapterId: "agy-acp",
      accountId: nextAccountId ?? null,
      model: targetModel.id,
      thinkingLevel: nextThinking,
    });
    setOpenMenu(null);
  };

  const handleComposerUpdateOrchestrator = async (patch: AgyOrchestratorUpdateBody) => {
    if (!onUpdateAgyOrchestrator) return;
    await onUpdateAgyOrchestrator(patch);
    if (isAgyAcp && isAgyOrchestratorModel(model) && patch.planner !== undefined) {
      const nextConfig = {
        planner: patch.planner,
        executor: patch.executor ?? agyNodeStatus?.orchestrator?.executor ?? "",
      };
      const target = resolveOrchestratorAcpModel(agyModels, nextConfig, model);
      if (target && target.id !== model) {
        setModel(target.id);
        commitPrefsUpdate({
          adapterId: "agy-acp",
          accountId: sessionAgyAccountId ?? null,
          model: target.id,
          thinkingLevel: null,
        });
      }
    }
  };

  const switchAgyAccount = (acc: AgyAccountSummary) => {
    if (isSubagentPicker) {
      setSubagentAgyAccountId(acc.id);
      if (
        !acc.quota ||
        !acc.quota.available ||
        Date.now() - acc.quota.fetchedAt >= 5 * 60_000
      ) {
        onRefreshAgyQuota?.(false, acc.id);
      }
      return;
    }
    const rawAccModels = promotePinnedModel(applyEnabledModelOrder(
      acc.models.length > 0 ? acc.models : agyModels, enabledModelsByProvider?.["agy-acp"],
      modelOrderByProvider?.["agy-acp"] ?? undefined), pinnedModels["agy-acp"]);
    if (!rawAccModels.length) return;
    const agyOverrides = defaultThinkingByProvider?.["agy-acp"];
    const accModels = rawAccModels.map((m) => {
      const override = agyOverrides?.[m.id]?.trim().toLowerCase();
      if (!override) return m;
      const levels = Array.isArray(m.thinkingLevels)
        ? m.thinkingLevels
        : (acc.thinkingLevels ?? agyNodeStatus?.thinkingLevels ?? []);
      const matched = levels.find((l) => l.value.toLowerCase() === override);
      if (!matched) return m;
      return { ...m, defaultThinkingLevel: matched.value };
    });
    const keptModel =
      isAgyAcp && accModels.some((m) => m.id === model)
        ? accModels.find((m) => m.id === model)
        : accModels[0];
    const nextModelId = keptModel?.id ?? model;
    const levels = keptModel
      ? Array.isArray(keptModel.thinkingLevels)
        ? keptModel.thinkingLevels
        : (acc.thinkingLevels ?? agyNodeStatus?.thinkingLevels ?? [])
      : [];
    const defaultEffort = resolveConfiguredThinking(
      "agy-acp",
      nextModelId,
      levels,
      keptModel?.defaultThinkingLevel ?? acc.defaultThinkingLevel,
    );
    const nextThinking =
      levels.length === 0
        ? null
        : (isAgyAcp &&
          nextModelId === model &&
          thinkingLevel &&
          levels.some((l) => l.value === thinkingLevel)
            ? thinkingLevel
            : (defaultEffort ??
               levels.find((l) => l.value === "high")?.value ??
               levels[0]?.value)) ?? null;
    setAdapterId("agy-acp");
    setAccountId(acc.id);
    if (nextModelId) setModel(nextModelId);
    setThinkingLevel(nextThinking ?? undefined);
    commitPrefsUpdate({
      adapterId: "agy-acp",
      accountId: acc.id,
      ...(nextModelId ? { model: nextModelId } : {}),
      thinkingLevel: nextThinking,
    });
    if (
      !acc.quota ||
      !acc.quota.available ||
      Date.now() - acc.quota.fetchedAt >= 5 * 60_000
    ) {
      onRefreshAgyQuota?.(false, acc.id);
    }
  };

  const selectCodexOpenAiModel = (
    targetModel: CodexOpenAiModelOption,
    chosenEffort?: string,
    overrideAccountId?: string,
  ) => {
    const levels = targetModel.thinkingLevels ?? [];
    const defaultEffort = resolveConfiguredThinking(
      "codex-openai",
      targetModel.id,
      levels,
      targetModel.defaultThinkingLevel,
    );
    const switchingModel = !isCodexOpenAi || targetModel.id !== model;
    const nextThinking =
      levels.length === 0
        ? null
        : (chosenEffort && levels.some((l) => l.value === chosenEffort)
            ? chosenEffort
            : switchingModel
              ? (defaultEffort ??
                 levels.find((l) => l.value === "medium")?.value ??
                 levels[0]?.value)
              : thinkingLevel && levels.some((l) => l.value === thinkingLevel)
                ? thinkingLevel
                : (defaultEffort ??
                   levels.find((l) => l.value === "medium")?.value ??
                   levels[0]?.value)) ?? null;
    const nextPerm =
      permissionMode === "default" ||
      permissionMode === "auto" ||
      permissionMode === "dontAsk"
        ? "acceptEdits"
        : undefined;
    const nextAccountId = overrideAccountId ?? activeCodexAccountId;
    if (isSubagentPicker) {
      const targetAcc = codexAccounts.find((a) => a.id === nextAccountId) ?? activeCodexAccount;
      setSubagentTarget({
        mode: "explicit",
        adapterId: "codex-openai",
        ...(nextAccountId ? { accountId: nextAccountId } : {}),
        ...(targetAcc
          ? { accountLabel: shortAccountLabel(targetAcc.label, targetAcc.account?.email, targetAcc.id) }
          : {}),
        model: targetModel.id,
        modelLabel: targetModel.label,
        thinkingLevel: nextThinking,
      });
      setOpenMenu(null);
      return;
    }
    setAdapterId("codex-openai");
    setAccountId(nextAccountId);
    setModel(targetModel.id);
    setThinkingLevel(nextThinking ?? undefined);
    if (nextPerm) setPermissionMode(nextPerm);
    commitPrefsUpdate({
      adapterId: "codex-openai",
      accountId: nextAccountId ?? null,
      model: targetModel.id,
      thinkingLevel: nextThinking,
      ...(nextPerm ? { permissionMode: nextPerm } : {}),
    });
    setOpenMenu(null);
  };

  const switchCodexAccount = (acc: CodexOpenAiAccountSummary) => {
    if (isSubagentPicker) {
      setSubagentCodexAccountId(acc.id);
      if (!acc.quota || !acc.quota.available) {
        onRefreshCodexOpenAiQuota?.(false, acc.id);
      }
      return;
    }
    const rawAccModels = promotePinnedModel(applyEnabledModelOrder(
      acc.models.length > 0 ? acc.models : codexOpenAiModels, enabledModelsByProvider?.["codex-openai"],
      modelOrderByProvider?.["codex-openai"] ?? undefined), pinnedModels["codex-openai"]);
    if (!rawAccModels.length) return;
    const codexOverrides = defaultThinkingByProvider?.["codex-openai"];
    const accModels = rawAccModels.map((m) => {
      const override = codexOverrides?.[m.id]?.trim().toLowerCase();
      if (!override) return m;
      const levels = m.thinkingLevels ?? [];
      const matched = levels.find((l) => l.value.toLowerCase() === override);
      if (!matched) return m;
      return { ...m, defaultThinkingLevel: matched.value };
    });
    const keptModel =
      isCodexOpenAi && accModels.some((m) => m.id === model)
        ? accModels.find((m) => m.id === model)
        : accModels[0];
    const nextModelId = keptModel?.id ?? model;
    const levels = keptModel?.thinkingLevels ?? [];
    const defaultEffort = resolveConfiguredThinking(
      "codex-openai",
      nextModelId,
      levels,
      keptModel?.defaultThinkingLevel,
    );
    const nextThinking =
      levels.length === 0
        ? null
        : (isCodexOpenAi &&
          nextModelId === model &&
          thinkingLevel &&
          levels.some((l) => l.value === thinkingLevel)
            ? thinkingLevel
            : (defaultEffort ??
               levels.find((l) => l.value === "medium")?.value ??
               levels[0]?.value)) ?? null;
    const nextPerm =
      permissionMode === "default" ||
      permissionMode === "auto" ||
      permissionMode === "dontAsk"
        ? "acceptEdits"
        : undefined;
    setAdapterId("codex-openai");
    setAccountId(acc.id);
    if (nextModelId) setModel(nextModelId);
    setThinkingLevel(nextThinking ?? undefined);
    if (nextPerm) setPermissionMode(nextPerm);
    commitPrefsUpdate({
      adapterId: "codex-openai",
      accountId: acc.id,
      ...(nextModelId ? { model: nextModelId } : {}),
      thinkingLevel: nextThinking,
      ...(nextPerm ? { permissionMode: nextPerm } : {}),
    });
    if (!acc.quota || !acc.quota.available) {
      onRefreshCodexOpenAiQuota?.(false, acc.id);
    }
  };

  const selectClaudeCodeModel = (
    targetModel: ClaudeCodeModelOption,
    chosenEffort?: string,
    overrideProfileId?: string,
  ) => {
    const nextAccountId = overrideProfileId ?? activeClaudeProfileId ?? null;
    const targetProfile = overrideProfileId
      ? resolveClaudeProfile(claudeCodeStatus, overrideProfileId)
      : activeClaudeProfile;
    const effortSpec = toEffectiveEffortSpecFromModel(targetModel, {
      engine: "claude-code",
      providerId: targetProfile?.providerId ?? claudeCodeStatus?.providerId,
    });
    const levels = effortSpec.supported ? toEffortOptions(effortSpec.levels) : [];
    const defaultEffort = resolveConfiguredThinking(
      "claude-code",
      targetModel.id,
      levels,
      effortSpec.defaultLevel,
      claudeProfiles.length === 0,
    );
    const switchingModel = !isClaudeCode || targetModel.id !== model;
    const nextThinking =
      levels.length === 0
        ? null
        : (chosenEffort && levels.some((l) => l.value === chosenEffort)
            ? chosenEffort
            : switchingModel
              ? (defaultEffort ??
                 levels.find((l) => l.value === "medium")?.value ??
                 levels[0]?.value)
              : thinkingLevel && levels.some((l) => l.value === thinkingLevel)
                ? thinkingLevel
                : (defaultEffort ??
                   levels.find((l) => l.value === "medium")?.value ??
                   levels[0]?.value)) ?? null;
    const nextPerm =
      permissionMode === "default" ||
      permissionMode === "auto" ||
      permissionMode === "dontAsk"
        ? "acceptEdits"
        : undefined;
    if (isSubagentPicker) {
      setSubagentTarget({
        mode: "explicit",
        adapterId: "claude-code",
        ...(nextAccountId ? { accountId: nextAccountId } : {}),
        ...(targetProfile?.label ? { accountLabel: targetProfile.label } : {}),
        model: targetModel.id,
        modelLabel: targetModel.label,
        thinkingLevel: nextThinking,
      });
      setOpenMenu(null);
      return;
    }
    setAdapterId("claude-code");
    setAccountId(nextAccountId ?? undefined);
    setModel(targetModel.id);
    setThinkingLevel(nextThinking ?? undefined);
    if (nextPerm) setPermissionMode(nextPerm);
    commitPrefsUpdate({
      adapterId: "claude-code",
      accountId: nextAccountId,
      model: targetModel.id,
      thinkingLevel: nextThinking,
      ...(nextPerm ? { permissionMode: nextPerm } : {}),
    });
    setOpenMenu(null);
  };

  const switchClaudeProfile = (profile: ClaudeCodeProfileSummary) => {
    if (isSubagentPicker) {
      setSubagentClaudeProfileId(profile.id);
      if (profile.configured && (!profile.quota || (!profile.quota.available && !profile.quota.unsupported))) {
        onRefreshClaudeCodeQuota?.(false, profile.id);
      }
      return;
    }
    const profModels = applyEnabledModelOrder(profile.models ?? [], profile.enabledModels);
    const keptModel = (isClaudeCode && profModels.find(m => m.id === model)) || profModels[0];
    if (!keptModel) return;
    const nextModelId = keptModel?.id ?? profile.defaultModel ?? model;
    const effortSpec = keptModel
      ? toEffectiveEffortSpecFromModel(keptModel, {
          engine: "claude-code",
          providerId: profile.providerId,
        })
      : null;
    const levels = effortSpec?.supported ? toEffortOptions(effortSpec.levels) : [];
    const defaultEffort = resolveConfiguredThinking(
      "claude-code",
      nextModelId,
      levels,
      effortSpec?.defaultLevel,
      claudeProfiles.length === 0,
    );
    const nextThinking =
      levels.length === 0
        ? null
        : (isClaudeCode &&
          nextModelId === model &&
          thinkingLevel &&
          levels.some((l) => l.value === thinkingLevel)
            ? thinkingLevel
            : (defaultEffort ??
               levels.find((l) => l.value === "medium")?.value ??
               levels[0]?.value)) ?? null;
    const nextPerm =
      permissionMode === "default" ||
      permissionMode === "auto" ||
      permissionMode === "dontAsk"
        ? "acceptEdits"
        : undefined;
    setAdapterId("claude-code");
    setAccountId(profile.id);
    if (nextModelId) setModel(nextModelId);
    setThinkingLevel(nextThinking ?? undefined);
    if (nextPerm) setPermissionMode(nextPerm);
    commitPrefsUpdate({
      adapterId: "claude-code",
      accountId: profile.id,
      ...(nextModelId ? { model: nextModelId } : {}),
      thinkingLevel: nextThinking,
      ...(nextPerm ? { permissionMode: nextPerm } : {}),
    });
    if (profile.configured && (!profile.quota || (!profile.quota.available && !profile.quota.unsupported))) {
      onRefreshClaudeCodeQuota?.(false, profile.id);
    }
  };

  const selectOpenAiCompatModel = (
    targetModel: OpenAiCompatModelOption,
    chosenEffort?: string,
    overrideProfileId?: string,
  ) => {
    const nextAccountId = overrideProfileId ?? activeOpenAiCompatProfileId ?? null;
    const targetProfile = overrideProfileId
      ? resolveOpenAiCompatProfile(openAiCompatStatus, overrideProfileId)
      : activeOpenAiCompatProfile;
    const effortSpec = toEffectiveEffortSpecFromModel(targetModel, {
      engine: "codex",
      providerId: targetProfile?.providerId ?? openAiCompatStatus?.providerId,
    });
    const levels = effortSpec.supported ? toEffortOptions(effortSpec.levels) : [];
    const defaultEffort = resolveConfiguredThinking(
      "codex",
      targetModel.id,
      levels,
      effortSpec.defaultLevel,
      openAiCompatProfiles.length === 0,
    );
    const switchingModel = !isOpenAiCompat || targetModel.id !== model;
    const nextThinking =
      levels.length === 0
        ? null
        : (chosenEffort && levels.some((l) => l.value === chosenEffort)
            ? chosenEffort
            : switchingModel
              ? (defaultEffort ??
                 levels.find((l) => l.value === "medium")?.value ??
                 levels[0]?.value)
              : thinkingLevel && levels.some((l) => l.value === thinkingLevel)
                ? thinkingLevel
                : (defaultEffort ??
                   levels.find((l) => l.value === "medium")?.value ??
                   levels[0]?.value)) ?? null;
    const nextPerm =
      permissionMode === "default" ||
      permissionMode === "auto" ||
      permissionMode === "dontAsk"
        ? "acceptEdits"
        : undefined;
    if (isSubagentPicker) {
      setSubagentTarget({
        mode: "explicit",
        adapterId: "codex",
        ...(nextAccountId ? { accountId: nextAccountId } : {}),
        ...(targetProfile?.label ? { accountLabel: targetProfile.label } : {}),
        model: targetModel.id,
        modelLabel: targetModel.label,
        thinkingLevel: nextThinking,
      });
      setOpenMenu(null);
      return;
    }
    setAdapterId("codex");
    setAccountId(nextAccountId ?? undefined);
    setModel(targetModel.id);
    setThinkingLevel(nextThinking ?? undefined);
    if (nextPerm) setPermissionMode(nextPerm);
    commitPrefsUpdate({
      adapterId: "codex",
      accountId: nextAccountId,
      model: targetModel.id,
      thinkingLevel: nextThinking,
      ...(nextPerm ? { permissionMode: nextPerm } : {}),
    });
    setOpenMenu(null);
  };

  const switchOpenAiCompatProfile = (profile: OpenAiCompatProfileSummary) => {
    if (isSubagentPicker) {
      setSubagentOpenAiCompatProfileId(profile.id);
      if (profile.configured && (!profile.quota || (!profile.quota.available && !profile.quota.unsupported))) {
        onRefreshOpenAiCompatQuota?.(false, profile.id);
      }
      return;
    }
    const profModels = applyEnabledModelOrder(profile.models ?? [], profile.enabledModels);
    const keptModel = (isOpenAiCompat && profModels.find(m => m.id === model)) || profModels[0];
    if (!keptModel) return;
    const nextModelId = keptModel?.id ?? profile.defaultModel ?? model;
    const effortSpec = keptModel
      ? toEffectiveEffortSpecFromModel(keptModel, {
          engine: "codex",
          providerId: profile.providerId,
        })
      : null;
    const levels = effortSpec?.supported ? toEffortOptions(effortSpec.levels) : [];
    const defaultEffort = resolveConfiguredThinking(
      "codex",
      nextModelId,
      levels,
      effortSpec?.defaultLevel,
      openAiCompatProfiles.length === 0,
    );
    const nextThinking =
      levels.length === 0
        ? null
        : (isOpenAiCompat &&
          nextModelId === model &&
          thinkingLevel &&
          levels.some((l) => l.value === thinkingLevel)
            ? thinkingLevel
            : (defaultEffort ??
               levels.find((l) => l.value === "medium")?.value ??
               levels[0]?.value)) ?? null;
    const nextPerm =
      permissionMode === "default" ||
      permissionMode === "auto" ||
      permissionMode === "dontAsk"
        ? "acceptEdits"
        : undefined;
    setAdapterId("codex");
    setAccountId(profile.id);
    if (nextModelId) setModel(nextModelId);
    setThinkingLevel(nextThinking ?? undefined);
    if (nextPerm) setPermissionMode(nextPerm);
    commitPrefsUpdate({
      adapterId: "codex",
      accountId: profile.id,
      ...(nextModelId ? { model: nextModelId } : {}),
      thinkingLevel: nextThinking,
      ...(nextPerm ? { permissionMode: nextPerm } : {}),
    });
    if (profile.configured && (!profile.quota || (!profile.quota.available && !profile.quota.unsupported))) {
      onRefreshOpenAiCompatQuota?.(false, profile.id);
    }
  };

  const selectedAdapter = adapters.find((a) => a.id === adapterId);
  const normalizedMode: PermissionMode = isMuse
    ? isMuseSubagentSession || permissionMode === "plan"
      ? "plan"
      : "acceptEdits"
    : permissionMode === "dontAsk"
      ? "acceptEdits"
      : !isAgyAcp && (permissionMode === "default" || permissionMode === "auto")
        ? "acceptEdits"
        : permissionMode;

  const advertisedAgyModes = useMemo(() => {
    const liveModeOpt = useLiveAgyRuntime
      ? agyRuntime?.configOptions.find(
          (o) => o.category === "mode" || ["mode", "permission_mode"].includes(o.id.toLowerCase()),
        )
      : undefined;
    return liveModeOpt?.options && liveModeOpt.options.length > 0
      ? liveModeOpt.options
      : (agyNodeStatus?.modes ?? []);
  }, [useLiveAgyRuntime, agyRuntime?.configOptions, agyNodeStatus?.modes]);

  const visibleModes = useMemo(() => {
    if (isMuse) return MUSE_PERMISSION_MODES;
    if (!isAgyAcp) return SANDBOX_MODES;
    const normKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    const advertisedByKey = new Map(advertisedAgyModes.map((o) => [normKey(o.value), o]));
    return AGY_PERMISSION_MODES.filter((item) => {
      if (item.id === "bypassPermissions") return true;
      if (advertisedAgyModes.length === 0) return true;
      return item.acpValue ? advertisedByKey.has(normKey(item.acpValue)) : true;
    }).map((item) => {
      const adv = item.acpValue ? advertisedByKey.get(normKey(item.acpValue)) : undefined;
      return adv?.description ? { ...item, desc: adv.description } : item;
    });
  }, [isMuse, isAgyAcp, advertisedAgyModes]);

  const activeModeMeta =
    visibleModes.find((m) => m.id === normalizedMode) ??
    visibleModes.find((m) => m.id === "acceptEdits") ??
    visibleModes[0] ??
    SANDBOX_MODES[1]!;
  const ActiveModeIcon = activeModeMeta.icon;
  const activeModelMeta = models.find((m) => m.id === model);
  const activeModelLabel = isMuse
    ? "Muse Web"
    : isAgyAcp
    ? isAgyOrchestratorModel(model)
      ? formatOrchestratorButtonLabel(
          agyNodeStatus?.orchestrator,
          agyModels,
          activeAgyModelMeta?.label ?? model,
        )
      : (activeAgyModelMeta?.label ?? model)
    : isCodexOpenAi
      ? (activeCodexOpenAiModelMeta?.label ?? model)
      : isClaudeCode
        ? (activeClaudeCodeModelMeta?.label ?? model)
        : (activeOpenAiCompatModelMeta?.label ?? activeModelMeta?.label ?? model);

  useEffect(() => {
    if (selectedAdapter && !selectedAdapter.available && selectedAdapter.reason) {
      onNotify(`${selectedAdapter.label}: ${selectedAdapter.reason}`, "warning");
    }
  }, [selectedAdapter?.id, selectedAdapter?.available, selectedAdapter?.reason, selectedAdapter?.label, onNotify]);

  const handleSubmit = () => {
    const trimmed = draft.trim();
    if ((!trimmed && pendingFiles.length === 0) || isSubmitting) return;
    if (!session.workDirExists) {
      onNotify(`Thư mục làm việc không còn tồn tại trên đĩa: ${session.workDir}`, "error");
      return;
    }
    if (selectedAdapter && !selectedAdapter.available) {
      onNotify(selectedAdapter.reason ?? `Adapter ${selectedAdapter.id} chưa sẵn sàng.`, "error");
      return;
    }
    if (
      isCodexOpenAi &&
      codexOpenAiStatus &&
      (!codexOpenAiStatus.installed || !codexOpenAiStatus.authenticated)
    ) {
      onNotify(
        !codexOpenAiStatus.installed
          ? "Codex CLI (`codex`) chưa được cài trên Hub server."
          : "Chưa đăng nhập ChatGPT cho Codex. Mở Settings → Global → Runtime để đăng nhập.",
        "error",
      );
      return;
    }
    const activeClaudeReady = sessionClaudeProfile
      ? sessionClaudeProfile.configured
      : Boolean(claudeCodeStatus?.configured);
    if (
      isClaudeCode &&
      claudeCodeStatus &&
      (!claudeCodeStatus.installed || !activeClaudeReady)
    ) {
      onNotify(
        !claudeCodeStatus.installed
          ? "Claude Code CLI (`claude`) chưa được cài trên Hub server."
          : sessionClaudeProfile
            ? `Profile Anthropic Compat "${sessionClaudeProfile.label}" thiếu Base URL/Auth Token. Mở Settings → Global → Providers.`
            : "Anthropic Compat thiếu Base URL/Auth Token. Mở Settings → Global → Providers.",
        "error",
      );
      return;
    }
    const activeOpenAiCompatReady = sessionOpenAiCompatProfile
      ? sessionOpenAiCompatProfile.configured
      : Boolean(openAiCompatStatus?.configured);
    if (
      isOpenAiCompat &&
      openAiCompatStatus &&
      (!openAiCompatStatus.installed || !activeOpenAiCompatReady)
    ) {
      onNotify(
        !openAiCompatStatus.installed
          ? "Codex CLI (`codex`) chưa được cài trên Hub server."
          : sessionOpenAiCompatProfile
            ? `Profile OpenAI Compat "${sessionOpenAiCompatProfile.label}" thiếu Base URL/API Key. Mở Settings → Global → Providers.`
            : "OpenAI Compat thiếu Base URL/API Key. Mở Settings → Global → Providers.",
        "error",
      );
      return;
    }
    if (isMuse && museAccounts.length > 0 && sessionMuseAccount && !sessionMuseAccount.authConfigured) {
      onNotify(
        `Tài khoản Muse "${sessionMuseAccount.label}" thiếu cookie. Mở cấu hình Muse để nạp cookie.`,
        "error",
      );
      return;
    }
    if (isMuse && accountId && museAccounts.length > 0 && !museAccounts.some((a) => a.id === accountId)) {
      onNotify(
        `Tài khoản Muse "${accountId}" không còn tồn tại — chọn lại tài khoản.`,
        "error",
      );
      refreshMuseStatus();
      onRefreshMuseStatus?.();
      return;
    }
    const promptToSend =
      subagentTarget && hasSubagentSlashToken(trimmed)
        ? `${trimmed}\n\n${formatSubagentTargetDirective(subagentTarget)}`
        : trimmed;
    setSubagentTarget(null);
    setOpenMenu(null);
    historyCursorRef.current = null;
    historyStashRef.current = "";
    editorRef.current?.resetHistory("");
    onSend(promptToSend, {
      adapterId,
      accountId: isMuse
        ? sessionMuseAccountId
        : isAgyAcp
          ? sessionAgyAccountId
          : isCodexOpenAi
            ? sessionCodexAccountId
            : isClaudeCode
              ? sessionClaudeProfileId
              : isOpenAiCompat
                ? sessionOpenAiCompatProfileId
                : undefined,
      model,
      thinkingLevel:
        isAgyAcp || isCodexOpenAi || isClaudeCode || isOpenAiCompat
          ? (activeThinkingValue ??
            (isCodexOpenAi ||
            (isClaudeCode && activeClaudeEffortSpec?.supported) ||
            (isOpenAiCompat && activeOpenAiCompatEffortSpec?.supported)
              ? thinkingLevel
              : undefined) ??
            null)
          : undefined,
      permissionMode: normalizedMode,
    });
  };

  const handlePasteFiles = (pastedFiles: File[]) => {
    if (pastedFiles.length === 0) return;
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
    const normalized = pastedFiles.map((f, idx) => {
      if (f.name && f.name !== "image.png") return f;
      const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
      return new File([f], `pasted-${stamp}${idx > 0 ? `-${idx + 1}` : ""}.${ext}`, {
        type: f.type || "image/png",
      });
    });
    onAddFiles(normalized);
  };

  const hasDraftToSend = draft.trim().length > 0 || pendingFiles.length > 0;
  const canSend =
    (draft.trim().length > 0 || pendingFiles.length > 0) &&
    session.workDirExists &&
    !isSubmitting &&
    !isCompacting;

  const canSwitchProject = session.turnCount === 0 && !isRunning;

  // Detect active `/command` trigger right before caret
  const slashTrigger = useMemo(() => {
    if (slashDismissed) return null;
    const clampedPos = Math.min(cursorPos, draft.length);
    const before = draft.slice(0, clampedPos);
    const match = /(?:^|\s)(\/[a-zA-Z0-9_.:-]*)$/.exec(before);
    if (!match) return null;
    const token = match[1]!;
    const start = clampedPos - token.length;
    return { token, query: token.slice(1).toLowerCase(), start, end: clampedPos };
  }, [draft, cursorPos, slashDismissed]);

  const filteredSlashCommands = useMemo(() => {
    if (!slashTrigger) return [];
    const q = slashTrigger.query;
    if (!q) return slashCommands.slice(0, 24);
    const scored = slashCommands
      .map((item) => {
        const cmd = item.command.slice(1).toLowerCase();
        const label = item.label.toLowerCase();
        const desc = (item.description ?? "").toLowerCase();
        const aliases = (item.aliases ?? []).map((a) => a.toLowerCase());
        let score = 0;
        if (cmd === q || aliases.includes(q)) score = 100;
        else if (cmd.startsWith(q) || aliases.some((a) => a.startsWith(q))) score = 80;
        else if (label.startsWith(q)) score = 60;
        else if (cmd.includes(q) || aliases.some((a) => a.includes(q))) score = 40;
        else if (label.includes(q) || desc.includes(q)) score = 20;
        if (score > 0 && item.kind === "skill" && item.source === "project") {
          score += 5;
        }
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.item.command.localeCompare(b.item.command));
    return scored.slice(0, 24).map((x) => x.item);
  }, [slashCommands, slashTrigger]);

  const slashMenuOpen = Boolean(slashTrigger);
  const slashListboxId = `${composerId}-slash`.replace(/[^a-zA-Z0-9_-]/g, "_");
  const slashOptionId = (id: string) =>
    `${slashListboxId}-${id.replace(/[^a-zA-Z0-9-]/gu, (char) => `_${char.codePointAt(0)}_`)}`;
  const highlightedCommand = filteredSlashCommands[slashHighlightIdx];
  const activeDescendantId = slashMenuOpen && highlightedCommand
    ? slashOptionId(highlightedCommand.id)
    : undefined;

  useLayoutEffect(() => {
    if (!activeDescendantId) return;
    // Limit keyboard navigation to the list's own scroll container.
    const options = { block: "nearest", container: "nearest" } as const;
    document.getElementById(activeDescendantId)?.scrollIntoView(options);
  }, [activeDescendantId]);
  const wasSlashOpenRef = useRef(false);
  useEffect(() => {
    if (slashMenuOpen && !wasSlashOpenRef.current) {
      onSlashPaletteOpen?.();
    }
    wasSlashOpenRef.current = slashMenuOpen;
  }, [slashMenuOpen, onSlashPaletteOpen]);

  const slashResetKey = `${slashMenuOpen}:${slashTrigger?.query ?? ""}`;
  const [prevSlashResetKey, setPrevSlashResetKey] = useState(slashResetKey);
  if (prevSlashResetKey !== slashResetKey) {
    setPrevSlashResetKey(slashResetKey);
    if (slashHighlightIdx !== 0) setSlashHighlightIdx(0);
  }

  // Close slash menu on outside click
  useEffect(() => {
    if (!slashMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !slashMenuRef.current?.contains(target) &&
        !editorRef.current?.containsNode(target)
      ) {
        setSlashDismissed(true);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [slashMenuOpen]);

  const refreshPickerQuotas = () => {
    const now = Date.now();
    const QUOTA_STALE_MS = 5 * 60_000;
    if (codexOpenAiStatus?.installed && !codexOpenAiQuotaLoading) {
      const authCodex = codexAccounts.filter((a) => a.authenticated);
      const needsCodex =
        authCodex.length > 0
          ? authCodex.some(
              (a) => !a.quota || !a.quota.available || now - a.quota.fetchedAt >= QUOTA_STALE_MS,
            )
          : Boolean(
              codexOpenAiStatus.authenticated &&
                (!displayedCodexQuota ||
                  !displayedCodexQuota.available ||
                  now - displayedCodexQuota.fetchedAt >= QUOTA_STALE_MS),
            );
      if (needsCodex) {
        onRefreshCodexOpenAiQuota?.(false);
      }
    }
    if (
      agyNodeStatus?.installed &&
      (agyNodeStatus.authenticated || agyAccounts.some((a) => a.authenticated))
    ) {
      onSyncCachedAgyQuotas?.();
      if (!agyQuotaLoading) {
        const authAgy = agyAccounts.filter((a) => a.authenticated);
        const AGY_INACTIVE_STALE_MS = 45 * 60_000;
        if (authAgy.length > 0) {
          const activeAcc =
            authAgy.find((a) => a.id === activeAgyAccountId) ??
            authAgy.find((a) => a.isDefault) ??
            authAgy[0];
          const activeNeedsRefresh = Boolean(
            activeAcc &&
              (!activeAcc.quota ||
                !activeAcc.quota.available ||
                now - activeAcc.quota.fetchedAt >= QUOTA_STALE_MS),
          );
          const otherNeedsRefresh = authAgy.some(
            (a) =>
              a.id !== activeAcc?.id &&
              (!a.quota ||
                !a.quota.available ||
                now - a.quota.fetchedAt >= AGY_INACTIVE_STALE_MS),
          );
          if (activeNeedsRefresh && activeAcc && activeAcc.id !== agyNodeStatus.defaultAccountId) {
            onRefreshAgyQuota?.(false, activeAcc.id);
          }
          if (otherNeedsRefresh) {
            onRefreshAgyQuota?.(false);
          } else if (
            activeNeedsRefresh &&
            activeAcc &&
            activeAcc.id === agyNodeStatus.defaultAccountId
          ) {
            onRefreshAgyQuota?.(false, activeAcc.id);
          }
        } else if (
          !displayedAgyQuota ||
          !displayedAgyQuota.available ||
          now - displayedAgyQuota.fetchedAt >= QUOTA_STALE_MS
        ) {
          onRefreshAgyQuota?.(false);
        }
      }
    }
    if (claudeCodeStatus?.installed && !claudeCodeQuotaLoading) {
      const confClaude = claudeProfiles.filter((p) => p.configured);
      const needsClaude =
        confClaude.length > 0
          ? confClaude.some(
              (p) =>
                !p.quota ||
                (!p.quota.available && !p.quota.unsupported) ||
                now - p.quota.fetchedAt >= QUOTA_STALE_MS,
            )
          : Boolean(
              claudeCodeStatus.configured &&
                (!displayedClaudeQuota ||
                  (!displayedClaudeQuota.available && !displayedClaudeQuota.unsupported) ||
                  now - displayedClaudeQuota.fetchedAt >= QUOTA_STALE_MS),
            );
      if (needsClaude) {
        onRefreshClaudeCodeQuota?.(false);
      }
    }
    if (openAiCompatStatus?.installed && !openAiCompatQuotaLoading) {
      const confOpenAi = openAiCompatProfiles.filter((p) => p.configured);
      const needsOpenAi =
        confOpenAi.length > 0
          ? confOpenAi.some(
              (p) =>
                !p.quota ||
                (!p.quota.available && !p.quota.unsupported) ||
                now - p.quota.fetchedAt >= QUOTA_STALE_MS,
            )
          : Boolean(
              openAiCompatStatus.configured &&
                (!displayedOpenAiCompatQuota ||
                  (!displayedOpenAiCompatQuota.available &&
                    !displayedOpenAiCompatQuota.unsupported) ||
                  now - displayedOpenAiCompatQuota.fetchedAt >= QUOTA_STALE_MS),
            );
      if (needsOpenAi) {
        onRefreshOpenAiCompatQuota?.(false);
      }
    }
  };

  const openSubagentModelPicker = (returnCaret?: number) => {
    const explicitTarget = subagentTarget?.mode === "explicit" ? subagentTarget : null;
    const initialAdapter: AdapterId =
      explicitTarget?.adapterId ?? (adapterId === "muse" && !session.projectId ? "codex-openai" : adapterId);
    subagentReturnCaretRef.current = returnCaret ?? editorRef.current?.getSelectionOffsets()?.end ?? draft.length;
    setModelTab(initialAdapter);
    setSubagentCodexAccountId(
      explicitTarget?.adapterId === "codex-openai" ? explicitTarget.accountId : sessionCodexAccountId,
    );
    setSubagentAgyAccountId(
      explicitTarget?.adapterId === "agy-acp" ? explicitTarget.accountId : sessionAgyAccountId,
    );
    setSubagentClaudeProfileId(
      explicitTarget?.adapterId === "claude-code" ? explicitTarget.accountId : sessionClaudeProfileId,
    );
    setSubagentOpenAiCompatProfileId(
      explicitTarget?.adapterId === "codex" ? explicitTarget.accountId : sessionOpenAiCompatProfileId,
    );
    setSubagentMuseAccountId(
      explicitTarget?.adapterId === "muse" ? explicitTarget.accountId : sessionMuseAccountId,
    );
    dismissEditorKeyboard();
    setOpenMenu("subagent-model");
    refreshPickerQuotas();
  };

  const applySlashCommand = (item: SlashCommandItem) => {
    if (!slashTrigger) return;
    const before = draft.slice(0, slashTrigger.start);
    const after = draft.slice(slashTrigger.end);
    const spacer = after.startsWith(" ") ? "" : " ";
    const inserted = `${item.command}${spacer}`;
    const nextDraft = `${before}${inserted}${after}`;
    // Skip the separator even when it was already in the draft.
    const nextPos = before.length + item.command.length + 1;
    setSlashDismissed(false);
    editorRef.current?.setValueWithHistory(nextDraft, nextPos, "chip");
    if (isSubagentSlashItem(item)) {
      openSubagentModelPicker(nextPos);
    }
  };

  return (
    <div className="px-2 sm:px-4 pb-[max(0.375rem,env(safe-area-inset-bottom,0px))] sm:pb-4 pt-1 sm:pt-2 shrink-0 bg-gradient-to-t from-agy-canvas via-agy-canvas/95 to-transparent">
      <div className="max-w-3xl mx-auto relative">
        {/* Slash Command Autocomplete Palette (`/skill`, `/mcp:server`, `/mcp:server:tool`) */}
        {slashMenuOpen && (
          <div
            ref={slashMenuRef}
            className="absolute left-0 right-0 bottom-full mb-2 rounded-2xl bg-agy-canvas/[0.98] backdrop-blur-xl border border-white/[0.12] shadow-[0_20px_56px_rgba(0,0,0,0.72)] overflow-hidden z-50"
          >
            <div className="px-3 py-1.5 border-b border-white/[0.06] flex items-center justify-between text-[10.5px] text-zinc-500">
              <span className="font-medium text-zinc-400 flex items-center gap-1.5">
                <span>
                  Skills &amp; MCP Commands
                  {slashTrigger?.query ? ` · /${slashTrigger.query}` : ""}
                </span>
                {slashCommandsLoading && (
                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-amber-300/80" />
                )}
              </span>
              <span className="hidden sm:inline font-mono">
                ↑↓ · Enter/Tab · Esc
              </span>
            </div>

            {slashCommandsError && (
              <div
                title={slashCommandsError}
                className="px-3 py-1.5 border-b border-white/[0.06] bg-amber-950/35 text-[11px] text-amber-300/85 truncate"
              >
                Không thể quét project skills: {slashCommandsError}
              </div>
            )}

            {filteredSlashCommands.length === 0 ? (
              <div className="px-3.5 py-3 text-xs text-zinc-500 flex items-center justify-between gap-2">
                <span>
                  {slashCommandsLoading && slashCommands.length === 0
                    ? "Đang quét skills trong .agents của project…"
                    : slashCommands.length === 0
                      ? "Chưa có skill (.agents/skills) hoặc MCP server nào được bật."
                      : `Không khớp lệnh nào với "/${slashTrigger?.query ?? ""}".`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSlashDismissed(true);
                    if (onOpenExtensionsSettings) {
                      onOpenExtensionsSettings();
                    } else {
                      onOpenSettings();
                    }
                  }}
                  className="text-[11px] text-amber-200/90 hover:text-amber-100 shrink-0"
                >
                  Cài đặt
                </button>
              </div>
            ) : (
              <div
                id={slashListboxId}
                role="listbox"
                aria-label="Lệnh slash"
                className="max-h-64 overflow-y-auto overscroll-contain p-1.5 space-y-0.5"
              >
                {filteredSlashCommands.map((item, idx) => {
                  const highlighted = idx === slashHighlightIdx;
                  return (
                    <button
                      key={item.id}
                      id={slashOptionId(item.id)}
                      role="option"
                      aria-selected={highlighted}
                      tabIndex={-1}
                      type="button"
                      onMouseEnter={() => setSlashHighlightIdx(idx)}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applySlashCommand(item)}
                      className={`w-full px-2.5 py-1.5 rounded-xl text-left flex items-start gap-2.5 ${
                        highlighted
                          ? "bg-white/[0.08] text-zinc-50"
                          : "text-zinc-300 hover:bg-white/[0.05]"
                      }`}
                    >
                      <span className="mt-0.5 shrink-0">
                        {item.kind === "skill" ? (
                          <Sparkles aria-hidden="true" className="w-3.5 h-3.5 text-amber-300/90" />
                        ) : item.kind === "mcp" ? (
                          <Plug aria-hidden="true" className="w-3.5 h-3.5 text-amber-400/90" />
                        ) : (
                          <Wrench aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400" />
                        )}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-medium text-zinc-100 truncate">
                            {item.command}
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0 text-[10px] font-mono">
                            {item.source === "builtin" && (
                              <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 font-medium">
                                built-in
                              </span>
                            )}
                            {item.source === "global" && (
                              <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 font-medium">
                                global
                              </span>
                            )}
                            {item.source === "project" && (
                              <span className="px-1.5 py-px rounded-full bg-coastal-500 text-white font-medium">
                                project
                              </span>
                            )}
                            {item.source === "node" && (
                              <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 font-medium">
                                node
                              </span>
                            )}
                            {item.kind !== "skill" && (
                              <span
                                className={
                                  item.loadMode === "on-demand"
                                    ? "text-amber-200/80"
                                    : "text-zinc-500"
                                }
                              >
                                {item.loadMode}
                              </span>
                            )}
                          </span>
                        </div>
                        {item.description && (
                          <div className="text-[11px] text-zinc-400 truncate mt-0.5">
                            {item.description}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
        {queue.length > 0 && (
          <div className="mb-2 rounded-2xl border border-white/[0.08] bg-agy-sidebar/95 overflow-hidden">
            <button
              type="button"
              onClick={() => setQueueCollapsed((v) => !v)}
              aria-expanded={!queueCollapsed}
              className="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-white/[0.025] transition-colors"
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-medium text-zinc-300">Queued Messages</span>
                <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10.5px] font-mono tabular-nums">
                  {queue.length}
                </span>
                {(pendingSendNow?.phase === "draining" || pendingSendNow?.phase === "aborting") && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10px] font-medium">
                    <Loader2 aria-hidden="true" className="w-2.5 h-2.5 animate-spin" />
                    <span className="truncate max-w-44">
                      {pendingSendNow.phase === "aborting"
                        ? "Đang dừng để chèn…"
                        : "Đang chờ hết bước…"}
                    </span>
                  </span>
                )}
              </div>
              <ChevronDown aria-hidden="true"
                className={`w-3.5 h-3.5 text-zinc-500 shrink-0 transition-transform duration-150 ${
                  queueCollapsed ? "-rotate-90" : ""
                }`}
              />
            </button>
            {!queueCollapsed && (
              <div className="divide-y divide-white/[0.05]">
                {queue.map((msg) => {
                  const images = (msg.attachedContext ?? []).filter(
                    (c): c is AttachedContext & { previewUrl: string } =>
                      c.kind === "upload" &&
                      Boolean(c.mimeType?.startsWith("image/")) &&
                      Boolean(c.previewUrl),
                  );
                  const otherFilesCount = (msg.attachedContext?.length ?? 0) - images.length;
                  const previewItems: PreviewImageItem[] = images.map((c) => ({
                    src: buildApiAssetUrl(c.previewUrl),
                    name: c.name ?? "attachment",
                    size: c.size,
                  }));
                  return (
                    <div
                      key={msg.id}
                      className="px-3.5 py-2 flex items-center gap-2.5 hover:bg-white/[0.02] transition-colors"
                    >
                      {(images.length > 0 || otherFilesCount > 0) && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          {images.slice(0, 3).map((c, i) => (
                            <button
                              key={`${c.path}-${i}`}
                              type="button"
                              aria-label={`Xem ảnh ${c.name ?? c.path}`}
                              onClick={() => onPreviewImages?.(previewItems, i)}
                              className="w-7 h-7 rounded-md overflow-hidden border border-white/[0.12] bg-agy-surface hover:border-amber-300/45 transition-colors shrink-0"
                              title={c.name ?? "attachment"}
                            >
                              <img
                                width={28} height={28}
                                src={buildApiAssetUrl(c.previewUrl)}
                                alt={c.name ?? "attachment"}
                                className="w-full h-full object-cover"
                              />
                            </button>
                          ))}
                          {images.length > 3 && (
                            <span className="text-[10px] font-mono tabular-nums text-zinc-400">
                              +{images.length - 3}
                            </span>
                          )}
                          {otherFilesCount > 0 && (
                            <span
                              className="w-7 h-7 rounded-md border border-white/[0.12] bg-agy-surface inline-flex items-center justify-center text-[10px] font-mono text-zinc-400"
                              title={`${otherFilesCount} file`}
                            >
                              <Paperclip aria-hidden="true" className="w-3 h-3" />
                            </span>
                          )}
                        </div>
                      )}

                      <div className="flex-1 min-w-0">
                        <div className="text-[13px] font-medium text-zinc-100 line-clamp-2 whitespace-pre-wrap break-words leading-snug">
                          {msg.prompt || (images.length > 0 ? `${images.length} image` : "Attachment")}
                        </div>
                        {pendingSendNow?.messageId === msg.id && (
                          <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-amber-200">
                            <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin shrink-0" />
                            <span className="truncate">
                              {pendingSendNow.phase === "aborting"
                                ? "Đang dừng turn để chèn ngay…"
                                : pendingSendNow.waitingTools.length > 0
                                  ? `Đang đợi tool xong: ${pendingSendNow.waitingTools.join(", ")}`
                                  : "Đang chờ kết thúc bước hiện tại…"}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-0.5 shrink-0">
                        {onSendQueuedNow &&
                          (pendingSendNow?.messageId === msg.id ? (
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={pendingSendNow.phase === "aborting"}
                              onClick={() => onSendQueuedNow(msg.id, { force: true })}
                              title="Ngắt ngay lập tức (không đợi tool)"
                              aria-label="Ngắt ngay lập tức (không đợi tool)"
                              className="px-2 py-1 text-[11px] font-medium text-amber-200 hover:text-rose-200 hover:bg-rose-500/15 gap-1"
                            >
                              <Zap aria-hidden="true" className="w-3 h-3" />
                              <span>Cắt ngay</span>
                            </Button>
                          ) : (
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              onClick={() => onSendQueuedNow(msg.id)}
                              title="Gửi ngay (chờ hết tool hiện tại)"
                              aria-label="Gửi ngay (chờ hết tool hiện tại)"
                              className="text-zinc-400 hover:text-amber-300"
                            >
                              <ArrowRight aria-hidden="true" className="w-3.5 h-3.5" />
                            </Button>
                          ))}
                        {onEditQueued && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => onEditQueued(msg)}
                            title="Sửa"
                            aria-label="Sửa"
                            className="text-zinc-400 hover:text-zinc-100"
                          >
                            <Pencil aria-hidden="true" className="w-3.5 h-3.5" />
                          </Button>
                        )}
                        {onRemoveQueued && (
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            onClick={() => onRemoveQueued(msg.id)}
                            title="Xoá"
                            aria-label="Xoá"
                            className="text-zinc-400 hover:text-rose-300"
                          >
                            <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* AGY Studio Floating Composer — outer shell with project picker + inner composer card */}
        {/* Always-on halo; pulse-outside (not the travelling beam) so composer
            dropdowns/popovers are never clipped. The 2px coloured shell border
            carries the rim so the glow never reads as a broken thin line. */}
        {/* Rim colours sampled from the primary champagne palette (agy-accent
            #cabca5 / bronze #b6945f, same family as the send button's metal
            ring) so border, glow and the gold halo read as one surface;
            focus raises beam strength in step with the rim. staticColors is
            load-bearing: pulse types cycle hue a full circle, which turned
            the gold halo multi-coloured; frozen + desaturated toward the
            primary champagne #cabca5, brightness raised so that pale
            primary yellow still reads clearly. */}
        <BorderBeam
          size="pulse-outside"
          colorVariant="gold"
          staticColors
          saturation={0.7}
          brightness={1.05}
          strength={composerFocused ? 0.9 : 0.7}
        >
        <div
          onFocus={() => setComposerFocused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setComposerFocused(false);
            }
          }}
          className={`p-0.5 sm:p-1 rounded-[20px] sm:rounded-[24px] border-2 transition-[border-color,background-color,box-shadow] duration-300 ${
            dragActive
              ? "border-amber-300/70 bg-amber-300/[0.05] ring-2 ring-amber-300/20 focus-within:ring-agy-accent/40 focus-within:border-amber-200"
              : "border-[rgba(202,188,165,0.45)] bg-[rgba(202,188,165,0.03)] shadow-[0_0_22px_rgba(202,188,165,0.12)] focus-within:border-[rgba(202,188,165,0.75)] focus-within:bg-[rgba(202,188,165,0.05)] focus-within:shadow-[0_0_34px_rgba(202,188,165,0.24)]"
          }`}
        >
          {canSwitchProject && (
            <div className="relative p-1 sm:p-1.5 flex items-center">
              <div ref={projectMenuRef} className="min-w-0 flex-1 flex sm:relative">
                <Button
                  ref={projectTriggerRef}
                  aria-haspopup="menu"
                  aria-expanded={openMenu === "project"}
                  aria-controls={openMenu === "project" ? projectMenuId : undefined}
                  align="start"
                  variant="ghost"
                  size="md"
                  onClick={() => setOpenMenu((m) => (m === "project" ? null : "project"))}
                  className={cn("-ml-1 max-w-full gap-1.5 sm:gap-2", openMenu === "project" && "bg-white/[0.07] text-zinc-100")}
                >
                  {session.kind === "project" ? (
                    <Folder aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                  ) : (
                    <MessageSquare aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                  )}
                  <span
                    className="truncate font-medium"
                    title={session.kind === "project" ? session.projectName : undefined}
                  >
                    {session.kind === "project" ? (session.projectName ?? "Project") : "Conversation"}
                  </span>
                  <ChevronDown aria-hidden="true"
                    className={`w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-500 shrink-0 transition-transform duration-150 ${
                      openMenu === "project" ? "rotate-180 text-zinc-300" : ""
                    }`}
                  />
                </Button>

                {openMenu === "project" && (
                  <div id={projectMenuId} role="menu" aria-label="Chọn dự án" className="agy-pop-in origin-bottom-left absolute left-1 bottom-full mb-2 w-60 max-w-[calc(100%-0.5rem)] sm:left-0 rounded-xl bg-agy-canvas border border-white/[0.12] shadow-[0_12px_32px_rgba(0,0,0,0.55)] p-1 z-40">
                    <div className="max-h-60 overflow-y-auto overscroll-contain space-y-px">
                      <Button
                        role="menuitemradio"
                        aria-checked={!session.projectId}
                        align="between"
                        variant="ghost"
                        size="sm"
                        fullWidth
                        onClick={() => {
                          onUpdatePrefs({ projectId: null });
                          setOpenMenu(null);
                        }}
                        className={cn(
                          "gap-2",
                          !session.projectId
                            ? "bg-white/[0.08] text-zinc-50 font-medium"
                            : "text-zinc-300 hover:text-zinc-100",
                        )}
                      >
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <MessageSquare aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                          <span className="truncate">Conversation</span>
                        </span>
                        {!session.projectId && (
                          <Check aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-300 shrink-0" />
                        )}
                      </Button>

                      {projects.map((p) => {
                        const selected = session.projectId === p.id;
                        return (
                          <Button
                            role="menuitemradio"
                            aria-checked={selected}
                            align="between"
                            key={p.id}
                            variant="ghost"
                            size="sm"
                            fullWidth
                            onClick={() => {
                              onUpdatePrefs({ projectId: p.id });
                              setOpenMenu(null);
                            }}
                            className={cn(
                              "gap-2",
                              selected
                                ? "bg-white/[0.08] text-zinc-50 font-medium"
                                : "text-zinc-300 hover:text-zinc-100",
                            )}
                          >
                            <span className="inline-flex items-center gap-2 min-w-0">
                              <Folder aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                              <span className="truncate">{p.name}</span>
                            </span>
                            {selected && (
                              <Check aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-300 shrink-0" />
                            )}
                          </Button>
                        );
                      })}
                    </div>

                    <div className="mt-1 pt-1 border-t border-white/[0.07]">
                      <Button
                        role="menuitem"
                        align="start"
                        variant="ghost"
                        size="sm"
                        fullWidth
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenAddProject();
                        }}
                        className="gap-2"
                      >
                        <Plus aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                        <span>Add project…</span>
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

        <div
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              e.dataTransfer.dropEffect = "copy";
              setDragActive(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setDragActive(false);
            }
          }}
          onDrop={(e) => {
            if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
              e.preventDefault();
              setDragActive(false);
              onAddFiles(Array.from(e.dataTransfer.files));
            }
          }}
          className="rounded-[18px] sm:rounded-[20px] border border-white/[0.09] bg-agy-surface shadow-[0_8px_32px_rgba(0,0,0,0.45)] transition-colors"
        >
          {(attachedContext.length > 0 || pendingFiles.length > 0) && (() => {
            const composerPreviewImages: PreviewImageItem[] = [
              ...pendingFiles
                .filter((f): f is PendingUploadFile & { previewUrl: string } =>
                  Boolean(f.previewUrl),
                )
                .map((f) => ({ src: f.previewUrl, name: f.name, size: f.size })),
              ...attachedContext
                .filter(
                  (c): c is AttachedContext & { previewUrl: string } =>
                    c.kind === "upload" &&
                    Boolean(c.mimeType?.startsWith("image/")) &&
                    Boolean(c.previewUrl),
                )
                .map((c) => ({
                  src: buildApiAssetUrl(c.previewUrl),
                  name: c.name ?? "attachment",
                  size: c.size,
                })),
            ];
            let previewCursor = 0;

            return (
            <div className="px-3 pt-1.5 pb-1.5 border-b border-white/[0.09] bg-white/[0.02] rounded-t-[19px] flex flex-wrap items-center gap-1.5">
              {pendingFiles.map((item) => {
                if (item.previewUrl) {
                  const previewIdx = previewCursor++;
                  return (
                    <div
                      key={item.id}

                      title={`${item.name} (${formatBytes(item.size)})`}
                      className="relative group w-12 h-12 md:w-8 md:h-8 shrink-0"
                    >
                      <button
                        type="button"
                        aria-label={`Xem ảnh ${item.name}`}
                        onClick={() => onPreviewImages(composerPreviewImages, previewIdx)}
                        className="w-full h-full rounded-lg overflow-hidden border border-white/15 group-hover:border-amber-400/50 transition-colors bg-agy-code focus-visible:ring-2 focus-visible:ring-agy-accent/40"
                      >
                        <img
                          width={48} height={48}
                          src={item.previewUrl}
                          alt={item.name}
                          className="w-full h-full object-cover"
                        />
                      </button>
                      <Button
                        variant="bare"
                        size="auto"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemovePendingFile(item.id);
                        }}
                        aria-label={`Xoá ${item.name}`}
                        className="absolute -top-1 -right-1 h-[18px] w-[18px] bg-black/90 ring-1 ring-white/25 text-zinc-300 hover:text-white hover:bg-black shadow-md opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100 transition-opacity"
                      >
                        <X aria-hidden="true" className="w-2.5 h-2.5" strokeWidth={2.5} />
                      </Button>
                    </div>
                  );
                }
                return (
                  <span
                    key={item.id}
                    className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.11] text-zinc-200"
                  >
                    <FileText aria-hidden="true" className="w-3 h-3 text-amber-200/90 shrink-0" />
                    <span className="truncate max-w-44">{item.name}</span>
                    <span className="text-[10px] text-zinc-500">{formatBytes(item.size)}</span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onRemovePendingFile(item.id)}
                      aria-label={`Xoá ${item.name}`}
                      className="-mr-1 text-zinc-400 hover:text-white"
                    >
                      <X aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                    </Button>
                  </span>
                );
              })}

              {attachedContext.map((ctx, idx) => {
                const isImageUpload =
                  ctx.kind === "upload" &&
                  Boolean(ctx.mimeType?.startsWith("image/")) &&
                  Boolean(ctx.previewUrl);
                if (isImageUpload) {
                  // Image uploads restored into the composer (e.g. after a revert)
                  // must render as thumbnails like fresh pending uploads, not as a
                  // text chip showing the server path.
                  const previewIdx = previewCursor++;
                  return (
                    <div
                      key={`${ctx.path}-${idx}`}

                      title={`${ctx.name ?? "attachment"}${ctx.size ? ` (${formatBytes(ctx.size)})` : ""}`}
                      className="relative group w-12 h-12 md:w-8 md:h-8 shrink-0"
                    >
                      <button
                        type="button"
                        aria-label={`Xem ảnh ${ctx.name ?? ctx.path}`}
                        onClick={() => onPreviewImages(composerPreviewImages, previewIdx)}
                        className="w-full h-full rounded-lg overflow-hidden border border-white/15 group-hover:border-amber-400/50 transition-colors bg-agy-code focus-visible:ring-2 focus-visible:ring-agy-accent/40"
                      >
                        <img
                          width={48} height={48}
                          src={buildApiAssetUrl(ctx.previewUrl!)}
                          alt={ctx.name ?? "attachment"}
                          className="w-full h-full object-cover"
                        />
                      </button>
                      <Button
                        variant="bare"
                        size="auto"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveContext(idx);
                        }}
                        aria-label={`Xoá ${ctx.name ?? ctx.path}`}
                        className="absolute -top-1 -right-1 h-[18px] w-[18px] bg-black/90 ring-1 ring-white/25 text-zinc-300 hover:text-white hover:bg-black shadow-md opacity-100 sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100 transition-opacity"
                      >
                        <X aria-hidden="true" className="w-2.5 h-2.5" strokeWidth={2.5} />
                      </Button>
                    </div>
                  );
                }
                if (ctx.kind === "upload") {
                  const displayName = ctx.name ?? (mediaBaseName(ctx.path) || ctx.path);
                  const kind =
                    previewKindFromMime(ctx.mimeType) ??
                    previewKindFromName(displayName) ??
                    "binary";
                  return (
                    <span
                      key={`${ctx.path}-${idx}`}
                      className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.11] text-zinc-200"
                    >
                      {ctx.previewUrl ? (
                        <button
                          type="button"
                          onClick={() =>
                            onPreviewImages(
                              [
                                {
                                  src: buildApiAssetUrl(ctx.previewUrl!),
                                  downloadSrc: buildApiAssetUrl(
                                    appendDownloadParam(ctx.previewUrl!),
                                  ),
                                  name: displayName,
                                  size: ctx.size,
                                  mimeType: ctx.mimeType,
                                  kind,
                                },
                              ],
                              0,
                            )
                          }
                          title={`Xem ${displayName}`}
                          className="inline-flex items-center gap-1.5 hover:text-amber-200 transition-colors min-w-0"
                        >
                          <FileText aria-hidden="true" className="w-3 h-3 text-amber-200/90 shrink-0" />
                          <span className="truncate max-w-44">{displayName}</span>
                        </button>
                      ) : (
                        <>
                          <FileText aria-hidden="true" className="w-3 h-3 text-amber-200/90 shrink-0" />
                          <span className="truncate max-w-44">{displayName}</span>
                        </>
                      )}
                      {ctx.size ? (
                        <span className="text-[10px] text-zinc-500">{formatBytes(ctx.size)}</span>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => onRemoveContext(idx)}
                        aria-label={`Xoá ${displayName}`}
                        className="-mr-1 text-zinc-400 hover:text-white"
                      >
                        <X aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                      </Button>
                    </span>
                  );
                }
                return (
                  <span
                    key={`${ctx.path}-${idx}`}
                    className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.11] text-amber-200/90"
                  >
                    <Paperclip aria-hidden="true" className="w-3 h-3 text-zinc-400" />
                    <span>
                      {ctx.path}
                      {ctx.startLine ? `:${ctx.startLine}-${ctx.endLine}` : ""}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onRemoveContext(idx)}
                      aria-label={`Xoá ${ctx.path}`}
                      className="-mr-1 text-zinc-400 hover:text-white"
                    >
                      <X aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                    </Button>
                  </span>
                );
              })}
            </div>
            );
          })()}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              if (files.length > 0) onAddFiles(files);
              e.target.value = "";
            }}
          />
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              if (files.length > 0) onAddFiles(files);
              e.target.value = "";
            }}
          />
          {/* capture=environment: mobile browsers + Android app open the
              rear camera directly instead of the photo picker. */}
          <input
            ref={cameraInputRef}
            type="file"
            accept="image/*"
            capture="environment"
            className="hidden"
            onChange={(e) => {
              const files = e.target.files ? Array.from(e.target.files) : [];
              if (files.length > 0) onAddFiles(files);
              e.target.value = "";
            }}
          />

          {subagentTarget && (
            <div className="px-3 pt-1.5 pb-1.5 border-b border-white/[0.06] bg-white/[0.02] flex flex-wrap items-center gap-1.5">
              <div className="inline-flex items-center rounded-full bg-agy-elevated border border-white/[0.10] overflow-hidden max-w-full">
                <button
                  type="button"
                  onClick={() => openSubagentModelPicker()}
                  title="Đổi model cho subagent"
                  className="inline-flex items-center gap-1.5 pl-2.5 pr-1.5 py-1 min-h-[30px] md:min-h-[26px] text-[11px] font-medium text-zinc-200 hover:bg-white/[0.05] hover:text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40 transition-colors min-w-0"
                >
                  <Bot aria-hidden="true" className="w-3.5 h-3.5 text-agy-accent shrink-0" />
                  {subagentTarget.mode === "inherit" ? (
                    <>
                      <span className="truncate">Subagent: Kế thừa session chính</span>
                      <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[9.5px] font-medium max-w-[140px] truncate shrink-0">
                        {activeModelLabel}
                      </span>
                    </>
                  ) : (
                    <>
                      <ProviderLogo
                        src={
                          subagentTarget.adapterId === "muse"
                            ? museLogo
                            : subagentTarget.adapterId === "codex-openai" ||
                                subagentTarget.adapterId === "codex"
                              ? chatGptLogo
                              : subagentTarget.adapterId === "agy-acp"
                                ? antigravityLogo
                                : claudeLogo
                        }
                        className={cn(
                          "size-3.5 shrink-0",
                          subagentTarget.adapterId === "codex" && "text-emerald-300",
                        )}
                      />
                      <span className="truncate">Subagent: {subagentTarget.modelLabel}</span>
                      {subagentTarget.thinkingLevel && (
                        <span className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[9.5px] font-medium shrink-0">
                          {subagentTarget.thinkingLevel}
                        </span>
                      )}
                      {subagentTarget.accountLabel && (
                        <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[9.5px] font-medium max-w-[110px] truncate shrink-0">
                          {subagentTarget.accountLabel}
                        </span>
                      )}
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setSubagentTarget(null)}
                  title="Bỏ chip chọn model subagent"
                  aria-label="Bỏ chọn model subagent"
                  className="inline-flex items-center justify-center px-2 py-1 min-h-[30px] md:min-h-[26px] border-l border-white/[0.08] text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-agy-accent/40 transition-colors shrink-0"
                >
                  <X aria-hidden="true" className="w-3 h-3" />
                </button>
              </div>
            </div>
          )}

          {topSlot}
          <SlashTokenInput
            ref={editorRef}
            comboboxId={slashListboxId}
            activeDescendantId={activeDescendantId}
            expanded={slashMenuOpen && filteredSlashCommands.length > 0}
            value={draft}
            resetKey={session.id}
            slashCommands={slashCommands}
            activeTriggerRange={slashTrigger ? { start: slashTrigger.start, end: slashTrigger.end } : null}
            isMobile={isMobile}
            enterKeyHint={isMobile ? "enter" : "send"}
            onChange={(nextVal, nextPos, meta) => {
              setCursorPos(nextPos);
              setSlashDismissed(Boolean(meta?.onChipEdge) || meta?.source === "history");
              if (meta?.source !== "history") {
                historyCursorRef.current = null;
              }
              onDraftChange(nextVal);
            }}
            onCursorChange={(nextPos, meta) => {
              setCursorPos(nextPos);
              if (meta?.onChipEdge) {
                setSlashDismissed(true);
              }
            }}
            onBlur={() => setSlashDismissed(true)}
            onPasteFiles={handlePasteFiles}
            onSubmit={handleSubmit}
            onKeyDown={(e) => {
              if (slashMenuOpen && !e.nativeEvent.isComposing) {
                if (e.key === "ArrowDown" && filteredSlashCommands.length > 0) {
                  e.preventDefault();
                  setSlashHighlightIdx((i) => (i + 1) % filteredSlashCommands.length);
                  return;
                }
                if (e.key === "ArrowUp" && filteredSlashCommands.length > 0) {
                  e.preventDefault();
                  setSlashHighlightIdx(
                    (i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length,
                  );
                  return;
                }
                if ((e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) && filteredSlashCommands.length > 0) {
                  const chosen = filteredSlashCommands[slashHighlightIdx];
                  if (chosen) {
                    e.preventDefault();
                    applySlashCommand(chosen);
                    return;
                  }
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSlashDismissed(true);
                  return;
                }
              }

              if (
                !e.nativeEvent.isComposing &&
                !e.altKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.shiftKey &&
                (e.key === "ArrowUp" || e.key === "ArrowDown")
              ) {
                const sel = editorRef.current?.getSelectionOffsets();
                if (sel && !sel.collapsed) return;
                const result = stepPromptHistory({
                  direction: e.key === "ArrowUp" ? "up" : "down",
                  history: userPromptHistory,
                  cursor: historyCursorRef.current,
                  stash: historyStashRef.current,
                  draft,
                  caret: sel?.end ?? cursorPos,
                });
                if (result?.handled) {
                  e.preventDefault();
                  historyCursorRef.current = result.nextCursor;
                  historyStashRef.current = result.nextStash;
                  if (result.nextDraft !== draft) {
                    editorRef.current?.setValueWithHistory(
                      result.nextDraft,
                      result.nextDraft.length,
                      "history",
                    );
                  }
                }
              }
            }}
            placeholder={
              dragActive
                ? "Thả tệp hoặc ảnh vào đây để đính kèm…"
                : placeholderOverride
                  ? placeholderOverride
                  : session.kind === "project"
                    ? `Ask anything in ${session.projectName ?? "project"}…`
                    : "Ask anything…"
            }
            scrollClassName="max-h-[120px] md:max-h-[200px]"
            className="block w-full px-3 pt-3.5 pb-3 sm:px-4 sm:pt-3.5 sm:pb-1.5 text-[14px] md:text-[15px] leading-snug sm:leading-relaxed min-h-[34px] sm:min-h-[44px]"
          />

          <div className="relative px-1.5 sm:px-2.5 pb-1.5 sm:pb-2.5 pt-1.5 sm:pt-1 flex items-center justify-between gap-1.5 sm:gap-2">
            <div className="flex-1 min-w-0 flex items-center gap-1">
              {/* Attach menu: + opens camera / image / file pickers */}
              <div ref={attachMenuRef} className="relative shrink-0">
                <Button
                  ref={attachTriggerRef}
                  aria-haspopup="menu"
                  aria-expanded={openMenu === "attach"}
                  aria-controls={openMenu === "attach" ? attachMenuId : undefined}
                  size="icon-md"
                  onClick={() => setOpenMenu((m) => (m === "attach" ? null : "attach"))}
                  title="Chụp ảnh, đính kèm ảnh hoặc file (hoặc dán bằng Cmd+V)"
                  aria-label="Chụp ảnh, đính kèm ảnh hoặc file (hoặc dán bằng Cmd+V)"

                  className={cn(
                    TOOLBAR_BTN,
                    "shrink-0",
                    openMenu === "attach" && "border-white/[0.14] bg-white/[0.09] text-zinc-100",
                  )}
                >
                  <Plus aria-hidden="true"
                    className={cn(
                      "w-4 h-4 transition-transform duration-150",
                      openMenu === "attach" && "rotate-45",
                    )}
                  />
                </Button>
                {openMenu === "attach" && (
                  <div id={attachMenuId} role="menu" aria-label="Đính kèm" className="agy-pop-in origin-bottom-left absolute left-0 bottom-full mb-2 w-52 rounded-xl bg-agy-canvas border border-white/[0.12] shadow-[0_12px_32px_rgba(0,0,0,0.55)] p-1 z-40 space-y-px">
                    <Button
                      role="menuitem"
                      variant="bare"
                      size="auto"
                      fullWidth
                      align="start"
                      onClick={openCamera}
                      className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                    >
                      <Camera aria-hidden="true" className="w-4 h-4 shrink-0 text-amber-200/90" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Chụp ảnh</div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Mở camera chụp trực tiếp</div>
                      </div>
                    </Button>
                    <Button
                      role="menuitem"
                      variant="bare"
                      size="auto"
                      fullWidth
                      align="start"
                      onClick={() => {
                        setOpenMenu(null);
                        imageInputRef.current?.click();
                      }}
                      className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                    >
                      <ImageIcon aria-hidden="true" className="w-4 h-4 shrink-0 text-amber-200/90" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Upload ảnh</div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Bộ chọn chỉ hiện ảnh</div>
                      </div>
                    </Button>
                    <Button
                      role="menuitem"
                      variant="bare"
                      size="auto"
                      fullWidth
                      align="start"
                      onClick={() => {
                        setOpenMenu(null);
                        fileInputRef.current?.click();
                      }}
                      className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                    >
                      <FileText aria-hidden="true" className="w-4 h-4 shrink-0 text-amber-200/90" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Upload file</div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Mọi loại tệp (kể cả ảnh)</div>
                      </div>
                    </Button>
                  </div>
                )}
              </div>

              {/* Model Selector Modal (Unified Codex Official + Antigravity ACP + Claude + Token Plan) */}
              <div className="min-w-0 flex">
                <Button
                  align="start"
                  variant="ghost"
                  size="md"
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "model"}
                  onClick={() => {
                    const opening = openMenu !== "model";
                    setOpenMenu(opening ? "model" : null);
                    if (opening) {
                      setModelTab(
                        isMuse
                          ? "muse"
                          : isCodexOpenAi
                            ? "codex-openai"
                            : isAgyAcp
                              ? "agy-acp"
                              : isClaudeCode
                                ? "claude-code"
                                : "codex",
                      );
                      refreshPickerQuotas();
                    }
                  }}
                  className={cn(
                    "relative max-w-full gap-1.5 font-medium sm:px-2.5 bg-white/[0.09] text-zinc-200 hover:bg-white/[0.12] hover:text-zinc-100",
                    openMenu === "model" && "text-zinc-100 ring-2 ring-agy-accent/40",
                  )}
                >
                  {((isClaudeCode && sessionClaudeProfile) ||
                    (isOpenAiCompat && sessionOpenAiCompatProfile) ||
                    (isMuse && sessionMuseAccount && museAccounts.length > 1)) && (
                    <span
                      className={cn(
                        "pointer-events-none absolute -top-2 right-2 z-10 px-1.5 py-[1px] rounded-full text-[9px] leading-[12px] font-semibold max-w-[92px] truncate",
                        isMuse
                          ? "bg-coastal-500 text-white"
                          : isClaudeCode && sessionClaudeProfile
                            ? getClaudeProviderSolidBadgeStyle(sessionClaudeProfile.providerId)
                            : getOpenAiCompatProviderSolidBadgeStyle(
                                sessionOpenAiCompatProfile!.providerId,
                              ),
                      )}
                      title={
                        isMuse && sessionMuseAccount
                          ? `Muse: ${sessionMuseAccount.label} (${sessionMuseAccount.id})`
                          : isClaudeCode && sessionClaudeProfile
                            ? `${sessionClaudeProfile.label} (${sessionClaudeProfile.providerLabel})`
                            : `${sessionOpenAiCompatProfile!.label} (${sessionOpenAiCompatProfile!.providerLabel})`
                      }
                    >
                      {isMuse && sessionMuseAccount
                        ? sessionMuseAccount.label
                        : isClaudeCode && sessionClaudeProfile
                          ? sessionClaudeProfile.label
                          : sessionOpenAiCompatProfile!.label}
                    </span>
                  )}
                  <ProviderLogo
                    src={
                      isMuse
                        ? museLogo
                        : isCodexOpenAi
                          ? chatGptLogo
                          : isAgyAcp
                            ? antigravityLogo
                            : isClaudeCode
                              ? claudeLogo
                              : chatGptLogo
                    }
                    className={cn("size-4 shrink-0", isOpenAiCompat && "text-emerald-300")}
                  />
                  <span className="truncate">{adapterId==="muse"?"Muse Web":activeModelLabel}</span>
                  {(isAgyAcp || isCodexOpenAi || isClaudeCode || isOpenAiCompat) &&
                    activeThinkingLabel && (
                      <span className="text-[11px] font-normal text-coastal-300/90 shrink-0">
                        {activeThinkingLabel}
                      </span>
                    )}
                  {isOpenAiCompat &&
                    nightDiscountActive &&
                    (activeOpenAiCompatProfile
                      ? activeOpenAiCompatProfile.capabilities.nightDiscount
                      : true) &&
                    (activeOpenAiCompatModelMeta?.nightDiscountPercent ??
                      activeModelMeta?.nightDiscountPercent) && (
                      <span className="text-[10px] font-mono tabular-nums text-amber-300/90 shrink-0">
                        -
                        {activeOpenAiCompatModelMeta?.nightDiscountPercent ??
                          activeModelMeta?.nightDiscountPercent}
                        %
                      </span>
                    )}
                  <ChevronDown aria-hidden="true"
                    className={cn(
                      "w-3 h-3 text-zinc-500 shrink-0 transition-transform duration-150",
                      openMenu === "model" && "rotate-180 text-zinc-300",
                    )}
                  />
                </Button>

                {adapterId === "muse" && isRunning && <MusePanel key={session.id} sessionId={session.id}/>}
                <CameraCaptureModal
                  open={cameraOpen}
                  onClose={() => setCameraOpen(false)}
                  onCapture={(file) => {
                    setCameraOpen(false);
                    onAddFiles([file]);
                  }}
                  onUploadFallback={() => {
                    setCameraOpen(false);
                    imageInputRef.current?.click();
                  }}
                />
                <MuseSetupModal
                  open={museSetupOpen}
                  onClose={() => {
                    setMuseSetupOpen(false);
                    refreshMuseStatus();
                    onRefreshMuseStatus?.();
                  }}
                  onNotify={onNotify}
                  onStatusChange={applyLocalMuseStatus}
                />
                <ModalShell
                  open={isModelModalOpen}
                  onClose={() => setOpenMenu(null)}
                  ariaLabel={isSubagentPicker ? "Chọn model cho subagent" : "Chọn model"}
                  mobileSize="full"
                  panelClassName="sm:max-w-md sm:h-[min(660px,86vh)] bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
                >
                  <div className="px-4 sm:px-5 pt-1 sm:pt-3.5 pb-3 border-b border-white/[0.06] space-y-2.5 shrink-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
                        {isSubagentPicker ? (
                          <Bot aria-hidden="true" className="w-4 h-4 text-agy-accent" />
                        ) : (
                          <Sparkles aria-hidden="true" className="w-4 h-4 text-amber-400" />
                        )}
                        <span>{isSubagentPicker ? "Chọn model cho subagent" : "Chọn model"}</span>
                      </div>
                      <Button
                        size="icon-md"
                        onClick={() => setOpenMenu(null)}
                        aria-label={isSubagentPicker ? "Đóng chọn model subagent" : "Đóng chọn model"}
                      >
                        <X aria-hidden="true" className="w-5 h-5 sm:w-4 sm:h-4" />
                      </Button>
                    </div>
                    <div className="min-w-0 overflow-hidden rounded-full bg-agy-sidebar border border-white/[0.06]">
                      <TabRail
                        ariaLabel="Chọn provider"
                        role="tablist"
                        centerKey={modelTab}
                        fadeFrom="from-agy-sidebar"
                        className="gap-0.5 sm:gap-1 p-1"
                      >
                        {sortItemsByProviderOrder(
                          [
                            ["codex-openai", "Codex", chatGptLogo, ""],
                            ["agy-acp", "Antigravity", antigravityLogo, ""],
                            ["claude-code", "Anthropic Compat", claudeLogo, ""],
                            ["codex", "OpenAI Compat", chatGptLogo, "text-emerald-300"],
                            ...(!excludeMuse && (!isSubagentPicker || Boolean(session.projectId))
                              ? ([["muse", "Muse", museLogo, ""]] as const)
                              : []),
                          ] as ReadonlyArray<readonly [ProviderOrderId, string, string, string]>,
                          providerOrder,
                          ([id]) => id,
                        ).map(([id, label, logo, logoClass], index, tabs) => (
                          <button
                            key={id}
                            type="button"
                            role="tab"
                            id={`${providerPanelId}-${id}`}
                            aria-controls={providerPanelId}
                            tabIndex={modelTab === id ? 0 : -1}
                            onKeyDown={(event) => {
                              let next: number;
                              switch (event.key) {
                                case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
                                case "ArrowRight": next = (index + 1) % tabs.length; break;
                                case "Home": next = 0; break;
                                case "End": next = tabs.length - 1; break;
                                default: return;
                              }
                              event.preventDefault();
                              const [target] = tabs[next]!;
                              setModelTab(target);
                              document.getElementById(`${providerPanelId}-${target}`)?.focus({ preventScroll: true });
                            }}
                            aria-selected={modelTab === id}
                            onClick={() => {
                              setModelTab(id);
                            }}
                            className="shrink-0 whitespace-nowrap inline-flex items-center justify-center gap-1.5 rounded-full min-h-9 sm:min-h-0 px-2.5 py-1.5 text-xs font-medium text-zinc-400 transition-colors duration-200 hover:text-zinc-200 hover:bg-white/[0.03] aria-selected:text-zinc-100 aria-selected:hover:bg-transparent"
                          >
                            <ProviderLogo src={logo} className={cn("size-4 shrink-0", logoClass)} />
                            <span>{label}</span>
                          </button>
                        ))}
                      </TabRail>
                    </div>
                  </div>
                  <div className="flex-1 min-h-0 flex flex-col overflow-hidden px-3 sm:px-4 py-2.5">
                    {!isSubagentPicker && (viewingOtherProviderWithHistory ? (
                      <div className="mb-1.5 px-2.5 py-1.5 rounded-lg bg-agy-secondary-surface/55 border border-agy-secondary/25 text-[10.5px] text-coastal-200/95 leading-snug shrink-0">
                        Đổi provider: áp dụng từ turn sau, ngữ cảnh được chuyển tiếp.
                      </div>
                    ) : (
                      session.turnCount > 0 &&
                      ((modelTab === "codex-openai" &&
                        threadOwnerAdapter === "codex-openai" &&
                        threadOwnerAccount &&
                        activeCodexAccountId &&
                        threadOwnerAccount !== activeCodexAccountId) ||
                        (modelTab === "claude-code" &&
                          threadOwnerAdapter === "claude-code" &&
                          activeClaudeProfileId &&
                          (threadOwnerAccount ?? "default") !== activeClaudeProfileId) ||
                        (modelTab === "codex" &&
                          threadOwnerAdapter === "codex" &&
                          activeOpenAiCompatProfileId &&
                          (threadOwnerAccount ?? "default") !== activeOpenAiCompatProfileId) ||
                        (modelTab === "muse" &&
                          threadOwnerAdapter === "muse" &&
                          activeMuseAccountId &&
                          (threadOwnerAccount ?? "default") !== activeMuseAccountId)) && (
                        <div className="mb-1.5 px-2.5 py-1.5 rounded-lg bg-agy-secondary-surface/55 border border-agy-secondary/25 text-[10.5px] text-coastal-200/95 leading-snug shrink-0">
                          {modelTab === "claude-code"
                            ? "Đổi profile Anthropic Compat — áp dụng từ turn sau, ngữ cảnh được chuyển tiếp."
                            : modelTab === "codex"
                              ? "Đổi profile OpenAI Compat — áp dụng từ turn sau, ngữ cảnh được chuyển tiếp."
                              : modelTab === "muse"
                                ? "Đổi tài khoản Muse — áp dụng từ turn sau, ngữ cảnh được chuyển tiếp."
                                : "Đổi tài khoản Codex — áp dụng từ turn sau, ngữ cảnh được chuyển tiếp."}
                        </div>
                      )
                    ))}
                    <div key={modelTab} role="tabpanel" id={providerPanelId} aria-labelledby={`${providerPanelId}-${modelTab}`} className="flex min-h-0 flex-1 flex-col overflow-hidden">
                      {modelTab === "codex-openai" && (
                        <>
                        <div className="flex items-center justify-end gap-1.5 px-2 pt-1 pb-1 shrink-0">

                          {(activeCodexAccount?.account?.planType ??
                            codexOpenAiStatus?.account?.planType) && (
                            <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9px] font-medium normal-case shrink-0">
                              {activeCodexAccount?.account?.planType ??
                                codexOpenAiStatus?.account?.planType}
                            </span>
                          )}

                          {onRefreshCodexOpenAiStatus && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRefreshCodexOpenAiStatus(true);
                              }}
                              disabled={codexOpenAiStatusLoading}
                              title="Kiểm tra lại trạng thái & model Codex"
                              aria-label="Kiểm tra lại trạng thái & model Codex"
                              className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                            >
                              <RefreshCw aria-hidden="true"
                                className={cn("w-3 h-3", codexOpenAiStatusLoading && "animate-spin")}
                              />
                            </button>
                          )}
                        </div>

                        <div className="min-h-0 flex-1 space-y-px overflow-y-auto overscroll-contain">
                        {codexOpenAiStatusLoading && codexOpenAiModels.length === 0 ? (
                          <div className="px-2.5 py-2 text-[11px] text-zinc-500 flex items-center gap-1.5">
                            <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                            <span>Đang tải model Codex…</span>
                          </div>
                        ) : codexOpenAiModels.length > 0 ? (
                          <>
                            {isCodexOpenAi &&
                              !visibleCodexOpenAiModels.some((m) => m.id === model) &&
                              model && (
                                <Button
                                  align="between"
                                  variant="ghost"
                                  size="sm"
                                  fullWidth
                                  onClick={() => setOpenMenu(null)}
                                  className="gap-2 bg-white/[0.07] text-zinc-200"
                                >
                                  <span className="truncate">{model}</span>
                                  <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                </Button>
                              )}
                            {visibleCodexOpenAiModels.map((m) => {
                              const selected = isSubagentPicker
                                ? subagentTarget?.mode === "explicit" &&
                                  subagentTarget.adapterId === "codex-openai" &&
                                  subagentTarget.model === m.id &&
                                  (subagentTarget.accountId ?? activeCodexAccountId) === activeCodexAccountId
                                : isCodexOpenAi && m.id === model;
                              const levels = m.thinkingLevels ?? [];
                              const codexRowDefault =
                                resolveConfiguredThinking(
                                  "codex-openai",
                                  m.id,
                                  levels,
                                  m.defaultThinkingLevel,
                                ) ??
                                levels.find((l) => l.value === "medium")?.value ??
                                levels[0]?.value;
                              const switchingRowModel = !isCodexOpenAi || m.id !== model;
                              const rowDefaultEffort =
                                !switchingRowModel &&
                                thinkingLevel &&
                                levels.some((x) => x.value === thinkingLevel)
                                  ? thinkingLevel
                                  : codexRowDefault;
                              const rowEffortValue =
                                levels.length > 0
                                  ? selected
                                    ? isSubagentPicker
                                      ? (levels.find(
                                          (l) =>
                                            l.value ===
                                            (subagentTarget?.mode === "explicit"
                                              ? subagentTarget.thinkingLevel
                                              : undefined),
                                        )?.value ?? codexRowDefault)
                                      : activeThinkingValue
                                    : (levels.find((l) => l.value === rowDefaultEffort)?.value ??
                                      codexRowDefault)
                                  : undefined;
                              const rowEffortLabel = rowEffortValue
                                ? (levels.find((l) => l.value === rowEffortValue)?.name ??
                                    rowEffortValue)
                                : null;
                              const pinned = visibleCodexOpenAiModels[0]?.id === m.id;
                              return (
                                <div
                                  key={`codex-openai:${m.id}`}
                                  className={cn(
                                    "group flex items-center justify-between gap-1 rounded-full h-[34px] md:h-[32px] transition-colors duration-150",
                                    selected
                                      ? "bg-white/[0.08] text-zinc-50 font-medium"
                                      : "text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100",
                                  )}
                                >
                                  <button
                                    type="button"
                                    title={m.description}
                                    onClick={() => selectCodexOpenAiModel(m)}
                                    className="flex-1 min-w-0 h-full inline-flex items-center pl-[12px] pr-1 text-left text-[12px] font-medium truncate outline-none rounded-l-full focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:pointer-events-none"
                                  >
                                    <span className="truncate">{m.label}</span>
                                  </button>
                                  <div className="flex items-center gap-1 pr-2 shrink-0">
                                    {levels.length > 1 && rowEffortValue ? (
                                      <InlineEffortSelect
                                        value={rowEffortValue}
                                        options={levels}
                                        selected={selected}
                                        ariaLabel={`Reasoning effort cho ${m.label}`}
                                        onChange={(val) => selectCodexOpenAiModel(m, val)}
                                      />
                                    ) : rowEffortLabel ? (
                                      <span
                                        className={cn(
                                          "text-[10.5px] px-1",
                                          selected ? "text-coastal-300" : "text-zinc-500",
                                        )}
                                      >
                                        {rowEffortLabel}
                                      </span>
                                    ) : null}
                                    {selected && <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                                    {pinned && <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[10px] font-medium text-white">Mặc định</span>}
                                  </div>
                                </div>
                              );
                            })}
                          </>
                        ) : (
                          <div className="mx-1.5 mb-1 px-2.5 py-2 rounded-lg bg-agy-surface border border-white/[0.06] text-[11px] text-zinc-400 leading-snug space-y-1.5">
                            <div>
                              {codexOpenAiStatus && !codexOpenAiStatus.installed
                                ? "Cài `@openai/codex` trên Hub server rồi đăng nhập ChatGPT để dùng Codex chính chủ."
                                : "Đăng nhập tài khoản ChatGPT Plus / Pro để dùng Codex chính chủ trực tiếp từ Hub."}
                            </div>
                            {codexOpenAiStatus?.error && (
                              <div className="font-mono text-[10px] text-amber-300/80 break-words">
                                {codexOpenAiStatus.error}
                              </div>
                            )}
                            <Button
                              variant="coastal"
                              size="sm"
                              onClick={() => {
                                setOpenMenu(null);
                                onOpenSettings("global", "providers", "codex-openai");
                              }}
                              className="w-full justify-center text-[11px] py-1"
                            >
                              Đăng nhập ChatGPT…
                            </Button>
                          </div>
                        )}
                        </div>
                        </>
                      )}
                      {modelTab === "agy-acp" && (
                        <>
                        <div className="flex items-center justify-end gap-1.5 px-2 pt-1 pb-1 shrink-0">

                          {(activeAgyAccount?.tier?.name ?? agyNodeStatus?.tier?.name) && (
                            <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9px] font-medium normal-case shrink-0">
                              {activeAgyAccount?.tier?.name ?? agyNodeStatus?.tier?.name}
                            </span>
                          )}

                          {onRefreshAgyStatus && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRefreshAgyStatus();
                              }}
                              disabled={agyNodeStatusLoading}
                              title="Kiểm tra lại trạng thái & model trên node"
                              aria-label="Kiểm tra lại trạng thái & model trên node"
                              className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                            >
                              <RefreshCw aria-hidden="true"
                                className={cn("w-3 h-3", agyNodeStatusLoading && "animate-spin")}
                              />
                            </button>
                          )}
                        </div>

                        <div className="min-h-0 flex-1 space-y-px overflow-y-auto overscroll-contain">
                        {agyNodeStatusLoading && agyModels.length === 0 ? (
                          <div className="px-2.5 py-2 text-[11px] text-zinc-500 flex items-center gap-1.5">
                            <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                            <span>Đang kiểm tra Antigravity trên node…</span>
                          </div>
                        ) : agyModels.length > 0 ? (
                          <>
                            {agyNodeStatus && !agyNodeStatus.versionSupported && agyNodeStatus.versionWarning && (
                              <div className="mx-1.5 mb-1 px-2 py-1 rounded-lg bg-amber-500/10 border border-amber-400/20 text-[10.5px] text-amber-200/90 leading-snug">
                                {agyNodeStatus.versionWarning}
                              </div>
                            )}
                            {isAgyAcp &&
                              !visibleAgyModels.some((m) => m.id === model) &&
                              !isAgyOrchestratorModel(model) &&
                              model && (
                                <Button
                                  align="between"
                                  variant="ghost"
                                  size="sm"
                                  fullWidth
                                  onClick={() => setOpenMenu(null)}
                                  className="gap-2 bg-white/[0.07] text-zinc-200"
                                >
                                  <span className="truncate">{model}</span>
                                  <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                </Button>
                              )}
                            {(() => {
                              const canConfigOrchestrator = Boolean(
                                onUpdateAgyOrchestrator && agyNodeStatus?.hubMode !== false,
                              );
                              const orchSelected = isSubagentPicker
                                ? subagentTarget?.mode === "explicit" &&
                                  subagentTarget.adapterId === "agy-acp" &&
                                  isAgyOrchestratorModel(subagentTarget.model) &&
                                  (subagentTarget.accountId ?? activeAgyAccountId) === activeAgyAccountId
                                : isAgyAcp && isAgyOrchestratorModel(model);
                              const showOrchestratorConfig =
                                canConfigOrchestrator && orchestratorConfigOpen;
                              const hasCustomOrchestrator = Boolean(
                                agyNodeStatus?.orchestrator?.planner ||
                                  agyNodeStatus?.orchestrator?.executor,
                              );
                              const orchSummary = formatOrchestratorCompactSummary(
                                agyNodeStatus?.orchestrator,
                                agyModels,
                              );
                              const pickerEntries = collapseAgyModelsForPicker(
                                visibleAgyModels,
                                agyNodeStatus?.orchestrator,
                                isAgyAcp ? model : null,
                              );

                              return pickerEntries.map((entry) => {
                                const m = entry.model;
                                if (entry.kind === "orchestrator") {
                                  const selected = orchSelected;
                                  const pinned = isAgyOrchestratorModel(visibleAgyModels[0]?.id ?? "");
                                  return (
                                    <div key="agy:orchestrator">
                                      <div
                                        className={cn(
                                          "group flex items-center justify-between gap-1 rounded-full h-[34px] md:h-[32px] transition-colors duration-150",
                                          selected
                                            ? "bg-white/[0.08] text-zinc-50 font-medium"
                                            : "text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100",
                                        )}
                                      >
                                        <button
                                          type="button"
                                          title={
                                            orchSummary
                                              ? `Orchestrator (${orchSummary})`
                                              : (m.description ?? "Orchestrator")
                                          }
                                          onClick={() => selectAgyModel(m)}
                                          className="flex-1 min-w-0 h-full inline-flex items-center pl-[12px] pr-1 text-left text-[12px] font-medium truncate outline-none rounded-l-full focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:pointer-events-none"
                                        >
                                          <span className="truncate">{entry.label}</span>
                                        </button>
                                        <div className="flex items-center gap-1 pr-2 shrink-0">
                                          {canConfigOrchestrator && (
                                            <button
                                              type="button"
                                              aria-expanded={showOrchestratorConfig}
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                setOrchestratorConfigOpen((prev) => !prev);
                                              }}
                                              onPointerDown={(e) => e.stopPropagation()}
                                              title="Cấu hình Planner & Executor cho Orchestrator"
                                              aria-label="Cấu hình Planner và Executor"
                                              className={cn(
                                                "inline-flex items-center gap-1 rounded-full border px-2 h-[24px] md:h-[22px] text-[10.5px] font-medium transition-colors cursor-pointer",
                                                showOrchestratorConfig || hasCustomOrchestrator
                                                  ? "border-agy-accent/35 bg-agy-accent/15 text-agy-accent"
                                                  : "border-white/[0.08] bg-white/[0.03] text-zinc-400 hover:text-zinc-100 hover:border-white/[0.16]",
                                              )}
                                            >
                                              <SlidersHorizontal aria-hidden="true" className="w-2.5 h-2.5 shrink-0" />
                                              <span>Config</span>
                                            </button>
                                          )}
                                          {selected && (
                                            <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                          )}
                                          {pinned && <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[10px] font-medium text-white">Mặc định</span>}
                                        </div>
                                      </div>
                                      {showOrchestratorConfig && onUpdateAgyOrchestrator && (
                                        <AgyOrchestratorConfigPanel
                                          variant="compact"
                                          config={agyNodeStatus?.orchestrator}
                                          models={agyModels}
                                          busy={agyNodeStatusLoading}
                                          onUpdate={handleComposerUpdateOrchestrator}
                                        />
                                      )}
                                    </div>
                                  );
                                }

                                const selected = isSubagentPicker
                                  ? subagentTarget?.mode === "explicit" &&
                                    subagentTarget.adapterId === "agy-acp" &&
                                    subagentTarget.model === m.id &&
                                    (subagentTarget.accountId ?? activeAgyAccountId) === activeAgyAccountId
                                  : isAgyAcp && m.id === model;
                                const levels = getModelThinkingLevels(m);
                                const agyRowDefault =
                                  resolveConfiguredThinking(
                                    "agy-acp",
                                    m.id,
                                    levels,
                                    m.defaultThinkingLevel,
                                  ) ??
                                  levels.find((l) => l.value === "high")?.value ??
                                  levels[0]?.value;
                                const switchingRowModel = !isAgyAcp || m.id !== model;
                                const rowDefaultEffort =
                                  !switchingRowModel &&
                                  thinkingLevel &&
                                  levels.some((x) => x.value === thinkingLevel)
                                    ? thinkingLevel
                                    : agyRowDefault;
                                const rowEffortValue =
                                  levels.length > 0
                                    ? selected
                                      ? isSubagentPicker
                                        ? (levels.find(
                                            (l) =>
                                              l.value ===
                                              (subagentTarget?.mode === "explicit"
                                                ? subagentTarget.thinkingLevel
                                                : undefined),
                                          )?.value ?? agyRowDefault)
                                        : activeThinkingValue
                                      : (levels.find((l) => l.value === rowDefaultEffort)?.value ??
                                        agyRowDefault)
                                    : undefined;
                                const rowEffortLabel = rowEffortValue
                                  ? (levels.find((l) => l.value === rowEffortValue)?.name ??
                                      rowEffortValue)
                                  : null;
                                const pinned = visibleAgyModels[0]?.id === m.id;
                                return (
                                  <div
                                    key={`agy:${m.id}`}
                                    className={cn(
                                      "group flex items-center justify-between gap-1 rounded-full h-[34px] md:h-[32px] transition-colors duration-150",
                                      selected
                                        ? "bg-white/[0.08] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100",
                                    )}
                                  >
                                    <button
                                      type="button"
                                      title={m.description}
                                      onClick={() => selectAgyModel(m)}
                                      className="flex-1 min-w-0 h-full inline-flex items-center pl-[12px] pr-1 text-left text-[12px] font-medium truncate outline-none rounded-l-full focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:pointer-events-none"
                                    >
                                      <span className="truncate">{entry.label}</span>
                                    </button>
                                    <div className="flex items-center gap-1 pr-2 shrink-0">
                                      {levels.length > 1 && rowEffortValue ? (
                                        <InlineEffortSelect
                                          value={rowEffortValue}
                                          options={levels}
                                          selected={selected}
                                          ariaLabel={`Thinking level cho ${m.label}`}
                                          onChange={(val) => selectAgyModel(m, val)}
                                        />
                                      ) : rowEffortLabel ? (
                                        <span
                                          className={cn(
                                            "text-[10.5px] px-1",
                                            selected ? "text-coastal-300" : "text-zinc-500",
                                          )}
                                        >
                                          {rowEffortLabel}
                                        </span>
                                      ) : null}
                                      {selected && (
                                        <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                      )}
                                      {pinned && <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[10px] font-medium text-white">Mặc định</span>}
                                    </div>
                                  </div>
                                );
                              });
                            })()}
                          </>
                        ) : (
                          <div className="mx-1.5 mb-1 px-2.5 py-2 rounded-lg bg-agy-surface border border-white/[0.06] text-[11px] text-zinc-400 leading-snug">
                            {agyNodeStatus?.authHint ||
                              "Cài `agy` (>= 1.5.10) và đăng nhập trực tiếp trên node để dùng Antigravity."}
                            {agyNodeStatus?.error && (
                              <div className="mt-1 font-mono text-[10px] text-amber-300/80 break-words">
                                {agyNodeStatus.error}
                              </div>
                            )}
                          </div>
                        )}
                        </div>
                        </>
                      )}
                      {modelTab === "claude-code" && (
                        <>
                        <div className="flex items-center justify-end gap-1.5 px-2 pt-1 pb-1 shrink-0">

                          {activeClaudeProfile && (
                            <span
                              className={cn(
                                "px-1.5 py-px rounded-full text-[9px] font-semibold normal-case shrink-0",
                                getClaudeProviderSolidBadgeStyle(activeClaudeProfile.providerId),
                              )}
                            >
                              {activeClaudeProfile.providerLabel}
                            </span>
                          )}

                          {onRefreshClaudeCodeStatus && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRefreshClaudeCodeStatus(true);
                              }}
                              disabled={claudeCodeStatusLoading}
                              title="Kiểm tra lại trạng thái & model Anthropic Compat"
                              aria-label="Kiểm tra lại trạng thái & model Anthropic Compat"
                              className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                            >
                              <RefreshCw aria-hidden="true"
                                className={cn("w-3 h-3", claudeCodeStatusLoading && "animate-spin")}
                              />
                            </button>
                          )}
                        </div>

                        {claudeCodeStatus &&
                        (!claudeCodeStatus.installed ||
                          (claudeProfiles.length === 0 && !claudeCodeStatus.configured)) ? (
                          <div className="min-h-0 flex-1 space-y-px overflow-y-auto overscroll-contain">
                          <div className="mx-1.5 mb-1 px-2.5 py-2 rounded-lg bg-agy-surface border border-white/[0.06] text-[11px] text-zinc-400 leading-snug space-y-1.5">
                            <div>
                              {!claudeCodeStatus.installed
                                ? "Cài `@anthropic-ai/claude-code` trên Hub host rồi cấu hình Base URL & Auth Token để dùng Anthropic Compat."
                                : "Thêm profile OpenRouter / Alibaba Token Plan / Stali / Gamikey / Anthropic trong Settings để dùng Anthropic Compat."}
                            </div>
                            <Button
                              variant="coastal"
                              size="sm"
                              onClick={() => {
                                setOpenMenu(null);
                                onOpenSettings("global", "providers", "claude-code");
                              }}
                              className="w-full justify-center text-[11px] py-1"
                            >
                              Cấu hình Anthropic Compat…
                            </Button>
                          </div>
                          </div>
                        ) : (
                          <>
                            {activeClaudeProfile && !activeClaudeProfile.configured && (
                              <div className="mx-1.5 mb-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-400/25 text-[10.5px] text-amber-200 flex items-center justify-between gap-2 shrink-0">
                                <span className="truncate">
                                  Profile &ldquo;{activeClaudeProfile.label}&rdquo; chưa có Auth Token.
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenu(null);
                                    onOpenSettings("global", "providers", "claude-code");
                                  }}
                                  className="underline underline-offset-2 shrink-0 hover:text-amber-100"
                                >
                                  Cấu hình
                                </button>
                              </div>
                            )}
                            {visibleClaudeCodeModels.length > 12 && (
                              <div className="px-1.5 pb-1.5 shrink-0">
                                <div className="relative flex items-center">
                                  <Search aria-hidden="true" className="w-3 h-3 text-zinc-500 absolute left-2.5 pointer-events-none" />
                                  <input
                                    type="text"
                                    value={claudeSearch}
                                    onChange={(e) => setClaudeSearch(e.target.value)}
                                    onClick={(e) => e.stopPropagation()}
                                    placeholder={`Tìm trong ${visibleClaudeCodeModels.length} model…`}
                                    className="w-full bg-agy-code border border-white/[0.08] rounded-lg pl-7 pr-2.5 py-1 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/40"
                                  />
                                </div>
                              </div>
                            )}
                            <div className="min-h-0 flex-1 space-y-px overflow-y-auto overscroll-contain">
                            {isClaudeCode && !visibleClaudeCodeModels.some((m) => m.id === model) && model && (
                              <Button
                                align="between"
                                variant="ghost"
                                size="sm"
                                fullWidth
                                onClick={() => setOpenMenu(null)}
                                className="gap-2 bg-white/[0.07] text-zinc-200"
                              >
                                <span className="truncate">{model}</span>
                                <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                              </Button>
                            )}
                            {filteredVisibleClaudeModels.length === 0 ? (
                              <div className="px-2 py-4 text-center text-[11px] text-zinc-500">
                                {claudeSearch.trim()
                                  ? "Không có model khớp tìm kiếm."
                                  : "Profile này chưa có model nào."}
                              </div>
                            ) : (
                              filteredVisibleClaudeModels.map((m) => {
                                const selected = isSubagentPicker
                                  ? subagentTarget?.mode === "explicit" &&
                                    subagentTarget.adapterId === "claude-code" &&
                                    subagentTarget.model === m.id &&
                                    (subagentTarget.accountId ?? activeClaudeProfileId) === activeClaudeProfileId
                                  : isClaudeCode && m.id === model;
                                const rowSpec = toEffectiveEffortSpecFromModel(m, {
                                  engine: "claude-code",
                                  providerId:
                                    activeClaudeProfile?.providerId ?? claudeCodeStatus?.providerId,
                                });
                                const levels = rowSpec.supported ? toEffortOptions(rowSpec.levels) : [];
                                const claudeRowDefault =
                                  resolveConfiguredThinking(
                                    "claude-code",
                                    m.id,
                                    levels,
                                    rowSpec.defaultLevel,
                                    claudeProfiles.length === 0,
                                  ) ??
                                  levels.find((l) => l.value === "medium")?.value ??
                                  levels[0]?.value;
                                const switchingRowModel = !isClaudeCode || m.id !== model;
                                const rowDefaultEffort =
                                  !switchingRowModel &&
                                  thinkingLevel &&
                                  levels.some((x) => x.value === thinkingLevel)
                                    ? thinkingLevel
                                    : claudeRowDefault;
                                const rowEffortValue =
                                  levels.length > 0
                                    ? selected
                                      ? isSubagentPicker
                                        ? (levels.find(
                                            (l) =>
                                              l.value ===
                                              (subagentTarget?.mode === "explicit"
                                                ? subagentTarget.thinkingLevel
                                                : undefined),
                                          )?.value ?? claudeRowDefault)
                                        : activeThinkingValue
                                      : (levels.find((l) => l.value === rowDefaultEffort)?.value ??
                                        claudeRowDefault)
                                    : undefined;
                                const rowEffortLabel = rowEffortValue
                                  ? (levels.find((l) => l.value === rowEffortValue)?.name ??
                                      rowEffortValue)
                                  : null;
                                const ctxShort = formatClaudeContextShort(m.contextWindow);
                                const pricingDesc = describeClaudePricing(m.pricing);
                                const titleText = [
                                  m.description || m.id,
                                  `Context ${ctxShort}`,
                                  pricingDesc?.full ?? null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ");
                                const shortPrice = pricingDesc?.short ?? null;
                                const pinned = visibleClaudeCodeModels[0]?.id === m.id;
                                return (
                                  <div
                                    key={`claude-code:${m.id}`}
                                    className={cn(
                                      "group flex items-center justify-between gap-1 rounded-full h-[34px] md:h-[32px] transition-colors duration-150",
                                      selected
                                        ? "bg-white/[0.08] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100",
                                    )}
                                  >
                                    <button
                                      type="button"
                                      title={titleText}
                                      onClick={() => selectClaudeCodeModel(m)}
                                      className="flex-1 min-w-0 h-full inline-flex items-center pl-[12px] pr-1 text-left text-[12px] font-medium truncate outline-none rounded-l-full focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:pointer-events-none"
                                    >
                                      <span className="truncate">{m.label}</span>
                                    </button>
                                    <div className="flex items-center gap-1 pr-2 shrink-0">
                                      {shortPrice && (
                                        <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
                                          {shortPrice}
                                        </span>
                                      )}
                                      {levels.length > 1 && rowEffortValue ? (
                                        <InlineEffortSelect
                                          value={rowEffortValue}
                                          options={levels}
                                          selected={selected}
                                          ariaLabel={`Effort cho ${m.label}`}
                                          onChange={(val) => selectClaudeCodeModel(m, val)}
                                        />
                                      ) : rowEffortLabel ? (
                                        <span
                                          className={cn(
                                            "text-[10.5px] px-1",
                                            selected ? "text-coastal-300" : "text-zinc-500",
                                          )}
                                        >
                                          {rowEffortLabel}
                                        </span>
                                      ) : null}
                                      {selected && <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                                      {pinned && <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[10px] font-medium text-white">Mặc định</span>}
                                    </div>
                                  </div>
                                );
                              })
                            )}
                            </div>
                          </>
                        )}
                        </>
                      )}
                      {modelTab === "codex" && (
                        <>
                        <div className="flex items-center justify-end gap-1.5 px-2 pt-1 pb-1 shrink-0">

                          {activeOpenAiCompatProfile && (
                            <span
                              className={cn(
                                "px-1.5 py-px rounded-full text-[9px] font-semibold normal-case shrink-0",
                                getOpenAiCompatProviderSolidBadgeStyle(
                                  activeOpenAiCompatProfile.providerId,
                                ),
                              )}
                            >
                              {activeOpenAiCompatProfile.providerLabel}
                            </span>
                          )}

                          {onRefreshOpenAiCompatStatus && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRefreshOpenAiCompatStatus(true);
                              }}
                              disabled={openAiCompatStatusLoading}
                              title="Kiểm tra lại trạng thái & model OpenAI Compat"
                              aria-label="Kiểm tra lại trạng thái & model OpenAI Compat"
                              className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                            >
                              <RefreshCw aria-hidden="true"
                                className={cn("w-3 h-3", openAiCompatStatusLoading && "animate-spin")}
                              />
                            </button>
                          )}
                        </div>

                        {openAiCompatStatus &&
                        (!openAiCompatStatus.installed ||
                          (openAiCompatProfiles.length === 0 && !openAiCompatStatus.configured)) ? (
                          <div className="min-h-0 flex-1 space-y-px overflow-y-auto overscroll-contain">
                          <div className="mx-1.5 mb-1 px-2.5 py-2 rounded-lg bg-agy-surface border border-white/[0.06] text-[11px] text-zinc-400 leading-snug space-y-1.5">
                            <div>
                              {!openAiCompatStatus.installed
                                ? "Cài Codex CLI (`@openai/codex`) trên Hub server để dùng OpenAI Compat."
                                : "Thêm profile Alibaba Token Plan / OpenRouter / OpenAI / Stali / Gamikey / Custom trong Settings để dùng OpenAI Compat."}
                            </div>
                            <Button
                              variant="coastal"
                              size="sm"
                              onClick={() => {
                                setOpenMenu(null);
                                onOpenSettings("global", "providers", "codex");
                              }}
                              className="w-full justify-center text-[11px] py-1"
                            >
                              Cấu hình OpenAI Compat…
                            </Button>
                          </div>
                          </div>
                        ) : (
                          <>
                            {activeOpenAiCompatProfile && !activeOpenAiCompatProfile.configured && (
                              <div className="mx-1.5 mb-1.5 px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-400/25 text-[10.5px] text-amber-200 flex items-center justify-between gap-2 shrink-0">
                                <span className="truncate">
                                  Profile &ldquo;{activeOpenAiCompatProfile.label}&rdquo; chưa có API Key.
                                </span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setOpenMenu(null);
                                    onOpenSettings("global", "providers", "codex");
                                  }}
                                  className="underline underline-offset-2 shrink-0 hover:text-amber-100"
                                >
                                  Cấu hình
                                </button>
                              </div>
                            )}
                            {visibleOpenAiCompatModels.length > 12 && (
                              <div className="px-1.5 pb-1.5 shrink-0">
                                <div className="relative flex items-center">
                                  <Search aria-hidden="true" className="w-3 h-3 text-zinc-500 absolute left-2.5 pointer-events-none" />
                                  <input
                                    type="text"
                                    value={openAiCompatSearch}
                                    onChange={(e) => setOpenAiCompatSearch(e.target.value)}
                                    onClick={(e) => e.stopPropagation()}
                                    placeholder={`Tìm trong ${visibleOpenAiCompatModels.length} model…`}
                                    className="w-full bg-agy-code border border-white/[0.08] rounded-lg pl-7 pr-2.5 py-1 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/40"
                                  />
                                </div>
                              </div>
                            )}
                            <div className="min-h-0 flex-1 space-y-px overflow-y-auto overscroll-contain">
                            {isOpenAiCompat &&
                              !visibleOpenAiCompatModels.some((m) => m.id === model) &&
                              model && (
                                <Button
                                  align="between"
                                  variant="ghost"
                                  size="sm"
                                  fullWidth
                                  onClick={() => setOpenMenu(null)}
                                  className="gap-2 bg-white/[0.07] text-zinc-200"
                                >
                                  <span className="truncate">{model}</span>
                                  <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                </Button>
                              )}
                            {filteredVisibleOpenAiCompatModels.length === 0 ? (
                              <div className="px-2 py-4 text-center text-[11px] text-zinc-500">
                                {openAiCompatSearch.trim()
                                  ? "Không có model khớp tìm kiếm."
                                  : "Profile này chưa có model nào."}
                              </div>
                            ) : (
                              filteredVisibleOpenAiCompatModels.map((m) => {
                                const selected = isSubagentPicker
                                  ? subagentTarget?.mode === "explicit" &&
                                    subagentTarget.adapterId === "codex" &&
                                    subagentTarget.model === m.id &&
                                    (subagentTarget.accountId ?? activeOpenAiCompatProfileId) === activeOpenAiCompatProfileId
                                  : isOpenAiCompat && m.id === model;
                                const rowSpec = toEffectiveEffortSpecFromModel(m, {
                                  engine: "codex",
                                  providerId:
                                    activeOpenAiCompatProfile?.providerId ??
                                    openAiCompatStatus?.providerId,
                                });
                                const levels = rowSpec.supported ? toEffortOptions(rowSpec.levels) : [];
                                const compatRowDefault =
                                  resolveConfiguredThinking(
                                    "codex",
                                    m.id,
                                    levels,
                                    rowSpec.defaultLevel,
                                    openAiCompatProfiles.length === 0,
                                  ) ??
                                  levels.find((l) => l.value === "medium")?.value ??
                                  levels[0]?.value;
                                const switchingRowModel = !isOpenAiCompat || m.id !== model;
                                const rowDefaultEffort =
                                  !switchingRowModel &&
                                  thinkingLevel &&
                                  levels.some((x) => x.value === thinkingLevel)
                                    ? thinkingLevel
                                    : compatRowDefault;
                                const rowEffortValue =
                                  levels.length > 0
                                    ? selected
                                      ? isSubagentPicker
                                        ? (levels.find(
                                            (l) =>
                                              l.value ===
                                              (subagentTarget?.mode === "explicit"
                                                ? subagentTarget.thinkingLevel
                                                : undefined),
                                          )?.value ?? compatRowDefault)
                                        : activeThinkingValue
                                      : (levels.find((l) => l.value === rowDefaultEffort)?.value ??
                                        compatRowDefault)
                                    : undefined;
                                const rowEffortLabel = rowEffortValue
                                  ? (levels.find((l) => l.value === rowEffortValue)?.name ??
                                      rowEffortValue)
                                  : null;
                                const ctxShort = formatOpenAiCompatContextShort(m.contextWindow);
                                const pricingDesc = describeOpenAiCompatPricing(m.pricing);
                                const showNight =
                                  Boolean(nightDiscountActive) &&
                                  Boolean(m.nightDiscountPercent) &&
                                  (!activeOpenAiCompatProfile ||
                                    activeOpenAiCompatProfile.capabilities.nightDiscount);
                                const titleText = [
                                  m.description || m.id,
                                  ctxShort ? `Context ${ctxShort}` : null,
                                  pricingDesc?.full ?? null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ");
                                const shortPrice = pricingDesc?.short ?? null;
                                const pinned = visibleOpenAiCompatModels[0]?.id === m.id;
                                return (
                                  <div
                                    key={`openai-compat:${m.id}`}
                                    className={cn(
                                      "group flex items-center justify-between gap-1 rounded-full h-[34px] md:h-[32px] transition-colors duration-150",
                                      selected
                                        ? "bg-white/[0.08] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.06] hover:text-zinc-100",
                                    )}
                                  >
                                    <button
                                      type="button"
                                      title={titleText}
                                      onClick={() => selectOpenAiCompatModel(m)}
                                      className="flex-1 min-w-0 h-full inline-flex items-center pl-[12px] pr-1 text-left text-[12px] font-medium truncate outline-none rounded-l-full focus-visible:ring-2 focus-visible:ring-agy-accent/40 disabled:pointer-events-none"
                                    >
                                      <span className="truncate">{m.label}</span>
                                    </button>
                                    <div className="flex items-center gap-1 pr-2 shrink-0">
                                      {shortPrice && (
                                        <span className="text-[10px] font-mono text-zinc-500 tabular-nums">
                                          {shortPrice}
                                        </span>
                                      )}
                                      {showNight && (
                                        <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                                          -{m.nightDiscountPercent}%
                                        </span>
                                      )}
                                      {levels.length > 1 && rowEffortValue ? (
                                        <InlineEffortSelect
                                          value={rowEffortValue}
                                          options={levels}
                                          selected={selected}
                                          ariaLabel={`Reasoning effort cho ${m.label}`}
                                          onChange={(val) => selectOpenAiCompatModel(m, val)}
                                        />
                                      ) : rowEffortLabel ? (
                                        <span
                                          className={cn(
                                            "text-[10.5px] px-1",
                                            selected ? "text-coastal-300" : "text-zinc-500",
                                          )}
                                        >
                                          {rowEffortLabel}
                                        </span>
                                      ) : null}
                                      {selected && <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                                      {pinned && <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[10px] font-medium text-white">Mặc định</span>}
                                    </div>
                                  </div>
                                );
                              })
                            )}
                            </div>
                          </>
                        )}
                        </>
                      )}
                      {modelTab === "muse" && (() => {
                        const museAvailable = adapters.some((a) => a.id === "muse");
                        const hasProject = Boolean(session.projectId);
                        const canSelectMuse = museAvailable && hasProject;
                        const museSelected = isSubagentPicker
                          ? subagentTarget?.mode === "explicit" && subagentTarget.adapterId === "muse"
                          : isMuse;
                        const selectedAccId = activeMuseAccountId;
                        const selectedAcc = activeMuseAccount;
                        const selectedVisible = resolveVisibleMuseQuota<MuseQuotaSnapshot>(
                          selectedAcc,
                          museQuotaById,
                          museQuotaErrorById,
                          museQuotaLoadingById,
                        );
                        const selectedQuota = selectedVisible.quota;
                        const selectedQuotaLoading = selectedVisible.loading;
                        const selectedQuotaError = selectedVisible.error;
                        const anyMuseConfigured =
                          museAccounts.some((a) => a.authConfigured) ||
                          Boolean(museStatus?.authConfigured);
                        const anyMuseOnline =
                          museAccounts.some((a) => a.workerConnected) ||
                          Boolean(museStatus?.workerConnected);
                        return (
                          <>
                            <div className="flex items-center justify-end gap-1.5 px-2 pt-1 pb-1 shrink-0">

                              <span
                                className={cn(
                                  "px-1.5 py-px rounded-full text-[9px] font-semibold normal-case shrink-0",
                                  anyMuseOnline || anyMuseConfigured
                                    ? "bg-emerald-400 text-zinc-950"
                                    : "bg-amber-400 text-zinc-950",
                                )}
                              >
                                {anyMuseOnline
                                  ? "WS Online"
                                  : anyMuseConfigured
                                    ? "Sẵn sàng"
                                    : "Chưa cấu hình"}
                              </span>

                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  refreshMuseStatus(selectedAccId);
                                  if (selectedAccId) refreshMuseQuota(true, selectedAccId);
                                }}
                                disabled={museStatusLoading || selectedQuotaLoading}
                                title="Kiểm tra lại trạng thái & hạn mức Muse"
                                aria-label="Kiểm tra lại trạng thái & hạn mức Muse"
                                className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50"
                              >
                                <RefreshCw aria-hidden="true"
                                  className={cn(
                                    "w-3 h-3",
                                    (museStatusLoading || selectedQuotaLoading) && "animate-spin",
                                  )}
                                />
                              </button>
                            </div>

                            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain">
                              {!museAvailable && (
                                <div className="mx-1 rounded-lg border border-rose-400/25 bg-agy-surface px-2.5 py-2 text-[11px] text-rose-300">
                                  Backend Muse chưa chạy. Cần restart Hub rồi reload.
                                </div>
                              )}
                              {!hasProject && (
                                <div className="mx-1 rounded-lg border border-amber-400/25 bg-agy-surface px-2.5 py-2 text-[11px] text-amber-300">
                                  Mở chat trong một Project để dùng Muse kèm Remote MCP workspace.
                                </div>
                              )}

                              <div className="space-y-px">
                                <Button
                                  align="between"
                                  variant="ghost"
                                  size="sm"
                                  fullWidth
                                  disabled={!canSelectMuse}
                                  onClick={() => {
                                    if (isSubagentPicker) {
                                      setSubagentTarget({
                                        mode: "explicit",
                                        adapterId: "muse",
                                        ...(selectedAccId ? { accountId: selectedAccId } : {}),
                                        ...(selectedAcc?.label ? { accountLabel: selectedAcc.label } : {}),
                                        model: "Muse Web",
                                        modelLabel: "Muse Web",
                                      });
                                      setOpenMenu(null);
                                      return;
                                    }
                                    setAdapterId("muse");
                                    setModel("Muse Web");
                                    setAccountId(selectedAccId);
                                    setThinkingLevel(undefined);
                                    setPermissionMode("acceptEdits");
                                    commitPrefsUpdate({
                                      adapterId: "muse",
                                      model: "Muse Web",
                                      accountId: selectedAccId ?? null,
                                      thinkingLevel: null,
                                      permissionMode: "acceptEdits",
                                    });
                                    setOpenMenu(null);
                                  }}
                                  className={cn(
                                    "gap-2 rounded-lg px-2.5 py-2 text-left",
                                    museSelected
                                      ? "bg-white/[0.07] text-zinc-100"
                                      : "text-zinc-300 hover:bg-white/[0.04] hover:text-zinc-100",
                                  )}
                                >
                                  <span className="truncate font-medium">Muse Web</span>
                                  <span className="inline-flex items-center gap-2 shrink-0">
                                    <span className="text-[10.5px] font-mono text-zinc-500">
                                      {isSubagentPicker ? "Read-only · 1 slot/acc" : "Noise-XX WS · MCP"}
                                    </span>
                                    {museSelected && <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                                  </span>
                                </Button>
                              </div>

                              {/* Multi-account selector */}
                              <div className="mt-2 pt-2 border-t border-white/[0.08] px-1 space-y-1.5">
                                <div className="flex items-center justify-between gap-1.5 px-1">
                                  <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                    Accounts ({museAccounts.length})
                                  </span>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setMuseSetupOpen(true);
                                    }}
                                    className="text-[10.5px] font-medium text-coastal-300 hover:text-coastal-200"
                                  >
                                    + Thêm
                                  </button>
                                </div>

                                {museAccounts.length === 0 ? (
                                  <div className="rounded-lg border border-dashed border-white/[0.08] px-2.5 py-2 text-[10.5px] text-zinc-500">
                                    Chưa có tài khoản. Bấm &ldquo;+ Thêm&rdquo; để nạp Cookie.
                                  </div>
                                ) : (
                                  <div className="space-y-1">
                                    {museAccounts.map((acc) => {
                                      const isSelectedAcc = acc.id === selectedAccId;
                                      const accVisible = resolveVisibleMuseQuota<MuseQuotaSnapshot>(
                                        acc,
                                        museQuotaById,
                                        museQuotaErrorById,
                                        museQuotaLoadingById,
                                      );
                                      const accQuota = accVisible.quota;
                                      const accQuotaError = accVisible.error;
                                      return (
                                        <button
                                          key={acc.id}
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (isSubagentPicker) {
                                              setSubagentMuseAccountId(acc.id);
                                              if (subagentTarget?.mode === "explicit" && subagentTarget.adapterId === "muse") {
                                                setSubagentTarget({
                                                  ...subagentTarget,
                                                  accountId: acc.id,
                                                  accountLabel: acc.label,
                                                });
                                              }
                                            } else {
                                              setAccountId(acc.id);
                                              if (canSelectMuse) {
                                                setAdapterId("muse");
                                                setModel("Muse Web");
                                                setThinkingLevel(undefined);
                                                setPermissionMode("acceptEdits");
                                                commitPrefsUpdate({
                                                  adapterId: "muse",
                                                  model: "Muse Web",
                                                  accountId: acc.id,
                                                  thinkingLevel: null,
                                                  permissionMode: "acceptEdits",
                                                });
                                              }
                                            }
                                            if (
                                              acc.authConfigured &&
                                              !accVisible.quarantined &&
                                              !accQuota
                                            ) {
                                              refreshMuseQuota(false, acc.id);
                                            }
                                          }}
                                          className={cn(
                                            "w-full flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] transition-colors",
                                            isSelectedAcc
                                              ? "bg-white/[0.08] text-zinc-100 ring-1 ring-white/[0.10]"
                                              : "text-zinc-300 hover:bg-white/[0.04]",
                                          )}
                                        >
                                          <div className="min-w-0 flex items-center gap-1.5">
                                            <span className="truncate font-medium">{acc.label}</span>
                                            {acc.id === museAccounts[0]?.id && (
                                              <span className="shrink-0 rounded-full bg-amber-400 px-1.5 py-px text-[8.5px] font-semibold text-zinc-950">
                                                Mặc định
                                              </span>
                                            )}
                                            {acc.workerConnected && (
                                              <span className="shrink-0 rounded-full bg-coastal-500 px-1.5 py-px text-[8.5px] font-semibold text-white">
                                                WS
                                              </span>
                                            )}
                                          </div>
                                          <span className="shrink-0 flex items-center gap-1.5">
                                            {!acc.authConfigured && (
                                              <span className="rounded-full bg-amber-400 px-1.5 py-px text-[8.5px] font-semibold text-zinc-950">
                                                Thiếu Cookie
                                              </span>
                                            )}
                                            <MuseAccountQuotaCircle
                                              quota={accQuota}
                                              loading={accVisible.loading}
                                              error={accQuotaError}
                                              authConfigured={acc.authConfigured}
                                              nowMs={pickerNowMs}
                                            />
                                            {isSelectedAcc && (
                                              <Check aria-hidden="true" className="w-3 h-3 text-amber-400 shrink-0" />
                                            )}
                                          </span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}
                              </div>

                              <MuseQuotaBox
                                compact
                                label={museAccounts.length > 1 ? selectedAcc?.label : undefined}
                                quota={selectedQuota}
                                loading={selectedQuotaLoading}
                                error={selectedQuotaError}
                                authConfigured={Boolean(
                                  selectedAcc?.authConfigured ?? museStatus?.authConfigured,
                                )}
                                transport={selectedAcc?.transport}
                                quarantined={selectedVisible.quarantined}
                                onRefresh={() => {
                                  if (!selectedVisible.quarantined) refreshMuseQuota(true, selectedAccId);
                                }}
                              />

                              <div className="mt-2 pt-2.5 border-t border-white/[0.06] px-2 space-y-1.5 text-[11px]">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-zinc-500">Cookie</span>
                                  <span
                                    className={
                                      (selectedAcc?.authConfigured ?? museStatus?.authConfigured)
                                        ? "text-emerald-400 font-medium"
                                        : "text-amber-300 font-medium"
                                    }
                                  >
                                    {(selectedAcc?.authConfigured ?? museStatus?.authConfigured)
                                      ? "Đã nạp"
                                      : "Chưa nạp"}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-zinc-500">Proxy</span>
                                  <span className="font-mono text-zinc-300 truncate max-w-[65%]">
                                    {selectedAcc?.proxyHost ?? museStatus?.proxyHost ?? "Trực tiếp"}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-zinc-500">Worker WS</span>
                                  <span
                                    className={
                                      (selectedAcc?.workerConnected ?? museStatus?.workerConnected)
                                        ? "text-emerald-400 font-medium"
                                        : "text-zinc-300 font-medium"
                                    }
                                  >
                                    {(selectedAcc?.workerConnected ?? museStatus?.workerConnected)
                                      ? "Online"
                                      : "Idle"}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-zinc-500">Remote MCP</span>
                                  <span className="font-mono text-coastal-300">
                                    k-studio · {museStatus?.toolNames?.length ?? 25} tools
                                  </span>
                                </div>
                                <p className="pt-1 text-[10.5px] leading-snug text-zinc-500">
                                  {isSubagentPicker
                                    ? "Subagent Muse: Planner chỉ đọc, tối đa 1 lượt đồng thời / tài khoản."
                                    : "Read-only (Planner) hoặc Sandbox tự duyệt sửa/xoá file, chạy npm/pnpm trong Docker không mạng. Tối đa acceptEdits."}
                                </p>
                              </div>
                            </div>
                          </>
                        );
                      })()}
                    </div>
                    {modelTab === "claude-code" && (
                      <>
                        {claudeProfiles.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[28%] shrink-0 flex-col gap-1 overflow-hidden">
                            <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Profiles ({claudeProfiles.length})
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setOpenMenu(null);
                                  onOpenSettings("global", "providers", "claude-code");
                                }}
                                title="Thêm hoặc quản lý Anthropic Compat profile"
                                className="inline-flex items-center gap-0.5 text-[10px] text-coastal-300 hover:text-coastal-200"
                              >
                                <Plus aria-hidden="true" className="w-3 h-3" />
                                <span>Thêm</span>
                              </button>
                            </div>
                            <div className="min-h-0 overflow-y-auto overscroll-contain space-y-0.5">
                              {claudeProfiles.map((p) => {
                                const isSel = p.id === activeClaudeProfileId;
                                const syncedAt =
                                  p.quota?.available && typeof p.quota.fetchedAt === "number"
                                    ? p.quota.fetchedAt
                                    : p.fetchedAt;
                                const syncAgo = formatRelativeAgo(syncedAt, pickerNowMs);
                                return (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      switchClaudeProfile(p);
                                    }}
                                    title={`${p.label} (${p.providerLabel} · ${p.baseUrl})`}
                                    className={cn(
                                      "w-full flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-lg text-left text-[11px] transition-colors disabled:opacity-40",
                                      isSel
                                        ? "bg-white/[0.09] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100",
                                    )}
                                  >
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className={cn(
                                          "w-1.5 h-1.5 rounded-full shrink-0",
                                          p.configured ? "bg-emerald-400" : "bg-zinc-600",
                                        )}
                                      />
                                      <span className="truncate">{p.label}</span>
                                      <span
                                        className={cn(
                                          "text-[9px] leading-[13px] px-1.5 py-px rounded-full font-semibold shrink-0",
                                          getClaudeProviderSolidBadgeStyle(p.providerId),
                                        )}
                                      >
                                        {p.providerLabel}
                                      </span>
                                    </span>
                                    <span className="flex items-center gap-1.5 shrink-0">
                                      <GatewayProfileQuotaCircle
                                        quota={p.quota}
                                        loading={claudeCodeQuotaLoading}
                                        configured={p.configured}
                                        nowMs={pickerNowMs}
                                      />
                                      <span
                                        className="hidden sm:inline text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                        title={
                                          syncedAt
                                            ? `Sync lúc ${new Date(syncedAt).toLocaleString("vi-VN")}`
                                            : "Chưa sync"
                                        }
                                      >
                                        {syncAgo ?? "—"}
                                      </span>
                                      {isSel && <Check aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {activeClaudeProfile?.configured && (
                          <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[30%] shrink-0 flex-col gap-1.5 overflow-hidden">
                            <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                  Số dư / Quota · {activeClaudeProfile.providerLabel}
                                </span>
                                {displayedClaudeQuota?.planName && (
                                  <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium truncate">
                                    {displayedClaudeQuota.planName}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {displayedClaudeQuota?.available &&
                                  typeof displayedClaudeQuota.fetchedAt === "number" && (
                                    <span
                                      className="text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                      title={`Sync quota lúc ${new Date(displayedClaudeQuota.fetchedAt).toLocaleString("vi-VN")}`}
                                    >
                                      {formatRelativeAgo(displayedClaudeQuota.fetchedAt, pickerNowMs)}
                                    </span>
                                  )}
                                {onRefreshClaudeCodeQuota && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRefreshClaudeCodeQuota(true, activeClaudeProfileId);
                                    }}
                                    disabled={claudeCodeQuotaLoading}
                                    title={`Làm mới số dư (${activeClaudeProfile.label})`}
                                    aria-label={`Làm mới số dư (${activeClaudeProfile.label})`}
                                    className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50 shrink-0"
                                  >
                                    <RefreshCw aria-hidden="true"
                                      className={cn(
                                        "w-3 h-3",
                                        claudeCodeQuotaLoading && "animate-spin",
                                      )}
                                    />
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="min-h-0 overflow-y-auto overscroll-contain">
                              {claudeCodeQuotaLoading && !displayedClaudeQuota ? (
                                <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center gap-1.5">
                                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                                  <span>Đang tải số dư…</span>
                                </div>
                              ) : displayedClaudeQuota?.unsupported ? (
                                <div className="px-1 py-1 text-[10.5px] text-zinc-500">
                                  {displayedClaudeQuota.label ||
                                    `Gateway ${activeClaudeProfile.providerLabel} không hỗ trợ API kiểm tra số dư.`}
                                </div>
                              ) : displayedClaudeQuota?.available ? (
                                (() => {
                                  const q = displayedClaudeQuota;
                                  const pct =
                                    typeof q.remainingPercent === "number" &&
                                    Number.isFinite(q.remainingPercent)
                                      ? Math.max(0, Math.min(100, Math.round(q.remainingPercent)))
                                      : null;
                                  const barTone =
                                    pct === null
                                      ? "bg-zinc-600"
                                      : pct >= 50
                                        ? "bg-emerald-400"
                                        : pct >= 15
                                          ? "bg-amber-400"
                                          : "bg-rose-400";
                                  const pctTone =
                                    pct === null
                                      ? "text-zinc-400"
                                      : pct >= 50
                                        ? "text-emerald-300"
                                        : pct >= 15
                                          ? "text-amber-300"
                                          : "text-rose-300";
                                  const expLabel = formatClaudeQuotaExpiry(q.expiresAt);
                                  const resetText = formatClaudeQuotaReset(q);
                                  const accountSummary = formatClaudeQuotaAccountSummary(q);
                                  const hasRemAndSpent =
                                    typeof q.remainingUsd === "number" &&
                                    typeof q.spentUsd === "number";
                                  const keyClampedByAccount =
                                    hasRemAndSpent &&
                                    typeof q.keyRemainingUsd === "number" &&
                                    Number.isFinite(q.keyRemainingUsd) &&
                                    Math.abs(q.keyRemainingUsd - (q.remainingUsd ?? 0)) > 0.005;
                                  return (
                                    <div className="px-1 space-y-1.5">
                                      <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono tabular-nums">
                                        <span className="text-zinc-200 truncate">
                                          {formatClaudeQuotaHeadline(q)}
                                        </span>
                                        <div className="flex items-center gap-1.5 shrink-0">
                                          {q.status && q.status !== "active" && (
                                            <span className="text-[9.5px] text-rose-300 uppercase">
                                              {q.status}
                                            </span>
                                          )}
                                          {pct !== null && (
                                            <span className={pctTone}>{pct}%</span>
                                          )}
                                        </div>
                                      </div>
                                      {(accountSummary || hasRemAndSpent || resetText) && (
                                        <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-zinc-500 tabular-nums">
                                          <span className="truncate">
                                            {accountSummary ??
                                              (hasRemAndSpent ? (
                                                <>
                                                  đã dùng {formatClaudeQuotaAmount(q.spentUsd, q)}
                                                  {keyClampedByAccount
                                                    ? ` · key còn ${formatClaudeQuotaAmount(q.keyRemainingUsd, q)}`
                                                    : ""}
                                                </>
                                              ) : null)}
                                          </span>
                                          {resetText && (
                                            <span className="shrink-0">{resetText}</span>
                                          )}
                                        </div>
                                      )}
                                      {pct !== null && (
                                        <div
                                          role="progressbar"
                                          aria-label="Số dư Anthropic Compat"
                                          aria-valuemin={0}
                                          aria-valuemax={100}
                                          aria-valuenow={pct}
                                          className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden"
                                        >
                                          <div
                                            className={cn("h-full rounded-full transition-[width,background-color] duration-300 ease-out", barTone)}
                                            style={{ width: `${pct}%` }}
                                          />
                                        </div>
                                      )}
                                      {expLabel && (
                                        <div className="text-[10px] font-mono text-zinc-500">
                                          {expLabel}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })()
                              ) : (
                                <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center justify-between gap-2">
                                  <span className="truncate">
                                    {displayedClaudeQuota?.error
                                      ? displayedClaudeQuota.error
                                      : "Chưa có dữ liệu số dư"}
                                  </span>
                                  {onRefreshClaudeCodeQuota && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onRefreshClaudeCodeQuota(true, activeClaudeProfileId);
                                      }}
                                      className="text-amber-200 hover:text-amber-100 shrink-0"
                                    >
                                      Tải
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                    {modelTab === "codex" && (
                      <>
                        {openAiCompatProfiles.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[28%] shrink-0 flex-col gap-1 overflow-hidden">
                            <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Profiles ({openAiCompatProfiles.length})
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setOpenMenu(null);
                                  onOpenSettings("global", "providers", "codex");
                                }}
                                title="Thêm hoặc quản lý OpenAI Compat profile"
                                className="inline-flex items-center gap-0.5 text-[10px] text-emerald-300 hover:text-emerald-200"
                              >
                                <Plus aria-hidden="true" className="w-3 h-3" />
                                <span>Thêm</span>
                              </button>
                            </div>
                            <div className="min-h-0 overflow-y-auto overscroll-contain space-y-0.5">
                              {openAiCompatProfiles.map((p) => {
                                const isSel = p.id === activeOpenAiCompatProfileId;
                                const syncedAt =
                                  p.quota?.available && typeof p.quota.fetchedAt === "number"
                                    ? p.quota.fetchedAt
                                    : p.fetchedAt;
                                const syncAgo = formatRelativeAgo(syncedAt, pickerNowMs);
                                return (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      switchOpenAiCompatProfile(p);
                                    }}
                                    title={`${p.label} (${p.providerLabel} · ${p.baseUrl})`}
                                    className={cn(
                                      "w-full flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-lg text-left text-[11px] transition-colors disabled:opacity-40",
                                      isSel
                                        ? "bg-white/[0.09] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100",
                                    )}
                                  >
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className={cn(
                                          "w-1.5 h-1.5 rounded-full shrink-0",
                                          p.configured ? "bg-emerald-400" : "bg-zinc-600",
                                        )}
                                      />
                                      <span className="truncate">{p.label}</span>
                                      <span
                                        className={cn(
                                          "text-[9px] leading-[13px] px-1.5 py-px rounded-full font-semibold shrink-0",
                                          getOpenAiCompatProviderSolidBadgeStyle(p.providerId),
                                        )}
                                      >
                                        {p.providerLabel}
                                      </span>
                                    </span>
                                    <span className="flex items-center gap-1.5 shrink-0">
                                      <GatewayProfileQuotaCircle
                                        quota={p.quota}
                                        loading={openAiCompatQuotaLoading}
                                        configured={p.configured}
                                        nowMs={pickerNowMs}
                                      />
                                      <span
                                        className="hidden sm:inline text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                        title={
                                          syncedAt
                                            ? `Sync lúc ${new Date(syncedAt).toLocaleString("vi-VN")}`
                                            : "Chưa sync"
                                        }
                                      >
                                        {syncAgo ?? "—"}
                                      </span>
                                      {isSel && <Check aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {activeOpenAiCompatProfile?.configured && (
                          <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[30%] shrink-0 flex-col gap-1.5 overflow-hidden">
                            <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                  Số dư / Quota · {activeOpenAiCompatProfile.providerLabel}
                                </span>
                                {displayedOpenAiCompatQuota?.planName && (
                                  <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium truncate">
                                    {displayedOpenAiCompatQuota.planName}
                                  </span>
                                )}
                                {nightDiscountActive &&
                                  activeOpenAiCompatProfile.capabilities.nightDiscount && (
                                    <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9px] font-medium shrink-0">
                                      Night Discount
                                    </span>
                                  )}
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {displayedOpenAiCompatQuota?.available &&
                                  typeof displayedOpenAiCompatQuota.fetchedAt === "number" && (
                                    <span
                                      className="text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                      title={`Sync quota lúc ${new Date(displayedOpenAiCompatQuota.fetchedAt).toLocaleString("vi-VN")}`}
                                    >
                                      {formatRelativeAgo(
                                        displayedOpenAiCompatQuota.fetchedAt,
                                        pickerNowMs,
                                      )}
                                    </span>
                                  )}
                                {onRefreshOpenAiCompatQuota && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      onRefreshOpenAiCompatQuota(true, activeOpenAiCompatProfileId);
                                    }}
                                    disabled={openAiCompatQuotaLoading}
                                    title={`Làm mới số dư (${activeOpenAiCompatProfile.label})`}
                                    aria-label={`Làm mới số dư (${activeOpenAiCompatProfile.label})`}
                                    className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50 shrink-0"
                                  >
                                    <RefreshCw aria-hidden="true"
                                      className={cn(
                                        "w-3 h-3",
                                        openAiCompatQuotaLoading && "animate-spin",
                                      )}
                                    />
                                  </button>
                                )}
                              </div>
                            </div>

                            <div className="min-h-0 overflow-y-auto overscroll-contain">
                              {openAiCompatQuotaLoading && !displayedOpenAiCompatQuota ? (
                                <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center gap-1.5">
                                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                                  <span>Đang tải số dư…</span>
                                </div>
                              ) : displayedOpenAiCompatQuota?.unsupported ? (
                                <div className="px-1 py-1 text-[10.5px] text-zinc-500">
                                  {displayedOpenAiCompatQuota.label ||
                                    `Gateway ${activeOpenAiCompatProfile.providerLabel} không hỗ trợ API kiểm tra số dư.`}
                                </div>
                              ) : displayedOpenAiCompatQuota?.available ? (
                                (() => {
                                  const q = displayedOpenAiCompatQuota;
                                  const pct =
                                    typeof q.remainingPercent === "number" &&
                                    Number.isFinite(q.remainingPercent)
                                      ? Math.max(0, Math.min(100, Math.round(q.remainingPercent)))
                                      : null;
                                  const barTone =
                                    pct === null
                                      ? "bg-zinc-600"
                                      : pct >= 50
                                        ? "bg-emerald-400"
                                        : pct >= 15
                                          ? "bg-amber-400"
                                          : "bg-rose-400";
                                  const pctTone =
                                    pct === null
                                      ? "text-zinc-400"
                                      : pct >= 50
                                        ? "text-emerald-300"
                                        : pct >= 15
                                          ? "text-amber-300"
                                          : "text-rose-300";
                                  const expLabel = formatOpenAiCompatQuotaExpiry(q.expiresAt);
                                  const resetText = formatOpenAiCompatQuotaReset(q);
                                  const accountSummary = formatOpenAiCompatQuotaAccountSummary(q);
                                  const hasRemAndSpent =
                                    typeof q.remainingUsd === "number" &&
                                    typeof q.spentUsd === "number";
                                  const keyClampedByAccount =
                                    hasRemAndSpent &&
                                    typeof q.keyRemainingUsd === "number" &&
                                    Number.isFinite(q.keyRemainingUsd) &&
                                    Math.abs(q.keyRemainingUsd - (q.remainingUsd ?? 0)) > 0.005;
                                  return (
                                    <div className="px-1 space-y-1.5">
                                      <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono tabular-nums">
                                        <span className="text-zinc-200 truncate">
                                          {formatOpenAiCompatQuotaHeadline(q)}
                                        </span>
                                        <div className="flex items-center gap-1.5 shrink-0">
                                          {q.status && q.status !== "active" && (
                                            <span className="text-[9.5px] text-rose-300 uppercase">
                                              {q.status}
                                            </span>
                                          )}
                                          {pct !== null && <span className={pctTone}>{pct}%</span>}
                                        </div>
                                      </div>
                                      {(accountSummary || hasRemAndSpent || resetText) && (
                                        <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-zinc-500 tabular-nums">
                                          <span className="truncate">
                                            {accountSummary ??
                                              (hasRemAndSpent ? (
                                                <>
                                                  đã dùng{" "}
                                                  {formatOpenAiCompatQuotaAmount(q.spentUsd, q)}
                                                  {keyClampedByAccount
                                                    ? ` · key còn ${formatOpenAiCompatQuotaAmount(q.keyRemainingUsd, q)}`
                                                    : ""}
                                                </>
                                              ) : null)}
                                          </span>
                                          {resetText && (
                                            <span className="shrink-0">{resetText}</span>
                                          )}
                                        </div>
                                      )}
                                      {pct !== null && (
                                        <div
                                          role="progressbar"
                                          aria-label="Số dư OpenAI Compat"
                                          aria-valuemin={0}
                                          aria-valuemax={100}
                                          aria-valuenow={pct}
                                          className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden"
                                        >
                                          <div
                                            className={cn("h-full rounded-full transition-[width,background-color] duration-300 ease-out", barTone)}
                                            style={{ width: `${pct}%` }}
                                          />
                                        </div>
                                      )}
                                      {expLabel && (
                                        <div className="text-[10px] font-mono text-zinc-500">
                                          {expLabel}
                                        </div>
                                      )}
                                    </div>
                                  );
                                })()
                              ) : (
                                <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center justify-between gap-2">
                                  <span className="truncate">
                                    {displayedOpenAiCompatQuota?.error
                                      ? displayedOpenAiCompatQuota.error
                                      : "Chưa có dữ liệu số dư"}
                                  </span>
                                  {onRefreshOpenAiCompatQuota && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onRefreshOpenAiCompatQuota(
                                          true,
                                          activeOpenAiCompatProfileId,
                                        );
                                      }}
                                      className="text-emerald-300 hover:text-emerald-200 shrink-0"
                                    >
                                      Tải
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        )}
                      </>
                    )}
                    {modelTab === "codex-openai" && (
                      <>
                        {codexAccounts.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[28%] shrink-0 flex-col gap-1 overflow-hidden">
                            <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Accounts ({codexAccounts.length})
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setOpenMenu(null);
                                  onOpenSettings("global", "providers", "codex-openai");
                                }}
                                title="Thêm hoặc quản lý tài khoản ChatGPT"
                                className="inline-flex items-center gap-0.5 text-[10px] text-coastal-300 hover:text-coastal-200"
                              >
                                <Plus aria-hidden="true" className="w-3 h-3" />
                                <span>Thêm</span>
                              </button>
                            </div>
                            <div className="min-h-0 overflow-y-auto overscroll-contain space-y-0.5">
                              {codexAccounts.map((acc) => {
                                const isSel = acc.id === activeCodexAccountId;
                                const accQuota =
                                  acc.quota ??
                                  (codexAccounts.length <= 1 || acc.id === codexOpenAiStatus?.accountId
                                    ? codexOpenAiStatus?.quota
                                    : null);
                                const syncedAt =
                                  accQuota?.available && typeof accQuota.fetchedAt === "number"
                                    ? accQuota.fetchedAt
                                    : undefined;
                                const syncAgo = formatRelativeAgo(syncedAt, pickerNowMs);
                                return (
                                  <button
                                    key={acc.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      switchCodexAccount(acc);
                                    }}
                                    title={acc.account?.email ?? acc.label ?? acc.id}
                                    className={cn(
                                      "w-full flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-lg text-left text-[11px] transition-colors disabled:opacity-40",
                                      isSel
                                        ? "bg-white/[0.09] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100",
                                    )}
                                  >
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className={cn(
                                          "w-1.5 h-1.5 rounded-full shrink-0",
                                          acc.authenticated ? "bg-emerald-400" : "bg-zinc-600",
                                        )}
                                      />
                                      <span className="truncate">
                                        {shortAccountLabel(acc.label, acc.account?.email, acc.id)}
                                      </span>
                                      {acc.account?.planType && (
                                        <span className="text-[9px] px-1 rounded-full bg-amber-400 text-zinc-950 font-medium shrink-0">
                                          {acc.account.planType}
                                        </span>
                                      )}
                                    </span>
                                    <span className="flex items-center gap-1.5 shrink-0">
                                      <CodexAccountQuotaCircles
                                        quota={accQuota}
                                        loading={codexOpenAiQuotaLoading}
                                        authenticated={acc.authenticated}
                                        nowMs={pickerNowMs}
                                      />
                                      <span
                                        className="hidden sm:inline text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                        title={
                                          syncedAt
                                            ? `Sync quota lúc ${new Date(syncedAt).toLocaleString("vi-VN")}`
                                            : "Chưa sync quota"
                                        }
                                      >
                                        {syncAgo ?? "—"}
                                      </span>
                                      {isSel && <Check aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[30%] shrink-0 flex-col gap-1.5 overflow-hidden">
                          <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Quota còn lại · ChatGPT
                              </span>
                              {(activeCodexAccount?.account?.planType ??
                                displayedCodexQuota?.planType ??
                                codexOpenAiStatus?.account?.planType) && (
                                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium truncate">
                                  {activeCodexAccount?.account?.planType ??
                                    displayedCodexQuota?.planType ??
                                    codexOpenAiStatus?.account?.planType}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {displayedCodexQuota?.available &&
                                typeof displayedCodexQuota.fetchedAt === "number" && (
                                  <span
                                    className="text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                    title={`Sync quota lúc ${new Date(displayedCodexQuota.fetchedAt).toLocaleString("vi-VN")}`}
                                  >
                                    {formatRelativeAgo(displayedCodexQuota.fetchedAt, pickerNowMs)}
                                  </span>
                                )}
                              {onRefreshCodexOpenAiQuota && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRefreshCodexOpenAiQuota(true, activeCodexAccountId);
                                  }}
                                  disabled={codexOpenAiQuotaLoading}
                                  title="Làm mới quota ChatGPT"
                                  aria-label="Làm mới quota ChatGPT"
                                  className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50 shrink-0"
                                >
                                  <RefreshCw aria-hidden="true"
                                    className={cn(
                                      "w-3 h-3",
                                      codexOpenAiQuotaLoading && "animate-spin",
                                    )}
                                  />
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="min-h-0 overflow-y-auto overscroll-contain">
                          {codexOpenAiQuotaLoading && !displayedCodexQuota?.available ? (
                            <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center gap-1.5">
                              <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                              <span>Đang tải quota…</span>
                            </div>
                          ) : displayedCodexQuota?.available &&
                            displayedCodexQuota.buckets.length > 0 ? (
                            <div className="space-y-2 px-1">
                              {displayedCodexQuota.buckets.map((bucket) => (
                                <div key={bucket.limitId} className="space-y-1">
                                  {displayedCodexQuota.buckets.length > 1 && (
                                    <div className="text-[10px] font-medium text-zinc-400 truncate">
                                      {bucket.limitName}
                                    </div>
                                  )}
                                  {bucket.windows.map((w) => {
                                    const rem = Math.max(
                                      0,
                                      Math.min(100, Math.round(w.remainingPercent)),
                                    );
                                    const barTone =
                                      rem >= 50
                                        ? "bg-emerald-400"
                                        : rem >= 15
                                          ? "bg-amber-400"
                                          : "bg-rose-400";
                                    const pctTone =
                                      rem >= 50
                                        ? "text-emerald-300"
                                        : rem >= 15
                                          ? "text-amber-300"
                                          : "text-rose-300";
                                    const resetLabel = w.resetsAt
                                      ? formatQuotaReset(new Date(w.resetsAt).toISOString())
                                      : undefined;
                                    return (
                                      <div key={`${bucket.limitId}:${w.id}`} className="space-y-1">
                                        <div className="flex items-center justify-between gap-2 text-[10.5px]">
                                          <span className="text-zinc-300 truncate">{w.label}</span>
                                          <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px]">
                                            {resetLabel && (
                                              <span className="text-zinc-500">{resetLabel}</span>
                                            )}
                                            <span className={pctTone}>{w.remainingPercent > 0 && rem === 0 ? "<1" : rem}%</span>
                                          </div>
                                        </div>
                                        <div
                                          role="progressbar"
                                          aria-label={w.label}
                                          aria-valuemin={0}
                                          aria-valuemax={100}
                                          aria-valuenow={rem}
                                          className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden"
                                        >
                                          <div
                                            className={cn(
                                              "h-full rounded-full transition-[width,background-color] duration-300 ease-out",
                                              barTone,
                                            )}
                                            style={{ width: `${rem}%` }}
                                          />
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center justify-between gap-2">
                              <span>
                                {displayedCodexQuota?.error
                                  ? displayedCodexQuota.error
                                  : "Chưa có dữ liệu quota"}
                              </span>
                              {onRefreshCodexOpenAiQuota && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRefreshCodexOpenAiQuota(true, activeCodexAccountId);
                                  }}
                                  className="text-amber-200 hover:text-amber-100 shrink-0"
                                >
                                  Tải
                                </button>
                              )}
                            </div>
                          )}
                          </div>
                        </div>
                      </>
                    )}
                    {modelTab === "agy-acp" && (
                      <>
                        {agyAccounts.length > 0 && (
                          <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[28%] shrink-0 flex-col gap-1 overflow-hidden">
                            <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Accounts ({agyAccounts.length})
                              </span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setOpenMenu(null);
                                  onOpenSettings("global", "providers", "agy-acp");
                                }}
                                title="Thêm hoặc quản lý tài khoản Antigravity"
                                className="inline-flex items-center gap-0.5 text-[10px] text-agy-accent hover:text-amber-200"
                              >
                                <Plus aria-hidden="true" className="w-3 h-3" />
                                <span>Thêm</span>
                              </button>
                            </div>
                            <div className="min-h-0 overflow-y-auto overscroll-contain space-y-0.5">
                              {agyAccounts.map((acc) => {
                                const isSel = acc.id === activeAgyAccountId;
                                const accQuota =
                                  acc.quota ??
                                  (agyAccounts.length <= 1 || acc.id === agyNodeStatus?.accountId
                                    ? agyQuota
                                    : null);
                                const syncedAt =
                                  accQuota?.available && typeof accQuota.fetchedAt === "number"
                                    ? accQuota.fetchedAt
                                    : undefined;
                                const syncAgo = formatRelativeAgo(syncedAt, pickerNowMs);
                                return (
                                  <button
                                    key={acc.id}
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      switchAgyAccount(acc);
                                    }}
                                    title={acc.email ?? acc.label ?? acc.id}
                                    className={cn(
                                      "w-full flex items-center justify-between gap-1.5 px-1.5 py-1 rounded-lg text-left text-[11px] transition-colors disabled:opacity-40",
                                      isSel
                                        ? "bg-white/[0.09] text-zinc-50 font-medium"
                                        : "text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100",
                                    )}
                                  >
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className={cn(
                                          "w-1.5 h-1.5 rounded-full shrink-0",
                                          acc.authenticated ? "bg-emerald-400" : "bg-zinc-600",
                                        )}
                                      />
                                      <span className="truncate">
                                        {shortAccountLabel(acc.label, acc.email, acc.id)}
                                      </span>
                                      {acc.tier?.name && (
                                        <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9px] font-medium whitespace-nowrap shrink-0">
                                          {acc.tier.name}
                                        </span>
                                      )}
                                    </span>
                                    <span className="flex items-center gap-1.5 shrink-0">
                                      <AgyAccountQuotaCircles
                                        quota={accQuota}
                                        loading={agyQuotaLoading}
                                        authenticated={acc.authenticated}
                                        nowMs={pickerNowMs}
                                      />
                                      <span
                                        className="hidden sm:inline text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                        title={
                                          syncedAt
                                            ? `Sync quota lúc ${new Date(syncedAt).toLocaleString("vi-VN")}`
                                            : "Chưa sync quota"
                                        }
                                      >
                                        {syncAgo ?? "—"}
                                      </span>
                                      {isSel && <Check aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div className="mt-2 pt-2 border-t border-white/[0.08] flex min-h-0 max-h-[30%] shrink-0 flex-col gap-1.5 overflow-hidden">
                          <div className="flex items-center justify-between gap-1.5 px-1 shrink-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                Quota còn lại
                              </span>
                              {(displayedAgyQuota?.tier?.name ??
                                activeAgyAccount?.tier?.name ??
                                agyNodeStatus?.tier?.name) && (
                                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[9.5px] font-medium truncate">
                                  {displayedAgyQuota?.tier?.name ??
                                    activeAgyAccount?.tier?.name ??
                                    agyNodeStatus?.tier?.name}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {displayedAgyQuota?.available &&
                                typeof displayedAgyQuota.fetchedAt === "number" && (
                                  <span
                                    className="text-[10px] font-mono tabular-nums text-zinc-500 whitespace-nowrap"
                                    title={`Sync quota lúc ${new Date(displayedAgyQuota.fetchedAt).toLocaleString("vi-VN")}`}
                                  >
                                    {formatRelativeAgo(displayedAgyQuota.fetchedAt, pickerNowMs)}
                                  </span>
                                )}
                              {onRefreshAgyQuota && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRefreshAgyQuota(true, activeAgyAccountId);
                                  }}
                                  disabled={agyQuotaLoading}
                                  title="Làm mới quota"
                                  aria-label="Làm mới quota"
                                  className="p-0.5 rounded text-zinc-500 hover:text-zinc-200 disabled:opacity-50 shrink-0"
                                >
                                  <RefreshCw aria-hidden="true"
                                    className={cn("w-3 h-3", agyQuotaLoading && "animate-spin")}
                                  />
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="min-h-0 overflow-y-auto overscroll-contain">
                          {agyQuotaLoading && !displayedAgyQuota ? (
                            <div className="px-1 py-1.5 text-[11px] text-zinc-500 flex items-center gap-1.5">
                              <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin shrink-0" />
                              <span>Đang tải quota…</span>
                            </div>
                          ) : displayedAgyQuota && !displayedAgyQuota.available ? (
                            <div className="px-1.5 py-1.5 rounded-lg bg-agy-surface border border-white/[0.06] text-[10.5px] text-zinc-400 space-y-1">
                              <div className="line-clamp-2">
                                {displayedAgyQuota.error || "Không thể đọc quota."}
                              </div>
                              {onRefreshAgyQuota && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRefreshAgyQuota(true, activeAgyAccountId);
                                  }}
                                  className="text-amber-200 hover:text-amber-100 font-medium"
                                >
                                  Thử lại
                                </button>
                              )}
                            </div>
                          ) : displayedAgyQuota && displayedAgyQuota.groups.length > 0 ? (
                            <div className="space-y-2 px-1">
                              {displayedAgyQuota.groups.map((group) => (
                                <div key={group.name} className="space-y-1">
                                  <div className="text-[10.5px] font-medium text-zinc-200 truncate">
                                    {group.name}
                                  </div>
                                  <div className="space-y-1.5">
                                    {group.buckets.map((bucket) => {
                                      const pct =
                                        typeof bucket.remainingFraction === "number" && Number.isFinite(bucket.remainingFraction)
                                          ? Math.max(
                                              0,
                                              Math.min(100, Math.round(bucket.remainingFraction * 100)),
                                            )
                                          : null;
                                      const resetLabel = formatQuotaReset(bucket.resetTime);
                                      const barWidth = bucket.disabled ? 0 : (pct ?? 0);
                                      const barTone = bucket.disabled
                                        ? "bg-zinc-600"
                                        : pct === null
                                          ? "bg-zinc-600"
                                          : pct >= 50
                                            ? "bg-emerald-400"
                                            : pct >= 15
                                              ? "bg-amber-300"
                                              : "bg-rose-400";
                                      return (
                                        <div key={bucket.id} className="space-y-0.5">
                                          <div className="flex items-center justify-between gap-2 text-[10px]">
                                            <span className="text-zinc-400 truncate">
                                              {shortQuotaWindowLabel(bucket)}
                                              {resetLabel && !bucket.disabled && (
                                                <span className="text-zinc-500"> · {resetLabel}</span>
                                              )}
                                            </span>
                                            <span
                                              className={cn(
                                                "font-mono tabular-nums shrink-0",
                                                bucket.disabled
                                                  ? "text-zinc-500"
                                                  : pct !== null && pct < 15
                                                    ? "text-rose-300"
                                                    : "text-zinc-300",
                                              )}
                                            >
                                              {bucket.disabled
                                                ? "Disabled"
                                                : pct !== null
                                                  ? `${pct === 0 && (bucket.remainingFraction ?? 0) > 0 ? "<1" : pct}%`
                                                  : "—"}
                                            </span>
                                          </div>
                                          <div
                                            role="progressbar"
                                            aria-label={shortQuotaWindowLabel(bucket)}
                                            aria-valuemin={0}
                                            aria-valuemax={100}
                                            aria-valuenow={barWidth}
                                            className="h-1 w-full rounded-full bg-white/[0.07] overflow-hidden"
                                          >
                                            <div
                                              className={cn(
                                                "h-full rounded-full transition-[width,background-color] duration-300 ease-out",
                                                barTone,
                                              )}
                                              style={{ width: `${barWidth}%` }}
                                            />
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="px-1 py-1 text-[10.5px] text-zinc-500 flex items-center justify-between gap-2">
                              <span>Chưa có dữ liệu quota</span>
                              {onRefreshAgyQuota && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onRefreshAgyQuota(true, activeAgyAccountId);
                                  }}
                                  className="text-amber-200 hover:text-amber-100"
                                >
                                  Tải
                                </button>
                              )}
                            </div>
                          )}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                  <div className="px-3 sm:px-4 py-2 border-t border-white/[0.06] shrink-0">
                    {isSubagentPicker ? (
                      <Button
                        align="between"
                        variant="ghost"
                        size="sm"
                        fullWidth
                        onClick={() => {
                          setSubagentTarget({ mode: "inherit" });
                          setOpenMenu(null);
                        }}
                        className="gap-2 text-zinc-300"
                      >
                        <span className="inline-flex items-center gap-2">
                          <Bot aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400" />
                          <span>Kế thừa session chính ({activeModelLabel})</span>
                        </span>
                        {(!subagentTarget || subagentTarget.mode === "inherit") && (
                          <Check aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        )}
                      </Button>
                    ) : modelTab === "muse" ? (
                      <Button
                        align="start"
                        variant="ghost"
                        size="sm"
                        fullWidth
                        onClick={() => {
                          setOpenMenu(null);
                          setMuseSetupOpen(true);
                        }}
                        className="gap-2"
                      >
                        <Plug aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-coastal-300" />
                        <span>Cấu hình Muse (Cookie / Proxy / MCP)</span>
                      </Button>
                    ) : (
                      <Button
                        align="start"
                        variant="ghost"
                        size="sm"
                        fullWidth
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenSettings("global", "runtime");
                        }}
                        className="gap-2"
                      >
                        <SlidersHorizontal aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                        <span>Quản lý model hiển thị</span>
                      </Button>
                    )}
                  </div>
                </ModalShell>
              </div>

              {/* Custom Sandbox / Permission Mode Popover */}
              {!isMuseSubagentSession && !hidePermissionPicker && (
              <div ref={modeMenuRef} className="sm:relative shrink-0">
                <Button
                  ref={modeTriggerRef}
                  aria-haspopup="menu"
                  aria-expanded={openMenu === "mode"}
                  aria-controls={openMenu === "mode" ? modeMenuId : undefined}
                  variant="ghost"
                  size="md"
                  onClick={() => setOpenMenu((m) => (m === "mode" ? null : "mode"))}
                  title={`Chế độ cấp quyền: ${activeModeMeta.label}`}
                  aria-label={`Chế độ cấp quyền: ${activeModeMeta.label}`}
                  className={cn(
                    "gap-1 sm:gap-1.5 sm:px-2.5",
                    openMenu === "mode" && "bg-white/[0.09] text-zinc-100",
                  )}
                >
                  <ActiveModeIcon aria-hidden="true" className={`w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0 ${activeModeMeta.tone}`} />
                  <span className="hidden sm:inline">{activeModeMeta.label}</span>
                </Button>

                {openMenu === "mode" && (
                  <div id={modeMenuId} role="menu" aria-label="Chế độ cấp quyền" className="agy-pop-in origin-bottom-left absolute left-2 bottom-full z-40 mb-2 w-[min(21rem,calc(100vw-1rem))] rounded-2xl border border-white/[0.09] bg-agy-elevated p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.55)] sm:left-0">
                    <div className="px-2.5 pt-1.5 pb-1 text-xs font-medium text-zinc-400">
                      Chế độ cấp quyền
                    </div>
                    <div className="space-y-0.5">
                    {visibleModes.map((item) => {
                      const Icon = item.icon;
                      const selected = item.id === normalizedMode;
                      return (
                        <button
                          type="button"
                          role="menuitemradio"
                          aria-checked={selected}
                          key={item.id}
                          onClick={() => {
                            setPermissionMode(item.id);
                            onUpdatePrefs({ permissionMode: item.id });
                            setOpenMenu(null);
                          }}
                          className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2.5 text-left outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-agy-accent/40 ${
                            selected
                              ? "bg-white/[0.07] text-zinc-50 ring-1 ring-inset ring-white/[0.08]"
                              : "text-zinc-300 hover:bg-white/[0.04] hover:text-zinc-100"
                          }`}
                        >
                          <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-[10px] ${
                            selected ? "bg-amber-400/15" : "bg-white/[0.05]"
                          }`}>
                            <Icon aria-hidden="true" className={`h-4 w-4 ${item.tone}`} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block text-[13px] font-medium leading-tight">{item.label}</span>
                            <span className="mt-0.5 block text-xs leading-snug text-zinc-400">
                              {item.desc}
                            </span>
                          </span>
                          {selected ? (
                            <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-amber-400 text-zinc-950">
                              <Check aria-hidden="true" className="h-3 w-3 stroke-[3]" />
                            </span>
                          ) : (
                            <span aria-hidden="true" className="h-5 w-5 shrink-0" />
                          )}
                        </button>
                      );
                    })}
                    </div>
                  </div>
                )}
              </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span
                aria-hidden={!(isRunning && (hasDraftToSend || isSubmitting))}
                className={`grid shrink-0 place-items-center overflow-hidden transition-[width,opacity,transform,margin] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] ${
                  isRunning && (hasDraftToSend || isSubmitting)
                    ? "w-[38px] md:w-9 opacity-100 scale-100"
                    : "w-0 -mr-2 opacity-0 scale-75 pointer-events-none"
                }`}
              >
                <Button
                  variant="primary"
                  size="icon-md"
                  disabled={!canSend || !(isRunning && (hasDraftToSend || isSubmitting))}
                  tabIndex={isRunning && (hasDraftToSend || isSubmitting) ? 0 : -1}
                  onClick={handleSubmit}
                  title="Xếp hàng (Enter) — tự gửi khi turn hiện tại xong"
                  aria-label="Xếp hàng (Enter) — tự gửi khi turn hiện tại xong"
                >
                  {isSubmitting ? (
                    <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin" />
                  ) : (
                    <ListPlus aria-hidden="true" className="w-4.5 h-4.5 sm:w-4 sm:h-4" />
                  )}
                </Button>
              </span>
              {/* One persistent button morphing send <-> stop inside a liquid-metal
                  ring (metal-fx, gold to match the champagne accent): the glyphs
                  crossfade/scale through each other, and while running the ring
                  pauses so the Thinking Orb carries the motion; hover/focus reveals
                  the stop square so the affordance stays discoverable. MetalFx strips
                  the child's background/border/box-shadow and paints its own fill, so
                  the focus ring lives on the outer span and the child's own classes
                  only matter for the no-WebGL2 fallback (plain ghost disc). The outer
                  span also dims the whole ring while the draft is empty, since the
                  canvas ring ignores the button's disabled opacity. */}
              <span
                className={`inline-flex shrink-0 rounded-full transition-[opacity,box-shadow] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] focus-within:ring-2 focus-within:ring-agy-accent/40 ${
                  !isRunning && !canSend ? "opacity-55" : "opacity-100"
                }`}
              >
                <MetalFx
                  ref={sendMetalRef}
                  variant="circle"
                  preset="gold"
                  theme="dark"
                  innerShadow
                  strength={0.9}
                  paused={isRunning || prefersReducedMotion}
                  disableGlow={prefersReducedMotion}
                  style={{ background: "var(--color-agy-elevated)" }}
                >
                  <Button
                    variant="bare"
                    size="icon-md"
                    disabled={!isRunning && !canSend}
                    onClick={isRunning ? onAbort : handleSubmit}
                    title={isRunning ? "Dừng phản hồi" : "Gửi (Enter)"}
                    aria-label={isRunning ? "Dừng phản hồi" : "Gửi (Enter)"}
                    className={`group relative overflow-hidden border transition-[color,background-color,border-color,box-shadow,filter,transform,opacity] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] ${
                      isRunning
                        ? "border-white/[0.09] bg-white/[0.07] text-rose-400 hover:border-rose-400/30 hover:bg-rose-500/15 hover:text-rose-300"
                        : "border-white/[0.09] bg-white/[0.05] text-agy-accent hover:text-amber-100"
                    }`}
                  >
                    <span aria-hidden="true" className="relative grid h-5 w-5 place-items-center">
                      <span
                        className={`absolute inset-0 grid place-items-center transition-[opacity,transform,filter] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] will-change-[opacity,transform,filter] ${
                          !isRunning && !isSubmitting
                            ? "scale-100 opacity-100 blur-0"
                            : "scale-[0.6] opacity-0 blur-[2px]"
                        }`}
                      >
                        <ArrowUp className="h-4.5 w-4.5 stroke-[2.25] sm:h-4 sm:w-4" />
                      </span>
                      <span
                        className={`absolute inset-0 grid place-items-center transition-[opacity,transform,filter] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] will-change-[opacity,transform,filter] ${
                          !isRunning && isSubmitting ? "scale-100 opacity-100 blur-0" : "scale-[0.6] opacity-0 blur-[2px]"
                        }`}
                      >
                        <Loader2 className="h-4 w-4 animate-spin" />
                      </span>
                      <span
                        className={`absolute inset-0 grid place-items-center transition-[opacity,transform,filter] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] will-change-[opacity,transform,filter] ${
                          isRunning
                            ? "scale-100 opacity-100 blur-0 group-hover:scale-75 group-hover:opacity-0 group-hover:blur-[2px] group-focus-visible:scale-75 group-focus-visible:opacity-0 group-focus-visible:blur-[2px]"
                            : "scale-[0.6] opacity-0 blur-[2px]"
                        }`}
                      >
                        <ThinkingOrb
                          state="working"
                          size={20}
                          theme="dark"
                          paused={!isRunning}
                          className="shrink-0"
                        />
                      </span>
                      <span
                        className={`absolute inset-0 grid place-items-center transition-[opacity,transform,filter] duration-[400ms] ease-[cubic-bezier(0.23,1,0.32,1)] will-change-[opacity,transform,filter] ${
                          isRunning
                            ? "scale-[0.6] opacity-0 blur-[2px] group-hover:scale-100 group-hover:opacity-100 group-hover:blur-0 group-focus-visible:scale-100 group-focus-visible:opacity-100 group-focus-visible:blur-0"
                            : "scale-[0.6] opacity-0 blur-[2px]"
                        }`}
                      >
                        <Square className="h-3 w-3 fill-current sm:h-2.5 sm:w-2.5" />
                      </span>
                    </span>
                  </Button>
                </MetalFx>
              </span>
            </div>
          </div>
        </div>
        </div>
        </BorderBeam>
      </div>
    </div>
  );
});

/** Giới hạn base64 ảnh từ native bridge (~16MB binary), khớp với giới hạn phía Android. */
const MAX_NATIVE_BASE64_LEN = 22 * 1024 * 1024;

function nativeDetailToFile(raw: unknown): File | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as { name?: string; mimeType?: string; base64?: string };
  if (typeof d.base64 !== "string" || d.base64.length === 0 || d.base64.length > MAX_NATIVE_BASE64_LEN) {
    return null;
  }
  const mime =
    typeof d.mimeType === "string" && d.mimeType.startsWith("image/")
      ? d.mimeType
      : "image/png";
  const ext = mime === "image/jpeg" ? "jpg" : mime === "image/webp" ? "webp" : (mime.split("/")[1] ?? "png");
  const name =
    typeof d.name === "string" && d.name.trim().length > 0
      ? d.name.trim()
      : `android-image-${Date.now()}.${ext}`;
  try {
    const bin = atob(d.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name, { type: mime });
  } catch {
    return null;
  }
}
