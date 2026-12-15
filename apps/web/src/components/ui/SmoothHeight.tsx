import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "../../lib/cn";
import {
  DEFAULT_HEIGHT_LAMBDA,
  HEIGHT_SETTLE_EPSILON,
  isWidthReflow,
  stepSmoothHeight,
} from "./smooth-height-math";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function SmoothHeight({
  children,
  enabled = true,
  animateOnMount = false,
  lambda = DEFAULT_HEIGHT_LAMBDA,
  className,
}: {
  children: ReactNode;
  enabled?: boolean;
  animateOnMount?: boolean;
  lambda?: number;
  className?: string;
}) {
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const prevWidthRef = useRef<number | null>(null);
  const currentHeightRef = useRef<number | null>(null);
  const targetHeightRef = useRef<number>(0);
  const rafIdRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);
  const mountFadingRef = useRef<boolean>(false);
  const enabledRef = useRef(enabled);
  const lambdaRef = useRef(lambda);

  enabledRef.current = enabled;
  lambdaRef.current = lambda;

  const stopAnimationAndSnap = (nextHeight: number | null) => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    mountFadingRef.current = false;
    currentHeightRef.current = nextHeight;
    if (nextHeight !== null) {
      targetHeightRef.current = nextHeight;
    }
    const outer = outerRef.current;
    if (outer) {
      outer.style.height = "";
      outer.style.overflow = "";
      outer.style.opacity = "";
    }
  };

  const ensureRafRunning = () => {
    if (rafIdRef.current !== null) return;
    lastTsRef.current = performance.now();

    const step = (now: number) => {
      rafIdRef.current = null;
      const outer = outerRef.current;
      if (!outer || !enabledRef.current || prefersReducedMotion()) {
        stopAnimationAndSnap(targetHeightRef.current);
        return;
      }

      const dtSec = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;

      const curr = currentHeightRef.current ?? targetHeightRef.current;
      const target = targetHeightRef.current;
      const res = stepSmoothHeight(curr, target, dtSec, lambdaRef.current);

      if (res.settled) {
        stopAnimationAndSnap(target);
        return;
      }

      currentHeightRef.current = res.height;
      outer.style.height = `${res.height.toFixed(2)}px`;
      if (mountFadingRef.current) {
        const fadeDenom = Math.max(1, Math.min(28, target));
        const op = Math.min(1, res.height / fadeDenom);
        if (op >= 1) {
          mountFadingRef.current = false;
          outer.style.opacity = "";
        } else {
          outer.style.opacity = op.toFixed(3);
        }
      }

      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  };

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;

    const rect = inner.getBoundingClientRect();
    prevWidthRef.current = rect.width;
    targetHeightRef.current = rect.height;

    if (
      enabled &&
      animateOnMount &&
      !prefersReducedMotion() &&
      rect.width >= 1 &&
      rect.height > 1
    ) {
      currentHeightRef.current = 0;
      mountFadingRef.current = true;
      outer.style.height = "0px";
      outer.style.overflow = "hidden";
      outer.style.opacity = "0";
      ensureRafRunning();
    } else {
      currentHeightRef.current = rect.height;
      mountFadingRef.current = false;
      outer.style.height = "";
      outer.style.overflow = "";
      outer.style.opacity = "";
    }
    // Mount-only reveal initialization
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;

    if (!enabled) {
      const rect = inner.getBoundingClientRect();
      prevWidthRef.current = rect.width;
      stopAnimationAndSnap(rect.height);
      return;
    }

    if (typeof ResizeObserver === "undefined") return;

    const ro = new ResizeObserver(() => {
      const rect = inner.getBoundingClientRect();
      if (prefersReducedMotion() || isWidthReflow(prevWidthRef.current, rect.width)) {
        prevWidthRef.current = rect.width;
        stopAnimationAndSnap(rect.height);
        return;
      }

      prevWidthRef.current = rect.width;

      if (rafIdRef.current === null) {
        const startH = currentHeightRef.current ?? rect.height;
        if (Math.abs(rect.height - startH) <= HEIGHT_SETTLE_EPSILON) {
          currentHeightRef.current = rect.height;
          targetHeightRef.current = rect.height;
          return;
        }
        currentHeightRef.current = startH;
        outer.style.height = `${startH.toFixed(2)}px`;
        outer.style.overflow = "hidden";
      }

      targetHeightRef.current = rect.height;
      ensureRafRunning();
    });

    ro.observe(inner);
    return () => {
      ro.disconnect();
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [enabled, lambda]);

  return (
    <div ref={outerRef} className={className}>
      <div ref={innerRef} className="flow-root">
        {children}
      </div>
    </div>
  );
}

