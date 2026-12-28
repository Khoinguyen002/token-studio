import type { HqReplyRef, TurnCardWidget } from "@studio/protocol";
import { CornerUpLeft, Eye, Rocket } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/Button";

export interface HqPeekTarget {
  sessionId: string;
  turnId: string;
  title?: string;
  projectName?: string;
  rolePath?: string;
  taskId?: string;
  needsDeploy?: boolean;
}

function getToneBadgeClass(tone: TurnCardWidget["statusTone"]): string {
  switch (tone) {
    case "success":
      return "bg-emerald-400 text-zinc-950";
    case "warning":
      return "bg-amber-400 text-zinc-950";
    case "error":
      return "bg-rose-500 text-white";
    case "info":
      return "bg-coastal-500 text-white";
    default:
      return "bg-zinc-700 text-zinc-100";
  }
}

export function HqTaskCard({
  widget,
  onPeek,
  onReplyCard,
  onDeployTask,
}: {
  widget: TurnCardWidget;
  onPeek?: (target: HqPeekTarget) => void;
  onReplyCard?: (ref: HqReplyRef) => void;
  onDeployTask?: (taskId: string) => Promise<void> | void;
}) {
  const [deploying, setDeploying] = useState(false);
  const canPeek = Boolean(widget.targetSessionId && widget.targetTurnId && onPeek);
  const canReply = Boolean(widget.hqTaskId && onReplyCard);
  const canDeploy = Boolean(widget.needsDeploy && widget.hqTaskId && onDeployTask);
  const isLive = widget.statusTone === "info";

  const handleDeploy = async () => {
    if (!widget.hqTaskId || !onDeployTask || deploying) return;
    setDeploying(true);
    try {
      await onDeployTask(widget.hqTaskId);
    } finally {
      setDeploying(false);
    }
  };

  return (
    <article className="rounded-2xl border border-white/[0.08] bg-agy-surface p-3.5 space-y-2.5 text-sm">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          {widget.projectName && (
            <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100 shrink-0">
              {widget.projectName}
            </span>
          )}
          {widget.rolePath && (
            <span className="text-[11px] font-medium text-agy-secondary truncate">
              {widget.rolePath}
            </span>
          )}
        </div>
        {widget.status && (
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[10px] font-semibold shrink-0 ${getToneBadgeClass(widget.statusTone)}`}
          >
            {isLive && (
              <span
                aria-hidden="true"
                className="w-1.5 h-1.5 rounded-full bg-current opacity-80 animate-pulse"
              />
            )}
            <span>{widget.status}</span>
          </span>
        )}
      </div>

      <div className="space-y-0.5 min-w-0">
        <p className="text-[13.5px] font-medium text-zinc-100 break-words leading-snug">
          {widget.title}
        </p>
        {widget.subtitle && (
          <p className="text-xs text-zinc-400 break-words line-clamp-2">{widget.subtitle}</p>
        )}
      </div>

      {(canPeek || canReply || canDeploy) && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {canPeek && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                onPeek?.({
                  sessionId: widget.targetSessionId!,
                  turnId: widget.targetTurnId!,
                  title: widget.title,
                  projectName: widget.projectName,
                  rolePath: widget.rolePath,
                  taskId: widget.hqTaskId,
                  needsDeploy: widget.needsDeploy,
                })
              }
              className="gap-1.5"
            >
              <Eye aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Xem kết quả</span>
            </Button>
          )}
          {canReply && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                onReplyCard?.({
                  taskId: widget.hqTaskId!,
                  projectId: widget.projectId ?? null,
                  sessionId: widget.targetSessionId ?? null,
                  turnId: widget.targetTurnId ?? null,
                  label: [widget.projectName, widget.title].filter(Boolean).join(" · ").slice(0, 120),
                })
              }
              className="gap-1.5 text-zinc-300 hover:text-zinc-100"
            >
              <CornerUpLeft aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Lệnh tiếp</span>
            </Button>
          )}
          {canDeploy && (
            <Button
              size="sm"
              variant="primary"
              disabled={deploying}
              onClick={() => void handleDeploy()}
              className="gap-1.5 font-semibold"
            >
              <Rocket aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{deploying ? "Đang gửi…" : "Deploy"}</span>
            </Button>
          )}
        </div>
      )}
    </article>
  );
}
