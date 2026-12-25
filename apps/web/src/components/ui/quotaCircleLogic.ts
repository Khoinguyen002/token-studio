import type {
  AgyNodeQuota,
  ClaudeCodeQuota,
  CodexOpenAiQuota,
  MuseQuotaSnapshot,
  OpenAiCompatQuota,
} from "@studio/protocol";

export const CIRCLE_CENTER = 12;
export const CIRCLE_RADIUS = 9.2;
export const CIRCLE_CIRCUMFERENCE = 2 * Math.PI * CIRCLE_RADIUS;

// Inspired by AAM QuotaRings:
// Top arc sweeps clockwise across the upper semicircle (178° -> 362°, 184°) -> short / 5h window.
// Bottom arc sweeps counter-clockwise along the lower arc (148° -> 32°, 116°) -> Weekly window.
export const TOP_START_DEG = 178;
export const TOP_END_DEG = 362;
export const BOTTOM_START_DEG = 148;
export const BOTTOM_END_DEG = 32;

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

export function polarToCartesian(
  cx: number,
  cy: number,
  r: number,
  angleDeg: number,
): { x: number; y: number } {
  const rad = (angleDeg * Math.PI) / 180;
  return {
    x: Number((cx + r * Math.cos(rad)).toFixed(3)),
    y: Number((cy + r * Math.sin(rad)).toFixed(3)),
  };
}

/**
 * Upper arc (clockwise, 178° -> 362°). Returns null when pct <= 0 so
 * strokeLinecap="round" never draws a stray dot at zero.
 */
export function buildTopArcPath(pct: number, r = CIRCLE_RADIUS): string | null {
  const clamped = clampPct(pct);
  if (clamped <= 0) return null;
  const span = ((TOP_END_DEG - TOP_START_DEG) * clamped) / 100;
  const start = polarToCartesian(CIRCLE_CENTER, CIRCLE_CENTER, r, TOP_START_DEG);
  const end = polarToCartesian(CIRCLE_CENTER, CIRCLE_CENTER, r, TOP_START_DEG + span);
  const largeArcFlag = span > 180 ? 1 : 0;
  return `M ${start.x} ${start.y} A ${r} ${r} 0 ${largeArcFlag} 1 ${end.x} ${end.y}`;
}

/**
 * Lower arc (counter-clockwise, 148° -> 32°). Returns null when pct <= 0 so
 * strokeLinecap="round" never draws a stray dot at zero.
 */
export function buildBottomArcPath(pct: number, r = CIRCLE_RADIUS): string | null {
  const clamped = clampPct(pct);
  if (clamped <= 0) return null;
  const span = ((BOTTOM_START_DEG - BOTTOM_END_DEG) * clamped) / 100;
  const start = polarToCartesian(CIRCLE_CENTER, CIRCLE_CENTER, r, BOTTOM_START_DEG);
  const end = polarToCartesian(CIRCLE_CENTER, CIRCLE_CENTER, r, BOTTOM_START_DEG - span);
  const largeArcFlag = span > 180 ? 1 : 0;
  return `M ${start.x} ${start.y} A ${r} ${r} 0 ${largeArcFlag} 0 ${end.x} ${end.y}`;
}

export const TOP_TRACK_PATH = buildTopArcPath(100)!;
export const BOTTOM_TRACK_PATH = buildBottomArcPath(100)!;

export function getQuotaStrokeClass(pct: number | null, disabled = false): string {
  if (disabled) return "stroke-rose-400";
  if (pct === null || !Number.isFinite(pct)) return "stroke-zinc-600";
  if (pct < 15) return "stroke-rose-400";
  if (pct < 50) return "stroke-amber-400";
  return "stroke-emerald-400";
}

export function getQuotaTrackClass(pct: number | null, disabled = false): string {
  if (disabled || (pct !== null && Number.isFinite(pct) && pct <= 0)) {
    return "stroke-rose-400/35";
  }
  return "stroke-white/[0.14]";
}

