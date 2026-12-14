import type { StoredToolTrace } from "@studio/protocol";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Loader2,
  X,
} from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSmoothStream } from "../../hooks/useSmoothStream";
import { cn } from "../../lib/cn";
import { MarkdownView } from "../MarkdownView";
import type { PreviewImageItem } from "./ImagePreviewModal";
import {
  describeLiveActivityRunHeader,
  describeSingleToolRow,
  extractRelativeToolFile,
  formatElapsed,
  groupBatchToolsForDisplay,
  parseJsonObjectLoose,
  parseToolEditInfo,
  summarizeActivityRun,
  type ActivityBatchSegment,
  type ActivityRunSegment,
  type OpenFileOptions,
  type ToolEditDiffInfo,
} from "./formatters";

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

function getThinkingElapsed(
  batch: ActivityBatchSegment,
  isActiveBatchAndThinking: boolean,
  nowTick: number,
): string | null {
  if (!batch.thinking || batch.thinking.startedAt === undefined) return null;
  const end =
    batch.thinking.finishedAt ??
    batch.tools[0]?.startedAt ??
    (isActiveBatchAndThinking && batch.tools.length === 0 ? nowTick : undefined);
  if (end === undefined) return null;
  return formatElapsed(Math.max(0, end - batch.thinking.startedAt));
}

