import {
  getModelContextWindow,
  type ActiveSessionRuntimeSummary,
  type AdapterId,
  type AdapterStatus,
  type AttachedContext,
  type PermissionMode,
  type FileNode,
  type ProjectRecord,
  type QueuedMessage,
  type RemoteNodeSummary,
  type SessionContextStats,
  type SessionDetail,
  type SessionSummary,
  type SlashCommandItem,
  type StoredToolTrace,
  type StoredTurn,
  type TokenPlanModel,
} from "@studio/protocol";
import {
  Activity,
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  Gauge,
  GitBranch,
  Hash,
  Image as ImageIcon,
  Laptop,
  ListPlus,
  Loader2,
  Lock,
  MessageSquare,
  Minimize2,
  MoreVertical,
  PanelLeft,
  PanelRight,
  Paperclip,
  Plug,
  Plus,
  RotateCw,
  Shield,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Undo2,
  Wrench,
  X,
  Zap,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSmoothStream } from "../hooks/useSmoothStream";
import { DRAFT_SESSION_ID, type PendingUploadFile } from "../hooks/useStudioSessions";
import { api, buildApiAssetUrl } from "../lib/api";
import { MarkdownView } from "./MarkdownView";
import { OverflowTooltip } from "./ui/OverflowTooltip";
import { guardClickAfterDismiss } from "../lib/click-guard";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";
import { cn } from "../lib/cn";
import { Button, TOOLBAR_BTN } from "./ui/Button";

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
  nightDiscountActive: boolean;
  runningMap: Record<string, ActiveSessionRuntimeSummary>;
  draft: string;
  attachedContext: AttachedContext[];
  pendingFiles: PendingUploadFile[];
  isSubmitting: boolean;
  showDrawer: boolean;
  onToggleDrawer: () => void;
  onOpenFileInDrawer: (relPath: string) => void;
  onDraftChange: (val: string) => void;
  onRemoveContext: (idx: number) => void;
  onAddFiles: (files: File[]) => void;
  onRemovePendingFile: (fileId: string) => void;
  onRenameSession: (title: string) => Promise<void>;
  onUpdateSessionPrefs: (patch: {
    adapterId?: AdapterId;
    model?: string;
    permissionMode?: PermissionMode;
    projectId?: string | null;
    nodeId?: string | null;
  }) => Promise<void>;
  onSendPrompt: (
    prompt: string,
    opts: {
      adapterId: AdapterId;
      model: string;
      permissionMode: PermissionMode;
    },
  ) => void;
  onAbort: () => void;
  onCreateConversation: () => Promise<void>;
  onOpenAddProject: () => void;
  onOpenSettings: () => void;
  onOpenExtensionsSettings?: () => void;
  slashCommands?: SlashCommandItem[];
  turnLlmCounts: Record<string, number>;
  contextStats?: SessionContextStats | null;
  isCompacting?: boolean;
  onCompactSession?: () => Promise<boolean>;
  queue?: QueuedMessage[];
  onSendQueuedNow?: (messageId: string) => void;
  onRemoveQueued?: (messageId: string) => void;
  onEditQueued?: (msg: QueuedMessage) => void;
  onRevertTurn?: (sessionId: string, turnId: string) => Promise<boolean>;
  onOpenSessionLogs?: () => void;
  onInspectTurn: (turnId: string) => void;
  runningTaskCount?: number;
  activeScheduleCount?: number;
  wakeupPaused?: boolean;
  onOpenTasks?: () => void;
  onOpenMobileSidebar?: () => void;
  onNotify: NotifyFn;
}


function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

function formatIdleDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} phút`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function cleanShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const shellWrap = /^(?:\/bin\/(?:zsh|bash|sh)|zsh|bash|sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(
    trimmed,
  );
  if (shellWrap && shellWrap[2]) {
    return shellWrap[2].trim();
  }
  return trimmed;
}

function extractRelativeToolFile(input: unknown, workDir: string): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const raw =
    (typeof obj.file_path === "string" && obj.file_path) ||
    (typeof obj.path === "string" && obj.path) ||
    (typeof obj.target_file === "string" && obj.target_file) ||
    null;
  if (!raw) return null;
  if (workDir) {
    const normalizedRoot = workDir.endsWith("/") ? workDir : `${workDir}/`;
    if (raw.startsWith(normalizedRoot)) {
      return raw.slice(normalizedRoot.length);
    }
  }
  if (!raw.startsWith("/") && !raw.includes("..")) {
    return raw;
  }
  return null;
}

function summarizeToolHint(toolName: string, input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.cmd === "string") return cleanShellCommand(obj.cmd);
  if (typeof obj.command === "string") return cleanShellCommand(obj.command);
  if (typeof obj.query === "string") return obj.query;
  if (typeof obj.url === "string") return obj.url;
  if (typeof obj.pattern === "string") return obj.pattern;
  if (toolName === "Agent" && typeof obj.description === "string") return obj.description;
  return null;
}

function formatElapsed(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 1) return "<1s";
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function getToolCategory(toolName: string): "read" | "edit" | "command" | "search" | "other" {
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "read_file") return "read";
  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "write" ||
    lower === "write_file" ||
    lower === "filechange"
  ) {
    return "edit";
  }
  if (lower === "bash" || lower === "exec_command" || lower === "shell") return "command";
  if (
    lower === "grep" ||
    lower === "glob" ||
    lower === "search" ||
    lower === "websearch" ||
    lower === "webfetch"
  ) {
    return "search";
  }
  return "other";
}

function baseFileName(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] || relPath;
}

function compactText(text: string, max = 56): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatFileList(files: string[], verb: string): string {
  const unique = Array.from(new Set(files));
  if (unique.length === 0) return verb;
  if (unique.length === 1) return `${verb} ${unique[0]}`;
  if (unique.length === 2) return `${verb} ${unique[0]} and ${unique[1]}`;
  return `${verb} ${unique[0]} and ${unique.length - 1} other files`;
}

interface ActivityThinkingPart {
  id: string;
  text: string;
  startedAt?: number;
  finishedAt?: number;
}

interface ActivityBatchSegment {
  kind: "activity";
  id: string;
  thinking?: ActivityThinkingPart;
  tools: StoredToolTrace[];
  startedAt?: number;
  finishedAt?: number;
}

type TurnTimelineSegment =
  | ActivityBatchSegment
  | { kind: "text"; id: string; text: string };

function mergeActivityTiming(
  seg: ActivityBatchSegment,
  startedAt?: number,
  finishedAt?: number,
): void {
  if (startedAt !== undefined) {
    seg.startedAt = seg.startedAt !== undefined ? Math.min(seg.startedAt, startedAt) : startedAt;
  }
  if (finishedAt !== undefined) {
    seg.finishedAt =
      seg.finishedAt !== undefined ? Math.max(seg.finishedAt, finishedAt) : finishedAt;
  }
}

function buildTurnTimelineSegments(turn: StoredTurn): TurnTimelineSegment[] {
  const blocks = turn.blocks;
  if (!blocks || blocks.length === 0) {
    const legacy: TurnTimelineSegment[] = [];
    if (turn.thinking || turn.tools.length > 0) {
      const seg: ActivityBatchSegment = {
        kind: "activity",
        id: `${turn.id}:legacy-activity`,
        thinking: turn.thinking
          ? { id: `${turn.id}:legacy-think`, text: turn.thinking }
          : undefined,
        tools: turn.tools,
      };
      for (const t of turn.tools) mergeActivityTiming(seg, t.startedAt, t.finishedAt);
      legacy.push(seg);
    }
    if (turn.text) {
      legacy.push({ kind: "text", id: `${turn.id}:legacy-text`, text: turn.text });
    }
    return legacy;
  }

  const toolMap = new Map(turn.tools.map((t) => [t.id, t]));
  const seenToolIds = new Set<string>();
  const segments: TurnTimelineSegment[] = [];

  for (const block of blocks) {
    if (block.type === "thinking") {
      if (!block.text) continue;
      // Every thinking block starts a fresh activity batch (thinking + subsequent tools)
      segments.push({
        kind: "activity",
        id: `batch:${block.id}`,
        thinking: {
          id: block.id,
          text: block.text,
          startedAt: block.startedAt,
          finishedAt: block.finishedAt,
        },
        tools: [],
        startedAt: block.startedAt,
        finishedAt: block.finishedAt,
      });
      continue;
    }

    if (block.type === "text") {
      if (block.text) {
        segments.push({ kind: "text", id: block.id, text: block.text });
      }
      continue;
    }

    if (block.type === "tool") {
      const trace = toolMap.get(block.toolCallId);
      if (!trace || seenToolIds.has(trace.id)) continue;
      seenToolIds.add(trace.id);
      const last = segments[segments.length - 1];
      if (last && last.kind === "activity") {
        last.tools.push(trace);
        mergeActivityTiming(last, trace.startedAt ?? block.startedAt, trace.finishedAt);
      } else {
        const seg: ActivityBatchSegment = {
          kind: "activity",
          id: `batch:${trace.id}`,
          tools: [trace],
          startedAt: trace.startedAt ?? block.startedAt,
          finishedAt: trace.finishedAt,
        };
        segments.push(seg);
      }
    }
  }

  // Defensive: append any tool traces missing from blocks
  for (const trace of turn.tools) {
    if (seenToolIds.has(trace.id)) continue;
    const last = segments[segments.length - 1];
    if (last && last.kind === "activity") {
      last.tools.push(trace);
      mergeActivityTiming(last, trace.startedAt, trace.finishedAt);
    } else {
      segments.push({
        kind: "activity",
        id: `batch:${trace.id}`,
        tools: [trace],
        startedAt: trace.startedAt,
        finishedAt: trace.finishedAt,
      });
    }
  }

  return segments;
}

function describeSingleToolRow(tool: StoredToolTrace, workDir: string, isLive: boolean): string {
  const finished = tool.output !== undefined;
  const isRunningTool = isLive && !finished;
  const cat = getToolCategory(tool.name);
  const relFile = extractRelativeToolFile(tool.input, workDir);
  const hint = summarizeToolHint(tool.name, tool.input);

  if (cat === "read") {
    return `${isRunningTool ? "Reading" : "Read"} ${relFile ? baseFileName(relFile) : hint || "file"}`;
  }
  if (cat === "edit") {
    const isWrite = tool.name.toLowerCase().includes("write");
    const verb = isWrite ? (isRunningTool ? "Creating" : "Created") : isRunningTool ? "Editing" : "Edited";
    return `${verb} ${relFile ? baseFileName(relFile) : hint || "file"}`;
  }
  if (cat === "command") {
    const cmd = hint ? compactText(hint, 64) : "command";
    return `${isRunningTool ? "Running" : "Ran"} ${cmd}`;
  }
  if (cat === "search") {
    const isWeb = tool.name.toLowerCase().includes("web");
    const verb = isWeb ? (isRunningTool ? "Searching web" : "Searched web") : isRunningTool ? "Searching" : "Searched";
    return hint ? `${verb} ${compactText(hint, 52)}` : verb;
  }
  return hint ? `${tool.name} ${compactText(hint, 52)}` : tool.name;
}

function summarizeActivityBatch(
  batch: ActivityBatchSegment,
  workDir: string,
  isRunningBatch: boolean,
): string {
  if (batch.tools.length === 0) {
    return isRunningBatch ? "Thinking" : "Thought";
  }

  if (batch.tools.length === 1 && !batch.thinking) {
    return describeSingleToolRow(batch.tools[0]!, workDir, isRunningBatch);
  }

  const readFiles: string[] = [];
  const editFiles: string[] = [];
  const commands: string[] = [];
  const searches: string[] = [];
  const others: string[] = [];

  for (const t of batch.tools) {
    const cat = getToolCategory(t.name);
    const rel = extractRelativeToolFile(t.input, workDir);
    const hint = summarizeToolHint(t.name, t.input);
    if (cat === "read") {
      readFiles.push(rel ? baseFileName(rel) : hint ? compactText(hint, 28) : "file");
    } else if (cat === "edit") {
      editFiles.push(rel ? baseFileName(rel) : hint ? compactText(hint, 28) : "file");
    } else if (cat === "command") {
      commands.push(hint ? compactText(hint, 44) : "command");
    } else if (cat === "search") {
      searches.push(hint ? compactText(hint, 36) : t.name);
    } else {
      others.push(t.name);
    }
  }

  const clauses: string[] = [];
  if (readFiles.length > 0) {
    clauses.push(
      formatFileList(
        readFiles,
        readFiles.length === 1 && editFiles.length === 0 && commands.length === 0
          ? isRunningBatch
            ? "Reading"
            : "Read"
          : isRunningBatch
            ? "Inspecting"
            : "Inspected",
      ),
    );
  }
  if (editFiles.length > 0) {
    clauses.push(formatFileList(editFiles, isRunningBatch ? "Editing" : "Edited"));
  }
  if (commands.length > 0) {
    const verb = isRunningBatch ? "running" : "ran";
    const capVerb = isRunningBatch ? "Running" : "Ran";
    const prefix = clauses.length === 0 ? capVerb : verb;
    if (commands.length === 1) {
      clauses.push(`${prefix} ${commands[0]}`);
    } else {
      clauses.push(
        `${prefix} ${commands[0]} and ${commands.length - 1} other ${commands.length === 2 ? "command" : "commands"}`,
      );
    }
  }
  if (searches.length > 0) {
    const verb =
      clauses.length === 0
        ? isRunningBatch
          ? "Searching"
          : "Searched"
        : isRunningBatch
          ? "searching"
          : "searched";
    clauses.push(
      searches.length === 1 ? `${verb} ${searches[0]}` : `${verb} ${searches.length} queries`,
    );
  }
  if (others.length > 0) {
    clauses.push(others.length === 1 ? others[0]! : `${others.length} actions`);
  }

  if (clauses.length === 0) {
    return `${batch.tools.length} steps`;
  }
  return clauses.join(" and ");
}

type ToolDisplayItem =
  | { kind: "single"; tool: StoredToolTrace }
  | { kind: "read_group"; id: string; tools: StoredToolTrace[] };

function groupBatchToolsForDisplay(tools: StoredToolTrace[]): ToolDisplayItem[] {
  const out: ToolDisplayItem[] = [];
  let i = 0;
  while (i < tools.length) {
    const curr = tools[i]!;
    if (getToolCategory(curr.name) === "read") {
      let j = i + 1;
      while (j < tools.length && getToolCategory(tools[j]!.name) === "read") {
        j += 1;
      }
      if (j - i >= 2) {
        const group = tools.slice(i, j);
        out.push({ kind: "read_group", id: `reads:${group[0]!.id}`, tools: group });
        i = j;
        continue;
      }
    }
    out.push({ kind: "single", tool: curr });
    i += 1;
  }
  return out;
}

const SmoothTextBlock = memo(function SmoothTextBlock({
  blockKey,
  text,
  active,
  onStreamProgress,
  onOpenFileRef,
}: {
  blockKey: string;
  text: string;
  active: boolean;
  onStreamProgress?: () => void;
  onOpenFileRef?: (ref: string) => void;
}) {
  const { text: smoothText, isStreamingVisual } = useSmoothStream(text, active, blockKey);

  useEffect(() => {
    if (isStreamingVisual && onStreamProgress) {
      onStreamProgress();
    }
  }, [smoothText.length, isStreamingVisual, onStreamProgress]);

  if (!smoothText) return null;
  return <MarkdownView content={smoothText} streaming={isStreamingVisual} onOpenFile={onOpenFileRef} />;
});

const ThinkingBlockView = memo(function ThinkingBlockView({
  blockKey,
  text,
  elapsedLabel,
  isActiveThinking,
  autoExpand,
  onStreamProgress,
}: {
  blockKey: string;
  text: string;
  elapsedLabel?: string | null;
  isActiveThinking: boolean;
  autoExpand: boolean;
  onStreamProgress?: () => void;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const isOpen = userOpen ?? autoExpand;
  const [keepMounted, setKeepMounted] = useState(() => isOpen);
  const [visualOpen, setVisualOpen] = useState(false);
  const [showTopFade, setShowTopFade] = useState(false);

  const thinkScrollRef = useRef<HTMLDivElement | null>(null);
  const isStickyRef = useRef(true);

  // Smooth 0fr <-> 1fr glide for both auto handoff and manual toggle
  useEffect(() => {
    if (isOpen) {
      setKeepMounted(true);
      isStickyRef.current = true;
      const raf = window.requestAnimationFrame(() => setVisualOpen(true));
      return () => window.cancelAnimationFrame(raf);
    }
    setVisualOpen(false);
    const timer = window.setTimeout(() => setKeepMounted(false), 260);
    return () => window.clearTimeout(timer);
  }, [isOpen, blockKey]);

  const { text: smoothThinking, isStreamingVisual } = useSmoothStream(
    text,
    isActiveThinking && isOpen,
    blockKey,
  );

  // Keep thinking viewport pinned to latest streamed line + notify outer chat scroll
  useEffect(() => {
    if (!isOpen) return;
    const el = thinkScrollRef.current;
    if (el) {
      if (isStickyRef.current) {
        el.scrollTop = el.scrollHeight;
      }
      const nextFade = el.scrollHeight > el.clientHeight + 4 && el.scrollTop > 6;
      setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
    }
    if (isActiveThinking && onStreamProgress) {
      onStreamProgress();
    }
  }, [isOpen, visualOpen, smoothThinking.length, isStreamingVisual, isActiveThinking, onStreamProgress]);

  const handleThinkScroll = () => {
    const el = thinkScrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isStickyRef.current = distFromBottom < 32;
    const nextFade = el.scrollTop > 6;
    setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
  };

  const title = isActiveThinking
    ? elapsedLabel
      ? `Thinking · ${elapsedLabel}`
      : "Thinking"
    : elapsedLabel
      ? `Thought for ${elapsedLabel}`
      : "Thought";

  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setUserOpen(!isOpen)}
        className="group/think inline-flex items-center gap-1.5 min-h-10 sm:min-h-0 py-1.5 sm:py-0.5 text-[13px] sm:text-[12.5px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
      >
        <span className={isActiveThinking ? "agy-shimmer-text font-medium" : ""}>
          {title}
        </span>
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/think:text-zinc-300 shrink-0 transition-colors" />
        )}
      </button>

      <div
        className={`grid transition-[grid-template-rows,opacity] duration-250 ease-out ${
          visualOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden min-h-0">
          {(isOpen || keepMounted) && (
            <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5">
              <div
                ref={thinkScrollRef}
                onScroll={handleThinkScroll}
                className={`overflow-y-auto overscroll-contain transition-[max-height] duration-250 ease-out pr-1 ${
                  autoExpand ? "max-h-28" : "max-h-48"
                } ${showTopFade ? "agy-think-fade-top" : ""}`}
              >
                <pre className="text-[12px] font-mono text-zinc-400/90 whitespace-pre-wrap break-words leading-relaxed">
                  {smoothThinking}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

const ToolTraceDetail = memo(function ToolTraceDetail({
  tool,
  relFile,
  onOpenFile,
}: {
  tool: StoredToolTrace;
  relFile: string | null;
  onOpenFile: (relPath: string) => void;
}) {
  return (
    <div className="mt-1 mb-2 rounded-xl border border-white/[0.07] bg-agy-code/80 p-3 space-y-2">
      {relFile && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => onOpenFile(relFile)}
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-amber-500/15 font-mono text-[11px] text-zinc-300 hover:text-amber-200 transition-colors"
          >
            <FileCode2 className="w-3 h-3 shrink-0" />
            <span className="truncate">{relFile}</span>
          </button>
        </div>
      )}
      <pre className="text-[11px] font-mono text-zinc-400 whitespace-pre-wrap break-all max-h-40 overflow-y-auto leading-relaxed">
        {typeof tool.input === "string"
          ? tool.input
          : JSON.stringify(tool.input, null, 2)}
      </pre>
      {tool.output !== undefined && (
        <pre
          className={`p-2.5 rounded-lg text-[11px] font-mono whitespace-pre-wrap break-words max-h-56 overflow-y-auto leading-relaxed ${
            tool.isError
              ? "bg-rose-950/35 text-rose-300 border border-rose-500/20"
              : "bg-agy-sidebar/90 text-zinc-300 border border-white/[0.06]"
          }`}
        >
          {tool.output}
        </pre>
      )}
    </div>
  );
});

const ActivityBatchView = memo(function ActivityBatchView({
  turnId,
  batch,
  workDir,
  isLive,
  isActiveBatch,
  onOpenFile,
  onStreamProgress,
}: {
  turnId: string;
  batch: ActivityBatchSegment;
  workDir: string;
  isLive: boolean;
  isActiveBatch: boolean;
  onOpenFile: (relPath: string) => void;
  onStreamProgress?: () => void;
}) {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [nowTick, setNowTick] = useState(() => Date.now());

  const hasRunningTool = batch.tools.some((t) => t.output === undefined);
  const isRunning = isActiveBatch && (hasRunningTool || batch.tools.length === 0);

  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const isExpanded = userToggled ?? isActiveBatch;
  const toggleItem = (id: string) =>
    setExpandedItems((prev) => ({ ...prev, [id]: !prev[id] }));

  // Compute durations
  const thinkingEnd =
    batch.thinking?.finishedAt ??
    batch.tools[0]?.startedAt ??
    (isRunning && batch.tools.length === 0 ? nowTick : undefined);
  const thinkingDurationMs =
    batch.thinking?.startedAt !== undefined && thinkingEnd !== undefined
      ? Math.max(0, thinkingEnd - batch.thinking.startedAt)
      : undefined;
  const thinkingElapsed = formatElapsed(thinkingDurationMs);

  const batchEnd = isRunning ? nowTick : batch.finishedAt;
  const batchDurationMs =
    batch.startedAt !== undefined && batchEnd !== undefined
      ? Math.max(0, batchEnd - batch.startedAt)
      : undefined;
  const batchElapsed = formatElapsed(batchDurationMs);

  // Case 1: Single standalone tool without thinking -> direct 1-line row
  if (!batch.thinking && batch.tools.length === 1) {
    const tool = batch.tools[0]!;
    const finished = tool.output !== undefined;
    const isRunningTool = isActiveBatch && !finished;
    const isInterruptedTool = !isLive && !finished;
    const relFile = extractRelativeToolFile(tool.input, workDir);
    const open = expandedItems[tool.id] ?? false;
    const toolMs =
      tool.startedAt !== undefined
        ? Math.max(0, (tool.finishedAt ?? (isActiveBatch ? nowTick : tool.startedAt)) - tool.startedAt)
        : undefined;
    const toolElapsed = formatElapsed(toolMs);

    return (
      <div className="space-y-1">
        <button
          type="button"
          onClick={() => toggleItem(tool.id)}
          className="group/row inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
        >
          <span
            className={`truncate ${
              isRunningTool
                ? "agy-shimmer-text font-medium"
                : isInterruptedTool
                  ? "text-zinc-400"
                  : "text-zinc-300/90"
            }`}
          >
            {describeSingleToolRow(tool, workDir, isActiveBatch)}
          </span>
          {toolElapsed && (
            <>
              <span className="text-zinc-600 shrink-0">·</span>
              <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">{toolElapsed}</span>
            </>
          )}
          {finished && tool.isError && (
            <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
          )}
          {isInterruptedTool && (
            <span title="Interrupted" className="inline-flex items-center gap-1 shrink-0 text-[10px] text-zinc-500">
              <X className="w-3 h-3" />
              <span>interrupted</span>
            </span>
          )}
          {open ? (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/row:text-zinc-300 shrink-0 transition-colors" />
          )}
        </button>
        {open && <ToolTraceDetail tool={tool} relFile={relFile} onOpenFile={onOpenFile} />}
      </div>
    );
  }

  // Case 2: Unified Batch Layout (keeps ThinkingBlockView mounted across thinking -> tools handoff)
  const showParentHeader = batch.tools.length > 0;
  const summaryTitle = summarizeActivityBatch(batch, workDir, isRunning);
  const hasAnyError = batch.tools.some((t) => t.isError);
  const hasAnyInterrupted = !isLive && batch.tools.some((t) => t.output === undefined);
  const displayItems = groupBatchToolsForDisplay(batch.tools);
  const showBody = !showParentHeader || isExpanded;

  return (
    <div className="space-y-1">
      {showParentHeader && (
        <button
          type="button"
          onClick={() => setUserToggled(!isExpanded)}
          className="group/batch inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-100 transition-colors text-left"
        >
          <span
            className={`truncate ${
              isRunning
                ? "agy-shimmer-text font-medium"
                : hasAnyInterrupted
                  ? "text-zinc-400"
                  : "text-zinc-300/90"
            }`}
          >
            {summaryTitle}
          </span>
          {batchElapsed && (
            <>
              <span className="text-zinc-600 shrink-0">·</span>
              <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">{batchElapsed}</span>
            </>
          )}
          {hasAnyError && <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />}
          {hasAnyInterrupted && (
            <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
              (interrupted)
            </span>
          )}
          {isExpanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/batch:text-zinc-300 shrink-0 transition-colors" />
          )}
        </button>
      )}

      <div
        className={`grid transition-[grid-template-rows,opacity] duration-250 ease-out ${
          showBody ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden min-h-0">
          <div
            className={`space-y-1 transition-[padding] duration-200 ease-out ${
              showParentHeader ? "pl-4" : ""
            }`}
          >
            {batch.thinking && (
              <ThinkingBlockView
                key={batch.thinking.id}
                blockKey={`${turnId}:t:${batch.thinking.id}`}
                text={batch.thinking.text}
                elapsedLabel={thinkingElapsed}
                isActiveThinking={isActiveBatch && batch.tools.length === 0}
                autoExpand={isActiveBatch}
                onStreamProgress={onStreamProgress}
              />
            )}

            {displayItems.map((item) => {
              if (item.kind === "read_group") {
                const open = expandedItems[item.id] ?? false;
                const anyPending = isActiveBatch && item.tools.some((t) => t.output === undefined);
                const anyInterrupted = !isLive && item.tools.some((t) => t.output === undefined);
                const anyErr = item.tools.some((t) => t.isError);
                return (
                  <div key={item.id} className="space-y-1">
                    <button
                      type="button"
                      onClick={() => toggleItem(item.id)}
                      className="group/sub inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[12.5px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
                    >
                      <span className={anyPending ? "agy-shimmer-text font-medium" : ""}>
                        {anyPending ? `Reading ${item.tools.length} files` : `Read ${item.tools.length} files`}
                      </span>
                      {anyErr && <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />}
                      {anyInterrupted && (
                        <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                          (interrupted)
                        </span>
                      )}
                      {open ? (
                        <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/sub:text-zinc-300 shrink-0 transition-colors" />
                      )}
                    </button>

                    {open && (
                      <div className="pl-3.5 border-l border-white/[0.08] space-y-1">
                        {item.tools.map((t) => {
                          const rel = extractRelativeToolFile(t.input, workDir);
                          const subOpen = expandedItems[t.id] ?? false;
                          const subInterrupted = !isLive && t.output === undefined;
                          return (
                            <div key={t.id}>
                              <div className="flex items-center gap-2 py-0.5">
                                <button
                                  type="button"
                                  onClick={() => toggleItem(t.id)}
                                  className="inline-flex items-center gap-1.5 text-[12px] text-zinc-400 hover:text-zinc-200 transition-colors text-left min-w-0"
                                >
                                  <span className="truncate font-mono">
                                    {rel ?? describeSingleToolRow(t, workDir, isActiveBatch)}
                                  </span>
                                  {t.isError && <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />}
                                  {subInterrupted && (
                                    <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                                      (interrupted)
                                    </span>
                                  )}
                                  {subOpen ? (
                                    <ChevronDown className="w-3 h-3 text-zinc-500 shrink-0" />
                                  ) : (
                                    <ChevronRight className="w-3 h-3 text-zinc-500/70 shrink-0" />
                                  )}
                                </button>
                                {rel && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenFile(rel)}
                                    title="Open file in Workspace Drawer"
                                    className="text-[10.5px] text-zinc-500 hover:text-amber-300 transition-colors shrink-0"
                                  >
                                    Open
                                  </button>
                                )}
                              </div>
                              {subOpen && <ToolTraceDetail tool={t} relFile={rel} onOpenFile={onOpenFile} />}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              }

              const tool = item.tool;
              const finished = tool.output !== undefined;
              const isRunningTool = isActiveBatch && !finished;
              const isInterruptedTool = !isLive && !finished;
              const relFile = extractRelativeToolFile(tool.input, workDir);
              const open = expandedItems[tool.id] ?? false;
              return (
                <div key={tool.id} className="space-y-1">
                  <button
                    type="button"
                    onClick={() => toggleItem(tool.id)}
                    className="group/sub inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[12.5px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
                  >
                    <span
                      className={`truncate ${
                        isRunningTool
                          ? "agy-shimmer-text font-medium"
                          : isInterruptedTool
                            ? "text-zinc-400"
                            : ""
                      }`}
                    >
                      {describeSingleToolRow(tool, workDir, isActiveBatch)}
                    </span>
                    {finished && tool.isError && (
                      <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />
                    )}
                    {isInterruptedTool && (
                      <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                        (interrupted)
                      </span>
                    )}
                    {open ? (
                      <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                    ) : (
                      <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/sub:text-zinc-300 shrink-0 transition-colors" />
                    )}
                  </button>
                  {open && <ToolTraceDetail tool={tool} relFile={relFile} onOpenFile={onOpenFile} />}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
});

interface PreviewImageItem {
  src: string;
  name: string;
  size?: number;
}

interface ImagePreviewState {
  images: PreviewImageItem[];
  index: number;
}

function ImagePreviewModal({
  preview,
  onChangeIndex,
  onClose,
}: {
  preview: ImagePreviewState;
  onChangeIndex: (nextIndex: number) => void;
  onClose: () => void;
}) {
  const count = preview.images.length;
  const safeIndex = Math.min(Math.max(0, preview.index), Math.max(0, count - 1));
  const current = preview.images[safeIndex];

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft" && count > 1) {
        e.preventDefault();
        onChangeIndex((safeIndex - 1 + count) % count);
      } else if (e.key === "ArrowRight" && count > 1) {
        e.preventDefault();
        onChangeIndex((safeIndex + 1) % count);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [count, safeIndex, onChangeIndex, onClose]);

  if (!current || typeof document === "undefined") return null;

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${current.name}`}
      onClick={() => {
        guardClickAfterDismiss();
        onClose();
      }}
      className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 sm:p-8"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="agy-pop-in relative max-w-[92vw] max-h-[90vh] flex flex-col items-center gap-2.5"
      >
        <div className="w-full max-w-[90vw] flex items-center justify-between gap-3 px-3 py-1.5 rounded-xl bg-[#16161c]/95 border border-white/[0.1] shadow-lg">
          <div className="flex items-center gap-2 min-w-0 text-xs text-zinc-200">
            <span className="truncate font-medium">{current.name}</span>
            {current.size ? (
              <span className="text-[11px] font-mono text-zinc-500 shrink-0">
                {formatBytes(current.size)}
              </span>
            ) : null}
            {count > 1 && (
              <span className="text-[11px] font-mono text-zinc-400 shrink-0">
                {safeIndex + 1} / {count}
              </span>
            )}
          </div>
          <Button
            size="icon-sm"
            onClick={onClose}
            aria-label="Close preview"
            className="text-zinc-400 hover:text-zinc-100 shrink-0"
          >
            <X className="w-4 h-4" />
          </Button>
        </div>

        <div className="relative flex items-center justify-center">
          {count > 1 && (
            <Button
              variant="bare"
              size="icon-md"
              onClick={() => onChangeIndex((safeIndex - 1 + count) % count)}
              aria-label="Previous image"
              className="absolute left-2 z-10 bg-black/65 hover:bg-black/85 border border-white/[0.14] text-zinc-200 hover:text-white"
            >
              <ChevronLeft className="w-4 h-4" />
            </Button>
          )}

          <img
            src={current.src}
            alt={current.name}
            className="max-w-[90vw] max-h-[80vh] w-auto h-auto object-contain rounded-xl border border-white/[0.12] bg-agy-code shadow-[0_24px_80px_rgba(0,0,0,0.85)] select-none"
          />

          {count > 1 && (
            <Button
              variant="bare"
              size="icon-md"
              onClick={() => onChangeIndex((safeIndex + 1) % count)}
              aria-label="Next image"
              className="absolute right-2 z-10 bg-black/65 hover:bg-black/85 border border-white/[0.14] text-zinc-200 hover:text-white"
            >
              <ChevronRight className="w-4 h-4" />
            </Button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

const TurnItem = memo(function TurnItem({
  turn,
  workDir,
  llmCount,
  canResume = false,
  hasExternalSession = false,
  onOpenFile,
  onOpenFileRef,
  onInspectTurn,
  onResumeTurn,
  onPreviewImages,
  onStreamProgress,
  onNotify,
  onRevertTurn,
  revertDisabled = false,
  isHistorical = false,
}: {
  turn: StoredTurn;
  workDir: string;
  llmCount?: number;
  canResume?: boolean;
  hasExternalSession?: boolean;
  onOpenFile: (relPath: string) => void;
  onOpenFileRef?: (ref: string) => void;
  onInspectTurn: (turnId: string) => void;
  onResumeTurn?: (turn: StoredTurn) => void;
  onPreviewImages: (images: PreviewImageItem[], index: number) => void;
  onStreamProgress?: () => void;
  onNotify: NotifyFn;
  onRevertTurn?: (turn: StoredTurn) => void;
  revertDisabled?: boolean;
  isHistorical?: boolean;
}) {
  const [copiedAnswer, setCopiedAnswer] = useState(false);

  const isLive = turn.status === "running" || turn.status === "queued";
  const segments = buildTurnTimelineSegments(turn);

  const handleCopyAnswer = () => {
    if (!turn.text) return;
    void navigator.clipboard.writeText(turn.text).then(() => {
      setCopiedAnswer(true);
      setTimeout(() => setCopiedAnswer(false), 1500);
    });
  };

  const [triggerExpanded, setTriggerExpanded] = useState(false);
  const isSystemTrigger = turn.trigger === "wakeup" || turn.trigger === "schedule";

  const uploadedImages = (turn.attachedContext ?? []).filter(
    (c) => c.kind === "upload" && c.mimeType?.startsWith("image/") && c.previewUrl,
  );
  const fileChips = (turn.attachedContext ?? []).filter(
    (c) => !(c.kind === "upload" && c.mimeType?.startsWith("image/") && c.previewUrl),
  );

  return (
    <div className={isHistorical ? "space-y-3 agy-turn-virtual" : "space-y-3"}>
      {isSystemTrigger ? (
        <div className="group/prompt rounded-xl border border-white/[0.07] bg-white/[0.025] px-3 py-2 text-xs text-zinc-400">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setTriggerExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 text-left text-zinc-300 hover:text-zinc-100 transition-colors"
            >
              {triggerExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
              )}
              {turn.trigger === "schedule" ? (
                <Clock className="w-3.5 h-3.5 text-sky-400" />
              ) : (
                <Activity className="w-3.5 h-3.5 text-emerald-400" />
              )}
              <span className="font-medium">
                {turn.trigger === "schedule" ? "Scheduled wakeup" : "Background task wakeup"}
              </span>
            </button>
            {!isLive && onRevertTurn && !turn.id.startsWith("opt-") && (
              <Button
                variant="ghost"
                size="icon-sm"
                disabled={revertDisabled}
                onClick={() => onRevertTurn(turn)}
                title="Revert to here"
                aria-label="Revert to here"
                className="shrink-0 text-zinc-600 hover:text-amber-300 transition-opacity opacity-100 sm:opacity-0 sm:group-hover/prompt:opacity-100 disabled:opacity-30"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </Button>
            )}
          </div>
          {triggerExpanded && (
            <pre className="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-black/30 border border-white/[0.06] p-2.5 text-[11px] font-mono text-zinc-300 leading-relaxed">
              {turn.prompt}
            </pre>
          )}
        </div>
      ) : (
        /* User Prompt — AGY Studio quiet elevated neutral bubble */
        <div className="group/prompt flex justify-end items-center gap-1.5">
        {!isLive && onRevertTurn && !turn.id.startsWith("opt-") && (
          <Button
            variant="ghost"
            size="icon-sm"
            disabled={revertDisabled}
            onClick={() => onRevertTurn(turn)}
            title="Revert to here — xoá tin này và các turn sau, đưa prompt + file đính kèm về ô nhập"
            aria-label="Revert to here"
            className="shrink-0 text-zinc-600 hover:text-amber-300 transition-opacity opacity-100 sm:opacity-0 sm:group-hover/prompt:opacity-100 disabled:opacity-30"
          >
            <Undo2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          </Button>
        )}
        <div className="max-w-[92%] sm:max-w-[82%] rounded-[18px] rounded-br-md bg-agy-surface border border-white/[0.075] px-3.5 py-2 text-[13.5px] md:text-[14px] text-zinc-100 space-y-2 shadow-[0_2px_12px_rgba(0,0,0,0.18)]">
          {uploadedImages.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {uploadedImages.map((img, idx) => {
                const src = buildApiAssetUrl(img.previewUrl!);
                return (
                  <button
                    key={`${img.path}-${idx}`}
                    type="button"
                    onClick={() =>
                      onPreviewImages(
                        uploadedImages.map((item) => ({
                          src: buildApiAssetUrl(item.previewUrl!),
                          name: item.name ?? "Uploaded image",
                          size: item.size,
                        })),
                        idx,
                      )
                    }
                    title={img.name ?? "Uploaded image"}
                    className="block rounded-lg overflow-hidden border border-white/[0.12] hover:border-amber-400/50 transition-colors bg-agy-code"
                  >
                    <img
                      src={src}
                      alt={img.name ?? "attachment"}
                      className="w-14 h-14 object-cover"
                    />
                  </button>
                );
              })}
            </div>
          )}

          {fileChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {fileChips.map((c, idx) =>
                c.kind === "upload" ? (
                  <span
                    key={`${c.path}-${idx}`}
                    title={c.path}
                    className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-lg bg-white/[0.06] border border-white/[0.08] text-zinc-200"
                  >
                    <FileText className="w-3 h-3 text-amber-300 shrink-0" />
                    <span className="truncate max-w-44">{c.name ?? c.path}</span>
                    {c.size ? (
                      <span className="text-[10px] text-zinc-500">{formatBytes(c.size)}</span>
                    ) : null}
                  </span>
                ) : (
                  <Button
                    key={`${c.path}-${idx}`}
                    variant="bare"
                    size="auto"
                    onClick={() => onOpenFile(c.path)}
                    className="gap-1 text-[11px] font-mono px-2 py-0.5 bg-white/[0.06] border border-white/[0.08] text-amber-300 hover:bg-white/[0.1]"
                  >
                    <Paperclip className="w-2.5 h-2.5" />
                    {c.path}
                    {c.startLine ? `:${c.startLine}-${c.endLine}` : ""}
                  </Button>
                ),
              )}
            </div>
          )}

          <div className="whitespace-pre-wrap break-words leading-[1.54] tracking-[-0.006em]">{turn.prompt}</div>
        </div>
      </div>
      )}

      {/* Assistant Turn — Batched AGY Studio Activity Timeline */}
      <div className="group/turn space-y-2">
        {segments.map((seg, segIdx) => {
          const isLastSegment = segIdx === segments.length - 1;

          if (seg.kind === "text") {
            return (
              <SmoothTextBlock
                key={`${turn.id}:m:${seg.id}`}
                blockKey={`${turn.id}:m:${seg.id}`}
                text={seg.text}
                active={isLive && isLastSegment}
                onStreamProgress={onStreamProgress}
                onOpenFileRef={onOpenFileRef}
              />
            );
          }

          return (
            <ActivityBatchView
              key={`${turn.id}:a:${seg.id}`}
              turnId={turn.id}
              batch={seg}
              workDir={workDir}
              isLive={isLive}
              isActiveBatch={isLive && isLastSegment}
              onOpenFile={onOpenFile}
              onStreamProgress={onStreamProgress}
            />
          );
        })}

        {/* Permission badges */}
        {turn.permissions.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {turn.permissions.map((p) => (
              <span
                key={p.requestId}
                className="inline-flex items-center gap-1 text-[11px] font-mono px-2 py-0.5 rounded-md bg-amber-500/10 border border-amber-400/25 text-amber-300"
              >
                <ShieldAlert className="w-3 h-3" />
                {p.toolName}: {p.decision}
              </span>
            ))}
          </div>
        )}

        {/* Initial Working indicator before first segment arrives */}
        {isLive && segments.length === 0 && (
          <div className="py-1">
            <span className="agy-shimmer-text text-[13.5px] font-medium tracking-[-0.01em]">
              {turn.status === "queued"
                ? "Waiting for available slot"
                : "Working"}
            </span>
          </div>
        )}

        {/* Understated AGY-style Turn Action & Metadata Bar */}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-zinc-500 pt-0.5">
          {!isLive && turn.text && (
            <Button
              variant="ghost"
              size="sm"
              onClick={handleCopyAnswer}
              title="Copy response"
              className="-ml-2 gap-1 text-zinc-500 hover:text-zinc-200"
            >
              {copiedAnswer ? (
                <>
                  <Check className="w-4 h-4 sm:w-3 sm:h-3 text-emerald-400" />
                  <span className="text-emerald-400">Copied</span>
                </>
              ) : (
                <Copy className="w-4 h-4 sm:w-3 sm:h-3" />
              )}
            </Button>
          )}

          <span className="font-mono text-zinc-500">{turn.model}</span>
          {segments.length > 0 && turn.status === "queued" && (
            <span className="agy-shimmer-text font-medium">Queued</span>
          )}
          {segments.length > 0 && turn.status === "running" && (
            <span className="agy-shimmer-text font-medium">Working</span>
          )}
          {turn.durationMs !== undefined && !isLive && (
            <>
              <span className="text-zinc-700">·</span>
              <span className="font-mono tabular-nums">{(turn.durationMs / 1000).toFixed(1)}s</span>
            </>
          )}
          {turn.status === "aborted" && (
            <span className="text-amber-400 font-medium">Stopped</span>
          )}
          {turn.error && (
            <Button
              variant="bare"
              size="sm"
              onClick={() => onNotify(turn.error!, "error")}
              title={turn.error}
              className="gap-1 border border-rose-400/25 bg-rose-500/12 text-rose-300 transition-colors hover:bg-rose-500/20"
            >
              <AlertCircle className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              <span>Error</span>
            </Button>
          )}
          {canResume && onResumeTurn && (turn.status === "aborted" || turn.status === "error") && (
            <Button
              variant="bare"
              size="sm"
              onClick={() => onResumeTurn(turn)}
              title={
                hasExternalSession
                  ? "Tiếp tục phiên đang dở từ chỗ bị dừng"
                  : "Gửi lại yêu cầu vừa bị gián đoạn"
              }
              className="gap-1 border border-amber-200/[0.22] bg-amber-300/[0.1] text-amber-200/95 hover:bg-amber-300/[0.18] transition-colors font-medium"
            >
              <RotateCw className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              <span>
                {hasExternalSession || turn.tools.length > 0 || turn.text.length > 0
                  ? "Resume"
                  : "Retry"}
              </span>
            </Button>
          )}

          {!turn.id.startsWith("opt-") && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onInspectTurn(turn.id)}
              aria-label="Inspect LLM requests"
              title={
                llmCount && llmCount > 0
                  ? `Inspect ${llmCount} LLM request${llmCount > 1 ? "s" : ""}, prompts, tools, logs`
                  : "Inspect LLM wire requests, prompts, tools, and logs"
              }
              className="ml-auto font-mono text-zinc-500 hover:text-zinc-200"
            >
              <Activity className="w-3.5 h-3.5 sm:w-3 sm:h-3 text-amber-400/80" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});

interface ChatComposerProps {
  session: SessionDetail;
  isMobile?: boolean;
  projects: ProjectRecord[];
  adapters: AdapterStatus[];
  models: TokenPlanModel[];
  nightDiscountActive: boolean;
  isRunning: boolean;
  isSubmitting: boolean;
  isCompacting: boolean;
  draft: string;
  attachedContext: AttachedContext[];
  pendingFiles: PendingUploadFile[];
  queue?: QueuedMessage[];
  onSendQueuedNow?: (messageId: string) => void;
  onRemoveQueued?: (messageId: string) => void;
  onEditQueued?: (msg: QueuedMessage) => void;
  onDraftChange: (v: string) => void;
  onRemoveContext: (idx: number) => void;
  onAddFiles: (files: File[]) => void;
  onRemovePendingFile: (fileId: string) => void;
  onUpdatePrefs: (patch: {
    adapterId?: AdapterId;
    model?: string;
    permissionMode?: PermissionMode;
    projectId?: string | null;
    nodeId?: string | null;
  }) => void;
  onSend: (
    prompt: string,
    opts: { adapterId: AdapterId; model: string; permissionMode: PermissionMode },
  ) => void;
  onAbort: () => void;
  onOpenAddProject: () => void;
  onOpenSettings: () => void;
  onOpenExtensionsSettings?: () => void;
  slashCommands?: SlashCommandItem[];
  onPreviewImages: (images: PreviewImageItem[], index: number) => void;
  onNotify: NotifyFn;
}

const SANDBOX_MODES: Array<{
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

const ChatComposer = memo(function ChatComposer({
  session,
  isMobile = false,
  projects,
  adapters,
  models,
  nightDiscountActive,
  isRunning,
  isSubmitting,
  isCompacting,
  draft,
  attachedContext = [],
  pendingFiles = [],
  queue = [],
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
  onPreviewImages,
  onNotify,
}: ChatComposerProps) {
  const [adapterId, setAdapterId] = useState<AdapterId>(session.adapterId);
  const [model, setModel] = useState<string>(session.model);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(session.permissionMode);
  const [openMenu, setOpenMenu] = useState<"model" | "mode" | "project" | "attach" | "node" | null>(null);
  const [nodeOptions, setNodeOptions] = useState<RemoteNodeSummary[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [cursorPos, setCursorPos] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashHighlightIdx, setSlashHighlightIdx] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const projectMenuRef = useRef<HTMLDivElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const modeMenuRef = useRef<HTMLDivElement | null>(null);
  const nodeMenuRef = useRef<HTMLDivElement | null>(null);
  const slashMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setAdapterId(session.adapterId);
    setModel(session.model);
    setPermissionMode(session.permissionMode);
  }, [session.id, session.adapterId, session.model, session.permissionMode]);

  // Auto-resize textarea smoothly (1 line up to 120px on mobile, 200px on desktop)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const isNarrow = window.innerWidth < 768;
    const minH = isNarrow ? 34 : 40;
    const maxH = isNarrow ? 120 : 200;
    el.style.height = "auto";
    el.style.height = `${Math.min(maxH, Math.max(minH, el.scrollHeight))}px`;
  }, [draft, session.id]);

  // Close custom popovers on outside click (including elsewhere inside composer) or Escape
  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const activeContainer =
        openMenu === "project"
          ? projectMenuRef.current
          : openMenu === "model"
            ? modelMenuRef.current
            : openMenu === "attach"
              ? attachMenuRef.current
              : openMenu === "node"
                ? nodeMenuRef.current
                : modeMenuRef.current;
      if (target && (!activeContainer || !activeContainer.contains(target))) {
        guardClickAfterDismiss();
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const selectedAdapter = adapters.find((a) => a.id === adapterId);
  const normalizedMode: PermissionMode =
    permissionMode === "dontAsk" ? "acceptEdits" : permissionMode;
  const activeModeMeta =
    SANDBOX_MODES.find((m) => m.id === normalizedMode) ?? SANDBOX_MODES[1]!;
  const ActiveModeIcon = activeModeMeta.icon;
  const activeModelMeta = models.find((m) => m.id === model);
  const activeModelLabel = activeModelMeta?.label ?? model;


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
    setOpenMenu(null);
    onSend(trimmed, { adapterId, model, permissionMode });
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const pastedFiles: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (const f of Array.from(dt.files)) {
        pastedFiles.push(f);
      }
    } else if (dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
      const normalized = pastedFiles.map((f, idx) => {
        if (f.name && f.name !== "image.png") return f;
        const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        return new File([f], `pasted-${stamp}${idx > 0 ? `-${idx + 1}` : ""}.${ext}`, {
          type: f.type || "image/png",
        });
      });
      onAddFiles(normalized);
    }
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
    if (!q) return slashCommands.slice(0, 18);
    const scored = slashCommands
      .map((item) => {
        const cmd = item.command.slice(1).toLowerCase();
        const label = item.label.toLowerCase();
        const desc = (item.description ?? "").toLowerCase();
        let score = 0;
        if (cmd === q) score = 100;
        else if (cmd.startsWith(q)) score = 80;
        else if (label.startsWith(q)) score = 60;
        else if (cmd.includes(q)) score = 40;
        else if (label.includes(q) || desc.includes(q)) score = 20;
        return { item, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.item.command.localeCompare(b.item.command));
    return scored.slice(0, 18).map((x) => x.item);
  }, [slashCommands, slashTrigger]);

  const slashMenuOpen = Boolean(slashTrigger);

  useEffect(() => {
    setSlashHighlightIdx(0);
  }, [slashTrigger?.query, slashMenuOpen]);

  // Close slash menu on outside click
  useEffect(() => {
    if (!slashMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        !slashMenuRef.current?.contains(target) &&
        !textareaRef.current?.contains(target)
      ) {
        setSlashDismissed(true);
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [slashMenuOpen]);

  const applySlashCommand = (item: SlashCommandItem) => {
    if (!slashTrigger) return;
    const before = draft.slice(0, slashTrigger.start);
    const after = draft.slice(slashTrigger.end);
    const spacer = after.startsWith(" ") ? "" : " ";
    const inserted = `${item.command}${spacer}`;
    const nextDraft = `${before}${inserted}${after}`;
    const nextPos = before.length + inserted.length;
    onDraftChange(nextDraft);
    setSlashDismissed(false);
    setCursorPos(nextPos);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextPos, nextPos);
      }
    });
  };

  // Detect already-inserted valid slash commands in the draft so user sees active Skill / MCP pills
  const activeSlashChips = useMemo(() => {
    if (!draft || slashCommands.length === 0) return [];
    const byCmd = new Map(slashCommands.map((c) => [c.command.toLowerCase(), c]));
    const found: SlashCommandItem[] = [];
    const seen = new Set<string>();
    const re = /(?:^|\s)(\/[a-zA-Z0-9_.:-]+)(?=\s|$|[.,!?;:])/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(draft)) !== null) {
      const item = byCmd.get(m[1]!.toLowerCase());
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        found.push(item);
      }
    }
    return found;
  }, [draft, slashCommands]);

  const removeSlashCommandFromDraft = (cmd: string) => {
    const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const next = draft
      .replace(new RegExp(`(^|\\s)${escaped}(?=\\s|$|[.,!?;:])`, "gi"), "$1")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/^\s+/, "");
    onDraftChange(next);
  };

  return (
    <div className="px-2 sm:px-4 pb-[max(0.375rem,env(safe-area-inset-bottom,0px))] sm:pb-4 pt-1 sm:pt-2 shrink-0 bg-gradient-to-t from-agy-canvas via-agy-canvas/95 to-transparent">
      <div className="max-w-3xl mx-auto relative">
        {/* Slash Command Autocomplete Palette (`/skill`, `/mcp:server`, `/mcp:server:tool`) */}
        {slashMenuOpen && (
          <div
            ref={slashMenuRef}
            className="agy-pop-in absolute left-0 right-0 bottom-full mb-2 rounded-2xl bg-agy-elevated/[0.98] backdrop-blur-xl border border-white/[0.11] shadow-[0_20px_56px_rgba(0,0,0,0.68)] overflow-hidden z-50"
          >
            <div className="px-3 py-1.5 border-b border-white/[0.06] flex items-center justify-between text-[10.5px] text-zinc-500">
              <span className="font-medium text-zinc-400">
                Skills &amp; MCP Commands
                {slashTrigger?.query ? ` · /${slashTrigger.query}` : ""}
              </span>
              <span className="hidden sm:inline font-mono">
                ↑↓ · Enter/Tab · Esc
              </span>
            </div>

            {filteredSlashCommands.length === 0 ? (
              <div className="px-3.5 py-3 text-xs text-zinc-500 flex items-center justify-between gap-2">
                <span>
                  {slashCommands.length === 0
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
                  Settings
                </button>
              </div>
            ) : (
              <div className="max-h-64 overflow-y-auto p-1.5 space-y-0.5">
                {filteredSlashCommands.map((item, idx) => {
                  const highlighted = idx === slashHighlightIdx;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onMouseEnter={() => setSlashHighlightIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applySlashCommand(item);
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-xl text-left flex items-start gap-2.5 transition-colors ${
                        highlighted
                          ? "bg-white/[0.08] text-zinc-50"
                          : "text-zinc-300 hover:bg-white/[0.05]"
                      }`}
                    >
                      <span className="mt-0.5 shrink-0">
                        {item.kind === "skill" ? (
                          <Sparkles className="w-3.5 h-3.5 text-amber-300/90" />
                        ) : item.kind === "mcp" ? (
                          <Plug className="w-3.5 h-3.5 text-sky-300/90" />
                        ) : (
                          <Wrench className="w-3.5 h-3.5 text-zinc-400" />
                        )}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-medium text-zinc-100 truncate">
                            {item.command}
                          </span>
                          <span className="flex items-center gap-1.5 shrink-0 text-[10px] font-mono">
                            {item.source === "project" && (
                              <span className="text-zinc-400">project</span>
                            )}
                            <span
                              className={
                                item.loadMode === "on-demand"
                                  ? "text-amber-200/80"
                                  : "text-zinc-500"
                              }
                            >
                              {item.loadMode}
                            </span>
                          </span>
                        </div>
                        {item.description && (
                          <div className="text-[11px] text-zinc-500 truncate mt-0.5">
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
        {/* AGY Studio Floating Composer — outer shell with project picker + inner composer card */}
        <div
          className={`p-0.5 sm:p-1 rounded-[20px] sm:rounded-[24px] border transition-all ${
            dragActive
              ? "border-amber-300/60 bg-amber-300/[0.05] ring-2 ring-amber-300/15"
              : "border-white/[0.11] bg-white/[0.025] focus-within:border-amber-200/35 focus-within:bg-amber-200/[0.015]"
          }`}
        >
          {canSwitchProject && (
            <div className="relative px-1.5 sm:px-2 pt-0.5 pb-1 sm:pb-1.5 flex items-center">
              <div ref={projectMenuRef} className="min-w-0 flex sm:relative">
                <Button
                  align="start"
                  variant="ghost"
                  size="md"
                  onClick={() => setOpenMenu((m) => (m === "project" ? null : "project"))}
                  className={cn("max-w-full gap-1.5 sm:gap-2", openMenu === "project" && "bg-white/[0.07] text-zinc-100")}
                >
                  {session.kind === "project" ? (
                    <Folder className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                  ) : (
                    <MessageSquare className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                  )}
                  <span className="truncate font-medium">
                    {session.kind === "project" ? (session.projectName ?? "Project") : "Conversation"}
                  </span>
                  <ChevronDown
                    className={`w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-500 shrink-0 transition-transform duration-150 ${
                      openMenu === "project" ? "rotate-180 text-zinc-300" : ""
                    }`}
                  />
                </Button>

                {openMenu === "project" && (
                  <div className="agy-pop-in absolute left-1 bottom-full mb-2 w-60 max-w-[calc(100%-0.5rem)] sm:left-0 rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.6)] p-1 z-40">
                    <div className="max-h-60 overflow-y-auto space-y-px">
                      <Button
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
                          <MessageSquare className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                          <span className="truncate">Conversation</span>
                        </span>
                        {!session.projectId && (
                          <Check className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-300 shrink-0" />
                        )}
                      </Button>

                      {projects.map((p) => {
                        const selected = session.projectId === p.id;
                        return (
                          <Button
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
                              <Folder className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-zinc-400 shrink-0" />
                              <span className="truncate">{p.name}</span>
                            </span>
                            {selected && (
                              <Check className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-300 shrink-0" />
                            )}
                          </Button>
                        );
                      })}
                    </div>

                    <div className="mt-1 pt-1 border-t border-white/[0.07]">
                      <Button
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
                        <Plus className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                        <span>Add project...</span>
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

        {queue.length > 0 && (
          <div className="mb-2 space-y-1.5">
            <div className="px-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
              <ListPlus className="w-3 h-3" />
              <span>Hàng đợi ({queue.length}) — tự gửi lần lượt khi turn xong</span>
            </div>
            {queue.map((msg, idx) => (
              <div
                key={msg.id}
                className="flex items-start gap-2 px-3 py-2 rounded-xl border border-white/[0.08] bg-agy-surface/80"
              >
                <span className="text-[10px] font-mono text-zinc-500 mt-0.5 shrink-0">{idx + 1}</span>
                <div className="flex-1 min-w-0">
                  <div className="text-xs text-zinc-200 line-clamp-2 whitespace-pre-wrap break-words">
                    {msg.prompt}
                  </div>
                  {msg.attachedContext && msg.attachedContext.length > 0 && (
                    <div className="mt-0.5 inline-flex items-center gap-1 text-[10px] text-zinc-500">
                      <Paperclip className="w-2.5 h-2.5" />
                      {msg.attachedContext.length} file
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {onSendQueuedNow && (
                    <Button
                      variant="bare"
                      size="icon-sm"
                      onClick={() => onSendQueuedNow(msg.id)}
                      title="Send now — dừng turn hiện tại và gửi ngay tin này"
                      aria-label="Send now"
                      className="text-amber-300 hover:bg-amber-500/15"
                    >
                      <Zap className="w-3.5 h-3.5" />
                    </Button>
                  )}
                  {onEditQueued && (
                    <Button
                      variant="bare"
                      size="icon-sm"
                      onClick={() => onEditQueued(msg)}
                      title="Sửa — đưa tin này về ô nhập"
                      aria-label="Edit queued message"
                      className="text-zinc-400 hover:text-zinc-100"
                    >
                      <SquarePen className="w-3.5 h-3.5" />
                    </Button>
                  )}
                  {onRemoveQueued && (
                    <Button
                      variant="bare"
                      size="icon-sm"
                      onClick={() => onRemoveQueued(msg.id)}
                      title="Xoá khỏi hàng đợi"
                      aria-label="Remove queued message"
                      className="text-zinc-400 hover:text-rose-300"
                    >
                      <X className="w-3.5 h-3.5" />
                    </Button>
                  )}
                </div>
              </div>
            ))}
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
          {(attachedContext.length > 0 || pendingFiles.length > 0 || activeSlashChips.length > 0) && (() => {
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
            <div className="px-3 pt-2 pb-2 border-b border-white/[0.09] bg-white/[0.02] rounded-t-[19px] flex flex-wrap items-center gap-2">
              {activeSlashChips.map((chip) => (
                <span
                  key={chip.id}
                  title={chip.description || chip.command}
                  className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-amber-300/[0.08] border border-amber-200/[0.18] text-amber-200/95"
                >
                  {chip.kind === "skill" ? (
                    <Sparkles className="w-3 h-3 text-amber-300 shrink-0" />
                  ) : chip.kind === "mcp" ? (
                    <Plug className="w-3 h-3 text-sky-300 shrink-0" />
                  ) : (
                    <Wrench className="w-3 h-3 text-zinc-300 shrink-0" />
                  )}
                  <span>{chip.command}</span>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => removeSlashCommandFromDraft(chip.command)}
                    aria-label={`Remove ${chip.command}`}
                    className="-mr-1 text-amber-200/70 hover:text-white"
                  >
                    <X className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                  </Button>
                </span>
              ))}
              {pendingFiles.map((item) => {
                if (item.previewUrl) {
                  const previewIdx = previewCursor++;
                  return (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => onPreviewImages(composerPreviewImages, previewIdx)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onPreviewImages(composerPreviewImages, previewIdx);
                        }
                      }}
                      title={`${item.name} (${formatBytes(item.size)})`}
                      className="relative group w-10 h-10 shrink-0"
                    >
                      <div className="w-full h-full rounded-lg overflow-hidden border border-white/15 group-hover:border-amber-400/50 transition-colors bg-agy-code">
                        <img
                          src={item.previewUrl}
                          alt={item.name}
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <Button
                        variant="bare"
                        size="icon-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemovePendingFile(item.id);
                        }}
                        aria-label={`Remove ${item.name}`}
                        className="absolute -top-1.5 -right-1.5 bg-black/90 ring-1 ring-white/25 text-zinc-300 hover:text-white hover:bg-black shadow-md opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                      >
                        <X className="w-2.5 h-2.5" strokeWidth={2.5} />
                      </Button>
                    </div>
                  );
                }
                return (
                  <span
                    key={item.id}
                    className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.11] text-zinc-200"
                  >
                    <FileText className="w-3 h-3 text-amber-200/90 shrink-0" />
                    <span className="truncate max-w-44">{item.name}</span>
                    <span className="text-[10px] text-zinc-500">{formatBytes(item.size)}</span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onRemovePendingFile(item.id)}
                      aria-label={`Remove ${item.name}`}
                      className="-mr-1 text-zinc-400 hover:text-white"
                    >
                      <X className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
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
                      role="button"
                      tabIndex={0}
                      onClick={() => onPreviewImages(composerPreviewImages, previewIdx)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onPreviewImages(composerPreviewImages, previewIdx);
                        }
                      }}
                      title={`${ctx.name ?? "attachment"}${ctx.size ? ` (${formatBytes(ctx.size)})` : ""}`}
                      className="relative group w-10 h-10 shrink-0"
                    >
                      <div className="w-full h-full rounded-lg overflow-hidden border border-white/15 group-hover:border-amber-400/50 transition-colors bg-agy-code">
                        <img
                          src={buildApiAssetUrl(ctx.previewUrl!)}
                          alt={ctx.name ?? "attachment"}
                          className="w-full h-full object-cover"
                        />
                      </div>
                      <Button
                        variant="bare"
                        size="icon-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemoveContext(idx);
                        }}
                        aria-label={`Remove ${ctx.name ?? ctx.path}`}
                        className="absolute -top-1.5 -right-1.5 bg-black/90 ring-1 ring-white/25 text-zinc-300 hover:text-white hover:bg-black shadow-md opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity"
                      >
                        <X className="w-2.5 h-2.5" strokeWidth={2.5} />
                      </Button>
                    </div>
                  );
                }
                return (
                  <span
                    key={`${ctx.path}-${idx}`}
                    className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg bg-white/[0.04] border border-white/[0.11] text-amber-200/90"
                  >
                    <Paperclip className="w-3 h-3 text-zinc-400" />
                    <span>
                      {ctx.path}
                      {ctx.startLine ? `:${ctx.startLine}-${ctx.endLine}` : ""}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      onClick={() => onRemoveContext(idx)}
                      aria-label={`Remove ${ctx.path}`}
                      className="-mr-1 text-zinc-400 hover:text-white"
                    >
                      <X className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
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

          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              setCursorPos(e.target.selectionStart ?? e.target.value.length);
              setSlashDismissed(false);
              onDraftChange(e.target.value);
            }}
            onClick={(e) => setCursorPos(e.currentTarget.selectionStart ?? draft.length)}
            onKeyUp={(e) => setCursorPos(e.currentTarget.selectionStart ?? draft.length)}
            onSelect={(e) => setCursorPos(e.currentTarget.selectionStart ?? draft.length)}
            onPaste={handlePaste}
            enterKeyHint={isMobile ? "enter" : "send"}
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
              // On mobile the keyboard's return key must insert a newline; sending is button-only.
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !isMobile) {
                e.preventDefault();
                handleSubmit();
              }
            }}
            placeholder={
              dragActive
                ? "Thả tệp hoặc ảnh vào đây để đính kèm..."
                : session.kind === "project"
                  ? isMobile
                    ? `Ask anything in ${session.projectName ?? "project"}...`
                    : `Ask anything in ${session.projectName ?? "project"}... (/ skills & MCP · Cmd+V dán ảnh)`
                  : isMobile
                    ? "Ask anything..."
                    : "Ask anything... (/ skills & MCP · Cmd+V dán ảnh)"
            }
            className="block w-full resize-none bg-transparent px-3 pt-3.5 pb-3 sm:px-4 sm:pt-3.5 sm:pb-1.5 text-[14px] md:text-[15px] text-zinc-100 placeholder:text-zinc-500 outline-none focus:outline-none leading-snug sm:leading-relaxed min-h-[34px] sm:min-h-[44px] max-h-[120px] md:max-h-[200px] overflow-y-auto"
          />

          <div className="relative px-1.5 sm:px-2.5 pb-1.5 sm:pb-2.5 pt-1.5 sm:pt-1 flex items-center justify-between gap-1.5 sm:gap-2">
            <div className="flex-1 min-w-0 flex items-center gap-1">
              {/* Attach menu: + opens separate image / file pickers */}
              <div ref={attachMenuRef} className="relative shrink-0">
                <Button
                  size="icon-md"
                  onClick={() => setOpenMenu((m) => (m === "attach" ? null : "attach"))}
                  title="Đính kèm ảnh hoặc file (hoặc dán bằng Cmd+V)"
                  aria-label="Attach image or file"
                  aria-expanded={openMenu === "attach"}
                  className={cn(
                    TOOLBAR_BTN,
                    "shrink-0",
                    openMenu === "attach" && "border-white/[0.14] bg-white/[0.09] text-zinc-100",
                  )}
                >
                  <Plus
                    className={cn(
                      "w-4 h-4 transition-transform duration-150",
                      openMenu === "attach" && "rotate-45",
                    )}
                  />
                </Button>
                {openMenu === "attach" && (
                  <div className="agy-pop-in absolute left-0 bottom-full mb-2 w-52 rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.55)] p-1 z-40 space-y-px">
                    <Button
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
                      <ImageIcon className="w-4 h-4 shrink-0 text-emerald-300" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Upload ảnh</div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Bộ chọn chỉ hiện ảnh</div>
                      </div>
                    </Button>
                    <Button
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
                      <FileText className="w-4 h-4 shrink-0 text-amber-200/90" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Upload file</div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Mọi loại tệp (kể cả ảnh)</div>
                      </div>
                    </Button>
                  </div>
                )}
              </div>

              {/* Custom Model Selector Popover */}
              <div ref={modelMenuRef} className="min-w-0 flex sm:relative">
                <Button
                  align="start"
                  variant="ghost"
                  size="md"
                  aria-haspopup="listbox"
                  aria-expanded={openMenu === "model"}
                  onClick={() => setOpenMenu((m) => (m === "model" ? null : "model"))}
                  className={cn(
                    // Default state already carries the focus tint; opening the
                    // picker adds the accent ring on top.
                    "max-w-full gap-1.5 font-medium sm:px-2.5 bg-white/[0.09] text-zinc-200 hover:bg-white/[0.12] hover:text-zinc-100",
                    openMenu === "model" && "text-zinc-100 ring-2 ring-agy-accent/40",
                  )}
                >
                  <span className="truncate">{activeModelLabel}</span>
                  {nightDiscountActive && activeModelMeta?.nightDiscountPercent && (
                    <span className="text-[10px] font-mono text-amber-300/90 shrink-0">
                      -{activeModelMeta.nightDiscountPercent}%
                    </span>
                  )}
                </Button>

                {openMenu === "model" && (
                  <div className="agy-pop-in absolute left-2 bottom-full mb-2 w-72 max-w-[calc(100%-1rem)] sm:left-0 sm:max-w-[calc(100vw-2rem)] rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.55)] p-1 z-40">
                    <div className="max-h-64 overflow-y-auto space-y-px">
                      {!models.some((m) => m.id === model) && model && (
                        <Button
                          align="between"
                          variant="ghost"
                          size="sm"
                          fullWidth
                          onClick={() => setOpenMenu(null)}
                          className="gap-2 bg-white/[0.07] text-zinc-200"
                        >
                          <span className="truncate">{model} (hidden)</span>
                          <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                        </Button>
                      )}
                      {models.map((m) => {
                        const selected = m.id === model;
                        return (
                          <Button
                            align="between"
                            key={m.id}
                            variant="ghost"
                            size="sm"
                            fullWidth
                            onClick={() => {
                              setModel(m.id);
                              onUpdatePrefs({ model: m.id });
                              setOpenMenu(null);
                            }}
                            className={cn(
                              "gap-2",
                              selected
                                ? "bg-white/[0.08] text-zinc-50 font-medium"
                                : "text-zinc-300 hover:text-zinc-100",
                            )}
                          >
                            <span className="truncate">{m.label}</span>
                            <span className="flex items-center gap-1.5 shrink-0">
                              {nightDiscountActive && m.nightDiscountPercent && (
                                <span className="text-[10px] font-mono px-1.5 py-px rounded bg-amber-500/15 text-amber-300">
                                  -{m.nightDiscountPercent}%
                                </span>
                              )}
                              {selected && <Check className="w-3.5 h-3.5 text-amber-400" />}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                    <div className="mt-1 pt-1 border-t border-white/[0.07]">
                      <Button
                        align="start"
                        variant="ghost"
                        size="sm"
                        fullWidth
                        onClick={() => {
                          setOpenMenu(null);
                          onOpenSettings();
                        }}
                        className="gap-2"
                      >
                        <SlidersHorizontal className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                        <span>Manage visible models...</span>
                      </Button>
                    </div>
                  </div>
                )}
              </div>

              {/* Remote node picker */}
              <div ref={nodeMenuRef} className="sm:relative shrink-0">
                <Button
                  variant="ghost"
                  size="md"
                  onClick={() => {
                    setOpenMenu((m) => (m === "node" ? null : "node"));
                    if (openMenu !== "node") {
                      void api.listNodes().then((r) => setNodeOptions(r.nodes)).catch(() => undefined);
                    }
                  }}
                  title={session.nodeId ? "Agent tool calls target the remote node" : "Agent runs on the VPS"}
                  aria-label="Remote node"
                  className={cn(
                    "gap-1 sm:gap-1.5 sm:px-2.5",
                    openMenu === "node" && "bg-white/[0.09] text-zinc-100",
                    session.nodeId && "text-emerald-300",
                  )}
                >
                  <Laptop className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span className="hidden sm:inline max-w-24 truncate">
                    {session.nodeId
                      ? (nodeOptions.find((n) => n.id === session.nodeId)?.name ?? "node")
                      : "VPS"}
                  </span>
                </Button>

                {openMenu === "node" && (
                  <div className="agy-pop-in absolute left-2 bottom-full mb-2 w-72 max-w-[calc(100vw-2rem)] sm:left-0 rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.55)] p-1 z-40 space-y-px">
                    <Button
                      align="start"
                      variant="bare"
                      size="auto"
                      fullWidth
                      onClick={() => {
                        onUpdatePrefs({ nodeId: null });
                        setOpenMenu(null);
                      }}
                      className={`px-3 py-2.5 sm:px-2.5 sm:py-2 text-left gap-2.5 ${
                        !session.nodeId ? "bg-white/[0.08] text-zinc-100" : "text-zinc-300 hover:bg-white/[0.05]"
                      }`}
                    >
                      <span className="text-sm sm:text-xs font-medium">VPS (server local)</span>
                      {!session.nodeId && <Check className="w-3.5 h-3.5 text-amber-400 ml-auto" />}
                    </Button>
                    {nodeOptions.map((n) => (
                      <Button
                        key={n.id}
                        align="start"
                        variant="bare"
                        size="auto"
                        fullWidth
                        onClick={() => {
                          onUpdatePrefs({ nodeId: n.id });
                          setOpenMenu(null);
                        }}
                        className={`px-3 py-2.5 sm:px-2.5 sm:py-2 text-left gap-2.5 ${
                          session.nodeId === n.id ? "bg-white/[0.08] text-zinc-100" : "text-zinc-300 hover:bg-white/[0.05]"
                        }`}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 mt-1 ${n.online ? "bg-emerald-400" : "bg-zinc-600"}`} />
                        <span className="flex-1 min-w-0">
                          <span className="block text-sm sm:text-xs font-medium truncate">{n.name}</span>
                          <span className="block text-[10.5px] text-zinc-500 truncate">
                            {n.hostname || "chưa connect"}{n.platform ? ` · ${n.platform}` : ""}
                          </span>
                        </span>
                        {session.nodeId === n.id && <Check className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                      </Button>
                    ))}
                    {nodeOptions.length === 0 && (
                      <p className="px-3 py-2 text-[11px] text-zinc-500 leading-relaxed">
                        Chưa có node. Mở Remote Nodes ở sidebar để tạo + lấy lệnh connect.
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Custom Sandbox / Permission Mode Popover */}
              <div ref={modeMenuRef} className="sm:relative shrink-0">
                <Button
                  variant="ghost"
                  size="md"
                  onClick={() => setOpenMenu((m) => (m === "mode" ? null : "mode"))}
                  title={`Mode: ${activeModeMeta.label}`}
                  aria-label={`Permission mode: ${activeModeMeta.label}`}
                  className={cn(
                    "gap-1 sm:gap-1.5 sm:px-2.5",
                    openMenu === "mode" && "bg-white/[0.09] text-zinc-100",
                  )}
                >
                  <ActiveModeIcon className={`w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0 ${activeModeMeta.tone}`} />
                  <span className="hidden sm:inline">{activeModeMeta.label}</span>
                </Button>

                {openMenu === "mode" && (
                  <div className="agy-pop-in absolute left-2 bottom-full mb-2 w-80 max-w-[calc(100%-1rem)] sm:left-0 sm:max-w-[calc(100vw-2rem)] rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.55)] p-1 z-40 space-y-px">
                    {SANDBOX_MODES.map((item) => {
                      const Icon = item.icon;
                      const selected = item.id === normalizedMode;
                      return (
                        <Button
                          key={item.id}
                          variant="bare"
                          size="auto"
                          fullWidth
                          align="start"
                          onClick={() => {
                            setPermissionMode(item.id);
                            onUpdatePrefs({ permissionMode: item.id });
                            setOpenMenu(null);
                          }}
                          className={`px-3 py-2.5 sm:px-2.5 sm:py-2 text-left gap-2.5 ${
                            selected
                              ? "bg-white/[0.08] text-zinc-100"
                              : "text-zinc-300 hover:bg-white/[0.05]"
                          }`}
                        >
                          <Icon className={`w-4 h-4 sm:w-3.5 sm:h-3.5 mt-0.5 self-start shrink-0 ${item.tone}`} />
                          <div className="flex-1 min-w-0 whitespace-normal">
                            <div className="text-sm sm:text-xs font-medium leading-tight">{item.label}</div>
                            <div className="text-[11.5px] sm:text-[10.5px] text-zinc-500 mt-0.5 leading-snug">
                              {item.desc}
                            </div>
                          </div>
                          {selected && (
                            <Check className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-400 shrink-0 mt-0.5 self-start" />
                          )}
                        </Button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isRunning && hasDraftToSend && (
                <Button
                  variant="primary"
                  size="icon-md"
                  disabled={!canSend}
                  onClick={handleSubmit}
                  title="Xếp hàng (Enter) — tự gửi khi turn hiện tại xong"
                  aria-label="Queue message"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ListPlus className="w-4.5 h-4.5 sm:w-4 sm:h-4" />
                  )}
                </Button>
              )}
              {isRunning ? (
                <Button
                  variant="bare"
                  size="icon-md"
                  onClick={onAbort}
                  title="Stop generation"
                  aria-label="Stop generation"
                  className="bg-white/[0.07] hover:bg-red-500/15 border border-white/[0.09] hover:border-red-400/30 text-red-400 hover:text-red-300"
                >
                  <Square className="w-3 h-3 sm:w-2.5 sm:h-2.5 fill-current" />
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="icon-md"
                  disabled={!canSend}
                  onClick={handleSubmit}
                  title="Send (Enter)"
                  aria-label="Send message"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ArrowUp className="w-4.5 h-4.5 sm:w-4 sm:h-4 stroke-[2.25]" />
                  )}
                </Button>
              )}
            </div>
          </div>
        </div>
        </div>
      </div>
    </div>
  );
});

function ChatTurnsSkeleton() {
  return (
    <div className="space-y-6 animate-pulse" aria-label="Loading conversation">
      {/* Turn 1 */}
      <div className="space-y-3">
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
      <div className="space-y-3">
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
  onCreateConversation,
  onOpenAddProject,
  onOpenSettings,
  onOpenExtensionsSettings,
  slashCommands = [],
  turnLlmCounts = {},
  contextStats,
  isCompacting = false,
  onCompactSession,
  queue = [],
  onSendQueuedNow,
  onRemoveQueued,
  onEditQueued,
  onRevertTurn,
  onOpenSessionLogs,
  onInspectTurn,
  runningTaskCount = 0,
  activeScheduleCount = 0,
  wakeupPaused = false,
  onOpenTasks,
  onOpenMobileSidebar,
  onNotify,
}: ChatCanvasProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);
  const [showSummaryPreview, setShowSummaryPreview] = useState(false);
  const [imagePreview, setImagePreview] = useState<ImagePreviewState | null>(null);

  const openImagePreview = useCallback((images: PreviewImageItem[], index: number) => {
    if (images.length === 0) return;
    setImagePreview({ images, index });
  }, []);

  useEffect(() => {
    setImagePreview(null);
  }, [session?.id]);

  useEffect(() => {
    setShowSummaryPreview(false);
  }, [session?.id, session?.compactedAt]);
  const headerMenuRef = useRef<HTMLDivElement | null>(null);
  const [revertTarget, setRevertTarget] = useState<StoredTurn | null>(null);
  const [reverting, setReverting] = useState(false);

  const handleRevertTurn = useCallback((turn: StoredTurn) => {
    setRevertTarget(turn);
  }, []);

  // Clickable file badges in markdown: paths open directly, bare names resolve via workspace tree
  const handleOpenFileRef = useCallback(
    async (ref: string) => {
      const sessionId = session?.id;
      const workDir = session?.workDir;
      if (!sessionId || !workDir) return;
      let rel = ref.replace(/^\.\//, "");
      const root = workDir.endsWith("/") ? workDir : `${workDir}/`;
      if (rel.startsWith(root)) rel = rel.slice(root.length);
      if (rel.includes("/")) {
        if (rel.startsWith("/")) {
          onNotify(`File nằm ngoài workspace: ${ref}`, "info");
          return;
        }
        onOpenFileInDrawer(rel);
        return;
      }
      try {
        const res = await api.tree(sessionId);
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
          onOpenFileInDrawer(pick);
        } else {
          onNotify(`Không tìm thấy file khớp "${ref}" trong workspace`, "info");
        }
      } catch (err) {
        onNotify(err instanceof Error ? err.message : "Failed to resolve file", "error");
      }
    },
    [session?.id, session?.workDir, onOpenFileInDrawer, onNotify],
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

  useEffect(() => {
    setHeaderMenuOpen(false);
  }, [session?.id]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  const prependAnchorRef = useRef<{
    sessionId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
    prevFirstTurnId: string | undefined;
  } | null>(null);

  const triggerLoadOlderTurns = useCallback(() => {
    if (!session?.hasMoreTurns || loadingOlderTurns || !onLoadOlderTurns) return;
    isNearBottomRef.current = false;
    const el = scrollRef.current;
    if (el) {
      prependAnchorRef.current = {
        sessionId: session.id,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
        prevFirstTurnId: session.turns[0]?.id,
      };
    }
    onLoadOlderTurns();
  }, [session?.id, session?.hasMoreTurns, session?.turns, loadingOlderTurns, onLoadOlderTurns]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distanceFromBottom < 96;

    // Auto-load older turns when scrolling near top
    if (el.scrollTop < 120 && session?.hasMoreTurns && !loadingOlderTurns && !loading) {
      triggerLoadOlderTurns();
    }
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
    if (firstTurnId && firstTurnId !== anchor.prevFirstTurnId) {
      const delta = el.scrollHeight - anchor.prevScrollHeight;
      if (delta > 0) {
        el.scrollTop = anchor.prevScrollTop + delta;
      }
      prependAnchorRef.current = null;
    }
  }, [session?.id, firstTurnId, session?.turns.length]);

  const scrollToBottomIfNear = useRef(() => {
    const el = scrollRef.current;
    if (!el || !isNearBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }).current;

  const lastTurn = session?.turns[session.turns.length - 1];
  const scrollSignal = `${session?.id ?? ""}:${lastTurn?.id ?? ""}:${lastTurn?.blocks?.length ?? 0}:${lastTurn?.thinking.length ?? 0}:${lastTurn?.text.length ?? 0}:${lastTurn?.tools.length ?? 0}`;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !isNearBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [scrollSignal]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (isNearBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [session?.id]);

  useEffect(() => {
    isNearBottomRef.current = true;
    setEditingTitle(false);
    if (session && !session.workDirExists) {
      onNotify(`Thư mục làm việc không còn tồn tại trên đĩa: ${session.workDir}`, "error");
    }
  }, [session?.id, session?.workDirExists, session?.workDir, onNotify]);

  if (!session) {
    if (initialLoading || loading) {
      return (
        <main className="flex-1 min-w-0 h-full flex flex-col bg-agy-canvas">
          <header className="shrink-0 border-b border-white/[0.06] bg-agy-canvas/90 backdrop-blur-md pt-[env(safe-area-inset-top,0px)]">
            <div className="h-11 px-2.5 sm:px-4 flex items-center justify-between gap-2 sm:gap-3 animate-pulse">
              <div className="flex items-center gap-2 min-w-0">
                {onOpenMobileSidebar && (
                  <Button
                    size="icon-md"
                    onClick={onOpenMobileSidebar}
                    title="Open sidebar"
                    aria-label="Open sidebar"
                    className="-ml-1 shrink-0 text-zinc-300 hover:text-zinc-100 md:hidden"
                  >
                    <PanelLeft className="w-4.5 h-4.5" />
                  </Button>
                )}
                <div className="h-4 flex-1 max-w-md rounded bg-white/[0.09]" />
              </div>
              <div className="h-8 w-20 sm:w-28 rounded-lg bg-white/[0.06]" />
            </div>
            <div className="h-7 px-2.5 sm:px-4 pb-1 flex items-center justify-between gap-2 animate-pulse">
              <div className="h-3 w-28 rounded bg-white/[0.06]" />
              <div className="h-3 w-24 rounded bg-white/[0.05]" />
            </div>
          </header>

          <div className="flex-1 min-h-0 overflow-hidden px-2.5 sm:px-4 py-3 sm:py-4">
            <div className="max-w-3xl mx-auto">
              <ChatTurnsSkeleton />
            </div>
          </div>

          <div className="px-2 sm:px-4 pb-[max(0.375rem,env(safe-area-inset-bottom,0px))] sm:pb-4 pt-1 shrink-0">
            <div className="max-w-3xl mx-auto rounded-[20px] border border-white/[0.08] bg-agy-surface/70 p-3 space-y-2.5 animate-pulse">
              <div className="h-5 w-44 rounded bg-white/[0.06]" />
              <div className="flex items-center justify-between">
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
              <PanelLeft className="w-4.5 h-4.5" />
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
            <img src="/icon-dark.svg" alt="" aria-hidden="true" className="w-12 h-12 object-cover" />
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-semibold tracking-tight text-zinc-100">K Studio</h1>
            <p className="text-[13px] text-zinc-400 leading-relaxed">
              Không gian làm việc đa phiên song song cho Alibaba Cloud Token Plan — lịch sử bền vững trong SQLite, tách biệt workspace theo từng project.
            </p>
          </div>
          <div className="flex items-center justify-center gap-2.5 pt-1">
            <Button
              variant="primary"
              size="lg"
              onClick={() => void onCreateConversation()}
              className="gap-2 font-semibold"
            >
              <SquarePen className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              <span>New conversation</span>
            </Button>
            <Button
              variant="secondary"
              size="lg"
              onClick={onOpenAddProject}
              className="gap-2"
            >
              <FolderGit2 className="w-4 h-4 sm:w-3.5 sm:h-3.5 text-amber-400" />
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

  const modelContextWindow =
    models.find((m) => m.id === session.model)?.contextWindow ??
    getModelContextWindow(session.model);
  const latestTurnInputTokens = (() => {
    for (let i = session.turns.length - 1; i >= 0; i -= 1) {
      const inp = session.turns[i]?.usage?.inputTokens;
      if (inp && inp > 0) return inp;
    }
    return 0;
  })();
  const compactedIsLatest = Boolean(
    session.hasCompactedSummary &&
      session.compactedAt &&
      (!contextStats?.lastRequestAt || session.compactedAt >= contextStats.lastRequestAt),
  );
  const currentContextTokens = compactedIsLatest
    ? Math.ceil((session.compactedSummary?.length ?? 0) / 4)
    : contextStats && contextStats.lastInputTokens > 0
      ? contextStats.lastInputTokens
      : latestTurnInputTokens;
  const lastActivityAt = contextStats?.lastRequestAt ?? session.lastMessageAt;
  const idleMinutes = Math.max(0, Math.floor((nowMs - lastActivityAt) / 60_000));
  const isColdResumeRisk =
    !isDraftSession &&
    !isRunning &&
    session.turns.length > 0 &&
    !session.hasCompactedSummary &&
    idleMinutes >= 55 &&
    currentContextTokens >= 30_000;
  const contextUsageRatio = modelContextWindow > 0 ? currentContextTokens / modelContextWindow : 0;
  const contextToneCls =
    currentContextTokens >= 200_000 || contextUsageRatio >= 0.75
      ? "text-rose-300 border-rose-400/30 bg-rose-500/10"
      : currentContextTokens >= 100_000 || contextUsageRatio >= 0.5
        ? "text-amber-200 border-amber-400/30 bg-amber-500/10"
        : "text-zinc-300 border-white/[0.08] bg-white/[0.02]";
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

  const isSwitching = Boolean(
    loading && activeSessionSummary && session.id !== activeSessionSummary.id,
  );
  const headerKind = isSwitching && activeSessionSummary ? activeSessionSummary.kind : session.kind;
  const headerProjectName =
    isSwitching && activeSessionSummary ? activeSessionSummary.projectName : session.projectName;
  const headerTitle =
    isSwitching && activeSessionSummary ? activeSessionSummary.title : session.title;
  const headerModelLabel = models.find((m) => m.id === session.model)?.label ?? session.model;
  const headerModeId = session.permissionMode === "dontAsk" ? "acceptEdits" : session.permissionMode;
  const headerModeMeta = SANDBOX_MODES.find((m) => m.id === headerModeId) ?? SANDBOX_MODES[1]!;
  const HeaderModeIcon = headerModeMeta.icon;
  const showChatSkeleton = isSwitching || (loading && session.turns.length === 0);

  return (
    <main className="flex-1 min-w-0 h-full flex flex-col bg-agy-canvas">
      {/* Minimal Frosted Header */}
      <header className="shrink-0 border-b border-white/[0.06] bg-agy-canvas/90 backdrop-blur-md pt-[env(safe-area-inset-top,0px)]">
        {/* Row 1: identity + primary actions */}
        <div className="h-11 px-2.5 sm:px-4 flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex-1 min-w-0 flex items-center gap-1.5 sm:gap-2 overflow-hidden">
            {onOpenMobileSidebar && (
              <Button
                size="icon-md"
                onClick={onOpenMobileSidebar}
                title="Open sidebar"
                aria-label="Open sidebar"
                className={cn(TOOLBAR_BTN, "relative -ml-1 shrink-0 md:hidden")}
              >
                <PanelLeft className="w-4.5 h-4.5" />
                {Object.keys(runningMap).length > 0 && (
                  <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                )}
              </Button>
            )}

            {editingTitle ? (
              <input
                autoFocus
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitTitle();
                  if (e.key === "Escape") setEditingTitle(false);
                }}
                className="flex-1 min-w-0 max-w-md bg-agy-surface border border-amber-200/40 rounded-lg px-2.5 py-1.5 sm:py-0.5 text-base sm:text-[14px] md:text-[15px] font-medium text-zinc-100 focus:outline-none"
              />
            ) : (
              <OverflowTooltip
                text={headerTitle}
                ariaLabel={`Session title: ${headerTitle}`}
                className="flex-1 min-h-10 sm:min-h-0 py-1.5 sm:py-0.5 text-[14px] md:text-[15px] font-semibold text-zinc-100 hover:text-white"
              />
            )}

          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {!isDraftSession && session.turns.length > 0 && (
              <div ref={headerMenuRef} className="relative">
                <Button
                  variant="bare"
                  size="md"
                  onClick={() => setHeaderMenuOpen((v) => !v)}
                  title="Context & Compact"
                  aria-label="Context and compact menu"
                  aria-expanded={headerMenuOpen}
                  style={{ paddingLeft: 8, paddingRight: 8 }}
                  className={cn(
                    TOOLBAR_BTN,
                    "relative px-2 md:px-2",
                    headerMenuOpen && "border-white/[0.14] bg-white/[0.09] text-zinc-100",
                    isColdResumeRisk && "border-amber-400/35 text-amber-200",
                  )}
                >
                  <MoreVertical className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                  {isColdResumeRisk && (
                    <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                  )}
                </Button>

                {headerMenuOpen && (
                  <div className="agy-pop-in absolute right-0 top-full mt-1.5 w-64 max-w-[calc(100vw-1.5rem)] rounded-xl bg-agy-elevated border border-white/[0.1] shadow-[0_16px_44px_rgba(0,0,0,0.55)] p-1 z-40 space-y-px">
                    <Button
                      variant="bare"
                      size="auto"
                      fullWidth
                      align="start"
                      onClick={() => {
                        setHeaderMenuOpen(false);
                        setTitleDraft(headerTitle);
                        setEditingTitle(true);
                      }}
                      className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                    >
                      <SquarePen className="w-3.5 h-3.5 mt-0.5 self-start shrink-0 text-zinc-400" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Rename title</div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Đổi tên hiển thị của phiên</div>
                      </div>
                    </Button>

                    <Button
                      variant="bare"
                      size="auto"
                      fullWidth
                      align="start"
                      onClick={() => {
                        setHeaderMenuOpen(false);
                        onOpenSessionLogs?.();
                      }}
                      className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                    >
                      <Gauge className="w-3.5 h-3.5 mt-0.5 self-start shrink-0 text-zinc-400" />
                      <div className="flex-1 min-w-0 whitespace-normal">
                        <div className="text-xs font-medium leading-tight">Context</div>
                        <div className="mt-1 flex items-center gap-1.5 flex-wrap">
                          <span className={cn("text-[10px] font-mono px-1.5 py-px rounded border", contextToneCls)}>
                            {formatCompactTokens(currentContextTokens)} / {formatCompactTokens(modelContextWindow)}
                          </span>
                          {hitRate !== null && (
                            <span className={cn("text-[10px] font-mono", hitToneCls)}>
                              Cache {Math.round(hitRate)}%
                            </span>
                          )}
                        </div>
                        <div className="text-[10px] text-zinc-500 mt-0.5">Mở Log Inspector xem chi tiết</div>
                      </div>
                    </Button>

                    {onCompactSession && (
                      <Button
                        variant="bare"
                        size="auto"
                        fullWidth
                        align="start"
                        disabled={isRunning || isSubmitting || isCompacting}
                        onClick={() => {
                          setHeaderMenuOpen(false);
                          void onCompactSession();
                        }}
                        className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                      >
                        {isCompacting ? (
                          <Loader2 className="w-3.5 h-3.5 mt-0.5 self-start shrink-0 animate-spin text-amber-300" />
                        ) : (
                          <Minimize2
                            className={cn(
                              "w-3.5 h-3.5 mt-0.5 self-start shrink-0",
                              isColdResumeRisk ? "text-amber-300" : "text-zinc-400",
                            )}
                          />
                        )}
                        <div className="flex-1 min-w-0 whitespace-normal">
                          <div className={cn("text-xs font-medium leading-tight", isColdResumeRisk && "text-amber-200")}>
                            Compact
                          </div>
                          <div className="text-[10px] text-zinc-500 mt-0.5 leading-snug">
                            {isColdResumeRisk
                              ? `Phiên đã nghỉ ${formatIdleDuration(idleMinutes)} — cache hết hạn, nên nén trước khi gửi tiếp (~${formatCompactTokens(currentContextTokens)} tokens)`
                              : "Nén lịch sử phiên bằng model Flash (bản gốc lưu vào archive)"}
                          </div>
                        </div>
                      </Button>
                    )}

                    {!isDraftSession && (
                      <Button
                        variant="bare"
                        size="auto"
                        fullWidth
                        align="start"
                        onClick={() => {
                          setHeaderMenuOpen(false);
                          void navigator.clipboard.writeText(session.id).catch(() =>
                            onNotify("Không copy được — trình duyệt chặn clipboard.", "error"),
                          );
                        }}
                        className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                      >
                        <Hash className="w-3.5 h-3.5 mt-0.5 self-start shrink-0 text-zinc-400" />
                        <div className="flex-1 min-w-0 whitespace-normal">
                          <div className="text-xs font-medium leading-tight">Copy ID phiên</div>
                          <div className="text-[10px] text-zinc-500 mt-0.5 font-mono truncate">{session.id}</div>
                        </div>
                      </Button>
                    )}

                    {session.hasCompactedSummary && session.compactedSummary && (
                      <Button
                        variant="bare"
                        size="auto"
                        fullWidth
                        align="start"
                        aria-expanded={showSummaryPreview}
                        onClick={() => setShowSummaryPreview((v) => !v)}
                        className="px-2.5 py-2 text-left gap-2.5 text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
                      >
                        <FileText className="w-3.5 h-3.5 mt-0.5 self-start shrink-0 text-emerald-300" />
                        <div className="flex-1 min-w-0 whitespace-normal">
                          <div className="text-xs font-medium leading-tight">
                            {session.handoverKind === "revert"
                              ? showSummaryPreview
                                ? "Ẩn context sau revert"
                                : "Xem context sau revert"
                              : showSummaryPreview
                                ? "Ẩn tóm tắt đã nén"
                                : "Xem tóm tắt đã nén"}
                          </div>
                          <div className="text-[10px] text-zinc-500 mt-0.5 leading-snug">
                            {session.handoverKind === "revert" ? "Revert lúc" : "Bản nén lúc"}{" "}
                            {session.compactedAt
                              ? new Date(session.compactedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                              : "—"}
                          </div>
                        </div>
                      </Button>
                    )}
                    {showSummaryPreview && session.compactedSummary && (
                      <pre className="mx-1 mb-1 max-h-48 overflow-y-auto whitespace-pre-wrap text-[10px] font-mono text-zinc-300 bg-black/30 border border-white/[0.06] rounded-lg p-2 leading-relaxed">
                        {session.compactedSummary}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}

            {!isDraftSession && onOpenTasks && (
              <Button
                variant="bare"
                size="md"
                onClick={onOpenTasks}
                style={{ paddingLeft: 8, paddingRight: 8 }}
                title="Background Tasks & Schedules"
                aria-label="Background Tasks and Schedules"
                className={cn(
                  TOOLBAR_BTN,
                  "relative gap-1.5 transition-colors px-2 md:px-2",
                  wakeupPaused && "border-amber-400/40 text-amber-200",
                )}
              >
                <Activity
                  className={cn(
                    "w-4.5 h-4.5 sm:w-3.5 sm:h-3.5",
                    runningTaskCount > 0 ? "text-emerald-400" : "",
                  )}
                />
                <span className="hidden sm:inline">Tasks</span>
                {runningTaskCount + activeScheduleCount > 0 && (
                  <span className="text-[10px] font-mono px-1.5 py-px rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 leading-none">
                    {runningTaskCount + activeScheduleCount}
                  </span>
                )}
                {wakeupPaused && (
                  <span className="absolute top-1 right-1 w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                )}
              </Button>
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
              <PanelRight className="w-4.5 h-4.5 sm:w-3.5 sm:h-3.5" />
              <span className="hidden sm:inline">Workspace</span>
            </Button>
          </div>
        </div>

        {/* Row 2: metadata strip (breadcrumb + model + mode) */}
        <div className="h-7 px-2.5 sm:px-4 pb-1 flex items-center gap-1.5 text-[11px] md:text-[11.5px] text-zinc-500 overflow-hidden">
          <div className="flex items-center gap-1.5 min-w-0 max-w-[55%] shrink-0">
            {headerKind === "project" && (
              <>
                <OverflowTooltip
                  text={headerProjectName ?? "Project"}
                  ariaLabel={`Project: ${headerProjectName ?? "Project"}`}
                  className="min-w-0 max-w-[36vw] sm:max-w-40 truncate text-zinc-400 hover:text-zinc-200"
                />
                <span className="text-zinc-600 select-none shrink-0">/</span>
              </>
            )}
            {projectRecord?.gitBranch && (
              <span className="inline-flex items-center gap-1 font-mono text-zinc-500 min-w-0">
                <GitBranch className="w-3 h-3 shrink-0" />
                <span className="truncate">{projectRecord.gitBranch}</span>
              </span>
            )}
          </div>
          <div className="ml-auto flex items-center gap-2.5 min-w-0 shrink-0">
            <span
              className="font-mono text-zinc-500 truncate max-w-[38vw] sm:max-w-52"
              title={session.model}
            >
              {headerModelLabel}
            </span>
            <span
              className="inline-flex items-center gap-1 shrink-0"
              title={`Permission mode: ${headerModeMeta.label}`}
            >
              <HeaderModeIcon className={cn("w-3 h-3 shrink-0", headerModeMeta.tone)} />
              <span className="hidden xs:inline">{headerModeMeta.label}</span>
            </span>
          </div>
        </div>
      </header>

      {/* Turns Stream */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-2.5 sm:px-4 py-2.5 sm:py-4"
      >
        <div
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
              <img
                src="/favicon-dark.svg"
                alt=""
                aria-hidden="true"
                className="w-12 h-12 mb-5 opacity-95 drop-shadow-[0_8px_20px_rgba(0,0,0,0.45)]"
              />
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
                        <Loader2 className="w-3 h-3 animate-spin text-amber-400" />
                        <span className="agy-shimmer-text">Loading earlier turns...</span>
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
                const isLastTurn = idx === session.turns.length - 1;
                const isHistorical =
                  !isLastTurn && turn.status !== "running" && turn.status !== "queued";
                const canResume =
                  isLastTurn &&
                  !isRunning &&
                  !isSubmitting &&
                  !isCompacting &&
                  session.workDirExists &&
                  (turn.status === "aborted" || turn.status === "error");

                return (
                  <TurnItem
                    key={turn.id}
                    turn={turn}
                    workDir={session.workDir}
                    llmCount={turnLlmCounts[turn.id]}
                    canResume={canResume}
                    hasExternalSession={Boolean(session.externalSessionId)}
                    isHistorical={isHistorical}
                    onOpenFile={onOpenFileInDrawer}
                    onOpenFileRef={session ? handleOpenFileRef : undefined}
                    onInspectTurn={onInspectTurn}
                    onResumeTurn={(stoppedTurn) => {
                      const resumePrompt = session.externalSessionId
                        ? "Continue from where you stopped and finish answering my previous request."
                        : stoppedTurn.prompt;
                      onSendPrompt(resumePrompt, {
                        adapterId: session.adapterId ?? stoppedTurn.adapterId,
                        model: session.model || stoppedTurn.model,
                        permissionMode: session.permissionMode ?? stoppedTurn.permissionMode,
                      });
                    }}
                    onPreviewImages={openImagePreview}
                    onStreamProgress={scrollToBottomIfNear}
                    onNotify={onNotify}
                    onRevertTurn={onRevertTurn ? handleRevertTurn : undefined}
                    revertDisabled={isRunning || isCompacting}
                  />
                );
              })}
            </>
          )}
        </div>
      </div>

      {/* Floating Composer */}
      <ChatComposer
        session={session}
        isMobile={isMobile}
        projects={projects}
        adapters={adapters}
        models={models}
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
        onUpdatePrefs={(p) => void onUpdateSessionPrefs(p)}
        onSend={onSendPrompt}
        queue={queue}
        onSendQueuedNow={onSendQueuedNow}
        onRemoveQueued={onRemoveQueued}
        onEditQueued={onEditQueued}
        onAbort={onAbort}
        onOpenAddProject={onOpenAddProject}
        onOpenSettings={onOpenSettings}
        onOpenExtensionsSettings={onOpenExtensionsSettings}
        slashCommands={slashCommands}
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

      <ModalShell
        open={Boolean(revertTarget)}
        onClose={() => {
          if (!reverting) setRevertTarget(null);
        }}
        ariaLabel="Revert conversation"
        panelClassName="w-full max-w-md bg-agy-canvas border border-white/[0.09] rounded-xl sm:rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
      >
        {revertTarget && session && (
          <div className="p-4 sm:p-5 space-y-3">
            <div className="flex items-center gap-2 text-zinc-100">
              <Undo2 className="w-4 h-4 text-amber-300 shrink-0" />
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
            <div className="max-h-24 overflow-y-auto rounded-lg border border-white/[0.07] bg-white/[0.03] px-2.5 py-2 text-[11px] text-zinc-300 whitespace-pre-wrap break-words">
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
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Undo2 className="w-3.5 h-3.5" />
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
