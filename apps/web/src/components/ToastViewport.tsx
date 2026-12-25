import { AlertCircle, AlertTriangle, Check, Info, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "./ui/Button";
import { guardClickAfterDismiss } from "../lib/click-guard";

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
    badgeCls: "bg-zinc-700 text-zinc-100",
    glowCls: "from-white/[0.045]",
    barCls: "bg-zinc-400/55",
  },
  success: {
    icon: Check,
    badgeCls: "bg-emerald-400 text-zinc-950",
    glowCls: "from-emerald-400/[0.07]",
    barCls: "bg-emerald-400/65",
  },
  warning: {
    icon: AlertTriangle,
    badgeCls: "bg-amber-400 text-zinc-950",
    glowCls: "from-amber-300/[0.065]",
    barCls: "bg-amber-300/65",
  },
  error: {
    icon: AlertCircle,
    badgeCls: "bg-rose-500 text-white",
    glowCls: "from-rose-500/[0.08]",
    barCls: "bg-rose-400/75",
  },
};

/** Drag distance (px, any direction) that commits a swipe-dismiss. */
const SWIPE_THRESHOLD = 42;
/** How far the exit animation continues along the swipe direction. */
const EXIT_DISTANCE = 90;
/** Collapsed stack: vertical peek offset + scale step per card behind the front. */
const STACK_OFFSET = 10;
const STACK_SCALE_STEP = 0.05;
const STACK_VISIBLE_BEHIND = 2;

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
  const pauseReasonsRef = useRef(new Set<string>());
  const [paused, setPaused] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  const [drag, setDrag] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [exitVec, setExitVec] = useState<{ x: number; y: number } | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    pointerId: number;
    active: boolean;
    startedAt: number;
  }>({ startX: 0, startY: 0, pointerId: -1, active: false, startedAt: 0 });

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const pauseTimer = useCallback(() => {
    if (startedAtRef.current !== null) {
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
      startedAtRef.current = null;
    }
    clearTimer();
  }, [clearTimer]);

  const scheduleTimer = useCallback(() => {
    clearTimer();
    if (toast.closing || pauseReasonsRef.current.size > 0) return;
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
      pauseTimer();
    };
  }, [toast.closing, scheduleTimer, clearTimer, pauseTimer]);

  const setPauseReason = useCallback((reason: string, active: boolean) => {
    const reasons = pauseReasonsRef.current;
    const wasPaused = reasons.size > 0;
    if (active) reasons.add(reason);
    else reasons.delete(reason);
    const nextPaused = reasons.size > 0;
    if (wasPaused === nextPaused) return;
    setPaused(nextPaused);
    if (nextPaused) pauseTimer();
    else scheduleTimer();
  }, [pauseTimer, scheduleTimer]);

  useEffect(() => {
    const onVisibilityChange = () => setPauseReason("hidden", document.hidden);
    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [setPauseReason]);

  // Swipe in ANY direction (left/right/up/down) to dismiss; the card sticks 1:1
  // to the cursor/touch while dragging. touch-action:none keeps vertical drags
  // from being stolen by page scroll.
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (toast.closing) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      pointerId: e.pointerId,
      active: true,
      startedAt: Date.now(),
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    setPauseReason("drag", true);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || e.pointerId !== dragRef.current.pointerId) return;
    setDrag({
      x: e.clientX - dragRef.current.startX,
      y: e.clientY - dragRef.current.startY,
    });
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || e.pointerId !== dragRef.current.pointerId) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    const gestureMs = Date.now() - dragRef.current.startedAt;
    dragRef.current.active = false;
    const dist = Math.hypot(dx, dy);
    // Dismiss on distance, or on a quick flick (short but fast gesture).
    if (dist > SWIPE_THRESHOLD || (dist > 20 && gestureMs < 220)) {
      // Continue the exit animation along the swipe direction.
      const k = EXIT_DISTANCE / dist;
      setExitVec({ x: dx * k, y: dy * k });
      onDismissRef.current(toast.id);
    } else {
      setDrag({ x: 0, y: 0 });
    }
    setPauseReason("drag", false);
    if (e.pointerType !== "mouse") setPauseReason("hover", false);
  };

  const handlePointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current.active || e.pointerId !== dragRef.current.pointerId) return;
    dragRef.current.active = false;
    setDrag({ x: 0, y: 0 });
    setPauseReason("drag", false);
    if (e.pointerType !== "mouse") setPauseReason("hover", false);
  };

  const dragging = drag.x !== 0 || drag.y !== 0;
  const dragDist = Math.hypot(drag.x, drag.y);

  return (
    <div
      onMouseEnter={() => setPauseReason("hover", true)}
      onMouseLeave={() => setPauseReason("hover", false)}
      onFocus={() => setPauseReason("focus", true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPauseReason("focus", false);
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      className="relative pointer-events-auto mx-auto w-fit max-w-full md:w-full"
      style={
        {
          touchAction: "none",
          transform: dragging ? `translate(${drag.x}px, ${drag.y}px)` : undefined,
          opacity: dragging ? Math.max(0.25, 1 - dragDist / 240) : undefined,
          transition: dragging ? "none" : "transform 220ms cubic-bezier(0.23, 1, 0.32, 1), opacity 180ms ease-out",
        } as React.CSSProperties
      }
    >
      {/* The enter/exit animation lives on the inner card: CSS animations with
          fill:forwards override inline transforms, which is why the dragged card
          used to ignore the finger. The drag transform sits on the wrapper. */}
      <div
        role={toast.variant === "error" ? "alert" : "status"}
        style={
          exitVec
            ? ({
                "--toast-exit-x": `${exitVec.x}px`,
                "--toast-exit-y": `${exitVec.y}px`,
              } as React.CSSProperties)
            : undefined
        }
        className={`group relative overflow-hidden rounded-[24px] bg-agy-surface md:rounded-2xl md:bg-agy-surface/95 md:backdrop-blur-xl border border-white/[0.10] shadow-[0_4px_16px_rgba(0,0,0,0.45)] ${
          dragging ? "select-none cursor-grabbing" : "cursor-grab"
        } ${toast.closing ? "agy-toast-out" : "agy-toast-in"}`}
      >
      {/* Subtle ambient corner tint */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 bg-gradient-to-r ${cfg.glowCls} via-transparent to-transparent`}
      />

      <div className="relative flex items-center gap-2 pl-3 pr-1.5 py-1.5 md:gap-3 md:px-3.5 md:py-3">
        <span
          className={`size-6 md:size-7 rounded-full flex items-center justify-center shrink-0 ${cfg.badgeCls}`}
        >
          <Icon aria-hidden="true" className="w-3.5 h-3.5 stroke-[2.2]" />
        </span>

        <div className="min-w-0 md:flex-1 text-[13px] text-zinc-100 leading-[1.45] [overflow-wrap:anywhere] whitespace-pre-wrap">
          {toast.message}
        </div>

        <Button
          size="icon-sm"
          onClick={() => onDismiss(toast.id)}
          aria-label="Đóng thông báo"
          className="shrink-0 text-zinc-500 opacity-70 hover:text-zinc-100 group-hover:opacity-100 focus-visible:opacity-100"
        >
          <X aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
        </Button>
      </div>

      {/* Auto-dismiss hairline */}
      {!toast.closing && (
        <div className="hidden md:block h-[2px] w-full bg-white/[0.03]">
          <div
            style={{ animationDuration: `${durationMs}ms` }}
            className={`h-full w-full agy-toast-progress ${paused ? "[animation-play-state:paused]" : ""} ${cfg.barCls}`}
          />
        </div>
      )}
      </div>
    </div>
  );
}

export function ToastViewport({ toasts, onDismiss }: ToastViewportProps) {
  const [expanded, setExpanded] = useState(false);
  const [frontH, setFrontH] = useState(64);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const frontRef = useRef<HTMLDivElement | null>(null);

  // Chips vary in width, so stack them vertically instead of overlapping them.
  const [mobile, setMobile] = useState(() => typeof window !== "undefined" && window.innerWidth < 768);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 768px)");
    const sync = () => {
      setMobile(!mq.matches);
      if (!mq.matches) setExpanded(false);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  const count = toasts.length;
  const collapsed = !mobile && count > 1 && !expanded;
  const frontId = count > 0 ? toasts[count - 1]!.id : null;

  // Measure the front card so the collapsed stack reserves the right height.
  useLayoutEffect(() => {
    const el = frontRef.current;
    if (!el || !collapsed) return;
    const measure = () => setFrontH(el.offsetHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [frontId, collapsed]);

  // Collapse again when tapping/clicking outside the stack (touch has no hover).
  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && containerRef.current?.contains(target)) return;
      guardClickAfterDismiss();
      setExpanded(false);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [expanded]);

  if (count === 0) return null;

  const behind = Math.min(count - 1, STACK_VISIBLE_BEHIND);

  // ModalShell portals to body. Escape the app shell's fixed stacking context too.
  return createPortal(
    <div className="app-viewport-fixed z-[90] pointer-events-none flex items-end justify-center px-4 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] md:items-start md:justify-end md:pt-[calc(1rem+env(safe-area-inset-top,0px))]">
      <div
        ref={containerRef}
        onMouseEnter={mobile ? undefined : () => setExpanded(true)}
        onMouseLeave={() => setExpanded(false)}
        style={{
          height: collapsed ? frontH + behind * STACK_OFFSET + 6 : undefined,
        }}
        className={`relative w-full max-w-[390px] ${
          collapsed ? "" : "flex flex-col gap-2 md:gap-2.5"
        }`}
      >
        {toasts.map((toast, idx) => {
          const fromFront = count - 1 - idx;
          const isFront = fromFront === 0;
          const hiddenBehind = fromFront > STACK_VISIBLE_BEHIND;
          const wrapperStyle: React.CSSProperties = collapsed
            ? {
                position: "absolute",
                left: 0,
                right: 0,
                top: 0,
                zIndex: idx + 1,
                transform: `translateY(${fromFront * STACK_OFFSET}px) scale(${1 - fromFront * STACK_SCALE_STEP})`,
                transformOrigin: "top center",
                opacity: hiddenBehind ? 0 : 1,
                pointerEvents: isFront ? "auto" : "none",
                transition:
                  "transform 220ms cubic-bezier(0.22,1,0.36,1), opacity 180ms ease-out",
              }
            : {
                position: "relative",
                zIndex: idx + 1,
                transition:
                  "transform 220ms cubic-bezier(0.22,1,0.36,1), opacity 180ms ease-out",
              };
          return (
            <div
              key={toast.id}
              ref={isFront ? frontRef : undefined}
              inert={collapsed && !isFront}
              aria-hidden={(collapsed && !isFront) || undefined}
              style={wrapperStyle}
              onClick={() => {
                if (collapsed && isFront) setExpanded(true);
              }}
            >
              <ToastCard toast={toast} onDismiss={onDismiss} />
            </div>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