export function formatQuotaResetShort(
  targetMsOrIso?: number | string | null,
  nowMs = Date.now(),
): string | null {
  const rawTargetMs =
    typeof targetMsOrIso === "number"
      ? targetMsOrIso
      : typeof targetMsOrIso === "string"
        ? Date.parse(targetMsOrIso)
        : NaN;
  if (!Number.isFinite(rawTargetMs) || rawTargetMs <= 0) return null;
  const targetMs =
    typeof targetMsOrIso === "number" && rawTargetMs < 1e12
      ? rawTargetMs * 1000
      : rawTargetMs;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "soon";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hrs = Math.floor(diffMs / 3_600_000);
  const remMins = Math.floor((diffMs % 3_600_000) / 60_000);
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(diffMs / 86_400_000);
  const remHours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

function roundPct(value: number): number {
  return Math.round(clampPct(value));
}

function formatPctLabel(pct: number | null, rawPct?: number | null, disabled = false): string {
  if (disabled) return "Disabled";
  if (pct === null || !Number.isFinite(pct)) return "—";
  if (pct === 0 && typeof rawPct === "number" && rawPct > 0) return "<1%";
  return `${pct}%`;
}

export interface ParsedSplitCircle {
  key: string;
  glyph?: string;
  label: string;
  mode: "split" | "single";
  topLabel?: string;
  topPct: number | null;
  topDisabled?: boolean;
  topReset?: string | null;
  bottomLabel?: string;
  bottomPct: number | null;
  bottomDisabled?: boolean;
  bottomReset?: string | null;
  singlePct?: number | null;
  singleDisabled?: boolean;
  singleReset?: string | null;
  tooltip: string;
}

function isAgy5hBucket(bucket: { id: string; name: string; window?: string }): boolean {
  const win = (bucket.window ?? "").toLowerCase();
  const combined = `${bucket.id} ${bucket.name}`.toLowerCase();
  return win === "5h" || /\b5h\b|five[\s-]*hour/i.test(combined);
}

function isAgyWeeklyBucket(bucket: { id: string; name: string; window?: string }): boolean {
  const win = (bucket.window ?? "").toLowerCase();
  const combined = `${bucket.id} ${bucket.name}`.toLowerCase();
  return win === "weekly" || /\bweekly\b|\b7d\b|week/i.test(combined);
}

function agyGroupGlyph(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) return "G";
  if (lower.includes("claude") || lower.includes("anthropic") || lower.includes("gpt")) return "C";
  const ch = name.trim().charAt(0).toUpperCase();
  return ch || undefined;
}

function agyGroupSortRank(name: string): number {
  const lower = name.toLowerCase();
  if (lower.includes("gemini")) return 0;
  if (lower.includes("claude") || lower.includes("anthropic") || lower.includes("gpt")) return 1;
  return 2;
}

