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
        if (!isFormControl && (window.scrollY !== 0 || window.scrollX !== 0)) {
          window.scrollTo(0, 0);
        }
        scheduleUpdate();
      }, 60);
    };

    applyMetrics();

    const vv = window.visualViewport;
    vv?.addEventListener("resize", scheduleUpdate);
    vv?.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("orientationchange", scheduleUpdate);
    window.addEventListener("focusout", handleFocusOut);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resetTimerId) window.clearTimeout(resetTimerId);
      vv?.removeEventListener("resize", scheduleUpdate);
      vv?.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("orientationchange", scheduleUpdate);
      window.removeEventListener("focusout", handleFocusOut);
    };
  }, []);
}
