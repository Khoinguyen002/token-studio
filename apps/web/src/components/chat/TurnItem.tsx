import { TurnWidgetList } from "./TurnWidgetBlock";
import { extractTurnWidgets } from "./turn-widgets";
import type { StoredTurn } from "@studio/protocol";
import {
  Activity,
  AlertCircle,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Pause,
  Play,
  RotateCw,
  Square,
  Undo2,
  Volume2,
} from "lucide-react";
import { memo, useRef, useState } from "react";
import { useMinuteNow } from "../../hooks/useMinuteNow";
import { buildApiAssetUrl } from "../../lib/api";
import { normalizeDisplayAdapter, providerDisplayName } from "../../lib/defaultModel";
import { ttsPlayer, useTurnTts } from "../../lib/ttsPlayer";
import {
  appendDownloadParam,
  mediaKindFromMime,
  previewKindFromMime,
  previewKindFromName,
} from "../../lib/media";
import type { NotifyFn } from "../ToastViewport";
import { Button } from "../ui/Button";
import { SmoothCollapse, SmoothHeight } from "../ui/SmoothHeight";
import { ActivityBatchView, ActivityOrb, SmoothTextBlock } from "./ActivityBatchView";
import { AgyPermissionCard } from "./AgyPanels";
import {
  buildTurnTimelineSegments,
  formatBytes,
  formatElapsed,
  formatRelativeAgo,
  parseSystemWakeupPrompt,
  type OpenFileOptions,
} from "./formatters";
import type { PreviewImageItem } from "./ImagePreviewModal";

/** Finished-at -> "5m ago"; subscribes to a shared minute ticker. */
const FinishedAgo = memo(function FinishedAgo({ at }: { at: number }) {
  const now = useMinuteNow();
  const label = formatRelativeAgo(at, now);
  return label ? <>{label}</> : null;
});

