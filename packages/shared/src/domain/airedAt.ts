/**
 * When an Episode Airs (CONTEXT.md "Aired"; spec FR-30; architecture §8).
 *
 * - exact air time known → that instant, precision "exact";
 * - only the date known → 23:59:59 of that day in the network's time zone,
 *   precision "date";
 * - no date → never Aired, precision "none".
 */
export type AirPrecision = 'exact' | 'date' | 'none';

export interface AirTimeInput {
  /** ISO-8601 instant with offset, e.g. "2026-12-10T01:00:00+00:00". */
  airstamp: string | null;
  /** Local air date "YYYY-MM-DD" in the network's zone. */
  airdate: string | null;
  /** Local air time "HH:MM"; empty or null when the network gives no time. */
  airtime: string | null;
}

export interface AirTime {
  airedAt: number | null;
  precision: AirPrecision;
}

/** Zone used when the Catalog names no network or web-channel zone. */
export const FALLBACK_TIME_ZONE = 'UTC';

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function airedAt(input: AirTimeInput, timeZone: string | null): AirTime {
  const date = input.airdate ? DATE.exec(input.airdate) : null;
  if (input.airstamp && input.airtime) {
    const instant = Date.parse(input.airstamp);
    if (!Number.isNaN(instant)) return { airedAt: instant, precision: 'exact' };
  }
  if (!date) return { airedAt: null, precision: 'none' };
  const [, y, m, d] = date;
  return {
    airedAt: zonedTimeToUtc(
      Number(y),
      Number(m),
      Number(d),
      23,
      59,
      59,
      timeZone ?? FALLBACK_TIME_ZONE,
    ),
    precision: 'date',
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Offset of `timeZone` from UTC at `instant`, in ms (positive east of UTC). */
export function zoneOffset(instant: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(instant)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  const asUtc = Date.UTC(
    parts.year!,
    parts.month! - 1,
    parts.day!,
    parts.hour!,
    parts.minute!,
    parts.second!,
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The UTC instant of a wall-clock time in `timeZone`. An unknown zone falls
 * back to UTC. (Date-only Episodes use 23:59:59, which no current zone skips
 * or repeats at a DST change.)
 */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  try {
    // Two passes converge for every real-world zone, DST transitions included.
    let guess = wall - zoneOffset(wall, timeZone);
    guess = wall - zoneOffset(guess, timeZone);
    return guess;
  } catch {
    return wall;
  }
}