export function parseAgyQuotaCircles(
  quota: AgyNodeQuota | null | undefined,
  nowMs = Date.now(),
): ParsedSplitCircle[] {
  if (!quota?.available || !Array.isArray(quota.groups) || quota.groups.length === 0) {
    return [];
  }
  const orderedGroups = [...quota.groups].sort(
    (a, b) => agyGroupSortRank(a.name) - agyGroupSortRank(b.name),
  );
  const circles: ParsedSplitCircle[] = [];

  for (const group of orderedGroups) {
    if (!group.buckets || group.buckets.length === 0) continue;
    const glyph = agyGroupGlyph(group.name);
    const shortBucket = group.buckets.find((b) => isAgy5hBucket(b));
    const weeklyBucket = group.buckets.find((b) => b !== shortBucket && isAgyWeeklyBucket(b));

    const toPctInfo = (b: { remainingFraction?: number; disabled?: boolean } | undefined) => {
      if (!b) return { raw: null as number | null, pct: null as number | null, disabled: false };
      if (b.disabled) return { raw: 0, pct: 0, disabled: true };
      if (typeof b.remainingFraction !== "number" || !Number.isFinite(b.remainingFraction)) {
        return { raw: null, pct: null, disabled: false };
      }
      const raw = clampPct(b.remainingFraction * 100);
      return { raw, pct: roundPct(raw), disabled: false };
    };

    if (shortBucket && weeklyBucket) {
      const top = toPctInfo(shortBucket);
      const bottom = toPctInfo(weeklyBucket);
      const topReset = formatQuotaResetShort(shortBucket.resetTime, nowMs);
      const bottomReset = formatQuotaResetShort(weeklyBucket.resetTime, nowMs);
      const lines = [
        group.name,
        `5h (trên): ${formatPctLabel(top.pct, top.raw, top.disabled)}${topReset && !top.disabled ? ` · reset ${topReset}` : ""}`,
        `Weekly (dưới): ${formatPctLabel(bottom.pct, bottom.raw, bottom.disabled)}${bottomReset && !bottom.disabled ? ` · reset ${bottomReset}` : ""}`,
      ];
      circles.push({
        key: group.name,
        glyph,
        label: `${group.name} — 5h ${formatPctLabel(top.pct, top.raw, top.disabled)}, Weekly ${formatPctLabel(bottom.pct, bottom.raw, bottom.disabled)}`,
        mode: "split",
        topLabel: "5h",
        topPct: top.pct,
        topDisabled: top.disabled,
        topReset,
        bottomLabel: "Weekly",
        bottomPct: bottom.pct,
        bottomDisabled: bottom.disabled,
        bottomReset,
        tooltip: lines.join("\n"),
      });
      continue;
    }

    const onlyBucket = shortBucket ?? weeklyBucket ?? group.buckets[0]!;
    const single = toPctInfo(onlyBucket);
    const singleReset = formatQuotaResetShort(onlyBucket.resetTime, nowMs);
    const bucketName = isAgyWeeklyBucket(onlyBucket)
      ? "Weekly"
      : isAgy5hBucket(onlyBucket)
        ? "5h"
        : onlyBucket.window || onlyBucket.name;
    circles.push({
      key: group.name,
      glyph,
      label: `${group.name} — ${bucketName} ${formatPctLabel(single.pct, single.raw, single.disabled)}`,
      mode: "single",
      topPct: null,
      bottomPct: null,
      singlePct: single.pct,
      singleDisabled: single.disabled,
      singleReset,
      tooltip: `${group.name}\n${bucketName}: ${formatPctLabel(single.pct, single.raw, single.disabled)}${singleReset && !single.disabled ? ` · reset ${singleReset}` : ""}`,
    });
  }

  return circles;
}

function isCodexWeeklyWindow(w: {
  id: string;
  label: string;
  windowDurationMins?: number | null;
}): boolean {
  if (typeof w.windowDurationMins === "number" && w.windowDurationMins >= 10080) return true;
  if (/week|7d/i.test(w.label)) return true;
  return w.id.startsWith("secondary:");
}

function isCodexShortWindow(w: {
  id: string;
  label: string;
  windowDurationMins?: number | null;
}): boolean {
  if (
    typeof w.windowDurationMins === "number" &&
    w.windowDurationMins > 0 &&
    w.windowDurationMins <= 1440
  ) {
    return true;
  }
  if (/5h|24h|hour|min/i.test(w.label)) return true;
  return w.id.startsWith("primary:") && !isCodexWeeklyWindow(w);
}

function codexBucketGlyph(limitId: string, limitName: string): string | undefined {
  const combined = `${limitId} ${limitName}`.toLowerCase();
  if (combined.includes("spark")) return "S";
  if (combined.includes("codex")) return "C";
  const ch = (limitName || limitId).trim().charAt(0).toUpperCase();
  return ch || undefined;
}

