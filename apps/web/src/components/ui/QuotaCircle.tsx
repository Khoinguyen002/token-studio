import type {
  AgyNodeQuota,
  ClaudeCodeQuota,
  CodexOpenAiQuota,
  MuseQuotaSnapshot,
  OpenAiCompatQuota,
} from "@studio/protocol";
import { cn } from "../../lib/cn";
import {
  BOTTOM_TRACK_PATH,
  CIRCLE_CENTER,
  CIRCLE_CIRCUMFERENCE,
  CIRCLE_RADIUS,
  TOP_TRACK_PATH,
  buildBottomArcPath,
  buildTopArcPath,
  getQuotaStrokeClass,
  getQuotaTrackClass,
  parseAgyQuotaCircles,
  parseCodexQuotaCircles,
  parseGatewayQuotaCircle,
  parseMuseQuotaCircle,
  type ParsedSplitCircle,
} from "./quotaCircleLogic";

function CenterGlyph({ glyph, className }: { glyph?: string; className?: string }) {
  if (!glyph) return null;
  return (
    <text
      x={CIRCLE_CENTER}
      y={CIRCLE_CENTER + 0.4}
      textAnchor="middle"
      dominantBaseline="central"
      className={cn("fill-zinc-200 font-semibold select-none", className)}
      style={{ fontSize: "8.2px" }}
    >
      {glyph}
    </text>
  );
}

export function SplitQuotaCircle({
  topPct,
  bottomPct,
  topDisabled = false,
  bottomDisabled = false,
  glyph,
  size = 21,
  title,
  label,
}: {
  topPct: number | null;
  bottomPct: number | null;
  topDisabled?: boolean;
  bottomDisabled?: boolean;
  glyph?: string;
  size?: number;
  title: string;
  label?: string;
}) {
  const topPath = topPct !== null && !topDisabled ? buildTopArcPath(topPct) : null;
  const bottomPath = bottomPct !== null && !bottomDisabled ? buildBottomArcPath(bottomPct) : null;

  return (
    <span
      role="img"
      aria-label={label ?? title.replace(/\n/g, ", ")}
      title={title}
      className="inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className="overflow-visible"
      >
        <path
          d={TOP_TRACK_PATH}
          strokeWidth={2.2}
          strokeLinecap="round"
          className={getQuotaTrackClass(topPct, topDisabled)}
        />
        {topPath && (
          <path
            d={topPath}
            strokeWidth={2.2}
            strokeLinecap="round"
            className={cn(
              "transition-[opacity,stroke-dashoffset] duration-200",
              getQuotaStrokeClass(topPct, topDisabled),
            )}
          />
        )}
        <path
          d={BOTTOM_TRACK_PATH}
          strokeWidth={2.2}
          strokeLinecap="round"
          className={getQuotaTrackClass(bottomPct, bottomDisabled)}
        />
        {bottomPath && (
          <path
            d={bottomPath}
            strokeWidth={2.2}
            strokeLinecap="round"
            className={cn(
              "transition-[opacity,stroke-dashoffset] duration-200",
              getQuotaStrokeClass(bottomPct, bottomDisabled),
            )}
          />
        )}
        <CenterGlyph glyph={glyph} />
      </svg>
    </span>
  );
}

export function SingleQuotaCircle({
  pct,
  disabled = false,
  glyph,
  size = 20,
  title,
  label,
}: {
  pct: number | null;
  disabled?: boolean;
  glyph?: string;
  size?: number;
  title: string;
  label?: string;
}) {
  const clamped =
    pct !== null && Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : null;
  const showValue = clamped !== null && clamped > 0 && !disabled;
  const dashOffset = showValue
    ? CIRCLE_CIRCUMFERENCE * (1 - clamped / 100)
    : CIRCLE_CIRCUMFERENCE;

  return (
    <span
      role="img"
      aria-label={label ?? title.replace(/\n/g, ", ")}
      title={title}
      className="inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className="overflow-visible"
      >
        <circle
          cx={CIRCLE_CENTER}
          cy={CIRCLE_CENTER}
          r={CIRCLE_RADIUS}
          strokeWidth={2.2}
          className={getQuotaTrackClass(clamped, disabled)}
        />
        {showValue && (
          <circle
            cx={CIRCLE_CENTER}
            cy={CIRCLE_CENTER}
            r={CIRCLE_RADIUS}
            strokeWidth={2.2}
            strokeLinecap="round"
            strokeDasharray={CIRCLE_CIRCUMFERENCE}
            strokeDashoffset={dashOffset}
            transform={`rotate(-90 ${CIRCLE_CENTER} ${CIRCLE_CENTER})`}
            className={cn(
              "transition-[opacity,stroke-dashoffset] duration-200",
              getQuotaStrokeClass(clamped, disabled),
            )}
          />
        )}
        <CenterGlyph glyph={glyph} />
      </svg>
    </span>
  );
}

function LoadingQuotaRing({
  size = 21,
  glyph,
  split = true,
  label = "Đang tải quota",
}: {
  size?: number;
  glyph?: string;
  split?: boolean;
  label?: string;
}) {
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      className="inline-flex items-center justify-center shrink-0 animate-pulse"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        {split ? (
          <>
            <path
              d={TOP_TRACK_PATH}
              strokeWidth={2.2}
              strokeLinecap="round"
              className="stroke-white/[0.16]"
            />
            <path
              d={BOTTOM_TRACK_PATH}
              strokeWidth={2.2}
              strokeLinecap="round"
              className="stroke-white/[0.16]"
            />
          </>
        ) : (
          <circle
            cx={CIRCLE_CENTER}
            cy={CIRCLE_CENTER}
            r={CIRCLE_RADIUS}
            strokeWidth={2.2}
            className="stroke-white/[0.16]"
          />
        )}
        <CenterGlyph glyph={glyph} className="fill-zinc-500" />
      </svg>
    </span>
  );
}

