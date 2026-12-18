import { animate, motion, useMotionValue } from "motion/react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type HTMLAttributes,
  type RefObject,
} from "react";
import { cn } from "../../lib/cn";
import {
  computeIndicatorRect,
  isSameIndicatorRect,
  shouldAnimateIndicatorTransition,
  type IndicatorRect,
} from "./tab-indicator-math";

export type TabIndicatorMode = "pill" | "underline" | "none";

export const TAB_INDICATOR_CONTAINER_CLASS =
  "relative isolate [&>*:not([data-tab-indicator])]:relative [&>*:not([data-tab-indicator])]:z-[1]";

const TAB_INDICATOR_SPRING = {
  type: "spring" as const,
  stiffness: 460,
  damping: 34,
  mass: 0.85,
};

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface SlidingTabIndicatorProps {
  containerRef: RefObject<HTMLElement | null>;
  activeKey?: string | number | null;
  mode?: TabIndicatorMode;
  activeSelector?: string;
  className?: string;
}

/**
 * Spring-driven sliding indicator measured in the container's padding-box coordinates.
 * Jumps synchronously on first placement / resize / reduced-motion and smoothly
 * interpolates (inheriting velocity on rapid tab switches) when the active tab changes.
 */
export function SlidingTabIndicator({
  containerRef,
  activeKey,
  mode = "pill",
  activeSelector = '[aria-selected="true"]',
  className,
}: SlidingTabIndicatorProps) {
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const width = useMotionValue(0);
  const height = useMotionValue(0);
  const opacity = useMotionValue(0);

  const indicatorRef = useRef<HTMLDivElement | null>(null);
  const positionedRef = useRef(false);
  const lastActiveElRef = useRef<HTMLElement | null>(null);
  const lastActiveKeyRef = useRef<string | number | null | undefined>(activeKey);
  const lastTargetRef = useRef<IndicatorRect | null>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  const observedElRef = useRef<HTMLElement | null>(null);

  const jumpTo = useCallback(
    (rect: IndicatorRect) => {
      x.jump(rect.x);
      width.jump(rect.width);
      if (mode === "pill") {
        y.jump(rect.y);
        height.jump(rect.height);
      }
      opacity.jump(1);

      const el = indicatorRef.current;
      if (el) {
        el.style.transform =
          mode === "underline"
            ? `translateX(${rect.x}px)`
            : `translateX(${rect.x}px) translateY(${rect.y}px)`;
        el.style.width = `${rect.width}px`;
        if (mode === "pill") {
          el.style.height = `${rect.height}px`;
        }
        el.style.opacity = "1";
      }
    },
    [height, mode, opacity, width, x, y],
  );

  const animateTo = useCallback(
    (rect: IndicatorRect) => {
      if (opacity.get() < 1) {
        opacity.jump(1);
        if (indicatorRef.current) {
          indicatorRef.current.style.opacity = "1";
        }
      }
      animate(x, rect.x, TAB_INDICATOR_SPRING);
      animate(width, rect.width, TAB_INDICATOR_SPRING);
      if (mode === "pill") {
        animate(y, rect.y, TAB_INDICATOR_SPRING);
        animate(height, rect.height, TAB_INDICATOR_SPRING);
      }
    },
    [height, mode, opacity, width, x, y],
  );

  const syncIndicator = useCallback(
    (reason: "render" | "resize") => {
      if (mode === "none") return;
      const container = containerRef.current;
      if (!container) return;

      const activeEl = container.querySelector<HTMLElement>(activeSelector);

      const ro = roRef.current;
      if (observedElRef.current !== activeEl) {
        if (ro && observedElRef.current) {
          ro.unobserve(observedElRef.current);
        }
        if (ro && activeEl) {
          ro.observe(activeEl);
        }
        observedElRef.current = activeEl;
      }

      if (!activeEl) {
        x.stop();
        y.stop();
        width.stop();
        height.stop();
        opacity.jump(0);
        if (indicatorRef.current) {
          indicatorRef.current.style.opacity = "0";
        }
        positionedRef.current = false;
        lastActiveElRef.current = null;
        lastActiveKeyRef.current = activeKey;
        lastTargetRef.current = null;
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const tabRect = activeEl.getBoundingClientRect();
      const nextRect = computeIndicatorRect(
        {
          rect: {
            left: containerRect.left,
            top: containerRect.top,
            width: containerRect.width,
            height: containerRect.height,
          },
          offsetWidth: container.offsetWidth,
          offsetHeight: container.offsetHeight,
          clientLeft: container.clientLeft,
          clientTop: container.clientTop,
          scrollLeft: container.scrollLeft,
          scrollTop: container.scrollTop,
        },
        {
          left: tabRect.left,
          top: tabRect.top,
          width: tabRect.width,
          height: tabRect.height,
        },
      );

      if (!nextRect) {
        if (positionedRef.current) {
          x.stop();
          y.stop();
          width.stop();
          height.stop();
          opacity.jump(0);
          if (indicatorRef.current) {
            indicatorRef.current.style.opacity = "0";
          }
          positionedRef.current = false;
          lastActiveElRef.current = null;
          lastTargetRef.current = null;
        }
        return;
      }

      const wasPositioned = positionedRef.current;
      const prevEl = lastActiveElRef.current;
      const prevKey = lastActiveKeyRef.current;
      const tabChanged =
        wasPositioned &&
        (prevEl !== activeEl || (activeKey !== undefined && prevKey !== activeKey));

      positionedRef.current = true;
      lastActiveElRef.current = activeEl;
      lastActiveKeyRef.current = activeKey;

      if (
        wasPositioned &&
        !tabChanged &&
        isSameIndicatorRect(lastTargetRef.current, nextRect)
      ) {
        return;
      }

      lastTargetRef.current = nextRect;

      const inFlight =
        x.isAnimating() ||
        width.isAnimating() ||
        (mode === "pill" && (y.isAnimating() || height.isAnimating()));

      const action = shouldAnimateIndicatorTransition({
        wasPositioned,
        tabChanged,
        reason,
        reducedMotion: prefersReducedMotion(),
        inFlight,
      });

      if (action === "animate") {
        animateTo(nextRect);
      } else {
        jumpTo(nextRect);
      }
    },
    [
      activeKey,
      activeSelector,
      animateTo,
      containerRef,
      height,
      jumpTo,
      mode,
      opacity,
      width,
      x,
      y,
    ],
  );

  const syncIndicatorRef = useRef(syncIndicator);
  syncIndicatorRef.current = syncIndicator;

  useLayoutEffect(() => {
    syncIndicator("render");
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container || mode === "none") return;

    const ro = new ResizeObserver(() => {
      syncIndicatorRef.current("resize");
    });
    roRef.current = ro;
    ro.observe(container);
    if (observedElRef.current) {
      ro.observe(observedElRef.current);
    }

    let cancelled = false;
    void document.fonts?.ready?.then(() => {
      if (!cancelled) {
        syncIndicatorRef.current("resize");
      }
    });

    return () => {
      cancelled = true;
      ro.disconnect();
      roRef.current = null;
      observedElRef.current = null;
      x.stop();
      y.stop();
      width.stop();
      height.stop();
      opacity.stop();
    };
  }, [containerRef, height, mode, opacity, width, x, y]);

  if (mode === "none") {
    return null;
  }

  const defaultVisualClass =
    mode === "underline"
      ? "h-[2px] bg-amber-400"
      : "rounded-full bg-agy-elevated shadow-xs";

  return (
    <motion.div
      ref={indicatorRef}
      data-tab-indicator=""
      aria-hidden="true"
      style={
        mode === "underline"
          ? { x, width, opacity }
          : { x, y, width, height, opacity }
      }
      className={cn(
        "pointer-events-none absolute left-0 will-change-transform",
        mode === "underline" ? "bottom-0 z-20" : "top-0 z-0",
        className ?? defaultVisualClass,
      )}
    />
  );
}

