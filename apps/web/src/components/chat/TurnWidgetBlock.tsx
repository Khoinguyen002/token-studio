import { useEffect, useState } from "react";
import { Check, ExternalLink, Globe, Link2, SendHorizontal, Sparkles } from "lucide-react";
import type { HqReplyRef, TurnCardWidget, TurnWidget } from "@studio/protocol";
import { HqApprovalCard } from "../hq/HqApprovalCard";
import { HqTaskCard, type HqPeekTarget } from "../hq/HqTaskCard";
import { findPickedOptionIndex, sanitizeWidgetUrl } from "./turn-widgets";

export interface TurnWidgetHqHandlers {
  onPeek?: (target: HqPeekTarget) => void;
  onReplyCard?: (ref: HqReplyRef) => void;
  onDecideApproval?: (approvalId: string, decision: "approve" | "reject") => Promise<void> | void;
  onDeployTask?: (taskId: string) => Promise<void> | void;
}

function Card({ widget }: { widget: TurnCardWidget }) {
  const url = sanitizeWidgetUrl(widget.url);
  const Icon = widget.cardKind === "browser_task" ? Globe :
    widget.cardKind === "space_build_completed" ? Sparkles : Link2;
  return (
    <div className="flex items-center gap-3 rounded-xl border border-white/[0.08] bg-agy-surface p-3 text-sm">
      <Icon aria-hidden="true" size={17} className="shrink-0 text-agy-accent" />
      <div className="min-w-0 flex-1 break-words text-zinc-100">
        {url ? (
          <a href={url} target="_blank" rel="noopener noreferrer" className="hover:text-agy-accent hover:underline">
            {widget.title} <ExternalLink aria-hidden="true" size={12} className="inline" />
            <span className="sr-only"> (mở tab mới)</span>
          </a>
        ) : widget.title}
        {widget.subtitle && <p className="line-clamp-2 text-xs text-zinc-400">{widget.subtitle}</p>}
      </div>
      {widget.status && (
        <span className="max-w-[35%] truncate rounded-full bg-zinc-700 px-2 py-0.5 text-[11px] font-medium text-zinc-100">
          {widget.status}
        </span>
      )}
    </div>
  );
}

export function TurnWidgetList({ turnId, widgets, canQuickReply, nextTurnPrompt, onQuickReply, hqHandlers }: {
  turnId: string;
  widgets: TurnWidget[];
  canQuickReply: boolean;
  nextTurnPrompt?: string;
  onQuickReply?: (prompt: string) => void;
  hqHandlers?: TurnWidgetHqHandlers;
}) {
  const [sendingKey, setSendingKey] = useState<string | null>(null);
  useEffect(() => setSendingKey(null), [turnId, canQuickReply]);
  if (!widgets.length) return null;

  return (
    <div className="space-y-3 py-2">
      {widgets.map((widget) => {
        if (widget.kind === "card") {
          if (widget.cardKind === "hq_approval") {
            return (
              <HqApprovalCard
                key={widget.id}
                widget={widget}
                onDecide={hqHandlers?.onDecideApproval}
                onReplyCard={hqHandlers?.onReplyCard}
              />
            );
          }
          if (widget.cardKind === "hq_task" || widget.cardKind === "hq_deploy") {
            return (
              <HqTaskCard
                key={widget.id}
                widget={widget}
                onPeek={hqHandlers?.onPeek}
                onReplyCard={hqHandlers?.onReplyCard}
                onDeployTask={hqHandlers?.onDeployTask}
              />
            );
          }
          return <Card key={widget.id} widget={widget} />;
        }
        const picked = canQuickReply ? -1 : findPickedOptionIndex(widget.options, nextTurnPrompt);
        return (
          <div key={widget.id}>
            {widget.prompt && <p className="mb-2 text-sm text-zinc-200">{widget.prompt}</p>}
            <div className="flex flex-wrap gap-2">
              {widget.options.map((opt, index) => {
                const key = widget.id + ":" + index;
                const base = "inline-flex max-w-full items-center gap-2 rounded-full border bg-agy-surface px-3 py-1.5 text-left text-[13px] [overflow-wrap:anywhere] ";
                if (!canQuickReply) return (
                  <span key={key} aria-current={index === picked ? "true" : undefined} className={base + (index === picked
                    ? "border-agy-accent/45 text-zinc-200" : "border-white/[0.08] text-zinc-400")}>
                    {index === picked && <Check aria-hidden="true" size={14} className="shrink-0 text-emerald-400" />}
                    {opt.label}
                  </span>
                );
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={sendingKey !== null}
                    aria-busy={sendingKey === key}
                    className={base + "min-h-10 border-white/[0.08] text-zinc-200 transition-[color,background-color,border-color,transform] duration-150 active:scale-[0.97] hover:border-agy-accent/45 hover:bg-white/[0.08] disabled:opacity-60 md:min-h-8"}
                    onClick={() => {
                      if (sendingKey !== null) return;
                      setSendingKey(key);
                      onQuickReply?.(opt.prompt ?? opt.label);
                    }}
                  >
                    {opt.label}
                    <SendHorizontal aria-hidden="true" size={13} className="shrink-0 text-agy-accent" />
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