export function parseCodexQuotaCircles(
  quota: CodexOpenAiQuota | null | undefined,
  nowMs = Date.now(),
): ParsedSplitCircle[] {
  if (!quota?.available || !Array.isArray(quota.buckets) || quota.buckets.length === 0) {
    return [];
  }
  const visibleBuckets = quota.buckets.slice(0, 2);
  const extraBuckets = quota.buckets.slice(2);
  const showGlyph = quota.buckets.length > 1;
  const circles: ParsedSplitCircle[] = [];

  visibleBuckets.forEach((bucket, index) => {
    if (!bucket.windows || bucket.windows.length === 0) return;
    const weeklyWin = bucket.windows.find((w) => isCodexWeeklyWindow(w));
    const shortWin = bucket.windows.find((w) => w !== weeklyWin && isCodexShortWindow(w));
    const fallbackFirst =
      !shortWin && !weeklyWin && bucket.windows.length >= 2 ? bucket.windows[0] : shortWin;
    const fallbackSecond =
      !weeklyWin && fallbackFirst && bucket.windows.length >= 2
        ? bucket.windows.find((w) => w !== fallbackFirst)
        : weeklyWin;
    const glyph = showGlyph ? codexBucketGlyph(bucket.limitId, bucket.limitName) : undefined;
    const bucketHeader = bucket.limitName || bucket.limitId || "Codex";

    if (fallbackFirst && fallbackSecond) {
      const topRaw = clampPct(fallbackFirst.remainingPercent);
      const bottomRaw = clampPct(fallbackSecond.remainingPercent);
      const topPct = roundPct(topRaw);
      const bottomPct = roundPct(bottomRaw);
      const topReset = formatQuotaResetShort(fallbackFirst.resetsAt, nowMs);
      const bottomReset = formatQuotaResetShort(fallbackSecond.resetsAt, nowMs);
      const lines = [
        bucketHeader,
        `${fallbackFirst.label} (trên): ${formatPctLabel(topPct, topRaw)}${topReset ? ` · reset ${topReset}` : ""}`,
        `${fallbackSecond.label} (dưới): ${formatPctLabel(bottomPct, bottomRaw)}${bottomReset ? ` · reset ${bottomReset}` : ""}`,
      ];
      if (index === visibleBuckets.length - 1 && extraBuckets.length > 0) {
        lines.push(`+${extraBuckets.length} limit khác`);
      }
      circles.push({
        key: bucket.limitId,
        glyph,
        label: `${bucketHeader} — ${fallbackFirst.label} ${formatPctLabel(topPct, topRaw)}, ${fallbackSecond.label} ${formatPctLabel(bottomPct, bottomRaw)}`,
        mode: "split",
        topLabel: fallbackFirst.label,
        topPct,
        topReset,
        bottomLabel: fallbackSecond.label,
        bottomPct,
        bottomReset,
        tooltip: lines.join("\n"),
      });
      return;
    }

    const only = fallbackFirst ?? fallbackSecond ?? bucket.windows[0]!;
    const raw = clampPct(only.remainingPercent);
    const pct = roundPct(raw);
    const reset = formatQuotaResetShort(only.resetsAt, nowMs);
    const lines = [
      bucketHeader,
      `${only.label}: ${formatPctLabel(pct, raw)}${reset ? ` · reset ${reset}` : ""}`,
    ];
    if (index === visibleBuckets.length - 1 && extraBuckets.length > 0) {
      lines.push(`+${extraBuckets.length} limit khác`);
    }
    circles.push({
      key: bucket.limitId,
      glyph,
      label: `${bucketHeader} — ${only.label} ${formatPctLabel(pct, raw)}`,
      mode: "single",
      topPct: null,
      bottomPct: null,
      singlePct: pct,
      singleReset: reset,
      tooltip: lines.join("\n"),
    });
  });

  return circles;
}

