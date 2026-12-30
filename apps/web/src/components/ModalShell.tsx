import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, useTransform } from "motion/react";
import { useEffect, useId, useInsertionEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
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
const EASE_OUT: [number, number, number, number] = [0.23, 1, 0.32, 1];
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
  backdropClassName = "bg-black/60",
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

  const reducedMotion = useReducedMotion();
  const instanceId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  // Capture the opener before React runs child autoFocus in the layout phase.
  const openerRef = useRef<HTMLElement | null>(null);
  useInsertionEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement as HTMLElement | null;
    return () => {
      openerRef.current = null;
    };
  }, [open]);

  // Register in the stacking order while open; isTopModal() is read live by
  // the key/gesture handlers so a freshly opened child always wins.
  useEffect(() => {
    if (!open) return;
    if (!openModalStack.includes(instanceId)) openModalStack.push(instanceId);
    const prevActive = openerRef.current;
    const frame = requestAnimationFrame(() => {
      const panel = panelRef.current;
      if (!panel || !isTopModal() || panel.contains(document.activeElement)) return;
      const target = panel.querySelector<HTMLElement>("[data-autofocus]") ?? panel;
      target.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(frame);
      // StrictMode replays passive effects while the same opener is still registered.
      if (!openerRef.current && isTopModal() && prevActive?.isConnected) {
        prevActive.focus({ preventScroll: true });
      }
      for (let i = openModalStack.length - 1; i >= 0; i -= 1) {
        if (openModalStack[i] === instanceId) openModalStack.splice(i, 1);
      }
    };
  }, [open, instanceId]);
  const isTopModal = () => openModalStack[openModalStack.length - 1] === instanceId;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isTopModal()) return;
      if (e.key === "Escape") {
        if (e.defaultPrevented) return;
        e.preventDefault();
        onClose();
        return;
      }
      const panel = panelRef.current;
      if (e.key !== "Tab" || e.defaultPrevented || !panel) return;
      const focusables = Array.from(panel.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )).filter((el) => {
        if (el.tabIndex < 0 || el.matches(":disabled") || el.closest("[inert]")) return false;
        const style = getComputedStyle(el);
        return style.visibility === "visible" && el.getClientRects().length > 0 &&
          (el.offsetParent !== null || style.position === "fixed");
      });
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!first || !last) {
        e.preventDefault();
        panel.focus({ preventScroll: true });
      } else if (!panel.contains(active) || active === panel || active === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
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
        // Imperative enter leaves the sheet free to track the finger.
        exit: reducedMotion
          ? { opacity: 0, transition: { duration: 0.01 } }
          : { y: "100%", transition: { duration: 0.32, ease: EASE_IOS } },
      }
    : reducedMotion
      ? {
          initial: { opacity: 0 },
          animate: { opacity: 1 },
          exit: { opacity: 0 },
          transition: { duration: 0.01 },
        }
      : {
          initial: { opacity: 0, scale: 0.96, y: 8 },
          animate: { opacity: 1, scale: 1, y: 0 },
          exit: { opacity: 0, scale: 0.96, y: 8, transition: { duration: 0.15, ease: EASE_OUT } },
          transition: { duration: 0.2, ease: EASE_OUT },
        };

  // Sheet rises from below on open (mobile). Kept out of the `animate` prop so
  // nothing re-applies `y: 0` mid-drag; exit still uses AnimatePresence.
  useLayoutEffect(() => {
    if (!open || isDesktop) return;
    y.stop();
    if (reducedMotion) {
      y.set(0);
      return;
    }
    y.set(panelRef.current?.offsetHeight || window.innerHeight);
    const controls = animate(y, 0, { duration: SHEET_SECONDS, ease: EASE_IOS });
    return () => controls.stop();
  }, [open, isDesktop, y, reducedMotion]);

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
        if (reducedMotion) y.set(0);
        else animate(y, 0, { type: "spring", stiffness: 400, damping: 40, velocity });
      }
    };

    const onTouchCancel = () => {
      if (mode === "drag" && y.get() > 0) {
        if (reducedMotion) y.set(0);
        else animate(y, 0, { type: "spring", stiffness: 400, damping: 40 });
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
  }, [open, isDesktop, y, instanceId, reducedMotion]);

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          key="modal-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: reducedMotion ? 0.01 : mobile ? 0.32 : 0.15 } }}
          transition={{ duration: reducedMotion ? 0.01 : mobile ? SHEET_SECONDS : 0.2 }}
          className={`app-viewport-fixed ${zIndexClass} flex items-end justify-center p-0 sm:items-center ${
            sheet ? `${HEADER_SPARE} sm:p-4` : "sm:p-8"
          }`}
        >
          {/* Animate the blur radius itself (desktop only): a constant
              backdrop-blur under the parent's opacity fade pops in at
              full strength instead of ramping. */}
          <motion.div
            initial={{ backdropFilter: "blur(0px)" }}
            animate={{ backdropFilter: mobile ? "blur(0px)" : "blur(8px)" }}
            exit={{
              backdropFilter: "blur(0px)",
              transition: { duration: reducedMotion ? 0.01 : mobile ? 0.32 : 0.15, ease: EASE_OUT },
            }}
            transition={{ duration: reducedMotion ? 0.01 : 0.2, ease: EASE_OUT }}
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
            tabIndex={-1}
            aria-modal="true"
            aria-label={ariaLabel}
            style={{ y }}
            {...panelMotion}
            className={[
              "relative outline-none overscroll-contain",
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