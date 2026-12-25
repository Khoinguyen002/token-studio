import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { guardClickAfterDismiss } from "../../lib/click-guard";

let lastHiddenAt = -Infinity;

interface TooltipPosition {
  top: number;
  left: number;
  maxWidth: number;
  originX: number;
  placement: "below" | "above";
  instant: boolean;
}

interface OverflowTooltipProps {
  text: string;
  className?: string;
  ariaLabel?: string;
}

/**
 * Truncating label with an app-styled tooltip.
 *
 * Native `title` is deliberately avoided: it is slow, unstyled, and invisible on
 * touch. Tapping only opens the bubble when the label actually overflows, so
 * short labels stay inert. The bubble is portalled to <body> because the header
 * (and sidebar rows) clip their children with `overflow-hidden`.
 */
export function OverflowTooltip({ text, className, ariaLabel }: OverflowTooltipProps) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const tooltipId = useId();
  const bubbleRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const hoverOpen = useRef(false);
  const suppressHover = useRef(false);
  const [pos, setPos] = useState<TooltipPosition | null>(null);

  const show = (hover: boolean, instant: boolean) => {
    const el = ref.current;
    if (!el || el.scrollWidth <= el.clientWidth + 1) return;
    const rect = el.getBoundingClientRect();
    const maxWidth = Math.min(340, window.innerWidth - 24);
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - maxWidth - 8);
    hoverOpen.current = hover;
    setPos({
      top: rect.bottom + 6,
      left,
      maxWidth,
      originX: Math.max(12, Math.min(maxWidth - 12, rect.left + rect.width / 2 - left)),
      placement: "below",
      instant,
    });
  };

  const hide = () => {
    lastHiddenAt = performance.now();
    hoverOpen.current = false;
    setPos(null);
  };

  useLayoutEffect(() => {
    if (!pos || pos.placement === "above" || !bubbleRef.current || !ref.current) return;
    const bubbleHeight = bubbleRef.current.offsetHeight;
    if (pos.top + bubbleHeight > window.innerHeight - 8) {
      const rect = ref.current.getBoundingClientRect();
      setPos({ ...pos, top: Math.max(8, rect.top - bubbleHeight - 6), placement: "above" });
    }
  }, [pos]);

  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);

  useEffect(() => {
    if (!pos) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      if (!hoverOpen.current) guardClickAfterDismiss();
      hide();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    const onResize = hide;
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onResize, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onResize, true);
    };
  }, [pos]);

  return (
    <>
      <button
        ref={ref}
        type="button"
        aria-expanded={!!pos}
        aria-describedby={pos ? tooltipId : undefined}
        onMouseEnter={(e) => {
          if (pos || suppressHover.current || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
          const el = e.currentTarget;
          if (el.scrollWidth <= el.clientWidth + 1) return;
          const instant = performance.now() - lastHiddenAt < 300;
          hoverTimer.current = window.setTimeout(() => show(true, instant), instant ? 0 : 350);
        }}
        onMouseLeave={() => {
          window.clearTimeout(hoverTimer.current);
          suppressHover.current = false;
          if (hoverOpen.current) hide();
        }}
        onClick={() => {
          window.clearTimeout(hoverTimer.current);
          if (pos) {
            suppressHover.current = hoverOpen.current;
            hide();
          } else {
            show(false, false);
          }
        }}
        aria-label={ariaLabel ?? text}
        className={cn("block min-w-0 truncate text-left", className)}
      >
        {text}
      </button>
      {pos &&
        createPortal(
          <div
            ref={bubbleRef}
            id={tooltipId}
            role="tooltip"
            style={{
              top: pos.top,
              left: pos.left,
              maxWidth: pos.maxWidth,
              transformOrigin: `${pos.originX}px ${pos.placement === "above" ? "100%" : "0%"}`,
            }}
            className={cn(
              !pos.instant && "agy-pop-in",
              "fixed z-[80] rounded-lg border border-white/[0.12] bg-agy-elevated px-2.5 py-1.5 text-[12px] leading-snug text-zinc-100 shadow-[0_12px_32px_rgba(0,0,0,0.6)] break-words",
            )}
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
}
