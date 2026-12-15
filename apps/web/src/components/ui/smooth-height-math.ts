export const DEFAULT_HEIGHT_LAMBDA = 15;
export const HEIGHT_SETTLE_EPSILON = 0.5;

export function stepSmoothHeight(
  current: number,
  target: number,
  dtSec: number,
  lambda = DEFAULT_HEIGHT_LAMBDA,
): { height: number; settled: boolean } {
  const safeCurrent = Number.isFinite(current) ? Math.max(0, current) : 0;
  const safeTarget = Number.isFinite(target) ? Math.max(0, target) : 0;
  if (Math.abs(safeTarget - safeCurrent) <= HEIGHT_SETTLE_EPSILON) {
    return { height: safeTarget, settled: true };
  }

  const safeDt = Number.isFinite(dtSec) ? Math.min(0.05, Math.max(0.001, dtSec)) : 0.016;
  const safeLambda = Number.isFinite(lambda) && lambda > 0 ? lambda : DEFAULT_HEIGHT_LAMBDA;
  const alpha = 1 - Math.exp(-safeLambda * safeDt);
  const next = safeCurrent + (safeTarget - safeCurrent) * alpha;

  if (Math.abs(safeTarget - next) <= HEIGHT_SETTLE_EPSILON) {
    return { height: safeTarget, settled: true };
  }
  return { height: next, settled: false };
}

export function isWidthReflow(prevWidth: number | null, nextWidth: number): boolean {
  if (prevWidth === null || !Number.isFinite(prevWidth) || !Number.isFinite(nextWidth)) {
    return true;
  }
  return prevWidth < 1 || nextWidth < 1 || Math.abs(nextWidth - prevWidth) > 1;
}
