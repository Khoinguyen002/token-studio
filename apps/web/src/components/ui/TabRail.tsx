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
    const ro = new ResizeObserver(syncEdges);
    ro.observe(el);
    return () => ro.disconnect();
  }, [syncEdges]);

  useEffect(() => {
    const rail = railRef.current;
    if (!rail) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior: ScrollBehavior = !centeredRef.current || reduced ? "auto" : "smooth";
    centeredRef.current = true;
    rail
      .querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ behavior, inline: "center", block: "nearest" });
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
        onWheel={(e) => {
          // Wheel dọc -> cuộn ngang; trackpad ngang thì để native.
          const el = e.currentTarget;
          if (el.scrollWidth <= el.clientWidth) return;
          if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
          el.scrollLeft += e.deltaY;
        }}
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
          "cursor-grab select-none active:cursor-grabbing",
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
      {showEdgeFade && edges.left && (
        <div
          className={cn(
            "pointer-events-none absolute inset-y-0 left-0 z-10 w-8 bg-gradient-to-r to-transparent",
            fadeFrom,
          )}
        />
      )}
      {showEdgeFade && edges.right && (
        <div
          className={cn(
            "pointer-events-none absolute inset-y-0 right-0 z-10 w-8 bg-gradient-to-l to-transparent",
            fadeFrom,
          )}
        />
      )}
    </div>
  );
}