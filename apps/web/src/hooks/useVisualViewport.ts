import { useEffect } from "react";

/**
 * Syncs `--app-height` and `--app-top` CSS variables to `window.visualViewport`
 * so the fixed app shell never clips behind mobile browser toolbars or on-screen keyboards.
 */
export function useVisualViewport(): void {
  useEffect(() => {
    if (typeof window === "undefined") return;

    const root = document.documentElement;
    let rafId = 0;
    let resetTimerId = 0;
    let focusResetTimerIds: number[] = [];

    // Mobile browsers can auto-scroll an overflow-hidden app shell horizontally when a
    // focused input/textarea sits near the edge (e.g. composer on Android). That leaves
    // the whole UI shifted left with dead space on the right until a manual reload.
    // Keep unhidden overflow non-scrollable via CSS (`overflow: clip`) and defensively
    // reset any horizontal offset picked up by the shell/document.
    const getShellNodes = (): HTMLElement[] =>
      [
        document.documentElement,
        document.body,
        document.getElementById("root"),
        ...Array.from(document.querySelectorAll<HTMLElement>(".app-viewport-fixed")),
      ].filter((node): node is HTMLElement => Boolean(node));

    const resetHorizontalOffset = () => {
      const vv = window.visualViewport;
      // Never fight an intentional pinch-zoom.
      if (vv && vv.scale > 1.02) return;
      if (window.scrollX !== 0) window.scrollTo(0, window.scrollY);
      for (const node of getShellNodes()) {
        if (node.scrollLeft !== 0) node.scrollLeft = 0;
      }
    };

    const clearFocusResetTimers = () => {
      for (const id of focusResetTimerIds) window.clearTimeout(id);
      focusResetTimerIds = [];
    };

    const applyMetrics = () => {
      rafId = 0;
      const vv = window.visualViewport;
      if (vv) {
        if (vv.scale > 1.02) return;
        root.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
        root.style.setProperty("--app-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
      } else {
        root.style.setProperty("--app-height", `${window.innerHeight}px`);
        root.style.setProperty("--app-top", "0px");
      }
      resetHorizontalOffset();
    };

    const scheduleUpdate = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(applyMetrics);
    };

    const handleFocusOut = () => {
      if (resetTimerId) window.clearTimeout(resetTimerId);
      resetTimerId = window.setTimeout(() => {
        resetTimerId = 0;
        const active = document.activeElement;
        const isFormControl =
          active instanceof HTMLInputElement ||
          active instanceof HTMLTextAreaElement ||
          active instanceof HTMLSelectElement ||
          (active instanceof HTMLElement && active.isContentEditable);
        const zoomed = Boolean(window.visualViewport && window.visualViewport.scale > 1.02);
        if (!isFormControl && !zoomed && (window.scrollY !== 0 || window.scrollX !== 0)) {
          window.scrollTo(0, 0);
        }
        resetHorizontalOffset();
        scheduleUpdate();
      }, 60);
    };

    applyMetrics();

    const handleScroll = () => {
      resetHorizontalOffset();
      scheduleUpdate();
    };

    const handleShellScroll = () => {
      resetHorizontalOffset();
    };

    const handleCaptureScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.classList.contains("app-viewport-fixed")) {
        resetHorizontalOffset();
      }
    };

    const handleFocusIn = () => {
      // Keyboard open animation can shift the shell after focus; reset a couple of frames later.
      clearFocusResetTimers();
      focusResetTimerIds = [
        window.setTimeout(resetHorizontalOffset, 80),
        window.setTimeout(resetHorizontalOffset, 300),
      ];
    };

    const shellNodes = getShellNodes();
    const vv = window.visualViewport;
    vv?.addEventListener("resize", scheduleUpdate);
    vv?.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("orientationchange", scheduleUpdate);
    window.addEventListener("focusout", handleFocusOut);
    window.addEventListener("focusin", handleFocusIn, true);
    window.addEventListener("scroll", handleScroll, { passive: true });
    document.addEventListener("scroll", handleCaptureScroll, true);
    for (const node of shellNodes) {
      node.addEventListener("scroll", handleShellScroll, { passive: true });
    }

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resetTimerId) window.clearTimeout(resetTimerId);
      clearFocusResetTimers();
      vv?.removeEventListener("resize", scheduleUpdate);
      vv?.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("orientationchange", scheduleUpdate);
      window.removeEventListener("focusout", handleFocusOut);
      window.removeEventListener("focusin", handleFocusIn, true);
      window.removeEventListener("scroll", handleScroll);
      document.removeEventListener("scroll", handleCaptureScroll, true);
      for (const node of shellNodes) {
        node.removeEventListener("scroll", handleShellScroll);
      }
    };
  }, []);
}
