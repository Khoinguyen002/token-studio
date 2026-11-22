/**
 * Swallow the click that follows an outside-pointerdown dismissal.
 *
 * Menus/popovers close on `pointerdown` (capture). The same tap then produces a
 * `click` on whatever element sits under the finger, so "tap outside to close"
 * could accidentally press a toolbar button. Arm this guard from the dismiss
 * handler: the next click on an actionable element is swallowed once.
 *
 * Text inputs are deliberately NOT swallowed (tapping into the composer should
 * still focus it), and elements with `aria-haspopup` are left alone so tapping
 * another menu trigger opens that menu instead of doing nothing.
 */
const ACTIONABLE_SELECTOR = [
  "button",
  "a[href]",
  '[role="button"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="switch"]',
  "label",
  "summary",
  '[contenteditable="true"]',
].join(",");

let armed = false;
let timer: number | null = null;

function cleanup() {
  armed = false;
  window.removeEventListener("click", onClickCapture, true);
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
}

function onClickCapture(event: MouseEvent) {
  const target = event.target as Element | null;
  const actionable = target?.closest(ACTIONABLE_SELECTOR) ?? null;
  const isMenuTrigger = target?.closest("[aria-haspopup]") ?? null;
  cleanup();
  if (actionable && !isMenuTrigger) {
    event.preventDefault();
    event.stopPropagation();
  }
}

export function guardClickAfterDismiss() {
  if (timer !== null) window.clearTimeout(timer);
  if (!armed) {
    armed = true;
    window.addEventListener("click", onClickCapture, true);
  }
  // Fallback: some browsers skip the click entirely after a DOM change.
  timer = window.setTimeout(cleanup, 450);
}
