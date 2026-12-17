export const NEAR_BOTTOM_REATTACH_PX = 48;
export const SCROLL_DELTA_EPSILON = 0.5;

export interface ResolveNearBottomParams {
  wasNearBottom: boolean;
  prevScrollTop: number;
  prevDistanceFromBottom: number;
  currScrollTop: number;
  currScrollHeight: number;
  currClientHeight: number;
  reattachPx?: number;
}

export interface ResolveNearBottomResult {
  isNearBottom: boolean;
  distanceFromBottom: number;
}

/**
 * Determine sticky-bottom state on scroll without letting turn-end collapses
 * falsely detach or initial small upward scrolls re-attach within 48px.
 */
export function resolveNearBottomAfterScroll({
  wasNearBottom,
  prevScrollTop,
  prevDistanceFromBottom,
  currScrollTop,
  currScrollHeight,
  currClientHeight,
  reattachPx = NEAR_BOTTOM_REATTACH_PX,
}: ResolveNearBottomParams): ResolveNearBottomResult {
  const distanceFromBottom = Math.max(0, currScrollHeight - currScrollTop - currClientHeight);
  if (currScrollHeight <= currClientHeight + 1) {
    return { isNearBottom: true, distanceFromBottom: 0 };
  }

  const scrolledUp = currScrollTop < prevScrollTop - SCROLL_DELTA_EPSILON;
  const scrolledDown = currScrollTop > prevScrollTop + SCROLL_DELTA_EPSILON;
  const movedAwayFromBottom = distanceFromBottom > prevDistanceFromBottom + SCROLL_DELTA_EPSILON;
  const movedTowardBottom = distanceFromBottom < prevDistanceFromBottom - SCROLL_DELTA_EPSILON;

  if (scrolledUp && movedAwayFromBottom) {
    return { isNearBottom: false, distanceFromBottom };
  }
  if (scrolledDown && movedTowardBottom && distanceFromBottom <= reattachPx) {
    return { isNearBottom: true, distanceFromBottom };
  }
  return { isNearBottom: wasNearBottom, distanceFromBottom };
}

export interface NestedScrollCaptureParams {
  direction: "up" | "down";
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  overflowY: string;
  overscrollBehaviorY: string;
}

/**
 * Return true when an overflowing nested scroll container will consume or block
 * wheel/touch chaining in `direction` so the outer chat scroller should not react.
 */
export function shouldNestedContainerCaptureScroll({
  direction,
  scrollTop,
  scrollHeight,
  clientHeight,
  overflowY,
  overscrollBehaviorY,
}: NestedScrollCaptureParams): boolean {
  if (overflowY !== "auto" && overflowY !== "scroll" && overflowY !== "overlay") {
    return false;
  }
  if (scrollHeight <= clientHeight + 1) {
    return false;
  }
  if (overscrollBehaviorY === "contain" || overscrollBehaviorY === "none") {
    return true;
  }
  if (direction === "up") {
    return scrollTop > 1;
  }
  return scrollTop + clientHeight < scrollHeight - 1;
}

function resolveHtmlElement(target: EventTarget | null): HTMLElement | null {
  let cur: Node | null = target instanceof Node ? target : null;
  while (cur && !(cur instanceof HTMLElement)) {
    cur = cur.parentNode;
  }
  return cur;
}

function hasScrollableAncestor(
  target: EventTarget | null,
  root: HTMLElement,
  direction: "up" | "down",
): boolean {
  let node = resolveHtmlElement(target);
  while (node && node !== root) {
    const style = window.getComputedStyle(node);
    if (
      shouldNestedContainerCaptureScroll({
        direction,
        scrollTop: node.scrollTop,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        overflowY: style.overflowY,
        overscrollBehaviorY: style.overscrollBehaviorY,
      })
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function hasScrollableUpAncestor(target: EventTarget | null, root: HTMLElement): boolean {
  return hasScrollableAncestor(target, root, "up");
}

export function hasScrollableDownAncestor(target: EventTarget | null, root: HTMLElement): boolean {
  return hasScrollableAncestor(target, root, "down");
}

export interface AnchoredPrependParams {
  currentScrollTop: number;
  prevAnchorRelTop: number;
  currAnchorRelTop: number;
  epsilon?: number;
}

/**
 * Compute adjusted scrollTop to keep the anchor turn visually stationary after
 * prepending older turns, returning null when native anchoring already held it.
 */
export function computeAnchoredPrependScrollTop({
  currentScrollTop,
  prevAnchorRelTop,
  currAnchorRelTop,
  epsilon = SCROLL_DELTA_EPSILON,
}: AnchoredPrependParams): number | null {
  const shift = currAnchorRelTop - prevAnchorRelTop;
  if (!Number.isFinite(shift) || Math.abs(shift) <= epsilon) {
    return null;
  }
  return Math.max(0, currentScrollTop + shift);
}

export interface JumpTargetParams {
  currentScrollTop: number;
  targetRelTop: number;
  scrollMarginTop?: number;
  scrollHeight: number;
  clientHeight: number;
  bottomEpsilon?: number;
}

/**
 * True when `scrollIntoView({ block: "start" })` clamps to the bottom of the
 * scroll container (so jumping to a short last turn keeps sticky-bottom active).
 */
export function doesJumpLandAtBottom({
  currentScrollTop,
  targetRelTop,
  scrollMarginTop = 0,
  scrollHeight,
  clientHeight,
  bottomEpsilon = 2,
}: JumpTargetParams): boolean {
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  const rawTarget = currentScrollTop + targetRelTop - scrollMarginTop;
  const clampedTarget = Math.max(0, Math.min(maxScrollTop, rawTarget));
  return maxScrollTop - clampedTarget <= bottomEpsilon;
}

export interface DetachedResizeSyncParams {
  isNearBottom: boolean;
  prevScrollTop: number;
  prevDistanceFromBottom: number;
  currScrollTop: number;
  currScrollHeight: number;
  currClientHeight: number;
}

/**
 * Sync the detached bottom-distance baseline when content grows/shrinks without
 * changing scrollTop, while preserving the old baseline if the user already scrolled.
 */
export function syncDetachedDistanceOnResize({
  isNearBottom,
  prevScrollTop,
  prevDistanceFromBottom,
  currScrollTop,
  currScrollHeight,
  currClientHeight,
}: DetachedResizeSyncParams): number {
  if (isNearBottom) return prevDistanceFromBottom;
  if (Math.abs(currScrollTop - prevScrollTop) <= SCROLL_DELTA_EPSILON) {
    return Math.max(0, currScrollHeight - currScrollTop - currClientHeight);
  }
  return prevDistanceFromBottom;
}
