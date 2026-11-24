import {
  AnimatePresence,
  motion,
  useDragControls,
  useMotionValue,
  useTransform,
} from "motion/react";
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
  /**
   * Mobile sheet height: "fit" hugs content up to the available space,
   * "full" fills everything below the app header (big modals).
   */
  mobileSize?: "fit" | "full";
  /** Stacking class, e.g. "z-[80]" for previews stacked over other modals. */
  zIndexClass?: string;
  backdropClassName?: string;
}

/**
 * iOS sheet curve (Ionic/vaul): 500ms cubic-bezier(0.32, 0.72, 0, 1).
 * Same engine HeroUI uses (Motion / framer-motion): AnimatePresence for
 * enter/exit, drag controls + velocity-aware dismiss for the gesture.
 */
const EASE_IOS: [number, number, number, number] = [0.32, 0.72, 0, 1];
const SHEET_SECONDS = 0.5;
/** Release past this offset (px) dismisses the sheet. */
const DRAG_DISMISS_PX = 80;
/** …or a downward flick faster than this (px/s) dismisses it (vaul-style). */
const DRAG_DISMISS_VELOCITY = 500;
/**
 * Mobile sheets stop below the chat header (h-11 + 1px border) plus the
 * device safe-area top, so the header stays visible above the sheet.
 */
const HEADER_SPARE = "pt-[calc(45px+env(safe-area-inset-top,0px))]";

/**
 * Single modal core for the whole app (same idea as ui/Button): one
 * enter/exit animation, one backdrop, one escape/backdrop-dismiss path.
 * Mobile (< sm) panels rise from the bottom like iOS sheets; the grabber
 * starts a Motion drag (damped upwards, free downwards), release snaps
 * back with a velocity-preserving spring or dismisses on distance/flick.
 * Backdrop dimming tracks drag progress. Desktop keeps a centered
 * scale/fade card. Portaled to body so stacking never depends on the
 * caller's subtree. Blur is desktop-only (GPU-expensive full-screen on phones).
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
  const [isDesktop, setIsDesktop] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(min-width: 640px)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 640px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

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

  const y = useMotionValue(0);
  const dragControls = useDragControls();
  // Dim the backdrop as the sheet is dragged down (vaul-style progress link).
  const dimOpacity = useTransform(y, [0, 400], [1, 0.35]);

  const sheet = variant === "dialog";
  const full = sheet && mobileSize === "full";
  const mobile = !isDesktop;

  const panelMotion = mobile
    ? {
        initial: { y: "100%" },
        animate: { y: 0 },
        exit: { y: "100%" },
        transition: { duration: SHEET_SECONDS, ease: EASE_IOS },
      }
    : {
        initial: { opacity: 0, scale: 0.96, y: 8 },
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: { opacity: 0, scale: 0.96, y: 8 },
        transition: { duration: 0.2, ease: "easeOut" as const },
      };

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: mobile ? SHEET_SECONDS : 0.2 }}
          className={`app-viewport-fixed ${zIndexClass} flex items-end justify-center p-0 sm:items-center ${
            sheet ? `${HEADER_SPARE} sm:p-4` : "sm:p-8"
          }`}
        >
          <motion.div
            style={{ opacity: dimOpacity }}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) {
                guardClickAfterDismiss();
                onClose();
              }
            }}
            className={`absolute inset-0 ${backdropClassName}`}
          />
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            style={{ y }}
            {...panelMotion}
            drag={mobile ? "y" : false}
            dragListener={false}
            dragControls={dragControls}
            dragConstraints={{ top: 0, bottom: 4000 }}
            dragElastic={{ top: 0.08, bottom: 0 }}
            dragMomentum={false}
            dragTransition={{ bounceStiffness: 400, bounceDamping: 40 }}
            onDragEnd={(_e, info) => {
              if (info.offset.y > DRAG_DISMISS_PX || info.velocity.y > DRAG_DISMISS_VELOCITY) {
                onClose();
              }
            }}
            className={[
              "relative",
              sheet
                ? `w-full rounded-t-2xl sm:rounded-2xl pb-[env(safe-area-inset-bottom,0px)] sm:pb-0 ${
                    full ? "h-full" : "max-h-full"
                  }`
                : "w-full h-full rounded-none bg-black/85 p-3 pb-[max(0.75rem,env(safe-area-inset-bottom,0px))] sm:w-auto sm:h-auto sm:bg-transparent sm:p-0",
              panelClassName,
            ].join(" ")}
          >
            <div
              className="sm:hidden shrink-0 flex justify-center pt-2.5 pb-2.5 cursor-grab active:cursor-grabbing touch-none select-none"
              onPointerDown={(e) => dragControls.start(e)}
              aria-label="Drag down to close"
            >
              <div className="h-1 w-9 rounded-full bg-white/20" />
            </div>
            {children}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