const ThinkingBlockView = memo(function ThinkingBlockView({
  text,
  elapsedLabel,
  defaultOpen = false,
}: {
  text: string;
  elapsedLabel?: string | null;
  defaultOpen?: boolean;
}) {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  const [keepMounted, setKeepMounted] = useState(defaultOpen);
  const [visualOpen, setVisualOpen] = useState(defaultOpen);
  const [showTopFade, setShowTopFade] = useState(false);

  const thinkScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      setKeepMounted(true);
      const raf = window.requestAnimationFrame(() => setVisualOpen(true));
      return () => window.cancelAnimationFrame(raf);
    }
    setVisualOpen(false);
    const timer = window.setTimeout(() => setKeepMounted(false), 210);
    return () => window.clearTimeout(timer);
  }, [isOpen]);

  const handleThinkScroll = () => {
    const el = thinkScrollRef.current;
    if (!el) return;
    const nextFade = el.scrollHeight > el.clientHeight + 4 && el.scrollTop > 6;
    setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
  };

  const title = elapsedLabel ? `Thought for ${elapsedLabel}` : "Thought";

  return (
    <div className="space-y-1">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((v) => !v)}
        className="group/think inline-flex items-center gap-1.5 min-h-10 sm:min-h-0 py-1.5 sm:py-0.5 text-[13px] sm:text-[12.5px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
      >
        <span>{title}</span>
        {isOpen ? (
          <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/think:text-zinc-300 shrink-0 transition-colors" />
        )}
      </button>

      {(isOpen || keepMounted) && (
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-out ${
            visualOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden min-h-0">
            <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5">
              <div
                ref={thinkScrollRef}
                onScroll={handleThinkScroll}
                className={`max-h-48 overflow-y-auto overscroll-contain pr-1 ${
                  showTopFade ? "agy-think-fade-top" : ""
                }`}
              >
                <MarkdownView content={text} variant="thinking" />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

const LiveThinkingStream = memo(function LiveThinkingStream({
  blockKey,
  text,
  active,
}: {
  blockKey: string;
  text: string;
  active: boolean;
}) {
  const { text: smoothThinking } = useSmoothStream(text, active, blockKey);
  return <MarkdownView content={smoothThinking} variant="thinking" />;
});

const TrayToolRows = memo(function TrayToolRows({
  tools,
  workDir,
  isActiveBatch,
}: {
  tools: StoredToolTrace[];
  workDir: string;
  isActiveBatch: boolean;
}) {
  const displayItems = groupBatchToolsForDisplay(tools);
  const textTone = isActiveBatch ? "text-zinc-400" : "text-zinc-500";
  const checkTone = isActiveBatch ? "text-emerald-400/75" : "text-emerald-400/70";

  return (
    <>
      {displayItems.map((item) => {
        if (item.kind === "read_group") {
          const anyPending = isActiveBatch && item.tools.some((t) => t.output === undefined);
          const anyErr = item.tools.some((t) => t.isError);
          return (
            <div
              key={item.id}
              className={`flex items-center gap-1.5 min-w-0 text-[11.5px] leading-snug ${textTone}`}
            >
              {anyPending ? (
                <Loader2 className="w-3 h-3 animate-spin text-agy-accent shrink-0" />
              ) : anyErr ? (
                <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />
              ) : (
                <Check className={`w-3 h-3 shrink-0 ${checkTone}`} />
              )}
              <span
                className={
                  anyPending ? "agy-shimmer-text font-medium truncate" : "truncate"
                }
              >
                {anyPending
                  ? `Reading ${item.tools.length} files`
                  : `Read ${item.tools.length} files`}
              </span>
            </div>
          );
        }

        const tool = item.tool;
        const isPending = isActiveBatch && tool.output === undefined;
        const isErr = Boolean(tool.isError);
        const editInfo = parseToolEditInfo(tool, workDir);
        const showDiffCounts =
          Boolean(editInfo) &&
          !isErr &&
          (tool.output !== undefined || (editInfo?.added ?? 0) > 0 || (editInfo?.removed ?? 0) > 0);

        return (
          <div
            key={tool.id}
            className={`flex items-center gap-1.5 min-w-0 text-[11.5px] leading-snug ${textTone}`}
          >
            {isPending ? (
              <Loader2 className="w-3 h-3 animate-spin text-agy-accent shrink-0" />
            ) : isErr ? (
              <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />
            ) : (
              <Check className={`w-3 h-3 shrink-0 ${checkTone}`} />
            )}
            <span
              className={isPending ? "agy-shimmer-text font-medium truncate" : "truncate"}
            >
              {describeSingleToolRow(tool, workDir, isPending)}
            </span>
            {showDiffCounts && editInfo && (
              <span className="inline-flex items-center gap-1 text-[11px] tabular-nums shrink-0">
                <span className="text-emerald-400/80">+{editInfo.added}</span>
                <span className="text-rose-400/80">-{editInfo.removed}</span>
              </span>
            )}
          </div>
        );
      })}
    </>
  );
});

const LiveActivityTray = memo(function LiveActivityTray({
  turnId,
  run,
  workDir,
  nowTick,
}: {
  turnId: string;
  run: ActivityRunSegment;
  workDir: string;
  nowTick: number;
}) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const isStickyRef = useRef(true);
  const prevScrollTopRef = useRef(0);
  const [showTopFade, setShowTopFade] = useState(false);

  const syncScrollAndFade = () => {
    const vp = viewportRef.current;
    if (!vp) return;
    if (isStickyRef.current) {
      const target = Math.max(0, vp.scrollHeight - vp.clientHeight);
      if (Math.abs(vp.scrollTop - target) > 1) {
        vp.scrollTop = target;
      }
      prevScrollTopRef.current = vp.scrollTop;
    }
    const nextFade = vp.scrollHeight > vp.clientHeight + 4 && vp.scrollTop > 6;
    setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
  };

  useLayoutEffect(() => {
    syncScrollAndFade();
  }, [run.batches.length, run.tools.length]);

  useEffect(() => {
    const vp = viewportRef.current;
    const inner = innerRef.current;
    if (!vp || !inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      syncScrollAndFade();
    });
    ro.observe(inner);
    ro.observe(vp);
    return () => ro.disconnect();
  }, []);

  const handleViewportScroll = () => {
    const vp = viewportRef.current;
    if (!vp) return;
    const currTop = vp.scrollTop;
    const distFromBottom = vp.scrollHeight - currTop - vp.clientHeight;
    if (distFromBottom <= 24) {
      isStickyRef.current = true;
    } else if (currTop < prevScrollTopRef.current - 2) {
      isStickyRef.current = false;
    }
    prevScrollTopRef.current = currTop;
    const nextFade = vp.scrollHeight > vp.clientHeight + 4 && currTop > 6;
    setShowTopFade((prev) => (prev === nextFade ? prev : nextFade));
  };

  const priorBatches = run.batches.slice(0, -1);
  const lastBatch = run.batches[run.batches.length - 1];

  return (
    <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5 [overflow-anchor:none]">
      <div
        ref={viewportRef}
        onScroll={handleViewportScroll}
        className={`h-[112px] overflow-y-auto overscroll-contain pr-1 ${
          showTopFade ? "agy-think-fade-top" : ""
        }`}
      >
        <div ref={innerRef} className="space-y-1">
          {priorBatches.map((b) => {
            const bThinkElapsed = getThinkingElapsed(b, false, nowTick);
            return (
              <div key={b.id} className="space-y-1">
                {b.thinking && (
                  <div className="flex items-center gap-1.5 min-w-0 text-[11.5px] leading-snug text-zinc-500">
                    <Check className="w-3 h-3 text-emerald-400/70 shrink-0" />
                    <span className="truncate">Thought</span>
                    {bThinkElapsed && (
                      <>
                        <span className="text-zinc-600 shrink-0">·</span>
                        <span className="text-[11px] tabular-nums shrink-0">{bThinkElapsed}</span>
                      </>
                    )}
                  </div>
                )}
                {b.tools.length > 0 && (
                  <TrayToolRows tools={b.tools} workDir={workDir} isActiveBatch={false} />
                )}
              </div>
            );
          })}

          {lastBatch && lastBatch.tools.length === 0 && lastBatch.thinking ? (
            <LiveThinkingStream
              blockKey={`${turnId}:t:${lastBatch.thinking.id}`}
              text={lastBatch.thinking.text}
              active
            />
          ) : lastBatch ? (
            <div className="space-y-1">
              {lastBatch.thinking && (
                <div className="flex items-center gap-1.5 min-w-0 text-[11.5px] leading-snug text-zinc-500">
                  <Check className="w-3 h-3 text-emerald-400/70 shrink-0" />
                  <span className="truncate">Thought</span>
                  {(() => {
                    const lastThinkElapsed = getThinkingElapsed(lastBatch, false, nowTick);
                    return lastThinkElapsed ? (
                      <>
                        <span className="text-zinc-600 shrink-0">·</span>
                        <span className="text-[11px] tabular-nums shrink-0">{lastThinkElapsed}</span>
                      </>
                    ) : null;
                  })()}
                </div>
              )}
              {lastBatch.tools.length > 0 && (
                <TrayToolRows tools={lastBatch.tools} workDir={workDir} isActiveBatch />
              )}
            </div>
          ) : null}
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

export const ActivityRunView = memo(function ActivityRunView({
  turnId,
  run,
  workDir,
  isLive,
  isActiveRun,
  onOpenFile,
}: {
  turnId: string;
  run: ActivityRunSegment;
  workDir: string;
  isLive: boolean;
  isActiveRun: boolean;
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
  onStreamProgress?: () => void;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [animateToggle, setAnimateToggle] = useState(false);
  const [keepBodyMounted, setKeepBodyMounted] = useState(false);
  const [visualBodyOpen, setVisualBodyOpen] = useState(false);
  const [expandedItems, setExpandedItems] = useState<Record<string, boolean>>({});
  const [nowTick, setNowTick] = useState(() => Date.now());
  const prevActiveRunRef = useRef(isActiveRun);

  const lastBatch = run.batches[run.batches.length - 1];
  const hasRunningTool = run.tools.some((t) => t.output === undefined);
  const hasActiveThinking = Boolean(lastBatch && lastBatch.tools.length === 0 && lastBatch.thinking);
  const isRunning = isActiveRun && (hasRunningTool || hasActiveThinking || run.tools.length === 0);

  useEffect(() => {
    if (!isRunning) return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const isSingleStandaloneTool = !run.hasThinking && run.tools.length === 1;
  const isMode3 = !isActiveRun && !isSingleStandaloneTool;
  const isMode3Expanded = isMode3 && userOpen === true;

  useLayoutEffect(() => {
    const activeChanged = prevActiveRunRef.current !== isActiveRun;
    prevActiveRunRef.current = isActiveRun;
    if (activeChanged) {
      setAnimateToggle(false);
    }

    if (!isMode3) {
      setKeepBodyMounted(false);
      setVisualBodyOpen(false);
      return;
    }

    if (!animateToggle || activeChanged) {
      setKeepBodyMounted(isMode3Expanded);
      setVisualBodyOpen(isMode3Expanded);
      return;
    }

    if (isMode3Expanded) {
      setKeepBodyMounted(true);
      const raf = window.requestAnimationFrame(() => setVisualBodyOpen(true));
      return () => window.cancelAnimationFrame(raf);
    }

    setVisualBodyOpen(false);
    const timer = window.setTimeout(() => setKeepBodyMounted(false), 210);
    return () => window.clearTimeout(timer);
  }, [isActiveRun, isMode3, isMode3Expanded, animateToggle]);

  const toggleItem = (id: string) =>
    setExpandedItems((prev) => ({ ...prev, [id]: !prev[id] }));

  const runEnd = isRunning ? nowTick : run.finishedAt;
  const runDurationMs =
    run.startedAt !== undefined && runEnd !== undefined
      ? Math.max(0, runEnd - run.startedAt)
      : undefined;
  const runElapsed = formatElapsed(runDurationMs);

  // Mode 1: Single standalone tool without thinking -> direct 1-line row
  if (isSingleStandaloneTool) {
    const tool = run.tools[0]!;
    const finished = tool.output !== undefined;
    const isRunningTool = isActiveRun && !finished;
    const isInterruptedTool = !isLive && !finished;
    const relFile = extractRelativeToolFile(tool.input, workDir);
    const editInfo = parseToolEditInfo(tool, workDir);
    const open = expandedItems[tool.id] ?? false;
    const toolMs =
      tool.startedAt !== undefined
        ? Math.max(0, (tool.finishedAt ?? (isActiveRun ? nowTick : tool.startedAt)) - tool.startedAt)
        : undefined;
    const toolElapsed = formatElapsed(toolMs);

    if (editInfo) {
      return (
        <div className="space-y-1 [overflow-anchor:none]">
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
      <div className="space-y-1 [overflow-anchor:none]">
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
            {describeSingleToolRow(tool, workDir, isActiveRun)}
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

  const singleEditTool = run.tools.length === 1 ? run.tools[0]! : null;
  const singleEditInfo = singleEditTool ? parseToolEditInfo(singleEditTool, workDir) : null;
  const hasAnyError = run.tools.some((t) => t.isError);
  const hasAnyInterrupted = !isLive && run.tools.some((t) => t.output === undefined);

  const renderRunBreakdown = () => {
    // Single thinking-only run: 1 click expands directly into readable thinking content
    if (run.tools.length === 0 && run.batches.length === 1 && run.batches[0]?.thinking) {
      return (
        <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5">
          <div className="max-h-48 overflow-y-auto overscroll-contain pr-1">
            <MarkdownView content={run.batches[0].thinking.text} variant="thinking" />
          </div>
        </div>
      );
    }

    // Multi-thinking-only run: show each thought sequentially without extra nested clicks
    if (run.tools.length === 0 && run.batches.length > 1) {
      return (
        <div className="ml-1 pl-3 border-l border-white/[0.09] py-0.5 space-y-2.5 max-h-64 overflow-y-auto overscroll-contain pr-1">
          {run.batches.map((b, bIdx) => {
            if (!b.thinking) return null;
            const bElapsed = getThinkingElapsed(
              b,
              isActiveRun && bIdx === run.batches.length - 1,
              nowTick,
            );
            return (
              <div key={b.id} className="space-y-1">
                <div className="text-[11px] font-mono text-zinc-500 flex items-center gap-1.5">
                  <span>Thought {bIdx + 1}</span>
                  {bElapsed && (
                    <>
                      <span className="text-zinc-700">·</span>
                      <span className="tabular-nums">{bElapsed}</span>
                    </>
                  )}
                </div>
                <MarkdownView content={b.thinking.text} variant="thinking" />
              </div>
            );
          })}
        </div>
      );
    }

    // Runs with tools: render batches chronologically
    return (
      <div className="pl-4 space-y-1">
        {run.batches.map((batch, bIdx) => {
          const isBatchLast = isActiveRun && bIdx === run.batches.length - 1;
          const bThinkElapsed = getThinkingElapsed(batch, isBatchLast, nowTick);
          const displayItems = groupBatchToolsForDisplay(batch.tools);

          return (
            <div key={batch.id} className="space-y-1">
              {batch.thinking && (
                <ThinkingBlockView text={batch.thinking.text} elapsedLabel={bThinkElapsed} />
              )}

              {singleEditTool && singleEditInfo && batch.tools.length === 1 ? (
                <ToolTraceDetail
                  tool={singleEditTool}
                  relFile={singleEditInfo.relFile ?? extractRelativeToolFile(singleEditTool.input, workDir)}
                  editInfo={singleEditInfo}
                  onOpenFile={onOpenFile}
                />
              ) : (
                displayItems.map((item) => {
                  if (item.kind === "read_group") {
                    const open = expandedItems[item.id] ?? false;
                    const anyPending = isBatchLast && item.tools.some((t) => t.output === undefined);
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
                            {anyPending
                              ? `Reading ${item.tools.length} files`
                              : `Read ${item.tools.length} files`}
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
                                        {rel ?? describeSingleToolRow(t, workDir, isBatchLast)}
                                      </span>
                                      {t.isError && (
                                        <AlertCircle className="w-3 h-3 text-rose-400 shrink-0" />
                                      )}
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
                                  {subOpen && (
                                    <ToolTraceDetail tool={t} relFile={rel} onOpenFile={onOpenFile} />
                                  )}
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
                  const isRunningTool = isBatchLast && !finished;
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
                            {describeSingleToolRow(tool, workDir, isBatchLast)}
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
                })
              )}
            </div>
          );
        })}
      </div>
    );
  };

  // Mode 2: Live active run with thinking or >= 2 tools -> fixed-height live tray
  if (isActiveRun) {
    const liveHeader = describeLiveActivityRunHeader(run, workDir);
    const stepBadge =
      run.tools.length >= 2
        ? `${run.tools.length} steps`
        : run.tools.length === 0 && run.batches.length >= 2
          ? `${run.batches.length} thoughts`
          : null;
    const isTrayOrBreakdownVisible = userOpen !== false;

    return (
      <div className="space-y-1 [overflow-anchor:none]">
        <button
          type="button"
          aria-expanded={isTrayOrBreakdownVisible}
          onClick={() => {
            setAnimateToggle(true);
            setUserOpen((prev) => (prev === false ? null : false));
          }}
          className="group/batch inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-7 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-100 transition-colors text-left"
        >
          <span className="truncate agy-shimmer-text font-medium">{liveHeader}</span>
          {stepBadge && (
            <>
              <span className="text-zinc-600 shrink-0">·</span>
              <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">{stepBadge}</span>
            </>
          )}
          {runElapsed && (
            <>
              <span className="text-zinc-600 shrink-0">·</span>
              <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">{runElapsed}</span>
            </>
          )}
          {hasAnyError && <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />}
          {isTrayOrBreakdownVisible ? (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/batch:text-zinc-300 shrink-0 transition-colors" />
          )}
        </button>

        {userOpen === null ? (
          <LiveActivityTray turnId={turnId} run={run} workDir={workDir} nowTick={nowTick} />
        ) : userOpen === true ? (
          renderRunBreakdown()
        ) : null}
      </div>
    );
  }

  // Mode 3: Completed run -> collapsed 1-line summary, user-driven expand
  const isSingleThinkingOnly = run.tools.length === 0 && run.batches.length === 1;
  const completedTitle = isSingleThinkingOnly
    ? runElapsed
      ? `Thought for ${runElapsed}`
      : "Thought"
    : summarizeActivityRun(run, workDir, false);
  const completedCountBadge =
    run.tools.length === 0 && run.batches.length > 1 ? `${run.batches.length} thoughts` : null;

  return (
    <div className="space-y-1 [overflow-anchor:none]">
      {singleEditTool && singleEditInfo ? (
        <EditToolRow
          tool={singleEditTool}
          editInfo={singleEditInfo}
          isRunningTool={false}
          isInterruptedTool={hasAnyInterrupted}
          elapsed={runElapsed}
          open={isMode3Expanded}
          onToggle={() => {
            setAnimateToggle(true);
            setUserOpen((prev) => !(prev === true));
          }}
          onOpenFile={onOpenFile}
        />
      ) : (
        <button
          type="button"
          aria-expanded={isMode3Expanded}
          onClick={() => {
            setAnimateToggle(true);
            setUserOpen((prev) => !(prev === true));
          }}
          className="group/batch inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-7 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-100 transition-colors text-left"
        >
          <span
            className={`truncate ${
              hasAnyInterrupted ? "text-zinc-400" : "text-zinc-300/90"
            }`}
          >
            {completedTitle}
          </span>
          {completedCountBadge && (
            <>
              <span className="text-zinc-600 shrink-0">·</span>
              <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">
                {completedCountBadge}
              </span>
            </>
          )}
          {!isSingleThinkingOnly && runElapsed && (
            <>
              <span className="text-zinc-600 shrink-0">·</span>
              <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">{runElapsed}</span>
            </>
          )}
          {hasAnyError && <AlertCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />}
          {hasAnyInterrupted && (
            <span title="Interrupted" className="text-[10px] text-zinc-500 shrink-0">
              (interrupted)
            </span>
          )}
          {isMode3Expanded ? (
            <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 text-zinc-500/80 group-hover/batch:text-zinc-300 shrink-0 transition-colors" />
          )}
        </button>
      )}

      {(isMode3Expanded || keepBodyMounted) && (
        <div
          className={cn(
            "grid",
            animateToggle && "transition-[grid-template-rows,opacity] duration-200 ease-out",
            visualBodyOpen ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0",
          )}
        >
          <div className="overflow-hidden min-h-0">{renderRunBreakdown()}</div>
        </div>
      )}
    </div>
  );
});
