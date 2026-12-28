export const AGY_QUOTA_ACTIVE_TTL_MS = 5 * 60_000;
export const AGY_QUOTA_ACTIVE_JITTER_MS = 4 * 60_000;
export const AGY_QUOTA_INACTIVE_TTL_MS = 60 * 60_000;
export const AGY_QUOTA_INACTIVE_MIN_TTL_MS = 45 * 60_000;
export const AGY_QUOTA_INACTIVE_MAX_TTL_MS = 95 * 60_000;

export const AGY_PROBE_ACTIVE_TTL_MS = 10 * 60_000;
export const AGY_PROBE_ACTIVE_JITTER_MS = 6 * 60_000;
export const AGY_PROBE_INACTIVE_MIN_TTL_MS = 45 * 60_000;
export const AGY_PROBE_INACTIVE_MAX_TTL_MS = 105 * 60_000;

export const AGY_STAGGER_STALE_MIN_MS = 45_000;
export const AGY_STAGGER_STALE_MAX_MS = 150_000;
export const AGY_STAGGER_EAGER_MIN_MS = 10_000;
export const AGY_STAGGER_EAGER_MAX_MS = 30_000;
export const AGY_STAGGER_SAME_ACCOUNT_MIN_MS = 3_000;
export const AGY_STAGGER_SAME_ACCOUNT_MAX_MS = 8_000;

export function clampUnit(u: number): number {
  if (typeof u !== "number" || !Number.isFinite(u)) return 0;
  if (u <= 0) return 0;
  if (u >= 0.999999) return 0.999999;
  return u;
}

export function computeJitteredTtlMs(
  minMs: number,
  maxMs: number,
  jitterUnit: number,
): number {
  const span = Math.max(0, maxMs - minMs);
  return Math.round(minMs + clampUnit(jitterUnit) * span);
}

export function pickRandomDelayMs(
  minMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const span = Math.max(0, maxMs - minMs);
  return Math.round(minMs + clampUnit(random()) * span);
}

export function shuffleInPlace<T>(
  items: T[],
  random: () => number = Math.random,
): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = Math.floor(clampUnit(random()) * (i + 1));
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return items;
}

/**
 * Mitchell's best-candidate algorithm: samples `candidates` random jitter units
 * in [0, 1) and returns the one whose resulting expiry timestamp maximizes the
 * minimum distance to all existing expiry timestamps.
 */
export function pickSpreadJitterUnit(
  existingExpiryTimesMs: number[],
  nowMs: number,
  minTtlMs: number,
  maxTtlMs: number,
  random: () => number = Math.random,
  candidates = 6,
): number {
  if (existingExpiryTimesMs.length === 0) {
    return clampUnit(random());
  }
  const trials = Math.max(1, Math.floor(candidates));
  let bestUnit = clampUnit(random());
  let bestMinDist = -1;
  for (let i = 0; i < trials; i += 1) {
    const u = i === 0 ? bestUnit : clampUnit(random());
    const expiry = nowMs + computeJitteredTtlMs(minTtlMs, maxTtlMs, u);
    let minDist = Number.POSITIVE_INFINITY;
    for (const existing of existingExpiryTimesMs) {
      const dist = Math.abs(expiry - existing);
      if (dist < minDist) minDist = dist;
    }
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestUnit = u;
    }
  }
  return bestUnit;
}

/**
 * Generates `count` stratified jitter units spread across [0, 1), shuffled into
 * random account order to break legacy lockstep expirations immediately.
 */
export function buildStratifiedJitterUnits(
  count: number,
  random: () => number = Math.random,
): number[] {
  if (count <= 0) return [];
  if (count === 1) return [clampUnit(random())];
  const units: number[] = [];
  for (let i = 0; i < count; i += 1) {
    units.push(clampUnit((i + 0.15 + 0.7 * clampUnit(random())) / count));
  }
  return shuffleInPlace(units, random);
}
