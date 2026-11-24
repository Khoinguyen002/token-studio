import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { guardClickAfterDismiss } from "../lib/click-guard";

interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  ariaLabel: string;
  /**
   * Desktop (>= sm) chrome: max-width/height, background, border, shadow.
   * Mobile geometry (sheet width/height/radius) is owned by the core, so
   * keep width/max-width/height caps here `sm:`-prefixed to avoid
   * unprefixed conflicts (cn is a plain join, no tailwind-merge).
   */
  panelClassName: string;
  children: ReactNode;
  /**
   * dialog     — centered card on desktop, iOS-style bottom sheet on mobile.
   * fullscreen — lightbox: contained center on desktop, edge-to-edge
   *              slide-up on mobile (image preview).
   */
  variant?: "dialog" | "fullscreen";
  /**
   * Mobile sheet height: "fit" hugs content up to the available space,
   * "full" fills everything below the app header (big modals).
   */
  mobileSize?: "fit" | "full";
  /** Stacking class, e.g. "z-[80]" for previews stacked over other modals. */
  zIndexClass?: string;
  backdropClassName?: string;
}

const EXIT_DURATION_MS = 250;
/** Drag-down distance (px) past which releasing dismisses the sheet. */
const DRAG_DISMISS_PX = 80;
/**
 * Mobile sheets stop below the chat header (h-11 + 1px border) plus the
 * device safe-area top, so the header stays visible above the sheet.
 */
const HEADER_SPARE = "pt-[calc(45px+env(safe-area-inset-top,0px))]";

/**
 * Single modal core for the whole app (same idea as ui/Button): one
 * enter/exit animation, one backdrop, one escape/backdrop-dismiss path.
 * Mobile (< sm) panels rise from the bottom like iOS sheets: grabber +
 * safe-area padding, drag the grabber down to dismiss, slide down on exit.
 * Desktop keeps the centered scale/fade card. Portaled to body so stacking
 * never depends on the caller's subtree.
 *
 * Perf notes: Tailwind v4 animates the individual `translate`/`scale`
 * properties, so the transition list and will-change must name them
 * (otherwise frames repaint instead of compositing). Dragging writes
 * straight to the panel's inline style via ref — zero React re-renders
 * per pointermove, so heavy modal bodies never re-render mid-gesture.
 * Backdrop blur is desktop-only; full-screen blur is GPU-expensive on phones.
 */
export function ModalShell({
  open,
  onClose,
  ariaLabel,
  panelClassName,
  children,
  variant = "dialog",
  mobileSize = "fit",
  zIndexClass = "z-50",
  backdropClassName = "bg-black/60 sm:backdrop-blur-sm",
}: ModalShellProps) {
  const [rendered, setRendered] = useState(open);
  const [visible, setVisible] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const dragStartY = useRef<number | null>(null);
  const dragDy = useRef(0);

  useEffect(() => {
    if (open) {
      setRendered(true);
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setVisible(true);
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    setVisible(false);
    dragStartY.current = null;
    dragDy.current = 0;
    const el = panelRef.current;
    if (el) {
      el.style.transition = "";
      el.style.transform = "";
    }
    const timer = window.setTimeout(() => {
      setRendered(false);
    }, EXIT_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!rendered || typeof document === "undefined") return null;

  const sheet = variant === "dialog";
  const full = sheet && mobileSize === "full";

  const onHandleDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    dragStartY.current = e.clientY;
    dragDy.current = 0;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onHandleMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dragStartY.current === null) return;
    dragDy.current = Math.max(0, e.clientY - dragStartY.current);
    const el = panelRef.current;
    if (el) {
      el.style.transition = "none";
      el.style.transform = `translateY(${dragDy.current}px)`;
    }
  };
  const onHandleUp = () => {
    if (dragStartY.current === null) return;
    const dy = dragDy.current;
    dragStartY.current = null;
    dragDy.current = 0;
    const el = panelRef.current;
    if (el) {
      // Clearing inline styles lets the CSS transition run from the dragged
      // position to either rest (0) or the exit slide (translate-y-full).
      el.style.transition = "";
      el.style.transform = "";
    }
    if (dy > DRAG_DISMISS_PX) onClose();
  };

  return createPortal(
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          guardClickAfterDismiss();
          onClose();
        }
      }}
      className={`app-viewport-fixed ${zIndexClass} flex items-end justify-center p-0 sm:items-center ${
        sheet ? `${HEADER_SPARE} sm:p-4` : "sm:p-8"
      } ${backdropClassName} transition-opacity duration-200 ease-out ${
        visible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={[
          "transition-[translate,scale,transform,opacity] duration-250 ease-[cubic-bezier(0.16,1,0.3,1)] sm:duration-200 will-change-[transform,translate,scale,opacity]",
          sheet
            ? `w-full rounded-t-2xl sm:rounded-2xl pb-[env(safe-area-inset-bottom,0px)] sm:pb-0 ${
                full ? "h-full" : "max-h-full"
              }`
            : "w-full h-full rounded-none bg-black/85 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:w-auto sm:h-auto sm:bg-transparent sm:p-0",
          visible
            ? "opacity-100 translate-y-0 sm:scale-100"
            : "opacity-0 translate-y-full sm:translate-y-2 sm:scale-[0.96]",
          panelClassName,
        ].join(" ")}
      >
        <div
          className="sm:hidden shrink-0 flex justify-center pt-2.5 pb-2.5 cursor-grab active:cursor-grabbing touch-none select-none"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
          aria-label="Drag down to close"
        >
          <div className="h-1 w-9 rounded-full bg-white/20" />
        </div>
        {children}
      </div>
    </div>,
    document.body,
  );
}
