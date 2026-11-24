import { useEffect, useState, type ReactNode } from "react";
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
  /** Stacking class, e.g. "z-[80]" for previews stacked over other modals. */
  zIndexClass?: string;
  backdropClassName?: string;
}

const EXIT_DURATION_MS = 250;

/**
 * Single modal core for the whole app (same idea as ui/Button): one
 * enter/exit animation, one backdrop, one escape/backdrop-dismiss path.
 * Mobile (< sm) panels rise from the bottom like iOS sheets (grabber +
 * safe-area padding); desktop keeps the centered scale/fade card.
 * Portaled to body so stacking never depends on the caller's subtree.
 */
export function ModalShell({
  open,
  onClose,
  ariaLabel,
  panelClassName,
  children,
  variant = "dialog",
  zIndexClass = "z-50",
  backdropClassName = "bg-black/60 backdrop-blur-sm",
}: ModalShellProps) {
  const [rendered, setRendered] = useState(open);
  const [visible, setVisible] = useState(false);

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

  return createPortal(
    <div
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          guardClickAfterDismiss();
          onClose();
        }
      }}
      className={`app-viewport-fixed ${zIndexClass} flex items-end justify-center p-0 sm:items-center ${
        sheet ? "sm:p-4" : "sm:p-8"
      } ${backdropClassName} transition-opacity duration-200 ease-out ${
        visible ? "opacity-100" : "opacity-0 pointer-events-none"
      }`}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        className={[
          "transition-[transform,opacity] duration-250 ease-[cubic-bezier(0.16,1,0.3,1)] sm:duration-200 will-change-transform",
          sheet
            ? "w-full max-h-[92dvh] rounded-t-2xl sm:rounded-2xl pb-[env(safe-area-inset-bottom,0px)] sm:pb-0"
            : "w-full h-full rounded-none bg-black/85 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:w-auto sm:h-auto sm:bg-transparent sm:p-0",
          visible
            ? "opacity-100 translate-y-0 sm:scale-100"
            : "opacity-0 translate-y-full sm:translate-y-2 sm:scale-[0.96]",
          panelClassName,
        ].join(" ")}
      >
        {sheet && (
          <div className="sm:hidden shrink-0 flex justify-center pt-2 pb-1">
            <div className="h-1 w-9 rounded-full bg-white/20" />
          </div>
        )}
        {children}
      </div>
    </div>,
    document.body,
  );
}