export const TurnItem = memo(function TurnItem({
  turn,
  workDir,
  llmCount,
  canQuickReply,
  nextTurnPrompt,
  onQuickReply,
  canResume = false,
  hasExternalSession = false,
  onOpenFile,
  onOpenFileRef,
  onOpenMediaRef,
  onInspectTurn,
  onResumeTurn,
  onPreviewImages,
  onStreamProgress,
  onNotify,
  onRevertTurn,
  onRespondPermission,
  onOpenSubagent,
  revertDisabled = false,
  isHistorical = false,
  compactPrompt = false,
}: {
  turn: StoredTurn;
  workDir: string;
  llmCount?: number;
  canQuickReply?: boolean;
  nextTurnPrompt?: string;
  onQuickReply?: (prompt: string) => void;
  canResume?: boolean;
  hasExternalSession?: boolean;
  onOpenFile: (relPath: string, opts?: OpenFileOptions) => void;
  onOpenFileRef?: (ref: string) => void;
  onOpenMediaRef?: (ref: string, alt?: string) => void;
  onInspectTurn: (turnId: string) => void;
  onResumeTurn?: (turn: StoredTurn) => void;
  onPreviewImages: (images: PreviewImageItem[], index: number) => void;
  onStreamProgress?: () => void;
  onNotify: NotifyFn;
  onRevertTurn?: (turn: StoredTurn) => void;
  onRespondPermission?: (requestId: string, optionId: string, allow: boolean) => void;
  onOpenSubagent?: (subagentId: string) => void;
  revertDisabled?: boolean;
  isHistorical?: boolean;
  /** Subagent drawer: collapse long instruction prompts behind a disclosure. */
  compactPrompt?: boolean;
}) {
  const [copiedAnswer, setCopiedAnswer] = useState(false);
  const tts = useTurnTts(turn.id);

  const isLive = turn.status === "running" || turn.status === "queued";
  const segments = buildTurnTimelineSegments(turn);
  const widgets = extractTurnWidgets(turn);

  const prevTurnIdRef = useRef(turn.id);
  const initialSegmentKeysRef = useRef<Set<string> | null>(null);
  if (prevTurnIdRef.current !== turn.id) {
    prevTurnIdRef.current = turn.id;
    initialSegmentKeysRef.current = null;
  }
  if (initialSegmentKeysRef.current === null) {
    initialSegmentKeysRef.current = new Set(
      segments.map((s) => `${s.kind === "text" ? "m" : "a"}:${s.id}`),
    );
  }

  const handleCopyAnswer = () => {
    if (!turn.text) return;
    void navigator.clipboard.writeText(turn.text).then(() => {
      setCopiedAnswer(true);
      setTimeout(() => setCopiedAnswer(false), 1500);
    });
  };

  const handleSpeakAnswer = () => {
    if (!turn.text) return;
    void ttsPlayer
      .playTurn({
        turnId: turn.id,
        sessionId: turn.sessionId,
        text: turn.text,
        onError: (err) => {
          const msg = err instanceof Error ? err.message : "Không thể phát audio TTS";
          onNotify(msg, "error");
        },
      })
      .then((res) => {
        if (res?.fallbackFrom) {
          onNotify(
            `Chirp 3 HD đã chạm ngưỡng tháng, tự chuyển sang ${res.voice} (free tier riêng).`,
            "info",
          );
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : "Không thể phát audio TTS";
        onNotify(msg, "error");
      });
  };

  const [triggerExpanded, setTriggerExpanded] = useState(false);
  const isSubagentWakeup =
    turn.trigger === "subagent" &&
    (turn.prompt.trimStart().startsWith("[SUBAGENT NOTIFICATION]") ||
      turn.prompt.trimStart().startsWith("[BACKGROUND TASK / SCHEDULE NOTIFICATION]"));
  const isSystemTrigger =
    turn.trigger === "wakeup" || turn.trigger === "schedule" || isSubagentWakeup;

  const uploadedImages = (turn.attachedContext ?? []).filter(
    (c) => c.kind === "upload" && c.mimeType?.startsWith("image/") && c.previewUrl,
  );
  const fileChips = (turn.attachedContext ?? []).filter(
    (c) => !(c.kind === "upload" && c.mimeType?.startsWith("image/") && c.previewUrl),
  );

  const wakeupInfo = isSystemTrigger
    ? parseSystemWakeupPrompt(
        turn.prompt,
        turn.trigger === "schedule" ? "schedule" : isSubagentWakeup ? "subagent" : "wakeup",
      )
    : null;
  const displayPrompt = turn.prompt
    .replace(/<\/?untrusted_muse_instruction>/g, "")
    .trim();
  const wakeupDuration = wakeupInfo
    ? (wakeupInfo.durationLabel ?? formatElapsed(turn.durationMs))
    : null;
  // Older rows predate `finishedAt`; derive it from start + duration.
  const finishedAt = turn.finishedAt ?? turn.startedAt + (turn.durationMs ?? 0);

  return (
    <div className="space-y-3">
      {isSystemTrigger && turn.adapterId === "agy-acp" && !turn.prompt.trim() ? (
        <div className="flex items-center gap-1.5 text-[11.5px] text-coastal-300/90 py-0.5">
          <Activity aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
          <span className="font-medium">Antigravity · native wakeup</span>
        </div>
      ) : isSystemTrigger && wakeupInfo ? (
        <div className="group/prompt space-y-1">
          {(() => {
            const firstItem = wakeupInfo.items[0];
            const extraCount = wakeupInfo.items.length > 1 ? wakeupInfo.items.length - 1 : 0;
            const isTaskFinished = firstItem?.kind === "task_finished";
            const isTaskPattern = firstItem?.kind === "task_pattern";
            const isSubagentFinished = firstItem?.kind === "subagent_finished";
            const isSubagentMessage = firstItem?.kind === "subagent_message";
            const isTaskOk =
              isTaskFinished &&
              firstItem.status === "completed" &&
              (firstItem.exitCode === undefined ||
                firstItem.exitCode === null ||
                firstItem.exitCode === 0);
            const isPatternRunning = isTaskPattern && firstItem.status === "running";
            const isPatternDone = isTaskPattern && firstItem.status === "completed";
            const hasFailed =
              (isTaskFinished && !isTaskOk) ||
              (isTaskPattern && !isPatternRunning && !isPatternDone) ||
              (isSubagentFinished && (firstItem.status === "error" || firstItem.status === "aborted"));

            const isSubagentBlocked = isSubagentMessage && firstItem?.status === "blocked";
            let rowIcon =
              turn.trigger === "schedule" ? (
                <Clock aria-hidden="true" className="w-3.5 h-3.5 text-coastal-300 shrink-0" />
              ) : isSubagentBlocked ? (
                <AlertCircle aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              ) : isSubagentWakeup || isSubagentMessage ? (
                <Bot aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              ) : (
                <Activity aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
              );
            let rowLabel = wakeupInfo.title;

            if (isTaskOk || isPatternDone) {
              rowIcon = <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
              rowLabel =
                extraCount > 0 ? `${wakeupInfo.title} finished` : `Task ${wakeupInfo.title} finished`;
            } else if (isSubagentFinished && !hasFailed) {
              rowIcon = <Check aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400 shrink-0" />;
              rowLabel =
                extraCount > 0 ? `${wakeupInfo.title} finished` : `${wakeupInfo.title} finished`;
            } else if (isPatternRunning) {
              rowIcon = <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse shrink-0" />;
              rowLabel = `Task ${wakeupInfo.title} running`;
            } else if (hasFailed) {
              rowIcon = <AlertCircle aria-hidden="true" className="w-3.5 h-3.5 text-rose-400 shrink-0" />;
              const exitSuffix =
                firstItem?.exitCode !== undefined &&
                firstItem.exitCode !== null &&
                firstItem.exitCode !== 0
                  ? ` (exit ${firstItem.exitCode})`
                  : "";
              rowLabel = isSubagentFinished
                ? `${wakeupInfo.title} ${firstItem?.status === "aborted" ? "stopped" : "failed"}`
                : `Task ${wakeupInfo.title} ${
                    firstItem?.status === "killed" ? "stopped" : "failed"
                  }${exitSuffix}`;
            }

            return (
              <div className="flex items-center gap-1.5 min-w-0">
                <button
                  type="button"
                  aria-expanded={triggerExpanded}
                  onClick={() => setTriggerExpanded((v) => !v)}
                  className="group/row inline-flex items-center gap-1.5 max-w-full min-h-9 sm:min-h-0 py-1 sm:py-0.5 text-[13px] text-zinc-400 hover:text-zinc-200 transition-colors text-left"
                >
                  {rowIcon}
                  <span className="truncate text-zinc-300/95">{rowLabel}</span>
                  {wakeupDuration && (
                    <>
                      <span className="text-zinc-600 shrink-0">·</span>
                      <span className="text-[12px] text-zinc-500 tabular-nums shrink-0">
                        {wakeupDuration}
                      </span>
                    </>
                  )}
                  {triggerExpanded ? (
                    <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500/80 group-hover/row:text-zinc-300 shrink-0 transition-colors" />
                  )}
                </button>
                {!isLive && onRevertTurn && !turn.id.startsWith("opt-") && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    disabled={revertDisabled}
                    onClick={() => onRevertTurn(turn)}
                    title="Revert to here"
                    aria-label="Revert to here"
                    className="shrink-0 text-zinc-500 focus-visible:opacity-100 hover:text-amber-300 transition-opacity opacity-100 sm:opacity-0 sm:group-hover/prompt:opacity-100 disabled:opacity-30"
                  >
                    <Undo2 aria-hidden="true" className="w-3.5 h-3.5" />
                  </Button>
                )}
              </div>
            );
          })()}

          {triggerExpanded && (
            wakeupInfo.items.length > 0 ? (
              <div className="mt-1 space-y-2 rounded-xl bg-agy-code/85 border border-white/[0.07] p-3 text-[11.5px]">
                {wakeupInfo.items.map((item, idx) => (
                  <div key={`detail-${item.kind}-${item.id}-${idx}`} className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-zinc-200">{item.summary}</span>
                      <span className="font-mono text-[10.5px] text-zinc-500">
                        {item.status ?? item.kind}
                        {item.exitCode !== undefined && item.exitCode !== null
                          ? ` · exit ${item.exitCode}`
                          : ""}
                        {` · ${item.id}`}
                        {item.durationLabel ? ` · ${item.durationLabel}` : ""}
                      </span>
                    </div>
                    {item.command && (
                      <div className="px-2 py-1 rounded bg-agy-sidebar border border-white/[0.06] font-mono text-[11px] text-zinc-300 break-all">
                        $ {item.command}
                      </div>
                    )}
                    {item.instruction && (
                      <div className="px-2 py-1 rounded bg-agy-sidebar border border-white/[0.06] text-zinc-300 whitespace-pre-wrap">
                        {item.instruction}
                      </div>
                    )}
                    {item.outputTail && (
                      <pre className="max-h-48 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded bg-agy-sidebar border border-white/[0.06] p-2 text-[11px] font-mono text-zinc-300 leading-relaxed">
                        {item.outputTail}
                      </pre>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <pre className="max-h-60 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded-xl bg-agy-code border border-white/[0.06] p-2.5 text-[11px] font-mono text-zinc-300 leading-relaxed">
                {turn.prompt}
              </pre>
            )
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
            className="shrink-0 text-zinc-500 focus-visible:opacity-100 hover:text-amber-300 transition-opacity opacity-100 sm:opacity-0 sm:group-hover/prompt:opacity-100 disabled:opacity-30"
          >
            <Undo2 aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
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
                          kind: mediaKindFromMime(item.mimeType) ?? "image",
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
                      width={56}
                      height={56}
                      loading="lazy"
                      decoding="async"
                      className="w-14 h-14 object-cover"
                    />
                  </button>
                );
              })}
            </div>
          )}

          {fileChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {fileChips.map((c, idx) => {
                if (c.kind === "upload" && c.previewUrl) {
                  const uploadKind =
                    previewKindFromMime(c.mimeType) ??
                    previewKindFromName(c.name ?? c.path) ??
                    "binary";
                  const src = buildApiAssetUrl(c.previewUrl);
                  const downloadSrc = buildApiAssetUrl(appendDownloadParam(c.previewUrl));
                  const isMedia = uploadKind === "video" || uploadKind === "audio";
                  const ChipIcon = isMedia
                    ? Play
                    : uploadKind === "spreadsheet"
                      ? FileSpreadsheet
                      : uploadKind === "binary"
                        ? Paperclip
                        : FileText;
                  return (
                    <Button
                      key={`${c.path}-${idx}`}
                      variant="bare"
                      size="auto"
                      onClick={() =>
                        onPreviewImages(
                          [
                            {
                              src,
                              downloadSrc,
                              name: c.name ?? c.path,
                              size: c.size,
                              mimeType: c.mimeType,
                              kind: uploadKind,
                            },
                          ],
                          0,
                        )
                      }
                      title={`Xem ${c.name ?? c.path}`}
                      className={
                        isMedia
                          ? "gap-1.5 text-[11px] font-mono px-2 py-0.5 bg-white/[0.06] border border-white/[0.08] text-coastal-200 hover:bg-white/[0.1]"
                          : "gap-1.5 text-[11px] font-mono px-2 py-0.5 bg-white/[0.06] border border-white/[0.08] text-zinc-200 hover:bg-white/[0.1] hover:border-amber-200/35"
                      }
                    >
                      <ChipIcon
                        aria-hidden="true"
                        className={
                          isMedia
                            ? "w-3 h-3 shrink-0 text-coastal-300"
                            : uploadKind === "binary"
                              ? "w-3 h-3 shrink-0 text-zinc-300"
                              : "w-3 h-3 shrink-0 text-amber-300"
                        }
                      />
                      <span className="truncate max-w-44">{c.name ?? c.path}</span>
                      {c.size ? (
                        <span className="text-[10px] text-zinc-500">{formatBytes(c.size)}</span>
                      ) : null}
                    </Button>
                  );
                }
                return c.kind === "upload" ? (
                  <span
                    key={`${c.path}-${idx}`}
                    title={c.path}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-zinc-700 text-zinc-100 text-[11px] font-mono"
                  >
                    <FileText aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />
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
                    <Paperclip aria-hidden="true" className="w-2.5 h-2.5" />
                    {c.path}
                    {c.startLine ? `:${c.startLine}-${c.endLine}` : ""}
                  </Button>
                );
              })}
            </div>
          )}

          {compactPrompt && displayPrompt.length > 240 ? (
            <details className="group/promptfold">
              <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden text-[12px] text-zinc-400 hover:text-zinc-200">
                <span className="font-medium text-zinc-300">Chỉ thị cho subagent</span>
                <span className="block truncate text-zinc-500 group-open/promptfold:hidden">
                  {displayPrompt.split("\n")[0]}
                </span>
              </summary>
              <div className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-relaxed text-zinc-300">
                {displayPrompt}
              </div>
            </details>
          ) : (
            <div className="whitespace-pre-wrap break-words leading-[1.54] tracking-[-0.006em]">{displayPrompt}</div>
          )}
        </div>
      </div>
      )}

      {/* Assistant Turn — Batched AGY Studio Activity Timeline */}
      <div className="group/turn">
        {segments.map((seg, segIdx) => {
          const isLastSegment = segIdx === segments.length - 1;
          const segIdentity = `${seg.kind === "text" ? "m" : "a"}:${seg.id}`;
          const isNewSegment = isLive && !initialSegmentKeysRef.current?.has(segIdentity);

          if (seg.kind === "text") {
            return (
              <SmoothHeight
                key={`${turn.id}:m:${seg.id}`}
                animateOnMount={isNewSegment}
                lambda={18}
                enabled={!isHistorical}
              >
                <div className="pb-2">
                  <SmoothTextBlock
                    blockKey={`${turn.id}:m:${seg.id}`}
                    text={seg.text}
                    active={isLive && isLastSegment}
                    onStreamProgress={onStreamProgress}
                    onOpenFileRef={onOpenFileRef}
                    onOpenMediaRef={onOpenMediaRef}
                    onPreviewImages={onPreviewImages}
                  />
                </div>
              </SmoothHeight>
            );
          }

          return (
            <SmoothHeight
              key={`${turn.id}:a:${seg.id}`}
              animateOnMount={isNewSegment}
              lambda={15}
              enabled={!isHistorical}
            >
              <div className="pb-2">
                <ActivityBatchView
                  sessionId={turn.sessionId}
                  turnId={turn.id}
                  batch={seg}
                  workDir={workDir}
                  isLive={isLive}
                  isActiveBatch={isLive && isLastSegment}
                  onOpenFile={onOpenFile}
                  onOpenSubagent={onOpenSubagent}
                  onStreamProgress={onStreamProgress}
                />
              </div>
            </SmoothHeight>
          );
        })}

        {/* Interactive permission cards & denied/pending permission badges (hide allowed/auto_allowed) */}
        {(() => {
          const visiblePermissions = turn.permissions.filter(
            (p) => p.decision !== "allowed" && p.decision !== "auto_allowed",
          );
          if (visiblePermissions.length === 0) return null;
          return (
            <div className="flex flex-wrap gap-2 pb-2">
              {visiblePermissions.map((p) => (
                <AgyPermissionCard
                  key={p.requestId}
                  permission={p}
                  onRespond={onRespondPermission}
                />
              ))}
            </div>
          );
        })()}

        {/* Initial Working indicator before first segment arrives */}
        {(() => {
          const statusNoteText = isLive ? turn.statusNote?.trim() || "" : "";
          const isWarningStatusNote =
            statusNoteText.length > 0 && /chờ duyệt|cảnh báo|needs approval/i.test(statusNoteText);
          return (
            <>
              <SmoothCollapse open={isWarningStatusNote}>
                <div className="mb-2 flex items-start gap-2 rounded-lg border border-amber-400/30 bg-agy-surface px-3 py-2 text-[12.5px] leading-relaxed text-amber-200">
                  <AlertCircle aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                  <span className="min-w-0 break-words">{statusNoteText}</span>
                </div>
              </SmoothCollapse>
              <SmoothCollapse open={isLive && segments.length === 0 && widgets.length === 0}>
                <div className="py-1 pb-2 min-h-[28px] flex items-center gap-2">
                  <ActivityOrb state={turn.status === "queued" ? "breathing" : "working"} />
                  <span className="agy-shimmer-text text-[13.5px] font-medium tracking-[-0.01em]">
                    {statusNoteText && !isWarningStatusNote
                      ? statusNoteText
                      : turn.status === "queued"
                        ? "Waiting for available slot"
                        : "Working"}
                  </span>
                </div>
              </SmoothCollapse>
            </>
          );
        })()}

        <TurnWidgetList
          turnId={turn.id}
          widgets={widgets}
          canQuickReply={Boolean(canQuickReply && !isLive && onQuickReply)}
          nextTurnPrompt={nextTurnPrompt}
          onQuickReply={onQuickReply}
        />

        {/* Understated AGY-style Turn Action & Metadata Bar */}
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-h-[34px] md:min-h-[32px] text-[11px] text-zinc-500 pt-0.5">
          {!isLive && turn.text && (
            <>
              <Button
                variant="ghost"
                size="sm"
                onClick={handleCopyAnswer}
                title="Copy response"
                className="-ml-2 gap-1 text-zinc-500 hover:text-zinc-200"
              >
                {copiedAnswer ? (
                  <>
                    <Check aria-hidden="true" className="w-4 h-4 sm:w-3 sm:h-3 text-emerald-400" />
                    <span className="text-emerald-400">Copied</span>
                  </>
                ) : (
                  <Copy aria-hidden="true" className="w-4 h-4 sm:w-3 sm:h-3" />
                )}
              </Button>

              {tts.status === "idle" ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleSpeakAnswer}
                  title="Đọc phản hồi (TTS)"
                  aria-label="Đọc phản hồi"
                  className="-ml-1.5 gap-1 text-zinc-500 hover:text-zinc-200"
                >
                  <Volume2 aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                </Button>
              ) : tts.status === "loading" ? (
                <span className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full bg-agy-surface border border-white/[0.08] text-agy-accent text-[11px]">
                  <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                  <span>
                    {tts.chunkCount > 1 && tts.chunkIndex > 0
                      ? `Đang tải ${tts.chunkIndex + 1}/${tts.chunkCount}…`
                      : "Đang tạo audio…"}
                  </span>
                  <button
                    type="button"
                    onClick={() => ttsPlayer.togglePause(turn.id)}
                    title="Tạm dừng"
                    aria-label="Tạm dừng"
                    className="inline-flex items-center justify-center h-7 w-7 sm:h-6 sm:w-6 rounded-full bg-agy-accent text-zinc-950 hover:brightness-110 transition-[color,background-color,filter,transform] duration-150 active:scale-[0.97]"
                  >
                    <Pause aria-hidden="true" className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    onClick={() => ttsPlayer.stop()}
                    title="Dừng phát"
                    aria-label="Dừng phát"
                    className="inline-flex items-center justify-center h-7 w-7 sm:h-6 sm:w-6 rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] transition-[color,background-color,transform] duration-150 active:scale-[0.97]"
                  >
                    <Square aria-hidden="true" className="w-2.5 h-2.5 fill-current" />
                  </button>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 pl-1 pr-1.5 py-0.5 rounded-full bg-agy-surface border border-agy-accent/35 text-zinc-200 text-[11px]">
                  <button
                    type="button"
                    onClick={() => ttsPlayer.togglePause(turn.id)}
                    title={tts.status === "playing" ? "Tạm dừng" : "Tiếp tục"}
                    aria-label={tts.status === "playing" ? "Tạm dừng" : "Tiếp tục"}
                    className="inline-flex items-center justify-center h-7 w-7 sm:h-6 sm:w-6 rounded-full bg-agy-accent text-zinc-950 hover:brightness-110 transition-[color,background-color,filter,transform] duration-150 active:scale-[0.97]"
                  >
                    {tts.status === "playing" ? (
                      <Pause aria-hidden="true" className="w-3 h-3" />
                    ) : (
                      <Play aria-hidden="true" className="w-3 h-3 ml-0.5" />
                    )}
                  </button>
                  <span className="font-mono tabular-nums text-[10.5px] text-zinc-300 px-0.5">
                    {formatElapsed(Math.floor(tts.currentTime * 1000))}
                    {tts.chunkCount > 1
                      ? ` · ${tts.chunkIndex + 1}/${tts.chunkCount}`
                      : tts.duration > 0
                        ? ` / ${formatElapsed(Math.floor(tts.duration * 1000))}`
                        : ""}
                  </span>
                  <button
                    type="button"
                    onClick={() => ttsPlayer.cycleRate()}
                    title="Đổi tốc độ phát"
                    className="px-1.5 py-0.5 rounded-full bg-agy-elevated text-[10px] font-mono tabular-nums h-7 min-w-7 sm:h-6 sm:min-w-6 text-agy-accent hover:text-zinc-100 transition-[color,background-color,transform] duration-150 active:scale-[0.97]"
                  >
                    {tts.playbackRate}x
                  </button>
                  <button
                    type="button"
                    onClick={() => ttsPlayer.stop()}
                    title="Dừng phát"
                    aria-label="Dừng phát"
                    className="inline-flex items-center justify-center h-7 w-7 sm:h-6 sm:w-6 rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] transition-[color,background-color,transform] duration-150 active:scale-[0.97]"
                  >
                    <Square aria-hidden="true" className="w-2.5 h-2.5 fill-current" />
                  </button>
                </span>
              )}
            </>
          )}

          <span className="inline-flex flex-wrap items-center gap-x-1 gap-y-0.5 min-w-0 max-w-full font-mono text-zinc-500">
            <span className="text-zinc-400">
              {providerDisplayName(normalizeDisplayAdapter(turn.adapterId))}
            </span>
            <span className="text-zinc-700">·</span>
            <span className="break-all sm:break-normal">
              {turn.adapterId === "muse" ? "Muse Web" : turn.model}
              {turn.thinkingLevel ? ` · ${turn.thinkingLevel}` : ""}
            </span>
          </span>
          {segments.length > 0 && (() => {
            const statusNoteText = isLive ? turn.statusNote?.trim() || "" : "";
            const isWarningStatusNote =
              statusNoteText.length > 0 && /chờ duyệt|cảnh báo|needs approval/i.test(statusNoteText);
            const liveLabel =
              statusNoteText && !isWarningStatusNote
                ? statusNoteText
                : turn.status === "queued"
                  ? "Queued"
                  : "Working";
            return (
              <span
                aria-hidden={turn.status !== "queued" && turn.status !== "running"}
                className="inline-flex items-center gap-1.5 overflow-hidden whitespace-nowrap transition-[max-width,margin,opacity] duration-300 ease-out"
                style={{
                  maxWidth:
                    turn.status === "queued" || turn.status === "running"
                      ? statusNoteText && !isWarningStatusNote
                        ? 260
                        : 120
                      : 0,
                  marginRight:
                    turn.status === "queued" || turn.status === "running" ? 0 : -10,
                  opacity:
                    turn.status === "queued" || turn.status === "running" ? 1 : 0,
                }}
              >
                <ActivityOrb
                  state={turn.status === "queued" ? "breathing" : "working"}
                  visible={turn.status === "queued" || turn.status === "running"}
                  gap={6}
                />
                <span className="agy-shimmer-text font-medium truncate" title={liveLabel}>
                  {liveLabel}
                </span>
              </span>
            );
          })()}
          {turn.durationMs !== undefined && !isLive && (
            <>
              <span className="text-zinc-700">·</span>
              <span className="font-mono tabular-nums">{(turn.durationMs / 1000).toFixed(1)}s</span>
            </>
          )}
          {!isLive && finishedAt > 0 && (
            <>
              <span className="text-zinc-700">·</span>
              <span
                title={new Date(finishedAt).toLocaleString()}
                className="font-mono tabular-nums text-zinc-500/80"
              >
                <FinishedAgo at={finishedAt} />
              </span>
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
              <AlertCircle aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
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
              <RotateCw aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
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
              <Activity aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3 text-amber-400/80" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
});
