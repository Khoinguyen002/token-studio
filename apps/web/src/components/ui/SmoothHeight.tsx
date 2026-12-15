import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { cn } from "../../lib/cn";
import {
  DEFAULT_HEIGHT_LAMBDA,
  HEIGHT_SETTLE_EPSILON,
  isWidthReflow,
  stepSmoothHeight,
} from "./smooth-height-math";

interface SmoothHeightCoord {
  beginChildAnimation: () => void;
  endChildAnimation: () => void;
}

const SmoothHeightCoordContext = createContext<SmoothHeightCoord | null>(null);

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
  const parentCoord = useContext(SmoothHeightCoordContext);
  const parentCoordRef = useRef(parentCoord);
  parentCoordRef.current = parentCoord;

  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const prevWidthRef = useRef<number | null>(null);
  const currentHeightRef = useRef<number | null>(null);
  const targetHeightRef = useRef<number>(0);
  const rafIdRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);
  const mountFadingRef = useRef<boolean>(false);
  const activeChildCountRef = useRef<number>(0);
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

  const coord = useMemo<SmoothHeightCoord>(
    () => ({
      beginChildAnimation: () => {
        activeChildCountRef.current += 1;
        parentCoordRef.current?.beginChildAnimation();
        // Yield height control to the animating child collapse so we never double-ease or clip it.
        if (activeChildCountRef.current === 1 && !mountFadingRef.current) {
          const inner = innerRef.current;
          const h = inner ? inner.getBoundingClientRect().height : currentHeightRef.current;
          stopAnimationAndSnap(h);
        }
      },
      endChildAnimation: () => {
        activeChildCountRef.current = Math.max(0, activeChildCountRef.current - 1);
        parentCoordRef.current?.endChildAnimation();
        if (activeChildCountRef.current === 0) {
          const inner = innerRef.current;
          if (inner) {
            const rect = inner.getBoundingClientRect();
            prevWidthRef.current = rect.width;
            currentHeightRef.current = rect.height;
            targetHeightRef.current = rect.height;
          }
        }
      },
    }),
    [],
  );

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

      if (activeChildCountRef.current > 0 && !mountFadingRef.current) {
        const inner = innerRef.current;
        stopAnimationAndSnap(inner ? inner.getBoundingClientRect().height : targetHeightRef.current);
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
      if (activeChildCountRef.current > 0 && !mountFadingRef.current) {
        prevWidthRef.current = rect.width;
        currentHeightRef.current = rect.height;
        targetHeightRef.current = rect.height;
        return;
      }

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
    <SmoothHeightCoordContext.Provider value={coord}>
      <div ref={outerRef} className={className}>
        <div ref={innerRef} className="flow-root">
          {children}
        </div>
      </div>
    </SmoothHeightCoordContext.Provider>
  );
}

