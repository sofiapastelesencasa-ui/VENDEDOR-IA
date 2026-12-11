export interface QuietHoursConfig {
  start: string; // "HH:MM", default "21:00"
  end: string; // "HH:MM", default "08:00"
  timeZone: string; // default "America/Lima"
}

export function normalizeHHMM(raw: string | undefined, fallback: string): string {
  const trimmed = (raw || '').trim();
  const match = trimmed.match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return fallback;
  }
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function normalizeTimeZone(raw: string | undefined, fallback = 'America/Lima'): string {
  const candidate = (raw || '').trim() || fallback;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate;
  } catch {
    return fallback;
  }
}

function parseMinutesOfDay(hhmm: string, fallbackMinutes: number): number {
  const match = hhmm.match(/^(\d{2}):(\d{2})$/);
  if (!match) return fallbackMinutes;
  return Number(match[1]) * 60 + Number(match[2]);
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function getZonedParts(dateMs: number, timeZone: string): ZonedParts {
  const tz = normalizeTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(dateMs));
  const lookup = (type: string) => Number(parts.find((p) => p.type === type)?.value || '0');
  const rawHour = lookup('hour');
  return {
    year: lookup('year'),
    month: lookup('month'),
    day: lookup('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: lookup('minute'),
    second: lookup('second'),
  };
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number {
  const tz = normalizeTimeZone(timeZone);
  const targetUtcAsIfWall = Date.UTC(year, month - 1, day, hour, minute, second);

  const p1 = getZonedParts(targetUtcAsIfWall, tz);
  const wall1AsUtc = Date.UTC(p1.year, p1.month - 1, p1.day, p1.hour, p1.minute, p1.second);
  const offset1 = wall1AsUtc - targetUtcAsIfWall;
  const guess2 = targetUtcAsIfWall - offset1;

  const p2 = getZonedParts(guess2, tz);
  const wall2AsUtc = Date.UTC(p2.year, p2.month - 1, p2.day, p2.hour, p2.minute, p2.second);
  const offset2 = wall2AsUtc - guess2;
  return targetUtcAsIfWall - offset2;
}

function addCalendarDays(year: number, month: number, day: number, deltaDays: number): {
  year: number;
  month: number;
  day: number;
} {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function isTimeInQuietHours(dateMs: number, config: QuietHoursConfig): boolean {
  const startStr = normalizeHHMM(config.start, '21:00');
  const endStr = normalizeHHMM(config.end, '08:00');
  const startMins = parseMinutesOfDay(startStr, 21 * 60);
  const endMins = parseMinutesOfDay(endStr, 8 * 60);

  if (startMins === endMins) {
    return false;
  }

  const parts = getZonedParts(dateMs, config.timeZone);
  const localMins = parts.hour * 60 + parts.minute;

  if (startMins > endMins) {
    // Overnight quiet hours (e.g., 21:00 to 08:00)
    return localMins >= startMins || localMins < endMins;
  }
  // Same-day quiet hours (e.g., 13:00 to 15:00)
  return localMins >= startMins && localMins < endMins;
}

function computeQuietBoundariesAround(
  targetMs: number,
  config: QuietHoursConfig,
): { backwardAllowedMs: number; forwardAllowedMs: number } {
  const startStr = normalizeHHMM(config.start, '21:00');
  const endStr = normalizeHHMM(config.end, '08:00');
  const startMins = parseMinutesOfDay(startStr, 21 * 60);
  const endMins = parseMinutesOfDay(endStr, 8 * 60);
  const startHour = Math.floor(startMins / 60);
  const startMin = startMins % 60;
  const endHour = Math.floor(endMins / 60);
  const endMin = endMins % 60;

  const parts = getZonedParts(targetMs, config.timeZone);
  const localMins = parts.hour * 60 + parts.minute;

  let startDate = { year: parts.year, month: parts.month, day: parts.day };
  let endDate = { year: parts.year, month: parts.month, day: parts.day };

  if (startMins > endMins) {
    if (localMins < endMins) {
      startDate = addCalendarDays(parts.year, parts.month, parts.day, -1);
    } else if (localMins >= startMins) {
      endDate = addCalendarDays(parts.year, parts.month, parts.day, 1);
    }
  }

  const startBoundaryMs = zonedWallClockToUtcMs(
    startDate.year,
    startDate.month,
    startDate.day,
    startHour,
    startMin,
    0,
    config.timeZone,
  );
  // 1 minute before quiet_hours_start so it is strictly outside the quiet range
  const backwardAllowedMs = startBoundaryMs - 60_000;

  const forwardAllowedMs = zonedWallClockToUtcMs(
    endDate.year,
    endDate.month,
    endDate.day,
    endHour,
    endMin,
    0,
    config.timeZone,
  );

  return { backwardAllowedMs, forwardAllowedMs };
}

/**
 * Adjusts a target timestamp to fall outside quiet hours and strictly within the 24h WhatsApp window.
 * Picks the closest valid allowed boundary (backward or forward). Returns null if no valid slot fits.
 */
export function adjustTimestampForQuietHours(params: {
  targetMs: number;
  windowStartMs: number;
  windowEndMs: number;
  nowMs?: number;
  config: QuietHoursConfig;
}): number | null {
  const { targetMs, windowStartMs, windowEndMs, config } = params;
  const nowMs = params.nowMs ?? Date.now();
  const minAllowedMs = Math.max(nowMs + 10_000, windowStartMs + 10_000);
  const maxAllowedMs = windowEndMs - 60_000;

  if (minAllowedMs > maxAllowedMs) {
    return null;
  }

  if (!isTimeInQuietHours(targetMs, config)) {
    if (targetMs >= minAllowedMs && targetMs <= maxAllowedMs) {
      return targetMs;
    }
    if (targetMs > maxAllowedMs) {
      // Target itself exceeds 24h window -> check if clamping near maxAllowedMs is outside quiet hours
      if (!isTimeInQuietHours(maxAllowedMs, config)) {
        return maxAllowedMs;
      }
      const { backwardAllowedMs } = computeQuietBoundariesAround(maxAllowedMs, config);
      if (
        backwardAllowedMs >= minAllowedMs &&
        backwardAllowedMs <= maxAllowedMs &&
        !isTimeInQuietHours(backwardAllowedMs, config)
      ) {
        return backwardAllowedMs;
      }
      return null;
    }
    return minAllowedMs;
  }

  const { backwardAllowedMs, forwardAllowedMs } = computeQuietBoundariesAround(targetMs, config);
  const candidates = [backwardAllowedMs, forwardAllowedMs].filter(
    (c) => c >= minAllowedMs && c <= maxAllowedMs && !isTimeInQuietHours(c, config),
  );

  if (candidates.length === 0) {
    return null;
  }

  candidates.sort((a, b) => Math.abs(a - targetMs) - Math.abs(b - targetMs));
  return candidates[0];
}

export function getNextAllowedTimeAfterQuietHours(params: {
  nowMs: number;
  windowEndMs: number;
  config: QuietHoursConfig;
}): number | null {
  const { nowMs, windowEndMs, config } = params;
  if (!isTimeInQuietHours(nowMs, config)) {
    return nowMs;
  }
  const { forwardAllowedMs } = computeQuietBoundariesAround(nowMs, config);
  const maxAllowedMs = windowEndMs - 60_000;
  if (
    forwardAllowedMs > nowMs &&
    forwardAllowedMs <= maxAllowedMs &&
    !isTimeInQuietHours(forwardAllowedMs, config)
  ) {
    return forwardAllowedMs;
  }
  return null;
}
