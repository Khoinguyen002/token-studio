import type { StoredToolTrace } from "@studio/protocol";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileCode2,
  Loader2,
  Wrench,
  X,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useSmoothStream } from "../../hooks/useSmoothStream";
import { cn } from "../../lib/cn";
import { MarkdownView } from "../MarkdownView";
import type { PreviewImageItem } from "./ImagePreviewModal";
import {
  describeSingleToolRow,
  extractRelativeToolFile,
  formatElapsed,
  groupBatchToolsForDisplay,
  parseJsonObjectLoose,
  parseToolEditInfo,
  summarizeActivityBatch,
  type ActivityBatchSegment,
  type OpenFileOptions,
  type ToolEditDiffInfo,
} from "./formatters";

export const SmoothTextBlock = memo(function SmoothTextBlock({
  blockKey,
  text,
  active,
  onStreamProgress,
  onOpenFileRef,
  onPreviewImages,
}: {
  blockKey: string;
  text: string;
  active: boolean;
  onStreamProgress?: () => void;
  onOpenFileRef?: (ref: string) => void;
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
      onPreviewImages={onPreviewImages}
    />
  );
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

  // Split reasoning text into prose paragraphs and fenced code blocks (only
  // ``` at line start toggles fence mode) so paragraph breaks render with a
  // compact, uniform 6px gap while preserving fenced code verbatim.
  const thinkingSegments = useMemo(
    () => parseThinkingSegments(smoothThinking),
    [smoothThinking],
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
                <div className="space-y-1.5 font-mono text-[12px] text-zinc-400/90 leading-[1.55] break-words">
                  {thinkingSegments.map((seg, idx) =>
                    seg.kind === "fence" ? (
                      <pre key={idx} className="whitespace-pre-wrap">
                        {seg.text}
                      </pre>
                    ) : (
                      <p key={idx} className="whitespace-pre-wrap">
                        {seg.text}
                      </p>
                    ),
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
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
            fires:{" "}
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

const ToolTraceDetail = memo(function ToolTraceDetail({
  tool,
  relFile,
  editInfo,
  onOpenFile,
}: {
  tool: StoredToolTrace;
  relFile: string | null;
  editInfo?: ToolEditDiffInfo | null;
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
}) {
  const showHunks = Boolean(editInfo && editInfo.hunksPreview.length > 0 && !tool.isError);
  return (
    <div className="mt-1 mb-2 rounded-xl border border-white/[0.07] bg-agy-code/80 p-3 space-y-2">
      {relFile && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() =>
              onOpenFile(relFile, {
                startLine: editInfo?.startLine,
                endLine: editInfo?.endLine,
              })
            }
            className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-amber-500/15 font-mono text-[11px] text-zinc-300 hover:text-amber-200 transition-colors"
          >
            <FileCode2 className="w-3 h-3 shrink-0" />
            <span className="truncate">
              {relFile}
              {editInfo?.startLine ? `:${editInfo.startLine}` : ""}
            </span>
          </button>
          {editInfo && (
            <button
              type="button"
              onClick={() =>
                onOpenFile(relFile, {
                  diff: true,
                  startLine: editInfo.startLine,
                  endLine: editInfo.endLine,
                })
              }
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-white/[0.05] hover:bg-white/[0.1] font-mono text-[11px] text-zinc-300 transition-colors shrink-0"
            >
              <span>Open Diff</span>
            </button>
          )}
        </div>
      )}

      {showHunks && editInfo ? (
        <div className="space-y-2 max-h-64 overflow-y-auto">
          {editInfo.hunksPreview.map((hunk, idx) => {
            const oldLines = hunk.oldText.replace(/\r\n/g, "\n").split("\n");
            const newLines = hunk.newText.replace(/\r\n/g, "\n").split("\n");
            return (
              <div
                key={idx}
                className="rounded-lg border border-white/[0.06] bg-agy-sidebar/90 font-mono text-[11px] leading-relaxed overflow-x-auto"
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
        </>
      )}
    </div>
  );
});

const EditToolRow = memo(function EditToolRow({
  tool,
  editInfo,
  isRunningTool,
  isInterruptedTool,
  elapsed,
  open,
  compact = false,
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
      <button
        type="button"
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
        <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
      )}
      {isInterruptedTool && (
        <span title="Interrupted" className="inline-flex items-center gap-1 shrink-0 text-[10px] text-zinc-500">
          <X className="w-3 h-3" />
          <span>interrupted</span>
        </span>
      )}
      <button
        type="button"
        onClick={onToggle}
        aria-label={open ? "Hide edit details" : "Show edit details"}
        className="inline-flex items-center justify-center text-zinc-500/80 hover:text-zinc-200 transition-colors shrink-0"
      >
        {open ? (
          <ChevronDown className="w-3.5 h-3.5" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5" />
        )}
      </button>
    </div>
  );
});

type ThinkingSegment = { kind: "paragraph" | "fence"; text: string };

/** Split thinking text into prose paragraphs and fenced code blocks.
 *  Only ``` at the start of a line counts as a fence — reasoning text often
 *  quotes "```" inline, which must stay normal prose. Blank lines outside a
 *  fence separate paragraphs (collapsed into one break); blank lines inside a
 *  fence are preserved verbatim. */
function parseThinkingSegments(raw: string): ThinkingSegment[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const segments: ThinkingSegment[] = [];
  let buf: string[] = [];
  let inFence = false;

  const flush = (kind: "paragraph" | "fence") => {
    if (buf.length === 0) return;
    segments.push({ kind, text: buf.join("\n") });
    buf = [];
  };

  for (const line of lines) {
    const isFence = /^\s*```/.test(line);
    if (isFence) {
      if (!inFence) {
        flush("paragraph");
        inFence = true;
        buf.push(line);
      } else {
        buf.push(line);
        flush("fence");
        inFence = false;
      }
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    if (line.trim() === "") {
      flush("paragraph");
      continue;
    }
    buf.push(line.replace(/[ \t]+$/, ""));
  }
  flush(inFence ? "fence" : "paragraph");
  return segments;
}

export const ActivityBatchView = memo(function ActivityBatchView({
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
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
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
    const editInfo = parseToolEditInfo(tool, workDir);
    const open = expandedItems[tool.id] ?? false;
    const toolMs =
      tool.startedAt !== undefined
        ? Math.max(0, (tool.finishedAt ?? (isActiveBatch ? nowTick : tool.startedAt)) - tool.startedAt)
        : undefined;
    const toolElapsed = formatElapsed(toolMs);

    if (editInfo) {
      return (
        <div className="space-y-1">
          <EditToolRow
            tool={tool}
            editInfo={editInfo}
            isRunningTool={isRunningTool}
            isInterruptedTool={isInterruptedTool}
            elapsed={toolElapsed}
            open={open}
            onToggle={() => toggleItem(tool.id)}
            onOpenFile={onOpenFile}
          />
          {open && (
            <ToolTraceDetail
              tool={tool}
              relFile={editInfo.relFile ?? relFile}
              editInfo={editInfo}
              onOpenFile={onOpenFile}
            />
          )}
        </div>
      );
    }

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
        {open && /(^|__|:)schedule$/.test(tool.name) && <ScheduleToolDetail tool={tool} />}
        {open && <ToolTraceDetail tool={tool} relFile={relFile} onOpenFile={onOpenFile} />}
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

  return (
    <div className="space-y-1">
      {showParentHeader &&
        (singleEditTool && singleEditInfo ? (
          <EditToolRow
            tool={singleEditTool}
            editInfo={singleEditInfo}
            isRunningTool={isRunning}
            isInterruptedTool={hasAnyInterrupted}
            elapsed={batchElapsed}
            open={singleEditOpen}
            onToggle={() => {
              toggleItem(singleEditTool.id);
              setUserToggled(!singleEditOpen);
            }}
            onOpenFile={onOpenFile}
          />
        ) : (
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
        ))}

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

            {singleEditTool && singleEditInfo ? (
              singleEditOpen && (
                <ToolTraceDetail
                  tool={singleEditTool}
                  relFile={singleEditInfo.relFile ?? extractRelativeToolFile(singleEditTool.input, workDir)}
                  editInfo={singleEditInfo}
                  onOpenFile={onOpenFile}
                />
              )
            ) : (
              displayItems.map((item) => {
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
              const editInfo = parseToolEditInfo(tool, workDir);
              const open = expandedItems[tool.id] ?? false;
              return (
                <div key={tool.id} className="space-y-1">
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
                  )}
                  {/(^|__|:)schedule$/.test(tool.name) && <ScheduleToolDetail tool={tool} />}
                  {open && (
                    <ToolTraceDetail
                      tool={tool}
                      relFile={editInfo?.relFile ?? relFile}
                      editInfo={editInfo}
                      onOpenFile={onOpenFile}
                    />
                  )}
                </div>
              );
            }))}
          </div>
        </div>
      </div>
    </div>
  );
});
