import { useEffect, useRef, useState } from "react";

interface ResizeHandleProps {
  orientation?: "vertical";
  ariaLabel: string;
  value?: number;
  min?: number;
  max?: number;
  onResize: (deltaX: number) => void;
  onReset?: () => void;
  onDraggingChange?: (dragging: boolean) => void;
}

export function ResizeHandle({
  ariaLabel,
  value,
  min,
  max,
  onResize,
  onReset,
  onDraggingChange,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const lastXRef = useRef(0);
  const pointerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (pointerRef.current === null) return;
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
  }, []);

  const endDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (pointerRef.current !== e.pointerId) return;
    pointerRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    document.body.style.userSelect = "";
    document.body.style.cursor = "";
    setDragging(false);
    onDraggingChange?.(false);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onResize(e.shiftKey ? -32 : -8);
        else if (e.key === "ArrowRight") onResize(e.shiftKey ? 32 : 8);
        else if (e.key === "Home") onReset?.();
        else return;
        e.preventDefault();
      }}
      title="Drag to resize (double-click to reset)"
      onDoubleClick={onReset}
      onPointerDown={(e) => {
        if (pointerRef.current !== null) return;
        e.preventDefault();
        pointerRef.current = e.pointerId;
        lastXRef.current = e.clientX;
        setDragging(true);
        onDraggingChange?.(true);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "col-resize";
        (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (pointerRef.current !== e.pointerId) return;
        const delta = e.clientX - lastXRef.current;
        if (delta !== 0) {
          lastXRef.current = e.clientX;
          onResize(delta);
        }
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      className="group relative w-0 shrink-0 z-20 select-none"
    >
      {/* Wide 8px invisible hit zone centered on the seam */}
      <div className="absolute inset-y-0 -left-1 w-2 touch-none cursor-col-resize flex items-center justify-center">
        <div
          className={`h-full w-[2px] origin-center transition-[transform,background-color] duration-150 ${
            dragging
              ? "scale-x-100 bg-amber-400/80"
              : "scale-x-50 bg-white/[0.08] group-hover:scale-x-100 group-hover:bg-amber-400/55 group-focus-visible:scale-x-100 group-focus-visible:bg-amber-400/70"
          }`}
        />
      </div>
    </div>
  );
}