export function SmoothCollapse({
  open,
  children,
  lambda = DEFAULT_HEIGHT_LAMBDA,
  className,
}: {
  open: boolean;
  children: ReactNode;
  lambda?: number;
  className?: string;
}) {
  const [keepMounted, setKeepMounted] = useState(open);
  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const currentHeightRef = useRef<number | null>(null);
  const targetHeightRef = useRef<number>(0);
  const startCloseHeightRef = useRef<number>(0);
  const rafIdRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);
  const openRef = useRef(open);
  const lambdaRef = useRef(lambda);
  const initiallyOpenRef = useRef(open);

  openRef.current = open;
  lambdaRef.current = lambda;

  const stopRaf = () => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  };

  const startCollapseRaf = () => {
    if (rafIdRef.current !== null) return;
    lastTsRef.current = performance.now();

    const step = (now: number) => {
      rafIdRef.current = null;
      const outer = outerRef.current;
      if (!outer || prefersReducedMotion()) {
        if (outer) {
          outer.style.height = "";
          outer.style.overflow = "";
          outer.style.opacity = "";
        }
        currentHeightRef.current = openRef.current ? targetHeightRef.current : 0;
        if (!openRef.current) setKeepMounted(false);
        return;
      }

      const dtSec = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;

      const curr = currentHeightRef.current ?? targetHeightRef.current;
      const target = targetHeightRef.current;
      const res = stepSmoothHeight(curr, target, dtSec, lambdaRef.current);

      if (res.settled) {
        currentHeightRef.current = target;
        outer.style.height = "";
        outer.style.overflow = "";
        outer.style.opacity = "";
        if (!openRef.current) {
          setKeepMounted(false);
        }
        return;
      }

      currentHeightRef.current = res.height;
      outer.style.height = `${res.height.toFixed(2)}px`;
      if (!openRef.current) {
        const denom = Math.max(1, startCloseHeightRef.current);
        outer.style.opacity = Math.max(0, Math.min(1, res.height / denom)).toFixed(3);
      } else {
        const denom = Math.max(1, Math.min(24, target));
        const op = Math.min(1, res.height / denom);
        outer.style.opacity = op >= 1 ? "" : op.toFixed(3);
      }

      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  };

  useLayoutEffect(() => {
    if (open && !keepMounted) {
      setKeepMounted(true);
      return;
    }

    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;

    const measured = inner.getBoundingClientRect().height;

    if (initiallyOpenRef.current) {
      initiallyOpenRef.current = false;
      if (open) {
        currentHeightRef.current = measured;
        targetHeightRef.current = measured;
        outer.style.height = "";
        outer.style.overflow = "";
        outer.style.opacity = "";
        return;
      }
    }

    if (prefersReducedMotion()) {
      stopRaf();
      outer.style.height = "";
      outer.style.overflow = "";
      outer.style.opacity = "";
      currentHeightRef.current = open ? measured : 0;
      if (!open) setKeepMounted(false);
      return;
    }

    if (open) {
      const startH = currentHeightRef.current ?? 0;
      if (Math.abs(measured - startH) <= HEIGHT_SETTLE_EPSILON) {
        stopRaf();
        currentHeightRef.current = measured;
        targetHeightRef.current = measured;
        outer.style.height = "";
        outer.style.overflow = "";
        outer.style.opacity = "";
        return;
      }
      currentHeightRef.current = startH;
      targetHeightRef.current = measured;
      outer.style.height = `${startH.toFixed(2)}px`;
      outer.style.overflow = "hidden";
      startCollapseRaf();
    } else {
      const startH = currentHeightRef.current ?? measured;
      if (startH <= HEIGHT_SETTLE_EPSILON) {
        stopRaf();
        currentHeightRef.current = 0;
        outer.style.height = "";
        outer.style.overflow = "";
        outer.style.opacity = "";
        setKeepMounted(false);
        return;
      }
      currentHeightRef.current = startH;
      startCloseHeightRef.current = startH;
      targetHeightRef.current = 0;
      outer.style.height = `${startH.toFixed(2)}px`;
      outer.style.overflow = "hidden";
      startCollapseRaf();
    }
  }, [open, keepMounted]);

  useEffect(() => {
    const inner = innerRef.current;
    const outer = outerRef.current;
    if (!keepMounted || !inner || !outer || typeof ResizeObserver === "undefined") return;

    const ro = new ResizeObserver(() => {
      if (!openRef.current) return;
      const nextH = inner.getBoundingClientRect().height;
      if (rafIdRef.current === null) {
        const startH = currentHeightRef.current ?? nextH;
        if (prefersReducedMotion() || Math.abs(nextH - startH) <= HEIGHT_SETTLE_EPSILON) {
          currentHeightRef.current = nextH;
          targetHeightRef.current = nextH;
          return;
        }
        currentHeightRef.current = startH;
        outer.style.height = `${startH.toFixed(2)}px`;
        outer.style.overflow = "hidden";
      }
      targetHeightRef.current = nextH;
      startCollapseRaf();
    });

    ro.observe(inner);
    return () => {
      ro.disconnect();
      stopRaf();
    };
  }, [keepMounted]);

  if (!open && !keepMounted) return null;

  return (
    <div ref={outerRef} className={className}>
      <div ref={innerRef} className="flow-root">
        {children}
      </div>
    </div>
  );
}

export function FadeExit({
  open,
  overlayOnExit = true,
  durationMs = 240,
  children,
  className,
}: {
  open: boolean;
  overlayOnExit?: boolean;
  durationMs?: number;
  children: ReactNode;
  className?: string;
}) {
  const [rendered, setRendered] = useState(open);
  const [exiting, setExiting] = useState(false);

  useLayoutEffect(() => {
    if (open) {
      setRendered(true);
      setExiting(false);
      return;
    }

    if (!rendered) return;

    if (!overlayOnExit || prefersReducedMotion()) {
      setExiting(false);
      setRendered(false);
      return;
    }

    setExiting(true);
    const timer = window.setTimeout(() => {
      setExiting(false);
      setRendered(false);
    }, durationMs);
    return () => window.clearTimeout(timer);
  }, [open, rendered, overlayOnExit, durationMs]);

  if (!rendered) return null;

  return (
    <div className={exiting ? "relative h-0" : undefined}>
      <div
        aria-hidden={exiting || undefined}
        className={cn(
          "transition-opacity duration-150 ease-out",
          exiting
            ? "absolute inset-x-0 top-0 pointer-events-none opacity-0"
            : "opacity-100",
          className,
        )}
      >
        {children}
      </div>
    </div>
  );
}