function ErrorQuotaRing({
  size = 21,
  error,
}: {
  size?: number;
  error: string;
}) {
  const title = `Lỗi tải quota: ${error}`;
  return (
    <span
      role="img"
      aria-label={title}
      title={title}
      className="inline-flex items-center justify-center shrink-0"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <circle
          cx={CIRCLE_CENTER}
          cy={CIRCLE_CENTER}
          r={CIRCLE_RADIUS}
          strokeWidth={2}
          className="stroke-rose-400/35"
        />
        <CenterGlyph glyph="!" className="fill-rose-400" />
      </svg>
    </span>
  );
}

function ParsedCircleItem({
  item,
  size,
}: {
  item: ParsedSplitCircle;
  size: number;
}) {
  if (item.mode === "split") {
    return (
      <SplitQuotaCircle
        topPct={item.topPct}
        bottomPct={item.bottomPct}
        topDisabled={item.topDisabled}
        bottomDisabled={item.bottomDisabled}
        glyph={item.glyph}
        size={size}
        title={item.tooltip}
        label={item.label}
      />
    );
  }
  return (
    <SingleQuotaCircle
      pct={item.singlePct ?? null}
      disabled={item.singleDisabled}
      glyph={item.glyph}
      size={size}
      title={item.tooltip}
      label={item.label}
    />
  );
}

export function AgyAccountQuotaCircles({
  quota,
  loading = false,
  authenticated = false,
  size = 21,
  nowMs,
}: {
  quota: AgyNodeQuota | null | undefined;
  loading?: boolean;
  authenticated?: boolean;
  size?: number;
  nowMs?: number;
}) {
  if (!authenticated) return null;
  const circles = parseAgyQuotaCircles(quota, nowMs);
  if (circles.length > 0) {
    return (
      <span className="inline-flex items-center gap-1 shrink-0">
        {circles.map((item) => (
          <ParsedCircleItem key={item.key} item={item} size={size} />
        ))}
      </span>
    );
  }
  if (quota && !quota.available) {
    return <ErrorQuotaRing size={size} error={quota.error || "Không có dữ liệu quota"} />;
  }
  if (loading && !quota) {
    return (
      <span className="inline-flex items-center gap-1 shrink-0">
        <LoadingQuotaRing size={size} glyph="G" split label="Đang tải quota Gemini" />
        <LoadingQuotaRing size={size} glyph="C" split label="Đang tải quota Claude/GPT" />
      </span>
    );
  }
  return null;
}

export function CodexAccountQuotaCircles({
  quota,
  loading = false,
  authenticated = false,
  size = 21,
  nowMs,
}: {
  quota: CodexOpenAiQuota | null | undefined;
  loading?: boolean;
  authenticated?: boolean;
  size?: number;
  nowMs?: number;
}) {
  if (!authenticated) return null;
  const circles = parseCodexQuotaCircles(quota, nowMs);
  if (circles.length > 0) {
    return (
      <span className="inline-flex items-center gap-1 shrink-0">
        {circles.map((item) => (
          <ParsedCircleItem key={item.key} item={item} size={size} />
        ))}
      </span>
    );
  }
  if (quota && !quota.available) {
    return <ErrorQuotaRing size={size} error={quota.error || "Không có dữ liệu quota"} />;
  }
  if (loading && !quota) {
    return <LoadingQuotaRing size={size} split label="Đang tải quota ChatGPT" />;
  }
  return null;
}

export function MuseAccountQuotaCircle({
  quota,
  loading = false,
  error = null,
  authConfigured = false,
  size = 21,
  nowMs,
}: {
  quota: MuseQuotaSnapshot | null | undefined;
  loading?: boolean;
  error?: string | null;
  authConfigured?: boolean;
  size?: number;
  nowMs?: number;
}) {
  if (!authConfigured) return null;
  const parsed = parseMuseQuotaCircle(quota, nowMs);
  if (parsed) {
    return <ParsedCircleItem item={parsed} size={size} />;
  }
  if (error) {
    return <ErrorQuotaRing size={size} error={error} />;
  }
  if (loading) {
    return <LoadingQuotaRing size={size} split={false} label="Đang tải hạn mức Muse" />;
  }
  return null;
}

export function GatewayProfileQuotaCircle({
  quota,
  loading = false,
  configured = false,
  size = 20,
  nowMs,
}: {
  quota: ClaudeCodeQuota | OpenAiCompatQuota | null | undefined;
  loading?: boolean;
  configured?: boolean;
  size?: number;
  nowMs?: number;
}) {
  if (!configured) return null;
  if (quota?.unsupported) return null;
  const parsed = parseGatewayQuotaCircle(quota, nowMs);
  if (parsed) {
    return <ParsedCircleItem item={parsed} size={size} />;
  }
  if (quota && !quota.available) {
    return <ErrorQuotaRing size={size} error={quota.error || "Không tải được số dư"} />;
  }
  if (loading && !quota) {
    return <LoadingQuotaRing size={size} split={false} label="Đang tải số dư" />;
  }
  return null;
}
