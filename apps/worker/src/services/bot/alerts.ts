import type { InlineKeyboard } from '../../providers/telegram';
import { signCallback } from '../../security/telegram';
import { airDay, dayLabel } from './format';
import { clip, episodeCode, episodeLine } from './messages';

/** An Episode as an alert shows it. */
export interface AlertEpisodeView {
  id: number;
  showId: number;
  showName: string;
  season: number;
  number: number;
  name: string | null;
  isSpecial: boolean;
  airedAt: number;
  airPrecision: 'exact' | 'date' | 'none';
}

/** Episode lines listed in a Release Batch alert. */
export const BATCH_LINES_MAX = 10;

/**
 * A New Episode Alert (design §4): one Episode with [✅ Visto], or a
 * Release Batch ("8 capítulos nuevos (T2)") with [📋 Ver lista] (the
 * Batch's Episodes with their Watch States, `l` with the alert id) and
 * [✅ Vistos hasta S02E08] (mark up to the Batch's last Episode, `t`).
 * Plain text, like every bot message.
 */
export async function newEpisodeAlert(
  alertId: number,
  episodes: AlertEpisodeView[],
  chatId: number,
  secret: string,
  timeZone: string,
  now: number,
): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const first = episodes[0]!;
  const show = clip(first.showName, 60);
  const { key, time } = airDay(first, zone(timeZone));
  const day = dayLabel(key, now, zone(timeZone));
  const aired = `Salió ${day.charAt(0).toLowerCase()}${day.slice(1)}${time ? ` ${time}` : ''}`;
  if (episodes.length === 1) {
    return {
      text: `📺 ${show}\n${episodeLine(first)}\n${aired}`,
      keyboard: [
        [
          { text: '✅ Visto', callback_data: await signCallback(secret, chatId, 'w', first.id) },
          {
            text: '📋 Pendientes de la serie',
            callback_data: await signCallback(secret, chatId, 'b', first.showId),
          },
        ],
      ],
    };
  }
  const seasons = [...new Set(episodes.filter((e) => !e.isSpecial).map((e) => e.season))];
  const where =
    seasons.length === 0
      ? ''
      : ` (T${seasons[0]}${seasons.length > 1 ? `–T${seasons.at(-1)}` : ''})`;
  const lines = [`📺 ${show} · ${episodes.length} capítulos nuevos${where}`, aired, ''];
  for (const ep of episodes.slice(0, BATCH_LINES_MAX)) lines.push(episodeLine(ep, 40));
  if (episodes.length > BATCH_LINES_MAX) lines.push(`+${episodes.length - BATCH_LINES_MAX} más`);
  const row = [
    { text: '📋 Ver lista', callback_data: await signCallback(secret, chatId, 'l', alertId) },
  ];
  const target = upToTarget(episodes);
  if (target) {
    row.push({
      text: `✅ Vistos hasta ${episodeCode(target)}`,
      callback_data: await signCallback(secret, chatId, 't', target.id),
    });
  }
  return { text: lines.join('\n'), keyboard: [row] };
}

/**
 * The Episode a Release Batch's [✅ Vistos hasta …] marks up to: its last
 * non-Special in story order (undefined for a Batch of Specials only).
 */
export function upToTarget<
  E extends { season: number; number: number; id: number; isSpecial: boolean },
>(episodes: readonly E[]): E | undefined {
  return episodes
    .filter((e) => !e.isSpecial)
    .sort((a, b) => a.season - b.season || a.number - b.number || a.id - b.id)
    .at(-1);
}

/** An Episode as a Postponement Notice shows it: its new instant, or none. */
export type PostponedEpisodeView = Omit<AlertEpisodeView, 'airedAt'> & { airedAt: number | null };

/** Episode lines listed in a Postponement Notice of several Episodes. */
export const POSTPONED_LINES_MAX = 10;

/**
 * A Postponement Notice (spec FR-34, design §4): `⏰ El Faro S02E06 se
 * pospuso para el jueves 18/12 23:00.`, or one line per Episode when a
 * refresh postponed several of a Show's. No buttons.
 */
