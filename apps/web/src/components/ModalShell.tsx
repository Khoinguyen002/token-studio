import { AnimatePresence, animate, motion, useMotionValue, useTransform } from "motion/react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
 * AnimatePresence owns enter/exit; a custom touch gesture (below) owns the
 * drag so it can start anywhere on the sheet without stealing inner scrolling.
 */
const EASE_IOS: [number, number, number, number] = [0.32, 0.72, 0, 1];
const SHEET_SECONDS = 0.5;
/** Release past this offset (px) dismisses the sheet. */
const DRAG_DISMISS_PX = 80;
/** …or a downward flick faster than this (px/s) dismisses it (vaul-style). */
const DRAG_DISMISS_VELOCITY = 500;
/** A flick only counts once the sheet has moved this far (px). */
const DRAG_FLICK_MIN_PX = 24;
/**
 * Mobile sheets stop below the chat header (h-11 + 1px border) plus the
 * device safe-area top, so the header stays visible above the sheet.
 */
const HEADER_SPARE = "pt-[calc(45px+env(safe-area-inset-top,0px))]";

/**
 * Open-modal stack (bottom → top). Every shell is its own portal subtree, so
 * mount/toggle order == paint order: the last entry is the visible top sheet.
 * Only that sheet may answer Escape / swipe-down; the ones below stay inert
 * until they are on top again (fixes "Esc closed two modals at once").
 */
const openModalStack: string[] = [];

/**
 * Elements that own the touch gesture themselves: typing/selection targets and
 * an opt-out hook for nested interactive canvases.
 */
const GESTURE_OPT_OUT = "input, textarea, select, [contenteditable='true'], [data-sheet-no-drag]";

