import { useRef, useState } from "react";

interface ResizeHandleProps {
  orientation?: "vertical";
  ariaLabel: string;
  onResize: (deltaX: number) => void;
  onReset?: () => void;
  onDraggingChange?: (dragging: boolean) => void;
}

export function ResizeHandle({
  ariaLabel,
  onResize,
  onReset,
  onDraggingChange,
}: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const lastXRef = useRef(0);

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={ariaLabel}
      title="Drag to resize (double-click to reset)"
      onDoubleClick={onReset}
      onPointerDown={(e) => {
        e.preventDefault();
        lastXRef.current = e.clientX;
        setDragging(true);
        onDraggingChange?.(true);
        document.body.style.userSelect = "none";
        document.body.style.cursor = "col-resize";
        (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!dragging) return;
        const delta = e.clientX - lastXRef.current;
        if (delta !== 0) {
          lastXRef.current = e.clientX;
          onResize(delta);
        }
      }}
      onPointerUp={(e) => {
        if (!dragging) return;
        setDragging(false);
        onDraggingChange?.(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
        try {
          (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
        } catch {
          // ignore
        }
      }}
      onPointerCancel={() => {
        if (!dragging) return;
        setDragging(false);
        onDraggingChange?.(false);
        document.body.style.userSelect = "";
        document.body.style.cursor = "";
      }}
      className="group relative w-0 shrink-0 z-20 select-none"
    >
      {/* Wide 8px invisible hit zone centered on the seam */}
      <div className="absolute inset-y-0 -left-1 w-2 cursor-col-resize flex items-center justify-center">
        <div
          className={`h-full transition-colors duration-150 ${
            dragging
              ? "w-[2px] bg-amber-400/80"
              : "w-[1px] bg-white/[0.08] group-hover:w-[2px] group-hover:bg-amber-400/55"
          }`}
        />
      </div>
    </div>
  );
}
