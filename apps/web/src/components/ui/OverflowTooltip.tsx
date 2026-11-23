import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "../../lib/cn";
import { guardClickAfterDismiss } from "../../lib/click-guard";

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
  const [pos, setPos] = useState<{ top: number; left: number; maxWidth: number } | null>(null);

  useEffect(() => {
    if (!pos) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      guardClickAfterDismiss();
      setPos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPos(null);
    };
    const onResize = () => setPos(null);
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [pos]);

  return (
    <>
      <button
        ref={ref}
        type="button"
        onClick={() => {
          const el = ref.current;
          if (!el) return;
          if (pos) {
            setPos(null);
            return;
          }
          if (el.scrollWidth <= el.clientWidth + 1) return;
          const rect = el.getBoundingClientRect();
          const maxWidth = Math.min(340, window.innerWidth - 24);
          setPos({
            top: rect.bottom + 6,
            left: Math.min(Math.max(8, rect.left), window.innerWidth - maxWidth - 8),
            maxWidth,
          });
        }}
        aria-label={ariaLabel ?? text}
        className={cn("block min-w-0 truncate text-left", className)}
      >
        {text}
      </button>
      {pos &&
        createPortal(
          <div
            role="tooltip"
            style={{ top: pos.top, left: pos.left, maxWidth: pos.maxWidth }}
            className="agy-pop-in fixed z-[80] rounded-lg border border-white/[0.12] bg-agy-elevated px-2.5 py-1.5 text-[12px] leading-snug text-zinc-100 shadow-[0_12px_32px_rgba(0,0,0,0.6)] break-words"
          >
            {text}
          </div>,
          document.body,
        )}
    </>
  );
}
