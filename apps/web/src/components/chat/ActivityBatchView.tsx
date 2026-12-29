import type { StoredToolTrace } from "@studio/protocol";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  FileCode2,
  X,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import { useSmoothStream } from "../../hooks/useSmoothStream";
import { api } from "../../lib/api";
import { cn } from "../../lib/cn";
import { MarkdownView } from "../MarkdownView";
import { SmoothCollapse } from "../ui/SmoothHeight";
import type { PreviewImageItem } from "./ImagePreviewModal";
import {
  describeSingleToolRow,
  extractRelativeToolFile,
  extractSubagentIdFromTool,
  formatElapsed,
  groupBatchToolsForDisplay,
  parseJsonObjectLoose,
  parseToolEditInfo,
  summarizeActivityBatch,
  type ActivityBatchSegment,
  type OpenFileOptions,
  type ToolEditDiffInfo,
} from "./formatters";

/** Map a running tool to the orb state that names what it is doing. */
function orbStateForTool(toolName: string | undefined): OrbState {
  const name = (toolName ?? "").toLowerCase();
  if (/search|grep|glob|browse|fetch|lookup/.test(name)) return "searching";
  if (/exec|bash|shell|test|build|typecheck|compile/.test(name)) return "solving";
  if (/edit|write|patch|create|delete|mkdir/.test(name)) return "composing";
  if (/mcp|connect|node_/.test(name)) return "connecting";
  if (/subagent|spawn|plan|todo/.test(name)) return "weaving";
  return "working";
}

/**
 * Inline 20px orb; the adjacent shimmer text already says what is happening.
 * Turning `visible` off fades and collapses the slot over 300ms instead of
 * unmounting instantly, so the row text glides back rather than jumping.
 * `gap` is the parent flex gap the collapsed slot has to cancel out.
 */
export function ActivityOrb({
  state,
  visible = true,
  gap = 8,
}: {
  state: OrbState;
  visible?: boolean;
  gap?: number;
}) {
  const [mounted, setMounted] = useState(visible);
  useEffect(() => {
    if (visible) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), 320);
    return () => window.clearTimeout(timer);
  }, [visible]);
  return (
    <span
      aria-hidden="true"
      className="inline-flex h-5 shrink-0 items-center overflow-hidden transition-[width,margin,opacity,transform] duration-300 ease-out"
      style={{
        width: visible ? 20 : 0,
        marginRight: visible ? 0 : -gap,
        opacity: visible ? 1 : 0,
        transform: visible ? "scale(1)" : "scale(0.6)",
      }}
    >
      {mounted && (
        <ThinkingOrb state={state} size={20} theme="dark" className="shrink-0" />
      )}
    </span>
  );
}

export const SmoothTextBlock = memo(function SmoothTextBlock({
  blockKey,
  text,
  active,
  onStreamProgress,
  onOpenFileRef,
  onOpenMediaRef,
  onPreviewImages,
}: {
  blockKey: string;
  text: string;
  active: boolean;
  onStreamProgress?: () => void;
  onOpenFileRef?: (ref: string) => void;
  onOpenMediaRef?: (ref: string, alt?: string) => void;
  onPreviewImages?: (images: PreviewImageItem[], index: number) => void;
}) {
  const { text: smoothText, isStreamingVisual } = useSmoothStream(text, active, blockKey);

  useEffect(() => {
    if (isStreamingVisual && onStreamProgress) {
      onStreamProgress();
    }
  }, [smoothText.length, isStreamingVisual, onStreamProgress]);

  if (!smoothText) return null;
  return (
    <MarkdownView
      content={smoothText}
      streaming={isStreamingVisual}
      onOpenFile={onOpenFileRef}
      onOpenMediaRef={onOpenMediaRef}
      onPreviewImages={onPreviewImages}
    />
  );
});

/**
 * Mounted ONLY while `ThinkingBlockView`'s `SmoothCollapse` keeps it alive.
 * This prevents 60fps `useSmoothStream` RAF ticks while collapsed AND ensures
 * `useLayoutEffect` pins `scrollTop` & top fade BEFORE Frame 0 paint on open.
 */
