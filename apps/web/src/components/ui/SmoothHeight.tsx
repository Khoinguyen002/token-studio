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
  const mountAnimatingRef = useRef<boolean>(false);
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
    mountAnimatingRef.current = false;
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
        // Only yield immediately if we are already settled (no in-flight height/mount RAF).
        // If we are mid-flight, keep our RAF running to chase the child smoothly until settled.
        if (
          activeChildCountRef.current === 1 &&
          rafIdRef.current === null &&
          !mountAnimatingRef.current &&
          (!outerRef.current || outerRef.current.style.height === "")
        ) {
          const inner = innerRef.current;
          if (inner) {
            const rect = inner.getBoundingClientRect();
            prevWidthRef.current = rect.width;
            currentHeightRef.current = rect.height;
            targetHeightRef.current = rect.height;
          }
        }
      },
      endChildAnimation: () => {
        activeChildCountRef.current = Math.max(0, activeChildCountRef.current - 1);
        parentCoordRef.current?.endChildAnimation();
        if (activeChildCountRef.current === 0 && rafIdRef.current === null) {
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
      const inner = innerRef.current;
      if (!outer || !enabledRef.current || prefersReducedMotion()) {
        stopAnimationAndSnap(targetHeightRef.current);
        return;
      }

      // If a child collapse is animating while we are still mid-flight, track the child's live
      // height smoothly instead of teleporting; once we converge within settle epsilon, release.
      if (activeChildCountRef.current > 0 && inner) {
        targetHeightRef.current = inner.getBoundingClientRect().height;
      }

      const dtSec = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;

      const curr = currentHeightRef.current ?? targetHeightRef.current;
      const target = targetHeightRef.current;
      const res = stepSmoothHeight(curr, target, dtSec, lambdaRef.current);

      if (res.settled) {
        if (inner) prevWidthRef.current = inner.getBoundingClientRect().width;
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
      mountAnimatingRef.current = true;
      mountFadingRef.current = true;
      outer.style.height = "0px";
      outer.style.overflow = "hidden";
      outer.style.opacity = "0";
      ensureRafRunning();
    } else {
      currentHeightRef.current = rect.height;
      mountAnimatingRef.current = false;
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

      // While a child collapse is animating: if we are already settled, passively track its height
      // (no double-smoothing); if we are mid-flight, only update target so our RAF converges cleanly.
      if (activeChildCountRef.current > 0) {
        if (rafIdRef.current !== null || mountAnimatingRef.current) {
          targetHeightRef.current = rect.height;
        } else {
          currentHeightRef.current = rect.height;
          targetHeightRef.current = rect.height;
        }
        return;
      }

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
      stopAnimationAndSnap(null);
    };
  }, [enabled]);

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
  const startCloseOpacityRef = useRef<number>(1);
  const startOpenHeightRef = useRef<number>(0);
  const startOpenOpacityRef = useRef<number>(0);
  const currentOpacityRef = useRef<number>(open ? 1 : 0);
  const openFadingRef = useRef<boolean>(false);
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
    currentOpacityRef.current = 1;
    openFadingRef.current = false;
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
    currentOpacityRef.current = 0;
    openFadingRef.current = false;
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
        // Only stay passive if we are already settled open (`rafId === null` & `height === ""`).
        // Never abort an in-flight open/close animation (prevents mid-flight teleports).
        if (
          activeChildCountRef.current === 1 &&
          openRef.current &&
          rafIdRef.current === null &&
          (!outerRef.current || outerRef.current.style.height === "")
        ) {
          const inner = innerRef.current;
          if (inner) {
            const rect = inner.getBoundingClientRect();
            prevWidthRef.current = rect.width;
            currentHeightRef.current = rect.height;
            targetHeightRef.current = rect.height;
          }
        }
      },
      endChildAnimation: () => {
        activeChildCountRef.current = Math.max(0, activeChildCountRef.current - 1);
        parentCoordRef.current?.endChildAnimation();
        if (activeChildCountRef.current === 0 && openRef.current && rafIdRef.current === null) {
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

  const startCollapseRaf = () => {
    setParentAnimating(true);
    if (rafIdRef.current !== null) return;
    lastTsRef.current = performance.now();

    const step = (now: number) => {
      rafIdRef.current = null;
      const outer = outerRef.current;
      const inner = innerRef.current;
      if (!outer || prefersReducedMotion()) {
        if (openRef.current) {
          snapOpen(targetHeightRef.current);
        } else {
          snapClosedAndUnmount();
        }
        return;
      }

      // If a child collapse is animating while we are still mid-flight opening, chase the child's
      // live height until settled instead of snapping/teleporting.
      if (activeChildCountRef.current > 0 && openRef.current && inner) {
        targetHeightRef.current = inner.getBoundingClientRect().height;
      }

      const dtSec = (now - lastTsRef.current) / 1000;
      lastTsRef.current = now;

      const curr = currentHeightRef.current ?? targetHeightRef.current;
      const target = targetHeightRef.current;
      const res = stepSmoothHeight(curr, target, dtSec, lambdaRef.current);

      if (res.settled) {
        if (openRef.current) {
          if (inner) prevWidthRef.current = inner.getBoundingClientRect().width;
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
        // Continuous ease-out opacity curve anchored to the starting opacity so mid-open
        // reversals never flash brighter and text stays legible while sliding shut.
        const nextOp = startCloseOpacityRef.current * Math.pow(progress, 0.55);
        currentOpacityRef.current = nextOp;
        outer.style.opacity = nextOp.toFixed(3);
      } else if (openFadingRef.current) {
        const span = Math.max(1, Math.min(36, Math.max(1, target - startOpenHeightRef.current)));
        const t = Math.max(0, Math.min(1, (res.height - startOpenHeightRef.current) / span));
        const nextOp = startOpenOpacityRef.current + (1 - startOpenOpacityRef.current) * t;
        currentOpacityRef.current = nextOp;
        if (nextOp >= 0.999) {
          openFadingRef.current = false;
          currentOpacityRef.current = 1;
          outer.style.opacity = "";
        } else {
          outer.style.opacity = nextOp.toFixed(3);
        }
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
        currentOpacityRef.current = 0;
        openFadingRef.current = false;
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
      if (Math.abs(measured - startH) <= HEIGHT_SETTLE_EPSILON && currentOpacityRef.current >= 0.999) {
        snapOpen(measured);
        return;
      }
      currentHeightRef.current = startH;
      targetHeightRef.current = measured;
      startOpenHeightRef.current = startH;
      startOpenOpacityRef.current = currentOpacityRef.current;
      openFadingRef.current = currentOpacityRef.current < 0.999;
      outer.style.height = `${startH.toFixed(2)}px`;
      outer.style.overflow = "hidden";
      if (openFadingRef.current) {
        outer.style.opacity = currentOpacityRef.current.toFixed(3);
      } else {
        outer.style.opacity = "";
      }
      startCollapseRaf();
    } else {
      const startH = currentHeightRef.current ?? measured;
      if (startH <= HEIGHT_SETTLE_EPSILON) {
        snapClosedAndUnmount();
        return;
      }
      currentHeightRef.current = startH;
      startCloseHeightRef.current = startH;
      startCloseOpacityRef.current = currentOpacityRef.current;
      openFadingRef.current = false;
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
      if (prefersReducedMotion() || isWidthReflow(prevWidthRef.current, rect.width)) {
        prevWidthRef.current = rect.width;
        snapOpen(rect.height);
        return;
      }

      if (activeChildCountRef.current > 0) {
        if (rafIdRef.current !== null) {
          targetHeightRef.current = rect.height;
        } else {
          currentHeightRef.current = rect.height;
          targetHeightRef.current = rect.height;
        }
        return;
      }

      if (rafIdRef.current === null) {
        const startH = currentHeightRef.current ?? rect.height;
        if (Math.abs(rect.height - startH) <= HEIGHT_SETTLE_EPSILON) {
          currentHeightRef.current = rect.height;
          targetHeightRef.current = rect.height;
          return;
        }
        currentHeightRef.current = startH;
        // Already-open RO growth must never dim opacity.
        openFadingRef.current = false;
        currentOpacityRef.current = 1;
        outer.style.height = `${startH.toFixed(2)}px`;
        outer.style.overflow = "hidden";
        outer.style.opacity = "";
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
      <div ref={outerRef} inert={!open} aria-hidden={!open || undefined} className={className}>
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
        inert={exiting}
        aria-hidden={exiting || undefined}
        style={{ transitionDuration: `${durationMs}ms` }}
        className={cn(
          "transition-opacity ease-out",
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