function isVerticallyScrollable(el: HTMLElement) {
  if (el.scrollHeight <= el.clientHeight + 1) return false;
  const { overflowY } = getComputedStyle(el);
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

/**
 * Single modal core for the whole app (same idea as ui/Button): one
 * enter/exit animation, one backdrop, one escape/backdrop-dismiss path.
 * Mobile (< sm) panels rise from the bottom like iOS sheets. The whole sheet —
 * not just the grabber — answers a downward swipe: the gesture only engages
 * once it is vertical, downward and every scroll container under the finger is
 * at its top, so inner lists/tabs keep scrolling normally. Backdrop dimming
 * tracks drag progress. Desktop keeps a centered scale/fade card. Portaled to
 * body so stacking never depends on the caller's subtree. Blur is desktop-only
 * (GPU-expensive full-screen on phones).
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

  const instanceId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  // Register in the stacking order while open; isTopModal() is read live by
  // the key/gesture handlers so a freshly opened child always wins.
  useEffect(() => {
    if (!open) return;
    if (!openModalStack.includes(instanceId)) openModalStack.push(instanceId);
    return () => {
      for (let i = openModalStack.length - 1; i >= 0; i -= 1) {
        if (openModalStack[i] === instanceId) openModalStack.splice(i, 1);
      }
    };
  }, [open, instanceId]);
  const isTopModal = () => openModalStack[openModalStack.length - 1] === instanceId;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !isTopModal()) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isTopModal reads live module state
  }, [open, onClose]);

  const y = useMotionValue(0);
  // Dim the backdrop as the sheet is dragged down (vaul-style progress link).
  const dimOpacity = useTransform(y, [0, 400], [1, 0.35]);

  const sheet = variant === "dialog";
  const full = sheet && mobileSize === "full";
  const mobile = !isDesktop;

  const panelMotion = mobile
    ? {
        // Enter is driven imperatively below (see the slide-up effect) so no
        // `animate` target can fight the finger while the sheet is dragged.
        exit: { y: "100%" },
        transition: { duration: SHEET_SECONDS, ease: EASE_IOS },
      }
    : {
        initial: { opacity: 0, scale: 0.96, y: 8 },
        animate: { opacity: 1, scale: 1, y: 0 },
        exit: { opacity: 0, scale: 0.96, y: 8 },
        transition: { duration: 0.2, ease: "easeOut" as const },
      };

  // Sheet rises from below on open (mobile). Kept out of the `animate` prop so
  // nothing re-applies `y: 0` mid-drag; exit still uses AnimatePresence.
  useLayoutEffect(() => {
    if (!open || isDesktop) return;
    y.stop();
    y.set(panelRef.current?.offsetHeight || window.innerHeight);
    const controls = animate(y, 0, { duration: SHEET_SECONDS, ease: EASE_IOS });
    return () => controls.stop();
  }, [open, isDesktop, y]);

  // Swipe-down-to-close from anywhere on the sheet (mobile only).
  useEffect(() => {
    if (!open || isDesktop) return;
    const panel = panelRef.current;
    if (!panel) return;

    type Mode = "idle" | "pending" | "drag" | "native";
    let mode: Mode = "idle";
    let startX = 0;
    let startY = 0;
    let base = 0;
    let lastY = 0;
    let lastT = 0;
    let velocity = 0;

    /** Only the top sheet drags, and never over a scrolled-away scroll container. */
    const canStart = (target: EventTarget | null) => {
      if (!(target instanceof Element) || !isTopModal()) return false;
      if (target.closest(GESTURE_OPT_OUT)) return false;
      let el: Element | null = target;
      while (el && el !== panel) {
        if (el instanceof HTMLElement && isVerticallyScrollable(el) && el.scrollTop > 0) {
          return false;
        }
        el = el.parentElement;
      }
      return true;
    };

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || !canStart(e.target)) {
        mode = "native";
        return;
      }
      const touch = e.touches[0];
      if (!touch) {
        mode = "native";
        return;
      }
      mode = "pending";
      startX = touch.clientX;
      startY = touch.clientY;
      y.stop();
      base = Math.max(0, y.get());
      lastY = touch.clientY;
      lastT = e.timeStamp;
      velocity = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (mode !== "pending" && mode !== "drag") return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;

      if (mode === "pending") {
        // Sideways → tabs / horizontal rails own the gesture.
        if (Math.abs(dx) > Math.abs(dy) + 2) {
          mode = "native";
          return;
        }
        // Upward → plain native scrolling.
        if (dy <= 0) {
          mode = "native";
          return;
        }
        // Claim on the very first vertical-downward move: once the browser
        // starts a native pan it stops sending cancelable touchmoves, so
        // waiting for a bigger threshold loses the gesture to rubber-band.
        if (dy < 3) return;
        mode = "drag";
      }

      // Registered non-passive: stops the browser from rubber-banding/scrolling.
      e.preventDefault();
      y.set(Math.max(0, base + dy));

      const dt = e.timeStamp - lastT;
      if (dt > 0) {
        velocity = ((touch.clientY - lastY) / dt) * 1000;
        lastY = touch.clientY;
        lastT = e.timeStamp;
      }
    };

    const onTouchEnd = () => {
      if (mode !== "drag") {
        mode = "idle";
        return;
      }
      mode = "idle";
      const offset = Math.max(0, y.get());
      const flick = velocity > DRAG_DISMISS_VELOCITY && offset > DRAG_FLICK_MIN_PX;
      if (offset > DRAG_DISMISS_PX || flick) {
        closeRef.current();
      } else if (offset > 0) {
        animate(y, 0, { type: "spring", stiffness: 400, damping: 40, velocity });
      }
    };

    const onTouchCancel = () => {
      if (mode === "drag" && y.get() > 0) {
        animate(y, 0, { type: "spring", stiffness: 400, damping: 40 });
      }
      mode = "idle";
    };

    // Capture phase: inner scrollers/editors sometimes stop propagation.
    panel.addEventListener("touchstart", onTouchStart, { passive: true, capture: true });
    panel.addEventListener("touchmove", onTouchMove, { passive: false, capture: true });
    panel.addEventListener("touchend", onTouchEnd, { capture: true });
    panel.addEventListener("touchcancel", onTouchCancel, { capture: true });
    return () => {
      panel.removeEventListener("touchstart", onTouchStart, { capture: true });
      panel.removeEventListener("touchmove", onTouchMove, { capture: true });
      panel.removeEventListener("touchend", onTouchEnd, { capture: true });
      panel.removeEventListener("touchcancel", onTouchCancel, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handlers read live refs/module state
  }, [open, isDesktop, y, instanceId]);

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
            ref={panelRef}
            role="dialog"
            aria-modal="true"
            aria-label={ariaLabel}
            style={{ y }}
            {...panelMotion}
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
              className="sm:hidden shrink-0 flex justify-center pt-2.5 pb-2.5 touch-none select-none"
              aria-hidden="true"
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