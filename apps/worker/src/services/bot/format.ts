/**
 * Dates for bot messages, in the User's time zone, 24 h, es-AR (design §3,
 * §4). The same rules as the PWA's lib/format.ts.
 */

const pad = (n: number) => String(n).padStart(2, '0');
const formatters = new Map<string, Intl.DateTimeFormat>();

function zoned(instant: number, timeZone: string) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('es-AR', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(instant)) out[p.type] = p.value;
  return {
    key: `${out.year}-${pad(Number(out.month))}-${pad(Number(out.day))}`,
    time: `${pad(Number(out.hour))}:${pad(Number(out.minute))}`,
  };
}

/**
 * The Catalog's calendar date of a date-only Episode: its instant is 23:59:59
 * in the network's zone, and ten hours earlier falls on that same UTC date
 * for any offset from UTC-10 to UTC+13 (see the PWA's catalogDate).
 */
const catalogDate = (airedAt: number) =>
  new Date(airedAt - 10 * 3_600_000).toISOString().slice(0, 10);

/** The day an Episode is listed under ("YYYY-MM-DD") and its time, if it has one. */
export function airDay(
  ep: { airedAt: number; airPrecision: 'exact' | 'date' | 'none' },
  timeZone: string,
): { key: string; time: string | null } {
  if (ep.airPrecision === 'exact') return zoned(ep.airedAt, timeZone);
  return { key: catalogDate(ep.airedAt), time: null };
}

const toUtcDay = (key: string) => Date.parse(`${key}T00:00:00Z`) / 86_400_000;
// Built on first use: loading the es-AR locale data costs CPU, and a cold
// scheduled tick that sends nothing must not pay it (architecture §8).
let weekday: Intl.DateTimeFormat | undefined;

/** "Hoy", "Mañana", or "Jueves 18/12" for a day key. */
export function dayLabel(key: string, now: number, timeZone: string): string {
  const diff = Math.round(toUtcDay(key) - toUtcDay(zoned(now, timeZone).key));
  if (diff === 0) return 'Hoy';
  if (diff === 1) return 'Mañana';
  weekday ??= new Intl.DateTimeFormat('es-AR', { weekday: 'long', timeZone: 'UTC' });
  const name = weekday.format(Date.parse(`${key}T12:00:00Z`));
  const [, m, d] = key.split('-');
  return `${name.charAt(0).toUpperCase() + name.slice(1)} ${d}/${m}`;
}
