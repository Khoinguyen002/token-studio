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
import { memo, useEffect, useRef, useState } from "react";
import { useSmoothStream } from "../../hooks/useSmoothStream";
import { MarkdownView } from "../MarkdownView";
import {
  describeSingleToolRow,
  extractRelativeToolFile,
  formatElapsed,
  groupBatchToolsForDisplay,
  summarizeActivityBatch,
  summarizeToolHint,
  type ActivityBatchSegment,
} from "./formatters";

export const SmoothTextBlock = memo(function SmoothTextBlock({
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
