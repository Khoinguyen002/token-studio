import { RefreshCw } from "lucide-react";
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

/** Raw finger travel is damped by this factor before moving the chip. */
const RESISTANCE = 0.62;
/** Damped pull (px) that arms the reload — ≈71px of finger travel. */
const TRIGGER_PX = 44;
const MAX_PULL_PX = 92;
/** Ignore sub-pixel jitter so taps on buttons stay taps. */
const CLAIM_PX = 3;
/** Chip turn per pulled pixel (deg). */
const SPIN_PER_PX = 4.5;

/**
 * Browser-style pull-to-refresh for a scroll container: when the list sits at
 * its very top, dragging down makes the chip follow the finger; releasing past
 * the trigger reloads the page.
 *
 * Touch listeners are registered here (non-passive, on the element, capture
 * phase) instead of via React props: the browser must be blocked on the first
 * vertical move, otherwise it claims the gesture as a native pan/rubber-band
 * and the pull never starts. Chip motion is written straight to the DOM so a
 * 60fps pull never re-renders the chat tree.
 */
export function PullToRefresh({ scrollRef }: { scrollRef: RefObject<HTMLDivElement | null> }) {
  const chipRef = useRef<HTMLDivElement | null>(null);
  const iconRef = useRef<SVGSVGElement | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const refreshingRef = useRef(false);

  useLayoutEffect(() => {
    refreshingRef.current = refreshing;
  }, [refreshing]);

  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const chip = chipRef.current;
    const icon = iconRef.current;
    if (!scroller || !chip || !icon) return;

    type Mode = "idle" | "pending" | "drag" | "native";
    let mode: Mode = "idle";
    let startX = 0;
    let startY = 0;
    let pull = 0;

    // Initial pose is written imperatively (no `style` prop) so React re-renders
    // can never clobber a pull that is being painted from this closure.
    chip.style.opacity = "0";
    chip.style.transform = "translate(-50%, -20px) scale(0.72)";

    const paint = (next: number) => {
      pull = next;
      const progress = Math.min(1, next / TRIGGER_PX);
      const armed = next >= TRIGGER_PX;
      chip.style.opacity = String(Math.min(1, next / 26));
      chip.style.transform = `translate(-50%, ${Math.round(-20 + next)}px) scale(${(
        0.72 +
        0.28 * progress
      ).toFixed(3)})`;
      icon.style.transform = `rotate(${Math.round(next * SPIN_PER_PX)}deg)`;
      icon.style.color = armed ? "#cabca5" : "#a1a1aa";
      chip.style.borderColor = armed ? "rgba(202,188,165,0.6)" : "rgba(255,255,255,0.12)";
      chip.style.background = armed ? "rgba(32,33,40,0.98)" : "rgba(32,33,40,0.9)";
    };

    /** Back to hidden. Runs on every non-committed gesture end. */
    const settleBack = () => {
      pull = 0;
      chip.style.transition = "transform 220ms cubic-bezier(0.32,0.72,0,1), opacity 180ms ease-out";
      chip.style.opacity = "0";
      chip.style.transform = "translate(-50%, -20px) scale(0.72)";
      icon.style.transform = "";
      icon.style.color = "#a1a1aa";
      chip.style.borderColor = "rgba(255,255,255,0.12)";
      chip.style.background = "rgba(32,33,40,0.9)";
      window.setTimeout(() => {
        chip.style.transition = "";
      }, 240);
    };

    const commitReload = () => {
      icon.style.transform = "";
      setRefreshing(true);
      chip.style.transition = "transform 140ms ease-out";
      chip.style.transform = "translate(-50%, 30px) scale(1)";
      chip.style.opacity = "1";
      chip.style.borderColor = "rgba(202,188,165,0.6)";
      // One tick so the spinner paints; reload is the last thing we do.
      window.setTimeout(() => {
        try {
          window.location.reload();
        } catch {
          window.location.replace(window.location.href);
        }
        // Safety net: some WebViews ignore reload(); a same-URL replace is a
        // real navigation. Dies with the page when the reload above worked.
        window.setTimeout(() => window.location.replace(window.location.href), 900);
      }, 180);
    };

    /** Never pull while a modal owns the screen or a reload is already running. */
    const blocked = () =>
      refreshingRef.current || !!document.querySelector('[role="dialog"][aria-modal="true"]');

    const onStart = (e: TouchEvent) => {
      // A previous gesture may have been interrupted; never leave the chip stuck.
      if (mode === "idle" && pull > 0) settleBack();
      if (e.touches.length !== 1 || blocked() || scroller.scrollTop > 0) {
        mode = "native";
        return;
      }
      const touch = e.touches[0];
      if (!touch) {
        mode = "native";
        return;
      }
      mode = "pending";
      startX = touch.clientX;
      startY = touch.clientY;
    };

    const onMove = (e: TouchEvent) => {
      if (mode !== "pending" && mode !== "drag") return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (mode === "pending") {
        // Sideways → horizontal rails/containers keep it.
        if (Math.abs(dx) > Math.abs(dy) + 2) {
          mode = "native";
          return;
        }
        // Upward → normal scrolling.
        if (dy <= 0) {
          mode = "native";
          return;
        }
        if (dy < CLAIM_PX) return;
        if (scroller.scrollTop > 0) {
          mode = "native";
          return;
        }
        mode = "drag";
        chip.style.transition = "none";
      }

      // Non-passive + capture: the browser must not rubber-band underneath.
      e.preventDefault();
      paint(Math.min(MAX_PULL_PX, dy * RESISTANCE));
    };

    const onEnd = () => {
      if (mode !== "drag") {
        // Interrupted mid-pull (2nd finger, re-touch...) → clean up.
        if (mode !== "native" && pull > 0) settleBack();
        mode = "idle";
        return;
      }
      const armed = pull >= TRIGGER_PX;
      mode = "idle";
      if (armed) commitReload();
      else settleBack();
    };

    const onCancel = () => {
      if (mode === "drag" || pull > 0) settleBack();
      mode = "idle";
    };

    const capture = { capture: true } as const;
    scroller.addEventListener("touchstart", onStart, { ...capture, passive: true });
    scroller.addEventListener("touchmove", onMove, { ...capture, passive: false });
    scroller.addEventListener("touchend", onEnd, capture);
    scroller.addEventListener("touchcancel", onCancel, capture);
    return () => {
      scroller.removeEventListener("touchstart", onStart, capture);
      scroller.removeEventListener("touchmove", onMove, capture);
      scroller.removeEventListener("touchend", onEnd, capture);
      scroller.removeEventListener("touchcancel", onCancel, capture);
    };
  }, [scrollRef]);

  return (
    <div
      ref={chipRef}
      aria-hidden="true"
      className="pointer-events-none fixed left-1/2 top-[calc(env(safe-area-inset-top,0px)+64px)] z-20 flex h-9 w-9 items-center justify-center rounded-full border border-white/[0.12] bg-agy-elevated shadow-[0_10px_28px_rgba(0,0,0,0.55)]"
    >
      <RefreshCw
        ref={iconRef}
        className={refreshing ? "h-4 w-4 animate-spin text-agy-accent" : "h-4 w-4 text-zinc-400"}
      />
    </div>
  );
}