const ThinkingBlockBody = memo(function ThinkingBlockBody({
  blockKey,
  text,
  isActiveThinking,
  isOpen,
  tallMaxHeight,
  onStreamProgress,
}: {
  blockKey: string;
  text: string;
  isActiveThinking: boolean;
  isOpen: boolean;
  tallMaxHeight: boolean;
  onStreamProgress?: () => void;
}) {
  const [showTopFade, setShowTopFade] = useState(false);
  const thinkScrollRef = useRef<HTMLDivElement | null>(null);
  const thinkInnerRef = useRef<HTMLDivElement | null>(null);
  const isStickyRef = useRef(true);

  const { text: smoothThinking, isStreamingVisual } = useSmoothStream(
    text,
    isActiveThinking && isOpen,
    blockKey,
  );

  const pinScroll = () => {
    const el = thinkScrollRef.current;
    if (!el) return;
    if (isStickyRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    const nextFade = el.scrollHeight > el.clientHeight + 4 && el.scrollTop > 6;
    setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
  };

  // Pin scrollTop & top-fade mask BEFORE first paint on open, and track inner growth with one RO.
  useLayoutEffect(() => {
    if (!isOpen) return;
    isStickyRef.current = true;
    const el = thinkScrollRef.current;
    const inner = thinkInnerRef.current;
    if (!el || !inner) return;

    pinScroll();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(pinScroll);
    ro.observe(inner);
    return () => ro.disconnect();
  }, [isOpen, blockKey]);

  const prevStreamLenRef = useRef(smoothThinking.length);
  useLayoutEffect(() => {
    if (!isOpen) return;
    if (prevStreamLenRef.current === smoothThinking.length) return;
    prevStreamLenRef.current = smoothThinking.length;
    pinScroll();
  }, [isOpen, smoothThinking.length]);

  useEffect(() => {
    if (isOpen && isActiveThinking && onStreamProgress) {
      onStreamProgress();
    }
  }, [isOpen, smoothThinking.length, isStreamingVisual, isActiveThinking, onStreamProgress]);

  const handleThinkScroll = () => {
    const el = thinkScrollRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isStickyRef.current = distFromBottom < 32;
    const nextFade = el.scrollHeight > el.clientHeight + 4 && el.scrollTop > 6;
    setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
  };

  return (
    <div className="pt-1">
      <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5">
        <div
          ref={thinkScrollRef}
          onScroll={handleThinkScroll}
          className={`overflow-y-auto overscroll-contain pr-1 ${
            tallMaxHeight ? "max-h-48" : "max-h-28"
          } ${showTopFade ? "agy-think-fade-top" : ""}`}
        >
          <div ref={thinkInnerRef}>
            <MarkdownView content={smoothThinking} variant="thinking" />
          </div>
        </div>
      </div>
    </div>
  );
});

const ThinkingBlockView = memo(function ThinkingBlockView({
  blockKey,
  text,
  elapsedLabel,
  isActiveThinking,
  autoExpand,
  parentClosing = false,
  showOrb = false,
  onStreamProgress,
}: {
  blockKey: string;
  text: string;
  elapsedLabel?: string | null;
  isActiveThinking: boolean;
  autoExpand: boolean;
  showOrb?: boolean;
  parentClosing?: boolean;
  onStreamProgress?: () => void;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const rawOpen = userOpen ?? autoExpand;
  const [committedOpen, setCommittedOpen] = useState<boolean>(rawOpen);
  const [tallMaxHeight, setTallMaxHeight] = useState<boolean>(userOpen === true);

  // Latch open state while an enclosing batch SmoothCollapse is gliding shut so we don't
  // run a competing inner collapse or pop open a previously-collapsed thinking block.
  const isOpen = parentClosing ? committedOpen : rawOpen;
  if (!parentClosing && committedOpen !== rawOpen) {
    setCommittedOpen(rawOpen);
  }
  // Keep `max-h-48` latched while closing a user-expanded thinking block so closing never
  // chops 80px off the scroll box on Frame 0 before the height animation begins.
  if (isOpen && tallMaxHeight !== (userOpen === true)) {
    setTallMaxHeight(userOpen === true);
  }

  const title = isActiveThinking
    ? elapsedLabel
      ? `Thinking · ${elapsedLabel}`
      : "Thinking"
    : elapsedLabel
      ? `Thought for ${elapsedLabel}`
      : "Thought";

  if (!text.trim() && !showOrb) return null;

  return (
    <div>
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setUserOpen(!isOpen)}
        className="group/think inline-flex items-center gap-1.5 min-h-10 sm:min-h-0 py-1.5 sm:py-0.5 text-[13px] sm:text-[12.5px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
      >
        <ActivityOrb state="breathing" visible={showOrb} />
        <span className={isActiveThinking ? "agy-shimmer-text font-medium" : ""}>
          {title}
        </span>
        {isOpen ? (
          <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        ) : (
          <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500/80 group-hover/think:text-zinc-300 shrink-0 transition-colors" />
        )}
      </button>

      <SmoothCollapse open={isOpen && Boolean(text.trim())} lambda={13}>
        <ThinkingBlockBody
          blockKey={blockKey}
          text={text}
          isActiveThinking={isActiveThinking}
          isOpen={isOpen}
          tallMaxHeight={tallMaxHeight}
          onStreamProgress={onStreamProgress}
        />
      </SmoothCollapse>
    </div>
  );
});

/** Schedule purpose/meta shown outside the row so no expand is needed. */
const ScheduleToolDetail = memo(function ScheduleToolDetail({ tool }: { tool: StoredToolTrace }) {
  const input =
    tool.input && typeof tool.input === "object" ? (tool.input as Record<string, unknown>) : null;
  const out = parseJsonObjectLoose(tool.output);
  const sched =
    out?.schedule && typeof out.schedule === "object"
      ? (out.schedule as Record<string, unknown>)
      : null;
  const prompt = typeof input?.prompt === "string" ? input.prompt : null;
  const cron = typeof input?.cronExpression === "string" ? input.cronExpression : null;
  const secs = typeof input?.durationSeconds === "number" ? input.durationSeconds : null;
  const fireAt = typeof sched?.fireAt === "number" ? sched.fireAt : null;
  if (!prompt && !cron && secs === null && fireAt === null) return null;
  return (
    <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5 space-y-1">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] font-mono text-zinc-500">
        {cron ? <span>cron: {cron}</span> : secs !== null ? <span>timer: {secs}s</span> : null}
        {fireAt !== null && (
          <span>
            fires{" "}
            {new Date(fireAt).toLocaleString([], {
              day: "2-digit",
              month: "2-digit",
              hour: "2-digit",
              minute: "2-digit",
              second: "2-digit",
            })}
          </span>
        )}
        {typeof sched?.status === "string" && <span>status: {sched.status}</span>}
      </div>
      {prompt && (
        <div className="text-[11.5px] leading-snug text-zinc-400 whitespace-pre-wrap break-words">
          {prompt}
        </div>
      )}
    </div>
  );
});

const TOOL_DETAIL_CACHE_CAP = 100;
const toolDetailCache = new Map<string, StoredToolTrace>();

function getCachedToolDetail(key: string): StoredToolTrace | null {
  const hit = toolDetailCache.get(key);
  if (!hit) return null;
  toolDetailCache.delete(key);
  toolDetailCache.set(key, hit);
  return hit;
}

function setCachedToolDetail(key: string, tool: StoredToolTrace): void {
  if (toolDetailCache.has(key)) toolDetailCache.delete(key);
  toolDetailCache.set(key, tool);
  if (toolDetailCache.size > TOOL_DETAIL_CACHE_CAP) {
    const oldest = toolDetailCache.keys().next().value;
    if (oldest !== undefined) toolDetailCache.delete(oldest);
  }
}

const ToolTraceDetail = memo(function ToolTraceDetail({
  tool,
  sessionId,
  turnId,
  workDir,
  open,
  relFile,
  editInfo,
  onOpenFile,
}: {
  tool: StoredToolTrace;
  sessionId?: string;
  turnId?: string;
  workDir?: string;
  open?: boolean;
  relFile: string | null;
  editInfo?: ToolEditDiffInfo | null;
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
}) {
  const cacheKey = sessionId && turnId ? `${sessionId}:${turnId}:${tool.id}` : "";
  const [fetchedState, setFetchedState] = useState<{ key: string; tool: StoredToolTrace } | null>(
    () => {
      if (!tool.detailsTruncated || !cacheKey) return null;
      const hit = getCachedToolDetail(cacheKey);
      return hit ? { key: cacheKey, tool: hit } : null;
    },
  );
  const [loadingDetail, setLoadingDetail] = useState(false);

  const cachedNow = tool.detailsTruncated && cacheKey ? getCachedToolDetail(cacheKey) : null;
  const resolvedFetched =
    fetchedState && fetchedState.key === cacheKey ? fetchedState.tool : cachedNow;

  useEffect(() => {
    if (!open || !tool.detailsTruncated || !sessionId || !turnId || !cacheKey) return;
    const hit = getCachedToolDetail(cacheKey);
    if (hit) {
      setFetchedState((prev) =>
        prev && prev.key === cacheKey && prev.tool === hit ? prev : { key: cacheKey, tool: hit },
      );
      return;
    }
    let cancelled = false;
    const ac = new AbortController();
    setLoadingDetail(true);
    void api
      .getTurnToolDetail(sessionId, turnId, tool.id, ac.signal)
      .then((res) => {
        if (cancelled) return;
        setCachedToolDetail(cacheKey, res.tool);
        setFetchedState({ key: cacheKey, tool: res.tool });
      })
      .catch(() => {
        // Keep compact preview if full tool fetch fails
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [cacheKey, open, sessionId, tool.detailsTruncated, tool.id, turnId]);

  const effectiveTool = tool.detailsTruncated && resolvedFetched ? resolvedFetched : tool;
  const effectiveEditInfo =
    tool.detailsTruncated && resolvedFetched && workDir !== undefined
      ? parseToolEditInfo(resolvedFetched, workDir)
      : editInfo;
  const effectiveRelFile = effectiveEditInfo?.relFile ?? relFile;
  const showHunks = Boolean(
    effectiveEditInfo && effectiveEditInfo.hunksPreview.length > 0 && !effectiveTool.isError,
  );
  return (
    <div className="mt-1 mb-2 rounded-xl border border-white/[0.07] bg-agy-code/80 p-3 space-y-2">
      {loadingDetail && (
        <div className="text-[10.5px] text-zinc-500">Đang tải chi tiết…</div>
      )}
      {effectiveRelFile && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() =>
              onOpenFile(effectiveRelFile, {
                startLine: effectiveEditInfo?.startLine,
                endLine: effectiveEditInfo?.endLine,
              })
            }
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-amber-500/15 font-mono text-[11px] text-zinc-300 hover:text-amber-200 transition-colors"
          >
            <FileCode2 aria-hidden="true" className="w-3 h-3 shrink-0" />
            <span className="truncate">
              {effectiveRelFile}
              {effectiveEditInfo?.startLine ? `:${effectiveEditInfo.startLine}` : ""}
            </span>
          </button>
          {effectiveEditInfo && (
            <button
              type="button"
              onClick={() =>
                onOpenFile(effectiveRelFile, {
                  diff: true,
                  startLine: effectiveEditInfo.startLine,
                  endLine: effectiveEditInfo.endLine,
                })
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] font-mono text-[11px] text-zinc-300 transition-colors shrink-0"
            >
              <span>Open Diff</span>
            </button>
          )}
        </div>
      )}

      {showHunks && effectiveEditInfo ? (
        <div className="space-y-2 max-h-64 overflow-y-auto overscroll-contain">
          {effectiveEditInfo.hunksPreview.map((hunk, idx) => {
            const oldLines = hunk.oldText.replace(/\r\n/g, "\n").split("\n");
            const newLines = hunk.newText.replace(/\r\n/g, "\n").split("\n");
            return (
              <div
                key={idx}
                className="rounded-lg border border-white/[0.06] bg-agy-sidebar/90 font-mono text-[11px] leading-relaxed overflow-x-auto overscroll-contain"
              >
                {oldLines.map((line, i) => (
                  <div
                    key={`o-${i}`}
                    className="px-2.5 py-px bg-rose-950/35 text-rose-300/95 whitespace-pre-wrap break-all"
                  >
                    <span className="select-none text-rose-400/70 mr-2">-</span>
                    {line}
                  </div>
                ))}
                {newLines.map((line, i) => (
                  <div
                    key={`n-${i}`}
                    className="px-2.5 py-px bg-emerald-950/35 text-emerald-300/95 whitespace-pre-wrap break-all"
                  >
                    <span className="select-none text-emerald-400/70 mr-2">+</span>
                    {line}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      ) : (
        <>
          <pre className="text-[11px] font-mono text-zinc-400 whitespace-pre-wrap break-all max-h-40 overflow-y-auto overscroll-contain leading-relaxed">
            {typeof effectiveTool.input === "string"
              ? effectiveTool.input
              : JSON.stringify(effectiveTool.input, null, 2)}
          </pre>
          {effectiveTool.output !== undefined && (
            <pre
              className={`p-2.5 rounded-lg text-[11px] font-mono whitespace-pre-wrap break-words max-h-56 overflow-y-auto overscroll-contain leading-relaxed ${
                effectiveTool.isError
                  ? "bg-rose-950/35 text-rose-300 border border-rose-500/20"
                  : "bg-agy-sidebar/90 text-zinc-300 border border-white/[0.06]"
              }`}
            >
              {effectiveTool.output}
            </pre>
          )}
        </>
      )}
    </div>
  );
});

function ToolErrorIcon({ compact = false }: { compact?: boolean }) {
  return (
    <>
      <span className="sr-only">Error</span>
      <AlertCircle
        aria-hidden="true"
        className={cn("text-rose-400 shrink-0", compact ? "w-3 h-3" : "w-3.5 h-3.5")}
      />
    </>
  );
}

const EditToolRow = memo(function EditToolRow({
  tool,
  editInfo,
  isRunningTool,
  isInterruptedTool,
  elapsed,
  open,
  compact = false,
  showOrb = false,
  onToggle,
  onOpenFile,
}: {
  tool: StoredToolTrace;
  editInfo: ToolEditDiffInfo;
  isRunningTool: boolean;
  isInterruptedTool: boolean;
  elapsed?: string | null;
  open: boolean;
  compact?: boolean;
  showOrb?: boolean;
  onToggle: () => void;
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
}) {
  const finished = tool.output !== undefined;
  const verb = editInfo.isCreate
    ? isRunningTool
      ? "Creating"
      : "Created"
    : isRunningTool
      ? "Editing"
      : "Edited";

  return (
    <div
      className={cn(
        "group/row flex items-center gap-1.5 max-w-full flex-wrap",
        compact ? "min-h-8 sm:min-h-0 py-0.5 text-[12.5px]" : "min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[13px]",
      )}
    >
      <ActivityOrb state="composing" visible={showOrb} />
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className={`shrink-0 text-left transition-colors ${
          isRunningTool
            ? "agy-shimmer-text font-medium"
            : isInterruptedTool
              ? "text-zinc-500"
              : "text-zinc-400 hover:text-zinc-200"
        }`}
      >
        {verb}
      </button>

      {editInfo.relFile ? (
        <button
          type="button"
          onClick={() =>
            onOpenFile(editInfo.relFile!, {
              diff: false,
              startLine: editInfo.startLine,
              endLine: editInfo.endLine,
            })
          }
          title={`Mở ${editInfo.relFile}${editInfo.startLine ? `:${editInfo.startLine}` : ""} trong Editor`}
          className="agy-code-chip inline-flex items-center px-1.5 py-[0.5px] rounded-[5px] font-mono text-[12px] md:text-[12.5px] leading-snug hover:brightness-110 transition-[filter] min-w-0 max-w-full cursor-pointer"
        >
          <span className="truncate">{editInfo.fileName}</span>
        </button>
      ) : (
        <span className="agy-code-chip inline-flex items-center px-1.5 py-[0.5px] rounded-[5px] font-mono text-[12px] md:text-[12.5px] leading-snug truncate">
          <span className="truncate">{editInfo.fileName}</span>
        </span>
      )}

      {!tool.isError && (finished || editInfo.added > 0 || editInfo.removed > 0) &&
        (editInfo.relFile ? (
          <button
            type="button"
            onClick={() =>
              onOpenFile(editInfo.relFile!, {
                diff: true,
                startLine: editInfo.startLine,
                endLine: editInfo.endLine,
              })
            }
            title="Xem Diff trong Workspace Editor"
            className="inline-flex items-center gap-1 rounded px-1 -mx-0.5 hover:bg-white/[0.06] text-[12px] tabular-nums shrink-0 transition-colors"
          >
            <span className="text-emerald-400/85">+{editInfo.added}</span>
            <span className="text-rose-400/85">-{editInfo.removed}</span>
          </button>
        ) : (
          <span className="inline-flex items-center gap-1 text-[12px] tabular-nums shrink-0">
            <span className="text-emerald-400/85">+{editInfo.added}</span>
            <span className="text-rose-400/85">-{editInfo.removed}</span>
          </span>
        ))}

      {elapsed && (
        <>
          <span className="text-zinc-600 shrink-0">·</span>
          <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">{elapsed}</span>
        </>
      )}
      {finished && tool.isError && (
        <ToolErrorIcon />
      )}
      {isInterruptedTool && (
        <span title="Interrupted" className="inline-flex items-center gap-1 shrink-0 text-[10px] text-zinc-500">
          <X aria-hidden="true" className="w-3 h-3" />
          <span>interrupted</span>
        </span>
      )}
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        aria-label={open ? "Hide edit details" : "Show edit details"}
        className="inline-flex items-center justify-center text-zinc-500/80 hover:text-zinc-200 transition-colors shrink-0"
      >
        {open ? (
          <ChevronDown aria-hidden="true" className="w-3.5 h-3.5" />
        ) : (
          <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
        )}
      </button>
    </div>
  );
});

export const ActivityBatchView = memo(function ActivityBatchView({
  sessionId,
  turnId,
  batch,
  workDir,
  isLive,
  isActiveBatch,
  onOpenFile,
  onOpenSubagent,
  onStreamProgress,
}: {
  sessionId?: string;
  turnId: string;
  batch: ActivityBatchSegment;
  workDir: string;
  isLive: boolean;
  isActiveBatch: boolean;
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
  onOpenSubagent?: (subagentId: string) => void;
  onStreamProgress?: () => void;
}) {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [latchedSingleEditOpen, setLatchedSingleEditOpen] = useState(false);

  const hasRunningTool = batch.tools.some((t) => t.output === undefined);
  const isThinking = isActiveBatch && batch.tools.length === 0 && batch.thinking?.finishedAt === undefined;
  const isRunning = isThinking || (isActiveBatch && hasRunningTool);
  // Orb rides every shimmer state for its whole duration, no delay gate:
  // thinking/tool phases are often shorter than any threshold worth using.
  const showOrb = isRunning;
  const runningTool = batch.tools.find((t) => t.output === undefined);
  const orbState: OrbState = isThinking ? "breathing" : orbStateForTool(runningTool?.name);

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
    const editInfo = parseToolEditInfo(tool, workDir);
    const open = expandedItems[tool.id] ?? false;
    const toolMs =
      tool.startedAt !== undefined
        ? Math.max(0, (tool.finishedAt ?? (isActiveBatch ? nowTick : tool.startedAt)) - tool.startedAt)
        : undefined;
    const toolElapsed = formatElapsed(toolMs);

    if (editInfo) {
      return (
        <div className={isLive ? "[overflow-anchor:none]" : undefined}>
          <EditToolRow
            tool={tool}
            editInfo={editInfo}
            isRunningTool={isRunningTool}
            isInterruptedTool={isInterruptedTool}
            elapsed={toolElapsed}
            open={open}
            showOrb={showOrb && isRunningTool}
            onToggle={() => toggleItem(tool.id)}
            onOpenFile={onOpenFile}
          />
          <SmoothCollapse open={open} lambda={14}>
            <div className="pt-1">
              <ToolTraceDetail
                tool={tool}
                sessionId={sessionId}
                turnId={turnId}
                workDir={workDir}
                open={open}
                relFile={editInfo.relFile ?? relFile}
                editInfo={editInfo}
                onOpenFile={onOpenFile}
              />
            </div>
          </SmoothCollapse>
        </div>
      );
    }

    const subagentId = extractSubagentIdFromTool(tool);

    return (
      <div className={isLive ? "[overflow-anchor:none]" : undefined}>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => toggleItem(tool.id)}
            className="group/row inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
          >
            <ActivityOrb state={orbState} visible={showOrb && isRunningTool} />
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
              <ToolErrorIcon />
            )}
            {isInterruptedTool && (
              <span title="Interrupted" className="inline-flex items-center gap-1 shrink-0 text-[10px] text-zinc-500">
                <X aria-hidden="true" className="w-3 h-3" />
                <span>interrupted</span>
              </span>
            )}
            {open ? (
              <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
            ) : (
              <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500/80 group-hover/row:text-zinc-300 shrink-0 transition-colors" />
            )}
          </button>
          {subagentId && onOpenSubagent && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenSubagent(subagentId);
              }}
              className="px-2 py-0.5 rounded-full bg-amber-500/12 border border-amber-400/25 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 transition-colors shrink-0"
            >
              Xem Subagent
            </button>
          )}
        </div>
        <SmoothCollapse open={open} lambda={14}>
          <div className="pt-1 space-y-1">
            {/(^|__|:)schedule$/.test(tool.name) && <ScheduleToolDetail tool={tool} />}
            <ToolTraceDetail
              tool={tool}
              sessionId={sessionId}
              turnId={turnId}
              workDir={workDir}
              open={open}
              relFile={relFile}
              onOpenFile={onOpenFile}
            />
          </div>
        </SmoothCollapse>
      </div>
    );
  }

  // Case 2: Unified Batch Layout (keeps ThinkingBlockView mounted across thinking -> tools handoff)
  const showParentHeader = batch.tools.length > 0;
  const singleEditTool = batch.tools.length === 1 ? batch.tools[0]! : null;
  const singleEditInfo = singleEditTool ? parseToolEditInfo(singleEditTool, workDir) : null;
  // Edit detail is user-driven only: auto-expanding it on every tool result
  // pushed the chat down mid-run (heavy layout shift).
  const singleEditOpen = singleEditTool ? (expandedItems[singleEditTool.id] ?? false) : false;
  const summaryTitle = summarizeActivityBatch(batch, workDir, isRunning);
  const hasAnyError = batch.tools.some((t) => t.isError);
  const hasAnyInterrupted = !isLive && batch.tools.some((t) => t.output === undefined);
  const displayItems = groupBatchToolsForDisplay(batch.tools);
  const showBody = !showParentHeader || isExpanded;
  if (showBody && latchedSingleEditOpen !== singleEditOpen) {
    setLatchedSingleEditOpen(singleEditOpen);
  }
  const effectiveSingleEditOpen = showBody ? singleEditOpen : latchedSingleEditOpen;

  return (
    <div className={isLive ? "[overflow-anchor:none]" : undefined}>
      <SmoothCollapse open={showParentHeader} lambda={14}>
        {singleEditTool && singleEditInfo ? (
          <EditToolRow
            tool={singleEditTool}
            editInfo={singleEditInfo}
            isRunningTool={isRunning}
            isInterruptedTool={hasAnyInterrupted}
            elapsed={batchElapsed}
            open={singleEditOpen}
            showOrb={showOrb && isRunning}
            onToggle={() => {
              toggleItem(singleEditTool.id);
              setUserToggled(!singleEditOpen);
            }}
            onOpenFile={onOpenFile}
          />
        ) : (
          (() => {
            const batchSubagentId =
              batch.tools.map((t) => extractSubagentIdFromTool(t)).find(Boolean) ?? null;
            return (
              <div className="flex items-center gap-1.5 max-w-full">
                <button
                  type="button"
                  aria-expanded={isExpanded}
                  onClick={() => setUserToggled(!isExpanded)}
                  className="group/batch inline-flex items-center gap-1.5 min-w-0 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-100 transition-colors text-left"
                >
                  <ActivityOrb state={orbState} visible={showOrb && isRunning} />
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
                  {hasAnyError && <ToolErrorIcon />}
                  {hasAnyInterrupted && (
                    <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                      (interrupted)
                    </span>
                  )}
                  {isExpanded ? (
                    <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500/80 group-hover/batch:text-zinc-300 shrink-0 transition-colors" />
                  )}
                </button>
                {batchSubagentId && onOpenSubagent && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenSubagent(batchSubagentId);
                    }}
                    className="px-2 py-0.5 rounded-full bg-amber-500/12 border border-amber-400/25 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 transition-colors shrink-0"
                  >
                    Xem Subagent
                  </button>
                )}
              </div>
            );
          })()
        )}
      </SmoothCollapse>

      <SmoothCollapse open={showBody} lambda={13}>
        <div className={showParentHeader ? "pt-1 pl-4" : ""}>
          {batch.thinking && (
            <ThinkingBlockView
              key={batch.thinking.id}
              blockKey={`${turnId}:t:${batch.thinking.id}`}
              text={batch.thinking.text}
              elapsedLabel={thinkingElapsed}
              isActiveThinking={isThinking}
              autoExpand={isActiveBatch}
              showOrb={showOrb && isThinking}
              parentClosing={showParentHeader && !showBody}
              onStreamProgress={onStreamProgress}
            />
          )}

          {singleEditTool && singleEditInfo ? (
            <SmoothCollapse open={effectiveSingleEditOpen} lambda={14}>
              <div className={batch.thinking ? "pt-1" : undefined}>
                <ToolTraceDetail
                  tool={singleEditTool}
                  sessionId={sessionId}
                  turnId={turnId}
                  workDir={workDir}
                  open={effectiveSingleEditOpen}
                  relFile={singleEditInfo.relFile ?? extractRelativeToolFile(singleEditTool.input, workDir)}
                  editInfo={singleEditInfo}
                  onOpenFile={onOpenFile}
                />
              </div>
            </SmoothCollapse>
          ) : displayItems.length > 0 ? (
            <div className={batch.thinking ? "pt-1 space-y-1" : "space-y-1"}>
              {displayItems.map((item) => {
              if (item.kind === "read_group") {
                const open = expandedItems[item.id] ?? false;
                const anyPending = isActiveBatch && item.tools.some((t) => t.output === undefined);
                const anyInterrupted = !isLive && item.tools.some((t) => t.output === undefined);
                const anyErr = item.tools.some((t) => t.isError);
                return (
                  <div key={item.id}>
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => toggleItem(item.id)}
                      className="group/sub inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[12.5px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
                    >
                      <span className={anyPending ? "agy-shimmer-text font-medium" : ""}>
                        {anyPending ? `Reading ${item.tools.length} files` : `Read ${item.tools.length} files`}
                      </span>
                      {anyErr && <ToolErrorIcon compact />}
                      {anyInterrupted && (
                        <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                          (interrupted)
                        </span>
                      )}
                      {open ? (
                        <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      ) : (
                        <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500/80 group-hover/sub:text-zinc-300 shrink-0 transition-colors" />
                      )}
                    </button>

                    <SmoothCollapse open={open} lambda={14}>
                      <div className="pt-1">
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
                                    aria-expanded={subOpen}
                                    onClick={() => toggleItem(t.id)}
                                    className="inline-flex items-center gap-1.5 text-[12px] text-zinc-400 hover:text-zinc-200 transition-colors text-left min-w-0"
                                  >
                                    <span className="truncate font-mono">
                                      {rel ?? describeSingleToolRow(t, workDir, isActiveBatch)}
                                    </span>
                                    {t.isError && <ToolErrorIcon compact />}
                                    {subInterrupted && (
                                      <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                                        (interrupted)
                                      </span>
                                    )}
                                    {subOpen ? (
                                      <ChevronDown aria-hidden="true" className="w-3 h-3 text-zinc-500 shrink-0" />
                                    ) : (
                                      <ChevronRight aria-hidden="true" className="w-3 h-3 text-zinc-500/70 shrink-0" />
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
                                <SmoothCollapse open={subOpen} lambda={15}>
                                  <ToolTraceDetail
                                    tool={t}
                                    sessionId={sessionId}
                                    turnId={turnId}
                                    workDir={workDir}
                                    open={subOpen}
                                    relFile={rel}
                                    onOpenFile={onOpenFile}
                                  />
                                </SmoothCollapse>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    </SmoothCollapse>
                  </div>
                );
              }

              const tool = item.tool;
              const finished = tool.output !== undefined;
              const isRunningTool = isActiveBatch && !finished;
              const isInterruptedTool = !isLive && !finished;
              const relFile = extractRelativeToolFile(tool.input, workDir);
              const editInfo = parseToolEditInfo(tool, workDir);
              const open = expandedItems[tool.id] ?? false;
              const subagentId = extractSubagentIdFromTool(tool);
              return (
                <div key={tool.id}>
                  {editInfo ? (
                    <EditToolRow
                      tool={tool}
                      editInfo={editInfo}
                      isRunningTool={isRunningTool}
                      isInterruptedTool={isInterruptedTool}
                      open={open}
                      compact
                      onToggle={() => toggleItem(tool.id)}
                      onOpenFile={onOpenFile}
                    />
                  ) : (
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        aria-expanded={open}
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
                          <ToolErrorIcon compact />
                        )}
                        {isInterruptedTool && (
                          <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
                            (interrupted)
                          </span>
                        )}
                        {open ? (
                          <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                        ) : (
                          <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500/80 group-hover/sub:text-zinc-300 shrink-0 transition-colors" />
                        )}
                      </button>
                      {subagentId && onOpenSubagent && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenSubagent(subagentId);
                          }}
                          className="px-2 py-0.5 rounded-full bg-amber-500/12 border border-amber-400/25 text-[10.5px] font-medium text-amber-200 hover:bg-amber-500/20 transition-colors shrink-0"
                        >
                          Xem Subagent
                        </button>
                      )}
                    </div>
                  )}
                  {/(^|__|:)schedule$/.test(tool.name) && <ScheduleToolDetail tool={tool} />}
                  <SmoothCollapse open={open} lambda={14}>
                    <div className="pt-1">
                      <ToolTraceDetail
                        tool={tool}
                        sessionId={sessionId}
                        turnId={turnId}
                        workDir={workDir}
                        open={open}
                        relFile={editInfo?.relFile ?? relFile}
                        editInfo={editInfo}
                        onOpenFile={onOpenFile}
                      />
                    </div>
                  </SmoothCollapse>
                </div>
              );
            })}
            </div>
          ) : null}
        </div>
      </SmoothCollapse>
    </div>
  );
});