export interface SlidingTabListProps extends HTMLAttributes<HTMLDivElement> {
  activeKey?: string | number | null;
  indicator?: TabIndicatorMode;
  indicatorClassName?: string;
  activeSelector?: string;
}

export const SlidingTabList = forwardRef<HTMLDivElement, SlidingTabListProps>(
  function SlidingTabList(
    {
      activeKey,
      indicator = "pill",
      indicatorClassName,
      activeSelector,
      className,
      children,
      ...rest
    },
    forwardedRef,
  ) {
    const innerRef = useRef<HTMLDivElement | null>(null);

    const setRefs = useCallback(
      (node: HTMLDivElement | null) => {
        innerRef.current = node;
        if (typeof forwardedRef === "function") {
          forwardedRef(node);
        } else if (forwardedRef) {
          forwardedRef.current = node;
        }
      },
      [forwardedRef],
    );

    return (
      <div
        ref={setRefs}
        className={cn(
          indicator !== "none" && TAB_INDICATOR_CONTAINER_CLASS,
          className,
        )}
        {...rest}
      >
        {indicator !== "none" && (
          <SlidingTabIndicator
            containerRef={innerRef}
            activeKey={activeKey}
            mode={indicator}
            activeSelector={activeSelector}
            className={indicatorClassName}
          />
        )}
        {children}
      </div>
    );
  },
);
