import type { HqReplyRef, TurnCardWidget } from "@studio/protocol";
import { BorderBeam } from "border-beam";
import { CornerUpLeft, ShieldAlert } from "lucide-react";
import { useState } from "react";
import { usePrefersReducedMotion } from "../../hooks/useAmbientEffects";
import { Button } from "../ui/Button";

function getBadgeClass(tone: TurnCardWidget["statusTone"]): string {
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

function formatScopeLabel(scope?: string, requiresRestart?: boolean): string {
  if (scope === "web_only" && !requiresRestart) return "Chỉ Web — không restart";
  if (scope === "sf_binary") return "Chạm ssh-fleet Go binary — cần xác nhận ngắt tunnel";
  if (requiresRestart) return "Chạm Server/Packages — cần restart Hub";
  return scope || "custom";
}

export function HqApprovalCard({
  widget,
  onDecide,
  onReplyCard,
}: {
  widget: TurnCardWidget;
  onDecide?: (approvalId: string, decision: "approve" | "reject") => Promise<void> | void;
  onReplyCard?: (ref: HqReplyRef) => void;
}) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const prefersReducedMotion = usePrefersReducedMotion();
  const isPending = widget.statusTone === "warning" && Boolean(widget.hqApprovalId);
  const meta = widget.deployMeta;
  const filesPreview = meta?.files ?? [];

  const handleDecide = async (decision: "approve" | "reject") => {
    if (!widget.hqApprovalId || !onDecide || busy) return;
    setBusy(decision);
    try {
      await onDecide(widget.hqApprovalId, decision);
    } finally {
      setBusy(null);
    }
  };

  return (
    <BorderBeam
      size="md"
      colorVariant="sunset"
      strength={0.65}
      active={isPending && !prefersReducedMotion}
    >
    <article className="rounded-2xl border border-amber-400/25 bg-agy-surface p-3.5 space-y-2.5 text-sm">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <div className="flex items-center gap-2 min-w-0 flex-wrap">
          <ShieldAlert aria-hidden="true" className="w-4 h-4 text-agy-accent shrink-0" />
          {widget.projectName && (
            <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100 shrink-0">
              {widget.projectName}
            </span>
          )}
          <span className="text-[11px] font-medium text-agy-secondary">
            {widget.rolePath || "@devops"}
          </span>
        </div>
        {widget.status && (
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold shrink-0 ${getBadgeClass(widget.statusTone)}`}
          >
            {widget.status}
          </span>
        )}
      </div>

      <p className="text-[13.5px] font-semibold text-zinc-100 break-words">{widget.title}</p>

      {meta && (
        <div className="rounded-xl border border-white/[0.06] bg-agy-code px-3 py-2 space-y-1 text-xs">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="text-zinc-500">Scope:</span>
            <span className={meta.requiresRestart ? "text-amber-300 font-medium" : "text-emerald-300 font-medium"}>
              {formatScopeLabel(meta.scope, meta.requiresRestart)}
            </span>
            {meta.requiresRestart && meta.activeTurnsCount !== undefined && (
              <span className="text-zinc-400">· {meta.activeTurnsCount} active turn(s)</span>
            )}
          </div>
          {meta.commitMessage && (
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-zinc-500">Commit:</span>
              <code className="font-mono text-zinc-200 break-all">{meta.commitMessage}</code>
            </div>
          )}
          {filesPreview.length > 0 && (
            <div className="flex flex-wrap items-baseline gap-x-2">
              <span className="text-zinc-500">Files ({filesPreview.length}):</span>
              <span className="font-mono text-[11px] text-zinc-300 break-all">
                {filesPreview.slice(0, 3).join(", ")}
                {filesPreview.length > 3 ? ` (+${filesPreview.length - 3})` : ""}
              </span>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {isPending && onDecide && (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={busy !== null}
              onClick={() => void handleDecide("approve")}
              className="font-semibold"
            >
              {busy === "approve" ? "Đang duyệt…" : "Duyệt & Deploy"}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => void handleDecide("reject")}
            >
              {busy === "reject" ? "Đang lưu…" : "Để sau"}
            </Button>
          </>
        )}
        {widget.hqTaskId && onReplyCard && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              onReplyCard({
                taskId: widget.hqTaskId!,
                projectId: widget.projectId ?? null,
                sessionId: widget.targetSessionId ?? null,
                turnId: widget.targetTurnId ?? null,
                label: [widget.projectName, widget.title].filter(Boolean).join(" · ").slice(0, 120),
              })
            }
            className="gap-1 text-zinc-300 hover:text-zinc-100 ml-auto"
          >
            <CornerUpLeft aria-hidden="true" className="w-3.5 h-3.5" />
            <span>↩</span>
          </Button>
        )}
      </div>
    </article>
    </BorderBeam>
  );
}
