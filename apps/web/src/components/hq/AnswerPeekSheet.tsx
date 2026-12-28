import type { HqPeekTurnResponse, HqReplyRef } from "@studio/protocol";
import {
  ChevronDown,
  ChevronRight,
  CornerUpLeft,
  ExternalLink,
  Loader2,
  Rocket,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/api";
import { MarkdownView } from "../MarkdownView";
import { Button } from "../ui/Button";
import type { HqPeekTarget } from "./HqTaskCard";

export function AnswerPeekSheet({
  open,
  target,
  onClose,
  onOpenInIde,
  onReplyCard,
  onDeployTask,
}: {
  open: boolean;
  target: HqPeekTarget | null;
  onClose: () => void;
  onOpenInIde: (params: { nodeId: string | null; sessionId: string; turnId: string }) => void;
  onReplyCard?: (ref: HqReplyRef) => void;
  onDeployTask?: (taskId: string) => void;
}) {
  const [data, setData] = useState<HqPeekTurnResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPrompt, setShowPrompt] = useState(false);
  const [showTools, setShowTools] = useState(false);

  useEffect(() => {
    if (!open || !target) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setShowPrompt(false);
    setShowTools(false);

    api
      .hqPeekTurn(target.sessionId, target.turnId)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Không tải được câu trả lời gốc.");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, target?.sessionId, target?.turnId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open || !target || typeof document === "undefined") return null;

  const displayProject = data?.projectName ?? target.projectName;
  const displayRole = target.rolePath ?? data?.hqRole ?? undefined;
  const durationLabel =
    data?.turn.durationMs != null ? `${(data.turn.durationMs / 1000).toFixed(1)}s` : null;
  const tools = data?.turn.tools ?? [];

  const replyRef: HqReplyRef | null =
    target.taskId || data
      ? {
          taskId: target.taskId ?? `${target.sessionId}:${target.turnId}`,
          projectId: data?.projectId ?? null,
          sessionId: target.sessionId,
          turnId: target.turnId,
          label: [displayProject, target.title || data?.sessionTitle]
            .filter(Boolean)
            .join(" · ")
            .slice(0, 120),
        }
      : null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-end md:items-stretch md:justify-end bg-black/55 backdrop-blur-[2px]"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Xem kết quả gốc"
    >
      <div
        className="flex w-full h-[92dvh] md:h-full md:w-[min(48vw,680px)] flex-col overflow-hidden rounded-t-2xl md:rounded-none border-t md:border-t-0 md:border-l border-white/[0.08] bg-agy-sidebar text-zinc-100 shadow-[0_24px_64px_rgba(0,0,0,0.6)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <header className="shrink-0 flex items-start justify-between gap-3 border-b border-white/[0.06] px-4 py-3">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 flex-wrap">
              {displayProject && (
                <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100">
                  {displayProject}
                </span>
              )}
              {displayRole && (
                <span className="text-[11px] font-medium text-agy-secondary">{displayRole}</span>
              )}
              {durationLabel && (
                <span className="text-[11px] font-mono text-zinc-500">{durationLabel}</span>
              )}
            </div>
            <p className="text-sm font-semibold text-zinc-100 truncate">
              {target.title || data?.sessionTitle || "Câu trả lời gốc"}
            </p>
            {data && (
              <p className="text-[11px] font-mono text-zinc-400 truncate">
                {data.adapterId} · {data.model}
                {data.thinkingLevel ? ` · ${data.thinkingLevel}` : ""}
              </p>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                onOpenInIde({
                  nodeId: data?.nodeId ?? null,
                  sessionId: target.sessionId,
                  turnId: target.turnId,
                });
                onClose();
              }}
              className="gap-1.5"
            >
              <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Mở trong IDE</span>
            </Button>
            <Button size="icon-sm" onClick={onClose} aria-label="Đóng">
              <X aria-hidden="true" className="w-4 h-4" />
            </Button>
          </div>
        </header>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4">
          {loading && (
            <div className="flex items-center gap-2 text-xs text-zinc-400 py-8 justify-center">
              <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-agy-accent" />
              <span>Đang tải câu trả lời gốc…</span>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-agy-surface px-3 py-2.5 text-xs text-rose-300">
              {error}
            </div>
          )}

          {data && (
            <>
              {/* Collapsible prompt preview */}
              <div className="rounded-xl border border-white/[0.06] bg-agy-surface overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowPrompt((v) => !v)}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs text-zinc-400 hover:text-zinc-200"
                >
                  <span className="font-medium truncate">
                    Yêu cầu gốc: {data.turn.prompt.slice(0, 80)}
                  </span>
                  {showPrompt ? (
                    <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                  )}
                </button>
                {showPrompt && (
                  <pre className="border-t border-white/[0.06] bg-agy-code px-3 py-2.5 text-[11px] font-mono text-zinc-300 whitespace-pre-wrap break-words max-h-60 overflow-y-auto">
                    {data.turn.prompt}
                  </pre>
                )}
              </div>

              {/* Original response rendered verbatim */}
              <div className="prose-chat text-sm text-zinc-100">
                {data.turn.text ? (
                  <MarkdownView content={data.turn.text} />
                ) : (
                  <p className="text-xs text-zinc-500 italic">
                    {data.turn.error || "Turn này chưa có nội dung trả lời."}
                  </p>
                )}
              </div>

              {/* Collapsible tool traces */}
              {tools.length > 0 && (
                <div className="rounded-xl border border-white/[0.06] bg-agy-surface overflow-hidden">
                  <button
                    type="button"
                    onClick={() => setShowTools((v) => !v)}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs text-zinc-400 hover:text-zinc-200"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <Wrench aria-hidden="true" className="w-3.5 h-3.5" />
                      <span>Tool calls ({tools.length})</span>
                    </span>
                    {showTools ? (
                      <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                    ) : (
                      <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                    )}
                  </button>
                  {showTools && (
                    <ul className="divide-y divide-white/[0.06] border-t border-white/[0.06] bg-agy-code">
                      {tools.map((tool) => (
                        <li
                          key={tool.id}
                          className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] font-mono"
                        >
                          <span className="text-zinc-300 truncate">{tool.name}</span>
                          <span
                            className={`rounded-full px-1.5 py-px text-[10px] font-semibold shrink-0 ${
                              tool.isError
                                ? "bg-rose-500 text-white"
                                : "bg-emerald-400 text-zinc-950"
                            }`}
                          >
                            {tool.isError ? "err" : "ok"}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {/* Sticky Footer */}
        <footer className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] bg-agy-canvas/80 px-4 py-3">
          {onReplyCard && replyRef ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                onReplyCard(replyRef);
                onClose();
              }}
              className="gap-1.5"
            >
              <CornerUpLeft aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Ra lệnh tiếp qua Chief</span>
            </Button>
          ) : (
            <span />
          )}
          {target.needsDeploy && target.taskId && onDeployTask && (
            <Button
              size="sm"
              variant="primary"
              onClick={() => {
                onDeployTask(target.taskId!);
                onClose();
              }}
              className="gap-1.5 font-semibold"
            >
              <Rocket aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Duyệt & Deploy</span>
            </Button>
          )}
        </footer>
      </div>
    </div>,
    document.body,
  );
}
