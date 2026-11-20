import { AlertCircle, AlertTriangle, Check, Info, X } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import { Button } from "./ui/Button";

export type ToastVariant = "info" | "success" | "warning" | "error";

export interface ToastItem {
  id: string;
  message: string;
  variant: ToastVariant;
  durationMs?: number;
  closing?: boolean;
}

export type NotifyFn = (message: string, variant?: ToastVariant) => void;

interface ToastViewportProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

const VARIANT_STYLES: Record<
  ToastVariant,
  {
    icon: typeof Info;
    badgeCls: string;
    glowCls: string;
    barCls: string;
  }
> = {
  info: {
    icon: Info,
    badgeCls: "bg-white/[0.06] border-white/[0.11] text-zinc-200",
    glowCls: "from-white/[0.045]",
    barCls: "bg-zinc-400/55",
  },
  success: {
    icon: Check,
    badgeCls: "bg-emerald-500/[0.12] border-emerald-400/20 text-emerald-300",
    glowCls: "from-emerald-400/[0.07]",
    barCls: "bg-emerald-400/65",
  },
  warning: {
    icon: AlertTriangle,
    badgeCls: "bg-amber-300/[0.10] border-amber-200/20 text-amber-200",
    glowCls: "from-amber-300/[0.065]",
    barCls: "bg-amber-300/65",
  },
  error: {
    icon: AlertCircle,
    badgeCls: "bg-rose-500/[0.13] border-rose-400/25 text-rose-300",
    glowCls: "from-rose-500/[0.08]",
    barCls: "bg-rose-400/75",
  },
};

function ToastCard({
  toast,
  onDismiss,
}: {
  toast: ToastItem;
  onDismiss: (id: string) => void;
}) {
  const cfg = VARIANT_STYLES[toast.variant];
  const Icon = cfg.icon;
  const durationMs = toast.durationMs ?? 3800;

  const remainingRef = useRef(durationMs);
  const startedAtRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const hoveredRef = useRef(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const scheduleTimer = useCallback(() => {
    clearTimer();
    if (toast.closing || hoveredRef.current) return;
    const wait = Math.max(0, remainingRef.current);
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      remainingRef.current = 0;
      onDismissRef.current(toast.id);
    }, wait);
  }, [clearTimer, toast.closing, toast.id]);

  useEffect(() => {
    if (toast.closing) {
      clearTimer();
      return;
    }
    scheduleTimer();
    return () => {
      if (startedAtRef.current !== null) {
        const elapsed = Date.now() - startedAtRef.current;
        remainingRef.current = Math.max(0, remainingRef.current - elapsed);
        startedAtRef.current = null;
      }
      clearTimer();
    };
  }, [toast.closing, scheduleTimer, clearTimer]);

  const handleMouseEnter = () => {
    hoveredRef.current = true;
    if (startedAtRef.current !== null) {
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
      startedAtRef.current = null;
    }
    clearTimer();
  };

  const handleMouseLeave = () => {
    hoveredRef.current = false;
    scheduleTimer();
  };

  return (
    <div
      role={toast.variant === "error" ? "alert" : "status"}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      className={`group relative overflow-hidden pointer-events-auto rounded-2xl bg-[#16161c]/95 backdrop-blur-xl border border-white/[0.095] ring-1 ring-inset ring-white/[0.04] shadow-[0_20px_50px_-12px_rgba(0,0,0,0.82),0_4px_16px_rgba(0,0,0,0.45)] ${
        toast.closing ? "agy-toast-out" : "agy-toast-in"
      }`}
    >
      {/* Subtle ambient corner tint */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 bg-gradient-to-r ${cfg.glowCls} via-transparent to-transparent`}
      />

      <div className="relative flex items-center gap-3 px-3.5 py-3">
        <span
          className={`w-7 h-7 rounded-lg border flex items-center justify-center shrink-0 ${cfg.badgeCls}`}
        >
          <Icon className="w-3.5 h-3.5 stroke-[2.2]" />
        </span>

        <div className="flex-1 min-w-0 text-[13px] text-zinc-100 leading-[1.45] break-words whitespace-pre-wrap">
          {toast.message}
        </div>

        <Button
          size="icon-sm"
          onClick={() => onDismiss(toast.id)}
          aria-label="Dismiss notification"
          className="shrink-0 text-zinc-500 opacity-70 hover:text-zinc-100 group-hover:opacity-100"
        >
          <X className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
        </Button>
      </div>

      {/* Auto-dismiss hairline */}
      {!toast.closing && (
        <div className="h-[2px] w-full bg-white/[0.03]">
          <div
            style={{ animationDuration: `${durationMs}ms` }}
            className={`h-full w-full agy-toast-progress group-hover:[animation-play-state:paused] ${cfg.barCls}`}
          />
        </div>
      )}
    </div>
  );
}

export function ToastViewport({ toasts, onDismiss }: ToastViewportProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      aria-atomic="false"
      style={{ top: "calc(1rem + var(--app-top, 0px) + env(safe-area-inset-top, 0px))" }}
      className="fixed right-4 z-[70] flex flex-col gap-2.5 max-sm:left-4 max-sm:right-4 w-auto sm:w-[min(390px,calc(100vw-2rem))] pointer-events-none"
    >
      {toasts.map((toast) => (
        <ToastCard key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
}
