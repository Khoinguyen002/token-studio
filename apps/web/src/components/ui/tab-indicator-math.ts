export interface IndicatorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ContainerMetrics {
  rect: RectBox;
  offsetWidth: number;
  offsetHeight: number;
  clientLeft: number;
  clientTop: number;
  scrollLeft: number;
  scrollTop: number;
}

function isPositiveFinite(n: number): boolean {
  return Number.isFinite(n) && n > 0;
}

/**
 * Computes a tab's rect in its scroll container's padding-box coordinates.
 * Normalizes by visual scale (e.g. ModalShell desktop scale(0.96 -> 1) or
 * mobile translateY sheet entrance) and offsets by border + scroll position.
 */
export function computeIndicatorRect(
  container: ContainerMetrics,
  tabRect: RectBox,
): IndicatorRect | null {
  if (
    !isPositiveFinite(container.offsetWidth) ||
    !isPositiveFinite(container.offsetHeight) ||
    !isPositiveFinite(container.rect.width) ||
    !isPositiveFinite(container.rect.height) ||
    !isPositiveFinite(tabRect.width) ||
    !isPositiveFinite(tabRect.height)
  ) {
    return null;
  }

  const scaleX = container.rect.width / container.offsetWidth;
  const scaleY = container.rect.height / container.offsetHeight;
  if (!isPositiveFinite(scaleX) || !isPositiveFinite(scaleY)) {
    return null;
  }

  const x =
    (tabRect.left - container.rect.left) / scaleX -
    container.clientLeft +
    container.scrollLeft;
  const y =
    (tabRect.top - container.rect.top) / scaleY -
    container.clientTop +
    container.scrollTop;
  const width = tabRect.width / scaleX;
  const height = tabRect.height / scaleY;

  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  ) {
    return null;
  }

  return { x, y, width, height };
}

export function isSameIndicatorRect(
  a: IndicatorRect | null,
  b: IndicatorRect | null,
  epsilon = 0.5,
): boolean {
  if (!a || !b) {
    return a === b;
  }
  return (
    Math.abs(a.x - b.x) <= epsilon &&
    Math.abs(a.y - b.y) <= epsilon &&
    Math.abs(a.width - b.width) <= epsilon &&
    Math.abs(a.height - b.height) <= epsilon
  );
}

/**
 * Decides whether a target change should animate smoothly or jump immediately:
 * - First valid placement or reduced motion -> jump (no fly-in from x=0).
 * - Tab switch on render -> animate with spring.
 * - Layout resize/reflow -> animate only if already mid-flight, otherwise glue immediately.
 */
export function shouldAnimateIndicatorTransition(params: {
  wasPositioned: boolean;
  tabChanged: boolean;
  reason: "render" | "resize";
  reducedMotion: boolean;
  inFlight: boolean;
}): "jump" | "animate" {
  if (!params.wasPositioned || params.reducedMotion) {
    return "jump";
  }
  if (params.tabChanged && params.reason === "render") {
    return "animate";
  }
  if (params.inFlight) {
    return "animate";
  }
  return "jump";
}
