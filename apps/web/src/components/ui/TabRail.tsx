import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { cn } from "../../lib/cn";
import {
  SlidingTabIndicator,
  TAB_INDICATOR_CONTAINER_CLASS,
  type TabIndicatorMode,
} from "./SlidingTabIndicator";

interface TabRailProps {
  ariaLabel: string;
  /** Đổi giá trị này khi muốn kéo tab đang active (aria-selected) vào giữa khung nhìn. */
  centerKey: string | null | undefined;
  role?: string;
  className?: string;
  /** Kiểu active indicator trượt mượt ("pill" mặc định, "underline", hoặc "none"). */
  indicator?: TabIndicatorMode;
  indicatorClassName?: string;
  /** Gradient mờ hai mép để báo còn tab bị khuất. */
  showEdgeFade?: boolean;
  fadeFrom?: string;
  children: ReactNode;
}

/**
 * Dải tab kiểu slider (đồng bộ với rail của SettingsModal): kéo bằng chuột,
 * vuốt bằng cảm ứng, lăn wheel để cuộn ngang. Không có scrollbar nên mép trái/phải
 * được phủ gradient mờ để thấy là còn tab phía sau.
 */
export function TabRail({
  ariaLabel,
  centerKey,
  role,
  className,
  indicator = "pill",
  indicatorClassName,
  showEdgeFade = true,
  fadeFrom = "from-agy-sidebar",
  children,
}: TabRailProps) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef({ down: false, moved: false, startX: 0, startLeft: 0 });
  const centeredRef = useRef(false);
  const [edges, setEdges] = useState({ left: false, right: false });

  const syncEdges = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const left = el.scrollLeft > 4;
    const right = max > 4 && el.scrollLeft < max - 4;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  }, []);

  // Tab mở/đóng làm scrollWidth đổi mà không có resize event -> đo lại mỗi render.
  useLayoutEffect(syncEdges);

  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    // React delegates wheel passively. Cancel native vertical scrolling only while the rail moves.
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * el.clientWidth : e.deltaY;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0 || (delta < 0 ? el.scrollLeft <= 0 : el.scrollLeft >= max)) return;
      e.preventDefault();
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    const ro = new ResizeObserver(syncEdges);
    ro.observe(el);
    return () => {
      el.removeEventListener("wheel", onWheel);
      ro.disconnect();
    };
  }, [syncEdges]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = !centeredRef.current || reduced ? "auto" : "smooth";
    centeredRef.current = true;
    const activeTab = rail.querySelector<HTMLElement>('[aria-selected="true"]');
    if (activeTab) {
      rail.scrollTo({
        left: Math.max(0, activeTab.offsetLeft - (rail.clientWidth - activeTab.clientWidth) / 2),
        behavior,
      });
    }
    syncEdges();
  }, [centerKey, syncEdges]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" || e.button !== 0) return;
    const el = railRef.current;
    if (!el || el.scrollWidth <= el.clientWidth + 1) return;
    dragRef.current = { down: true, moved: false, startX: e.clientX, startLeft: el.scrollLeft };
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = dragRef.current;
    const el = railRef.current;
    if (!s.down || !el) return;
    const dx = e.clientX - s.startX;
    if (!s.moved && Math.abs(dx) < 5) return;
    if (!s.moved) {
      s.moved = true;
      el.setPointerCapture?.(e.pointerId);
    }
    el.scrollLeft = s.startLeft - dx;
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = railRef.current;
    dragRef.current.down = false;
    if (el?.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
  };

  return (
    <div className="relative min-w-0">
      <div
        ref={railRef}
        role={role}
        aria-label={ariaLabel}
        onScroll={syncEdges}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onPointerLeave={endDrag}
        onClickCapture={(e) => {
          // Nuốt click kết thúc cú kéo để không chọn nhầm tab.
          if (!dragRef.current.moved) return;
          dragRef.current.moved = false;
          e.preventDefault();
          e.stopPropagation();
        }}
        className={cn(
          "flex items-center flex-nowrap overflow-x-auto touch-pan-x overscroll-x-contain",
          "select-none",
          (edges.left || edges.right) && "cursor-grab active:cursor-grabbing",
          "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
          indicator !== "none" && TAB_INDICATOR_CONTAINER_CLASS,
          className,
        )}
      >
        {indicator !== "none" && (
          <SlidingTabIndicator
            containerRef={railRef}
            activeKey={centerKey}
            mode={indicator}
            className={indicatorClassName}
          />
        )}
        {children}
      </div>
      {showEdgeFade && (
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-y-0 left-0 z-10 w-8 bg-gradient-to-r to-transparent transition-opacity duration-200",
            edges.left ? "opacity-100" : "opacity-0",
            fadeFrom,
          )}
        />
      )}
      {showEdgeFade && (
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l to-transparent transition-opacity duration-200",
            edges.right ? "opacity-100" : "opacity-0",
            fadeFrom,
          )}
        />
      )}
    </div>
  );
}