export function postponementNotice(
  episodes: PostponedEpisodeView[],
  timeZone: string,
  now: number,
): { text: string } {
  const first = episodes[0]!;
  const show = clip(first.showName, 60);
  const tz = zone(timeZone);
  const when = (ep: PostponedEpisodeView) => {
    if (ep.airedAt === null) return null;
    const { key, time } = airDay({ airedAt: ep.airedAt, airPrecision: ep.airPrecision }, tz);
    const day = dayLabel(key, now, tz);
    return { day, time };
  };
  if (episodes.length === 1) {
    const w = when(first);
    const to = !w
      ? 'sin fecha'
      : `para ${w.day === 'Hoy' || w.day === 'Mañana' ? w.day.toLowerCase() : `el ${w.day.toLowerCase()}`}${w.time ? ` ${w.time}` : ''}`;
    return { text: `⏰ ${show} ${episodeCode(first)} se pospuso ${to}.` };
  }
  const lines = [`⏰ ${show}: se pospusieron ${episodes.length} capítulos`, ''];
  for (const ep of episodes.slice(0, POSTPONED_LINES_MAX)) {
    const w = when(ep);
    const to = w ? `${w.day.toLowerCase()}${w.time ? ` ${w.time}` : ''}` : 'sin fecha';
    lines.push(`${episodeCode(ep)} → ${to}`);
  }
  if (episodes.length > POSTPONED_LINES_MAX) {
    lines.push(`+${episodes.length - POSTPONED_LINES_MAX} más`);
  }
  return { text: lines.join('\n') };
}

/** An Episode in a list by day: /upcoming and the Weekly Digest. */
export interface DayListEpisode {
  showName: string;
  season: number;
  number: number;
  isSpecial: boolean;
  airedAt: number;
  airPrecision: 'exact' | 'date' | 'none';
}

/** Lines grouped by day ("Hoy:", "Jueves 18/12:"), one per Episode with its time. */
export function dayLines(episodes: DayListEpisode[], timeZone: string, now: number): string[] {
  const tz = zone(timeZone);
  const lines: string[] = [];
  let day = '';
  for (const ep of episodes) {
    const { key, time } = airDay(ep, tz);
    if (key !== day) {
      day = key;
      lines.push('', `${dayLabel(key, now, tz)}:`);
    }
    lines.push(`   ${time ?? 'Sin hora'} · ${clip(ep.showName, 40)} ${episodeCode(ep)}`);
  }
  return lines;
}

/** Episode lines in a Weekly Digest (design §4). */
export const DIGEST_LINES_MAX = 20;

/**
 * A Weekly Digest (spec FR-35, design §4): the Episodes of Watching shows
 * airing in the next 7 days, by day, at most 20 lines, then "+N más en la
 * app". `total` counts them all. No buttons.
 */
export function weeklyDigest(
  episodes: DayListEpisode[],
  total: number,
  timeZone: string,
  now: number,
): { text: string } {
  const shown = episodes.slice(0, DIGEST_LINES_MAX);
  const lines = ['🗓️ Esta semana en tus series:', ...dayLines(shown, timeZone, now)];
  if (total > shown.length) lines.push('', `+${total - shown.length} capítulos más en la app.`);
  return { text: lines.join('\n') };
}

/** The User's time zone, or UTC if this runtime does not know it. */
function zone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('es-AR', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** Spanish names of the scheduled jobs, for the `system` alert. */
const JOB_LABEL: Record<string, string> = {
  deliverAlerts: 'Envío de avisos',
  detectAired: 'Detección de estrenos',
  detectPostponed: 'Detección de postergaciones',
  catalogRefresh: 'Actualización del catálogo',
  weeklyDigest: 'Resumen semanal',
  housekeeping: 'Limpieza',
};

/**
 * The Owner's "system problem" message (spec FR-71): each job failing too
 * often in a row, with how many times and its last error (stored redacted).
 */
export function systemProblem(
  jobs: { job: string; failures: number; lastError: string | null }[],
): {
  text: string;
} {
  const lines = ['⚠️ Problema del sistema', ''];
  for (const j of jobs) {
    lines.push(`• ${JOB_LABEL[j.job] ?? j.job}: falló ${j.failures} veces seguidas.`);
    if (j.lastError) lines.push(`  ${clip(j.lastError, 300)}`);
  }
  return { text: lines.join('\n') };
}