export function parseMuseQuotaCircle(
  quota: MuseQuotaSnapshot | null | undefined,
  nowMs = Date.now(),
): ParsedSplitCircle | null {
  if (!quota) return null;
  const weeklyRaw = clampPct(100 - quota.percentUsed);
  const weeklyPct = roundPct(weeklyRaw);
  const weeklyReset = formatQuotaResetShort(quota.resetsAt, nowMs);
  const weeklyLabel = quota.usageLabel?.trim() || "Hạn mức tuần";
  const hasTopup = typeof quota.topupTotal === "number" && quota.topupTotal > 0;

  if (hasTopup) {
    const topupRaw = clampPct(100 - (quota.topupPercentUsed ?? 0));
    const topupPct = roundPct(topupRaw);
    const topupLabel = quota.topupLabel?.trim() || "Additional tokens";
    const lines = [
      quota.tierName ? `Muse (${quota.tierName})` : "Muse",
      `${topupLabel} (trên): ${formatPctLabel(topupPct, topupRaw)}${quota.topupValueLabel ? ` · ${quota.topupValueLabel}` : ""}`,
      `${weeklyLabel} (dưới): ${formatPctLabel(weeklyPct, weeklyRaw)}${weeklyReset ? ` · reset ${weeklyReset}` : ""}`,
    ];
    return {
      key: "muse",
      label: `Muse — ${topupLabel} ${formatPctLabel(topupPct, topupRaw)}, ${weeklyLabel} ${formatPctLabel(weeklyPct, weeklyRaw)}`,
      mode: "split",
      topLabel: topupLabel,
      topPct: topupPct,
      bottomLabel: weeklyLabel,
      bottomPct: weeklyPct,
      bottomReset: weeklyReset,
      tooltip: lines.join("\n"),
    };
  }

  const lines = [
    quota.tierName ? `Muse (${quota.tierName})` : "Muse",
    `${weeklyLabel}: ${formatPctLabel(weeklyPct, weeklyRaw)}${weeklyReset ? ` · reset ${weeklyReset}` : ""}`,
  ];
  return {
    key: "muse",
    label: `Muse — ${weeklyLabel} ${formatPctLabel(weeklyPct, weeklyRaw)}`,
    mode: "single",
    topPct: null,
    bottomPct: null,
    singlePct: weeklyPct,
    singleReset: weeklyReset,
    tooltip: lines.join("\n"),
  };
}

function formatBalanceAmount(
  value: number,
  currencySymbol?: string,
  unit?: string,
): string {
  const sym = currencySymbol ?? (unit && unit !== "USD" ? "" : "$");
  const suffix = !sym && unit ? ` ${unit}` : "";
  if (Math.abs(value) >= 100 && Number.isInteger(value)) return `${sym}${value}${suffix}`;
  const formatted = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return `${sym}${formatted}${suffix}`;
}

export function parseGatewayQuotaCircle(
  quota: ClaudeCodeQuota | OpenAiCompatQuota | null | undefined,
  nowMs = Date.now(),
): ParsedSplitCircle | null {
  if (!quota || quota.unsupported || !quota.available) return null;
  const reset = formatQuotaResetShort(quota.resetsAt ?? quota.expiresAt, nowMs);
  const titleHead = quota.planName || quota.label || "Số dư / Quota";
  const disabled = quota.status === "exhausted" || quota.status === "expired";

  if (typeof quota.remainingPercent === "number" && Number.isFinite(quota.remainingPercent)) {
    const raw = clampPct(quota.remainingPercent);
    const pct = roundPct(raw);
    const lines = [titleHead, `Còn lại: ${formatPctLabel(pct, raw, disabled)}`];
    if (typeof quota.remainingUsd === "number" && typeof quota.limitUsd === "number") {
      lines.push(
        `${formatBalanceAmount(quota.remainingUsd, quota.currencySymbol, quota.unit)} / ${formatBalanceAmount(quota.limitUsd, quota.currencySymbol, quota.unit)}`,
      );
    }
    if (reset && !disabled) lines.push(`Reset: ${reset}`);
    return {
      key: quota.profileId || "gateway",
      label: `${titleHead} — còn ${formatPctLabel(pct, raw, disabled)}`,
      mode: "single",
      topPct: null,
      bottomPct: null,
      singlePct: pct,
      singleDisabled: disabled,
      singleReset: reset,
      tooltip: lines.join("\n"),
    };
  }

  if (typeof quota.remainingUsd === "number" && Number.isFinite(quota.remainingUsd)) {
    const depleted = quota.remainingUsd <= 0 || quota.status === "exhausted";
    const formatted = formatBalanceAmount(quota.remainingUsd, quota.currencySymbol, quota.unit);
    const lines = [titleHead, `Số dư: ${formatted}`];
    if (reset && !depleted) lines.push(`Reset: ${reset}`);
    return {
      key: quota.profileId || "gateway",
      glyph: "$",
      label: `${titleHead} — số dư ${formatted}`,
      mode: "single",
      topPct: null,
      bottomPct: null,
      singlePct: depleted ? 0 : 100,
      singleDisabled: depleted,
      singleReset: reset,
      tooltip: lines.join("\n"),
    };
  }

  return null;
}
