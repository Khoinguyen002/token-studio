export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

function parseField(
  token: string,
  min: number,
  max: number,
  fieldName: string,
  mapValue?: (val: number) => number,
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = token.trim();
  if (!trimmed) {
    throw new Error(`Empty cron ${fieldName} field.`);
  }
  const values = new Set<number>();
  const isWildcard = trimmed === "*";

  for (const part of trimmed.split(",")) {
    const p = part.trim();
    if (!p) {
      throw new Error(`Invalid empty list entry in cron ${fieldName} field: "${token}".`);
    }

    const slashParts = p.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid step syntax in cron ${fieldName} field: "${p}".`);
    }
    const rangeExpr = slashParts[0]!;
    let step = 1;
    if (slashParts.length === 2) {
      if (!/^\d+$/.test(slashParts[1]!)) {
        throw new Error(`Invalid step value in cron ${fieldName} field: "${p}".`);
      }
      step = Number(slashParts[1]);
      if (step <= 0) {
        throw new Error(`Step must be > 0 in cron ${fieldName} field: "${p}".`);
      }
    }

    let start: number;
    let end: number;
    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const dashParts = rangeExpr.split("-");
      if (dashParts.length !== 2 || !/^\d+$/.test(dashParts[0]!) || !/^\d+$/.test(dashParts[1]!)) {
        throw new Error(`Invalid range in cron ${fieldName} field: "${p}".`);
      }
      start = Number(dashParts[0]);
      end = Number(dashParts[1]);
      if (start < min || end > max || start > end) {
        throw new Error(
          `Range out of bounds (${min}-${max}) in cron ${fieldName} field: "${p}".`,
        );
      }
    } else {
      if (!/^\d+$/.test(rangeExpr)) {
        throw new Error(`Invalid number in cron ${fieldName} field: "${p}".`);
      }
      start = Number(rangeExpr);
      end = slashParts.length === 2 ? max : start;
      if (start < min || start > max) {
        throw new Error(
          `Value out of bounds (${min}-${max}) in cron ${fieldName} field: "${p}".`,
        );
      }
    }

    for (let v = start; v <= end; v += step) {
      values.add(mapValue ? mapValue(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${fieldName} field matched no values: "${token}".`);
  }
  return { values, isWildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have exactly 5 fields (minute hour dayOfMonth month dayOfWeek); got ${fields.length}.`,
    );
  }

  const minF = parseField(fields[0]!, 0, 59, "minute");
  const hourF = parseField(fields[1]!, 0, 23, "hour");
  const domF = parseField(fields[2]!, 1, 31, "dayOfMonth");
  const monthF = parseField(fields[3]!, 1, 12, "month");
  const dowF = parseField(fields[4]!, 0, 7, "dayOfWeek", (v) => (v === 7 ? 0 : v));

  return {
    minutes: minF.values,
    hours: hourF.values,
    daysOfMonth: domF.values,
    months: monthF.values,
    daysOfWeek: dowF.values,
    domWildcard: domF.isWildcard,
    dowWildcard: dowF.isWildcard,
  };
}

function matchesDay(parsed: ParsedCron, d: Date): boolean {
  const month = d.getMonth() + 1;
  if (!parsed.months.has(month)) return false;

  const dom = d.getDate();
  const dow = d.getDay();

  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return parsed.daysOfWeek.has(dow);
  if (parsed.dowWildcard) return parsed.daysOfMonth.has(dom);
  return parsed.daysOfMonth.has(dom) || parsed.daysOfWeek.has(dow);
}

/**
 * Computes the next firing timestamp (epoch ms) strictly after `fromMs`
 * using the server's local timezone. Searches up to 3000 days (~8.2 years),
 * enough to bridge the 2096 -> 2104 leap-day century gap (2100 is not a leap year).
 *
 * DST policy: wall-clock times that do not exist on a spring-forward day
 * (e.g. 02:30 in a zone jumping 02:00 -> 03:00) are skipped rather than
 * shifted to an adjacent hour.
 */
export function nextCronTimestamp(expr: string, fromMs = Date.now()): number {
  const parsed = parseCronExpression(expr);
  const startMinuteMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const cursor = new Date(startMinuteMs);
  const maxDays = 3000;

  for (let dayOffset = 0; dayOffset <= maxDays; dayOffset++) {
    if (!matchesDay(parsed, cursor)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const year = cursor.getFullYear();
    const month = cursor.getMonth();
    const day = cursor.getDate();
    const startHour = cursor.getHours();
    for (let h = startHour; h <= 23; h++) {
      if (!parsed.hours.has(h)) continue;
      const startMin = h === startHour ? cursor.getMinutes() : 0;
      for (let m = startMin; m <= 59; m++) {
        if (!parsed.minutes.has(m)) continue;
        const candidate = new Date(year, month, day, h, m, 0, 0);
        // Skip nonexistent wall-clock times (DST spring-forward gap) instead of
        // letting the runtime normalize them into the next hour.
        if (
          candidate.getFullYear() !== year ||
          candidate.getMonth() !== month ||
          candidate.getDate() !== day ||
          candidate.getHours() !== h ||
          candidate.getMinutes() !== m
        ) {
          continue;
        }
        const ts = candidate.getTime();
        if (ts > fromMs) return ts;
      }
    }

    cursor.setDate(cursor.getDate() + 1);
    cursor.setHours(0, 0, 0, 0);
  }

  throw new Error(`Cron expression "${expr}" never matches within 3000 days.`);
}
