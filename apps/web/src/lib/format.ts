/**
 * Display helpers (docs/design.md §3, §5). All times are shown in the
 * User's time zone, 24 h, es-AR.
 */
import type { Episode, UpcomingEpisode } from '../api/types';

const pad = (n: number) => String(n).padStart(2, '0');

/** "S03E05"; Specials read "Especial 2". */
export function episodeCode(ep: Pick<Episode, 'season' | 'number' | 'isSpecial'>): string {
  return ep.isSpecial ? `Especial ${ep.number}` : `S${pad(ep.season)}E${pad(ep.number)}`;
}

/** "S03E05 · El regreso" (or just the code when the Episode has no name). */
export function episodeLabel(ep: Pick<Episode, 'season' | 'number' | 'isSpecial' | 'name'>) {
  return ep.name ? `${episodeCode(ep)} · ${ep.name}` : episodeCode(ep);
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: string;
}

const partFormatters = new Map<string, Intl.DateTimeFormat>();

export function zonedParts(instant: number, timeZone: string): ZonedParts {
  let f = partFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('es-AR', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'long',
    });
    partFormatters.set(timeZone, f);
  }
  const out: Record<string, string> = {};
  for (const p of f.formatToParts(instant)) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    weekday: out.weekday ?? '',
  };
}

/** "22:00" in the User's zone. */
export function timeOfDay(instant: number, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** "12/11/2026 22:00", or only the date for date-only Episodes, or "Sin fecha". */
export function airDateLabel(ep: Pick<Episode, 'airedAt' | 'airPrecision'>, timeZone: string) {
  if (ep.airedAt === null || ep.airPrecision === 'none') return 'Sin fecha';
  const p = zonedParts(ep.airedAt, timeZone);
  const date = `${pad(p.day)}/${pad(p.month)}/${p.year}`;
  return ep.airPrecision === 'exact' ? `${date} ${pad(p.hour)}:${pad(p.minute)}` : date;
}

/** Calendar-day key "YYYY-MM-DD" of an instant in `timeZone`. */
export function dayKey(instant: number, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** Whole days from `now`'s day to `instant`'s day, in `timeZone`. */
export function dayDiff(instant: number, now: number, timeZone: string): number {
  const toUtcDay = (k: string) => Date.parse(`${k}T00:00:00Z`) / 86_400_000;
  return Math.round(toUtcDay(dayKey(instant, timeZone)) - toUtcDay(dayKey(now, timeZone)));
}

/** "Hoy", "Mañana", or "Jueves 11/12" (design §3.2). */
export function dayLabel(instant: number, now: number, timeZone: string): string {
  const diff = dayDiff(instant, now, timeZone);
  if (diff === 0) return 'Hoy';
  if (diff === 1) return 'Mañana';
  const p = zonedParts(instant, timeZone);
  const weekday = p.weekday.charAt(0).toUpperCase() + p.weekday.slice(1);
  return `${weekday} ${pad(p.day)}/${pad(p.month)}`;
}

/** "hace 2 h", "hace 3 días", "recién" (design §3.1). */
export function relativePast(instant: number, now: number): string {
  const minutes = Math.floor((now - instant) / 60_000);
  if (minutes < 1) return 'recién';
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'ayer';
  if (days < 30) return `hace ${days} días`;
  const months = Math.floor(days / 30);
  if (months < 12) return months === 1 ? 'hace 1 mes' : `hace ${months} meses`;
  const years = Math.floor(days / 365);
  return years <= 1 ? 'hace 1 año' : `hace ${years} años`;
}

export interface UpcomingRow {
  key: string;
  showId: number;
  showName: string;
  posterUrl: string | null;
  /** "S02E08", or "T2 · 8 capítulos" for a Release Batch. */
  code: string;
  /** "22:00", or "fecha sin hora". */
  time: string;
  episodeIds: number[];
}

export interface UpcomingDay {
  key: string;
  label: string;
  rows: UpcomingRow[];
}

/**
 * Próximos (design §3.2): Episodes grouped by day in the User's zone; a
 * Show's Episodes airing at the same instant (a Release Batch) collapse
 * into one row. Input must be in air order, as the API returns it.
 */
export function groupUpcoming(
  episodes: readonly UpcomingEpisode[],
  now: number,
  timeZone: string,
): UpcomingDay[] {
  const days: UpcomingDay[] = [];
  const seasonsOf = new Map<UpcomingRow, Set<number>>();
  for (const ep of episodes) {
    if (ep.airedAt === null) continue;
    const key = dayKey(ep.airedAt, timeZone);
    let day = days.at(-1);
    if (!day || day.key !== key) {
      day = { key, label: dayLabel(ep.airedAt, now, timeZone), rows: [] };
      days.push(day);
    }
    const batchKey = `${ep.showId}:${ep.airedAt}`;
    const row = day.rows.find((r) => r.key === batchKey);
    if (row) {
      row.episodeIds.push(ep.id);
      const seasons = seasonsOf.get(row)!;
      seasons.add(ep.season);
      const label = seasons.size === 1 ? `T${ep.season}` : 'Varias temporadas';
      row.code = `${label} · ${row.episodeIds.length} capítulos`;
      continue;
    }
    const added: UpcomingRow = {
      key: batchKey,
      showId: ep.showId,
      showName: ep.showName,
      posterUrl: ep.posterUrl,
      code: episodeCode(ep),
      time: ep.airPrecision === 'exact' ? timeOfDay(ep.airedAt, timeZone) : 'fecha sin hora',
      episodeIds: [ep.id],
    };
    day.rows.push(added);
    seasonsOf.set(added, new Set([ep.season]));
  }
  return days;
}

/** Up to two initials for a poster placeholder. */
export function initials(name: string): string {
  const words = name.split(/\s+/).filter((w) => /\p{L}|\p{N}/u.test(w));
  return words
    .slice(0, 2)
    .map((w) => [...w][0]!.toUpperCase())
    .join('');
}

/** A stable placeholder hue per Show, so posters without an image stay recognisable. */
export function placeholderColor(id: number): string {
  return `hsl(${(id * 47) % 360} 38% 38%)`;
}
