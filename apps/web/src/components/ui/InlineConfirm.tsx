import type { KeyboardEvent } from "react";
import { Button } from "./Button";

interface InlineConfirmProps {
  message: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  className?: string;
}

export function InlineConfirm({
  message, confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel, className,
}: InlineConfirmProps) {
  return (
    <div
      role="region"
      aria-label={message}
      className={`agy-pop-in flex flex-wrap items-center gap-2 rounded-xl bg-agy-elevated px-3 py-2 text-xs text-zinc-200 ${className ?? ""}`}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        if (!busy) onCancel();
      }}
    >
      <span className="min-w-0 flex-1 basis-48 whitespace-pre-line break-words">{message}</span>
      <Button variant="secondary" size="sm" autoFocus disabled={busy} onClick={onCancel}>
        {cancelLabel ?? "Huỷ"}
      </Button>
      <Button variant={danger ? "destructive" : "primary"} size="sm" disabled={busy} onClick={onConfirm}>
        {confirmLabel}
      </Button>
    </div>
  );
}

export function handleTabListKeyDown(e: KeyboardEvent<HTMLElement>) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
  const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:enabled'));
  const index = tabs.indexOf(e.target as HTMLButtonElement);
  if (index < 0) return;
  e.preventDefault();
  const next = e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1
    : (index + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
  tabs[next]?.click();
}
