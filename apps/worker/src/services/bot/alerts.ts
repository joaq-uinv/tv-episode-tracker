import type { InlineKeyboard } from '../../providers/telegram';
import { signCallback } from '../../security/telegram';
import { airDay, dayLabel } from './format';
import { clip, episodeLine } from './messages';

/** An Episode as an alert shows it. */
export interface AlertEpisodeView {
  id: number;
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
 * Release Batch ("8 capítulos nuevos (T2)") with a button to its season
 * page, where each Episode can be marked. Plain text, like every bot message.
 */
export async function newEpisodeAlert(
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
        [{ text: '✅ Visto', callback_data: await signCallback(secret, chatId, 'w', first.id) }],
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
  return {
    text: lines.join('\n'),
    keyboard: [
      [
        {
          text: '📂 Ver temporada',
          callback_data: await signCallback(secret, chatId, 'v', first.id),
        },
      ],
    ],
  };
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