export function SmoothCollapse({
  open,
  children,
  lambda = 14,
  className,
}: {
  open: boolean;
  children: ReactNode;
  lambda?: number;
  className?: string;
}) {
  const parentCoord = useContext(SmoothHeightCoordContext);
  const parentCoordRef = useRef(parentCoord);
  parentCoordRef.current = parentCoord;

  const [keepMounted, setKeepMounted] = useState(open);
  // Adjust synchronously during render so the first DOM commit already has keepMounted=true
  // and useLayoutEffect runs once before paint without a wasted double-commit.
  if (open && !keepMounted) {
    setKeepMounted(true);
  }

  const outerRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  const prevWidthRef = useRef<number | null>(null);
  const currentHeightRef = useRef<number | null>(null);
  const targetHeightRef = useRef<number>(0);
  const startCloseHeightRef = useRef<number>(0);
  const rafIdRef = useRef<number | null>(null);
  const lastTsRef = useRef<number>(0);
  const openRef = useRef(open);
  const lambdaRef = useRef(lambda);
  const initiallyOpenRef = useRef(open);
  const notifiedParentRef = useRef<boolean>(false);
  const activeChildCountRef = useRef<number>(0);

  openRef.current = open;
  lambdaRef.current = lambda;

  const setParentAnimating = (active: boolean) => {
    if (active === notifiedParentRef.current) return;
    notifiedParentRef.current = active;
    if (active) {
      parentCoordRef.current?.beginChildAnimation();
    } else {
      parentCoordRef.current?.endChildAnimation();
    }
  };

  const stopRaf = () => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
  };

  const snapOpen = (height: number) => {
    stopRaf();
    currentHeightRef.current = height;
    targetHeightRef.current = height;
    const outer = outerRef.current;
    if (outer) {
      outer.style.height = "";
      outer.style.overflow = "";
      outer.style.opacity = "";
    }
    setParentAnimating(false);
  };

  const snapClosedAndUnmount = () => {
    stopRaf();
    currentHeightRef.current = 0;
    targetHeightRef.current = 0;
    const outer = outerRef.current;
    if (outer) {
      // Keep collapsed & invisible until React unmounts on setKeepMounted(false)
      // so the closing block never flashes back to auto height on its final frame.
      outer.style.height = "0px";
      outer.style.overflow = "hidden";
      outer.style.opacity = "0";
    }
    setParentAnimating(false);
    setKeepMounted(false);
  };

  const coord = useMemo<SmoothHeightCoord>(
    () => ({
      beginChildAnimation: () => {
        activeChildCountRef.current += 1;
        parentCoordRef.current?.beginChildAnimation();
        // When open, yield to the child collapse so parent stays height:auto and tracks 1:1.
        if (activeChildCountRef.current === 1 && openRef.current) {
          const inner = innerRef.current;
          snapOpen(inner ? inner.getBoundingClientRect().height : (currentHeightRef.current ?? 0));
        }
      },
      endChildAnimation: () => {
        activeChildCountRef.current = Math.max(0, activeChildCountRef.current - 1);
        parentCoordRef.current?.endChildAnimation();
        if (activeChildCountRef.current === 0 && openRef.current) {
          const inner = innerRef.current;
          if (inner) {
            const rect = inner.getBoundingClientRect();
            prevWidthRef.current = rect.width;
            currentHeightRef.current = rect.height;
            targetHeightRef.current = rect.height;
          }
        }
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const startCollapseRaf = () => {
    setParentAnimating(true);
    if (rafIdRef.current !== null) return;
    lastTsRef.current = performance.now();

    const step = (now: number) => {
      rafIdRef.current = null;
      const outer = outerRef.current;
      if (!outer || prefersReducedMotion()) {
        if (openRef.current) {
          snapOpen(targetHeightRef.current);
        } else {
          snapClosedAndUnmount();
        }
        return;
      }

      if (activeChildCountRef.current > 0 && openRef.current) {
        const inner = innerRef.current;
        snapOpen(inner ? inner.getBoundingClientRect().height : targetHeightRef.current);
        return;
      }

      const dtSec = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;

      const curr = currentHeightRef.current ?? targetHeightRef.current;
      const target = targetHeightRef.current;
      const res = stepSmoothHeight(curr, target, dtSec, lambdaRef.current);

      if (res.settled) {
        if (openRef.current) {
          snapOpen(target);
        } else {
          snapClosedAndUnmount();
        }
        return;
      }

      currentHeightRef.current = res.height;
      outer.style.height = `${res.height.toFixed(2)}px`;
      if (!openRef.current) {
        const denom = Math.max(1, startCloseHeightRef.current);
        const progress = Math.max(0, Math.min(1, res.height / denom));
        // Ease-out opacity curve (progress^0.55) keeps text gently legible while collapsing
        // instead of vanishing abruptly on the first 2-3 frames of exponential height decay.
        outer.style.opacity = Math.pow(progress, 0.55).toFixed(3);
      } else {
        const denom = Math.max(1, Math.min(36, target));
        const op = Math.min(1, res.height / denom);
        outer.style.opacity = op >= 1 ? "" : op.toFixed(3);
      }

      rafIdRef.current = window.requestAnimationFrame(step);
    };

    rafIdRef.current = window.requestAnimationFrame(step);
  };

  useLayoutEffect(() => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) {
      if (!open) {
        currentHeightRef.current = 0;
        setParentAnimating(false);
      }
      return;
    }

    const rect = inner.getBoundingClientRect();
    const measured = rect.height;
    prevWidthRef.current = rect.width;

    if (initiallyOpenRef.current) {
      initiallyOpenRef.current = false;
      if (open) {
        snapOpen(measured);
        return;
      }
    }

    if (prefersReducedMotion()) {
      if (open) {
        snapOpen(measured);
      } else {
        snapClosedAndUnmount();
      }
      return;
    }

    if (open) {
      const startH = currentHeightRef.current ?? 0;
      if (Math.abs(measured - startH) <= HEIGHT_SETTLE_EPSILON) {
        snapOpen(measured);
        return;
      }
      currentHeightRef.current = startH;
      targetHeightRef.current = measured;
      outer.style.height = `${startH.toFixed(2)}px`;
      outer.style.overflow = "hidden";
      const denom = Math.max(1, Math.min(36, measured));
      const initialOp = Math.min(1, startH / denom);
      outer.style.opacity = initialOp >= 1 ? "" : initialOp.toFixed(3);
      startCollapseRaf();
    } else {
      const startH = currentHeightRef.current ?? measured;
      if (startH <= HEIGHT_SETTLE_EPSILON) {
        snapClosedAndUnmount();
        return;
      }
      currentHeightRef.current = startH;
      startCloseHeightRef.current = startH;
      targetHeightRef.current = 0;
      outer.style.height = `${startH.toFixed(2)}px`;
      outer.style.overflow = "hidden";
      startCollapseRaf();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, keepMounted]);

  useEffect(() => {
    const inner = innerRef.current;
    const outer = outerRef.current;
    if (!keepMounted || !inner || !outer || typeof ResizeObserver === "undefined") return;

    const ro = new ResizeObserver(() => {
      if (!openRef.current) return;
      const rect = inner.getBoundingClientRect();
      if (activeChildCountRef.current > 0) {
        prevWidthRef.current = rect.width;
        currentHeightRef.current = rect.height;
        targetHeightRef.current = rect.height;
        return;
      }
      if (prefersReducedMotion() || isWidthReflow(prevWidthRef.current, rect.width)) {
        prevWidthRef.current = rect.width;
        snapOpen(rect.height);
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
      startCollapseRaf();
    });

    ro.observe(inner);
    return () => {
      ro.disconnect();
      stopRaf();
      setParentAnimating(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keepMounted]);

  useEffect(() => {
    return () => {
      stopRaf();
      setParentAnimating(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!open && !keepMounted) return null;

  return (
    <SmoothHeightCoordContext.Provider value={coord}>
      <div ref={outerRef} className={className}>
        <div ref={innerRef} className="flow-root">
          {children}
        </div>
      </div>
    </SmoothHeightCoordContext.Provider>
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
