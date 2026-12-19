import { zonedTimeToUtc, zoneOffset } from './airedAt';

/** A User's Quiet Hours (CONTEXT.md): "HH:MM" wall-clock times in their time zone. */
export interface QuietHours {
  timeZone: string;
  quietStart: string;
  quietEnd: string;
}

const MINUTE = 60_000;
const DAY = 1440;

/** Minutes after midnight of an "HH:MM" time, or null if it is not one. */
function minutes(clock: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(clock);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** The zone's offset at `instant`; an unknown zone counts as UTC. */
function offset(instant: number, timeZone: string): number {
  try {
    return zoneOffset(instant, timeZone);
  } catch {
    return 0;
  }
}

/**
 * When an Alert created at `now` may be delivered (spec FR-32, architecture
 * §8): `now`, unless `now` falls in the User's local window
 * `[quietStart, quietEnd)`, which may cross midnight; then the next
 * `quietEnd` in the User's zone. Equal start and end, or a time that is not
 * "HH:MM", means no Quiet Hours. Never earlier than `now`.
 */
export function deliverAfter(now: number, quiet: QuietHours): number {
  const start = minutes(quiet.quietStart);
  const end = minutes(quiet.quietEnd);
  if (start === null || end === null || start === end) return now;
  const local = new Date(now + offset(now, quiet.timeZone));
  const at = local.getUTCHours() * 60 + local.getUTCMinutes();
  const inside = start < end ? at >= start && at < end : at >= start || at < end;
  if (!inside) return now;
  // Today's end, or tomorrow's when the window crosses midnight and we are before it.
  const day = start > end && at >= start ? 1 : 0;
  const endDay = new Date(
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + day),
  );
  const result = zonedTimeToUtc(
    endDay.getUTCFullYear(),
    endDay.getUTCMonth() + 1,
    endDay.getUTCDate(),
    Math.floor(end / 60),
    end % 60,
    0,
    quiet.timeZone,
  );
  // A DST change inside the window can only shift the end; it never goes back in time,
  // and never more than a day ahead.
  return Math.min(Math.max(result, now), now + DAY * MINUTE);
}
