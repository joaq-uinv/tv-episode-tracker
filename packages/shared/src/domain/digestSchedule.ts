import { zonedTimeToUtc, zoneOffset } from './airedAt';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The Weekly Digest goes out on Mondays (getUTCDay 1) at 09:00, User's time zone (FR-35). */
const MONDAY = 1;
const DIGEST_HOUR = 9;

/**
 * This week's Weekly Digest instant (spec FR-35): Monday 09:00 in the
 * User's time zone, if `now` is in the day that follows it, else null (a
 * Digest missed for a whole day is skipped). An unknown zone counts as UTC.
 */
export function digestDueAt(now: number, timeZone: string): number | null {
  let zone = timeZone;
  let offset: number;
  try {
    offset = zoneOffset(now, zone);
  } catch {
    zone = 'UTC';
    offset = 0;
  }
  const local = new Date(now + offset);
  // Monday from 09:00, or Tuesday before 09:00: the Monday of this window.
  const back = (local.getUTCDay() - MONDAY + 7) % 7;
  if (back > 1) return null;
  const monday = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - back),
  );
  const due = zonedTimeToUtc(
    monday.getUTCFullYear(),
    monday.getUTCMonth() + 1,
    monday.getUTCDate(),
    DIGEST_HOUR,
    0,
    0,
    zone,
  );
  return now >= due && now < due + DAY ? due : null;
}

/**
 * True when `now` may be in some zone's Digest window: from Monday 09:00 at
 * UTC+14 (Sunday 19:00 UTC) to Tuesday 09:00 at UTC−12 (Tuesday 21:00 UTC).
 * Lets the scheduler skip the rest of the week without reading Users.
 */
export function digestWeekWindow(now: number): boolean {
  const sinceSunday = (((now - Date.UTC(1970, 0, 4)) % (7 * DAY)) + 7 * DAY) % (7 * DAY);
  return sinceSunday >= 19 * HOUR && sinceSunday < 2 * DAY + 21 * HOUR;
}
