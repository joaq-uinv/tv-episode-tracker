import { describeForLog } from '../../security/redact';
import type { ShowStatus } from '@tet/shared';
import type { InlineKeyboard } from '../../providers/telegram';
import type { Repositories, UserId } from '../../repositories';
import type { catalogRepository } from '../../repositories/catalog';
import {
  signCallback,
  STATUS_CODES,
  type CallbackAction,
  type StatusCode,
} from '../../security/telegram';
import type { TrackingService } from '../tracking';
import { dayLines, upToTarget } from './alerts';
import { clip, episodeCode, episodeLine, STATUS_LABEL, STATUS_TAB_LABEL, TEXT } from './messages';

/**
 * The bot's list views (spec FR-50, design §4). Each returns the text and
 * keyboard of one message, drawn from the User's current data, so a button
 * that changes something redraws the message it is on.
 */
export interface View {
  text: string;
  keyboard: InlineKeyboard;
}

export interface ViewDeps {
  tracking: TrackingService;
  repos: Repositories;
  catalog: ReturnType<typeof catalogRepository>;
  secret: string;
  chatId: number;
  userId: UserId;
  now: number;
}

/** Shows listed by /next and /backlog, Episode lines by /upcoming, Shows per /shows page. */
export const NEXT_MAX = 20;
export const BACKLOG_SHOWS_MAX = 12;
export const BACKLOG_EPISODES_PER_SHOW = 3;
export const UPCOMING_DAYS = 14;
export const UPCOMING_MAX = 25;
export const SEARCH_MAX = 5;
export const SHOWS_PAGE_SIZE = 8;
export const SEASON_PAGE_SIZE = 10;
const SEASON_BUTTONS_MAX = 40;
/** Episode lines in a Release Batch list (the `l` button) and a Show's Backlog (`b`). */
export const BATCH_LIST_MAX = 30;
/** Telegram's limit is 4096 characters; leave room. */
const TEXT_MAX = 4000;

const codeOf = (status: ShowStatus) =>
  (Object.keys(STATUS_CODES) as StatusCode[]).find((c) => STATUS_CODES[c] === status)!;

function button(d: ViewDeps, text: string, action: CallbackAction, id: number) {
  return signCallback(d.secret, d.chatId, action, id).then((data) => ({
    text,
    callback_data: data,
  }));
}

/** Joins lines, dropping whole lines from the end to stay under Telegram's limit. */
function fit(lines: string[]): string {
  let text = lines.join('\n');
  while (text.length > TEXT_MAX && lines.length > 1) {
    lines = lines.slice(0, -1);
    text = `${lines.join('\n')}\n…`;
  }
  return clip(text, TEXT_MAX);
}

/** The User's time zone, or UTC if it is missing or unknown to this runtime. */
function validZone(zone: string | undefined): string {
  if (!zone) return 'UTC';
  try {
    new Intl.DateTimeFormat('es-AR', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const more = (n: number, what: string) => (n > 0 ? [`+${n} ${what} más en la app.`] : []);

/** /next: the Next Episode of each Watching show, with a ✅ button each. */
export async function nextView(d: ViewDeps): Promise<View> {
  const groups = await d.tracking.backlog(d.userId, d.now);
  if (groups.length === 0) return { text: TEXT.nextEmpty, keyboard: [] };
  const shown = groups.slice(0, NEXT_MAX);
  const lines = ['Próximo capítulo de cada serie:', ''];
  const keyboard: InlineKeyboard = [];
  for (const g of shown) {
    const ep = g.episodes[0]!;
    lines.push(`📺 ${clip(g.showName, 40)} · ${episodeLine(ep, 40)}`);
    keyboard.push([await button(d, `✅ ${clip(g.showName, 24)} ${episodeCode(ep)}`, 'nw', ep.id)]);
  }
  lines.push(...more(groups.length - shown.length, 'series'));
  return { text: fit(lines), keyboard };
}

/** /backlog: Aired, Unwatched Episodes grouped by Show, most recently Aired first (FR-24). */
export async function backlogView(d: ViewDeps): Promise<View> {
  const groups = await d.tracking.backlog(d.userId, d.now);
  if (groups.length === 0) return { text: TEXT.backlogEmpty, keyboard: [] };
  const shown = groups.slice(0, BACKLOG_SHOWS_MAX);
  const lines = ['Pendientes:'];
  for (const g of shown) {
    lines.push('', `📺 ${clip(g.showName, 40)} · ${plural(g.pending, 'pendiente', 'pendientes')}`);
    for (const ep of g.episodes.slice(0, BACKLOG_EPISODES_PER_SHOW)) {
      lines.push(`   ${episodeLine(ep, 40)}`);
    }
    if (g.pending > BACKLOG_EPISODES_PER_SHOW) {
      lines.push(`   +${g.pending - BACKLOG_EPISODES_PER_SHOW} más`);
    }
  }
  lines.push('', ...more(groups.length - shown.length, 'series'));
  return { text: fit(lines), keyboard: [] };
}

/** /upcoming: Episodes of Watching shows in the next 14 days, by day (FR-25). */
export async function upcomingView(d: ViewDeps): Promise<View> {
  const [episodes, profile] = await Promise.all([
    d.tracking.upcoming(d.userId, d.now, UPCOMING_DAYS),
    d.repos.users.profile(d.userId),
  ]);
  if (episodes.length === 0) return { text: TEXT.upcomingEmpty, keyboard: [] };
  const timeZone = validZone(profile?.timeZone);
  const lines = [
    `Próximos ${UPCOMING_DAYS} días:`,
    // upcoming() only returns Episodes with an air instant.
    ...dayLines(
      episodes.slice(0, UPCOMING_MAX).map((ep) => ({ ...ep, airedAt: ep.airedAt! })),
      timeZone,
      d.now,
    ),
  ];
  lines.push('', ...more(episodes.length - UPCOMING_MAX, 'capítulos'));
  return { text: fit(lines), keyboard: [] };
}

/** /search <title>: up to 5 Catalog results, each with [➕ Viendo] [⭐ Quiero ver] (FR-10). */
export async function searchView(d: ViewDeps, query: string): Promise<View> {
  const results = (await d.tracking.search(query.toLowerCase())).slice(0, SEARCH_MAX);
  if (results.length === 0) return { text: TEXT.searchEmpty, keyboard: [] };
  const lines = [`Resultados para "${clip(query, 60)}":`, ''];
  const keyboard: InlineKeyboard = [];
  for (const [i, r] of results.entries()) {
    const n = i + 1;
    const about = [r.premiered?.slice(0, 4), r.network].filter(Boolean).join(' · ');
    lines.push(`${n}. ${clip(r.name, 60)}${about ? ` (${about})` : ''}`);
    keyboard.push([
      await button(d, `${n}. ➕ Viendo`, 'aw', r.id),
      await button(d, `${n}. ⭐ Quiero ver`, 'aq', r.id),
    ]);
  }
  return { text: fit(lines), keyboard };
}

/** /shows: the Show Status menu with counts. */
export async function statusMenuView(d: ViewDeps): Promise<View> {
  const shows = await d.tracking.list(d.userId, undefined, d.now);
  if (shows.length === 0) return { text: TEXT.showsEmpty, keyboard: [] };
  const count = (s: ShowStatus) => shows.filter((x) => x.status === s).length;
  const entry = (s: ShowStatus) =>
    button(d, `${STATUS_TAB_LABEL[s]} (${count(s)})`, `p${codeOf(s)}`, 1);
  return {
    text: 'Tus series. Elegí un estado:',
    keyboard: [
      [await entry('watching'), await entry('plan_to_watch')],
      [await entry('paused'), await entry('dropped')],
    ],
  };
}

/** A page (from 1) of the Tracked Shows with one Show Status, 8 per page. */
export async function showsPageView(d: ViewDeps, code: StatusCode, page: number): Promise<View> {
  const status = STATUS_CODES[code];
  const shows = await d.tracking.list(d.userId, status, d.now);
  const back = [await button(d, '↩️ Estados', 'f', 1)];
  if (shows.length === 0) {
    return { text: `No tenés series en "${STATUS_TAB_LABEL[status]}".`, keyboard: [back] };
  }
  const pages = Math.ceil(shows.length / SHOWS_PAGE_SIZE);
  const current = Math.min(Math.max(page, 1), pages);
  const start = (current - 1) * SHOWS_PAGE_SIZE;
  const keyboard: InlineKeyboard = [];
  for (const s of shows.slice(start, start + SHOWS_PAGE_SIZE)) {
    const unwatched = s.unwatched > 0 ? ` · ${s.unwatched} sin ver` : '';
    keyboard.push([await button(d, `${clip(s.name, 32)}${unwatched}`, 'o', s.showId)]);
  }
  const nav = [];
  if (current > 1) nav.push(await button(d, '◀️ Anterior', `p${code}`, current - 1));
  if (current < pages) nav.push(await button(d, 'Siguiente ▶️', `p${code}`, current + 1));
  if (nav.length > 0) keyboard.push(nav);
  keyboard.push(back);
  const where = pages > 1 ? ` · página ${current} de ${pages}` : '';
  return { text: `${STATUS_TAB_LABEL[status]} (${shows.length})${where}`, keyboard };
}

/** A Show: its Show Status (with buttons to change it) and its seasons. */
export async function showView(d: ViewDeps, showId: number): Promise<View> {
  let show = await d.catalog.show(showId);
  // A Show not yet loaded from the Catalog (never tracked by anyone): load it once.
  if (show && show.refreshedAt === null) {
    try {
      await d.tracking.detail(d.userId, showId, d.now);
    } catch (error) {
      // The Catalog failed: say so rather than have Telegram redeliver the press.
      console.warn(describeForLog(error));
      return { text: TEXT.tryAgain, keyboard: [[await button(d, '↩️ Estados', 'f', 1)]] };
    }
    show = await d.catalog.show(showId);
  }
  if (!show) return { text: TEXT.showGone, keyboard: [[await button(d, '↩️ Estados', 'f', 1)]] };
  const [outline, tracked] = await Promise.all([
    d.repos.trackedShows.showOutline(d.userId, showId, d.now),
    d.repos.trackedShows.get(d.userId, showId),
  ]);
  const lines = [`📺 ${clip(show.name, 80)}`];
  lines.push(tracked ? `Estado: ${STATUS_LABEL[tracked.status]}` : 'No está en tus series.');
  if (outline.aired > 0) lines.push(`Vistos: ${outline.watched} de ${outline.aired} emitidos`);
  const statusButton = (s: ShowStatus) =>
    button(d, `${tracked?.status === s ? '• ' : ''}${STATUS_LABEL[s]}`, `s${codeOf(s)}`, showId);
  const keyboard: InlineKeyboard = [
    [await statusButton('watching'), await statusButton('plan_to_watch')],
    [await statusButton('paused'), await statusButton('dropped')],
  ];
  const regular = outline.seasons.filter((s) => !s.isSpecial);
  const specials = outline.seasons.find((s) => s.isSpecial);
  const seasons = await Promise.all([
    ...regular
      .slice(0, SEASON_BUTTONS_MAX)
      .map((s) => button(d, `T${s.season}`, 'v', s.firstEpisodeId)),
    ...(specials ? [button(d, 'Especiales', 'v', specials.firstEpisodeId)] : []),
  ]);
  for (let i = 0; i < seasons.length; i += 4) keyboard.push(seasons.slice(i, i + 4));
  if (regular.length > SEASON_BUTTONS_MAX) lines.push('(Las demás temporadas, en la app.)');
  keyboard.push([
    tracked
      ? await button(d, `↩️ ${STATUS_TAB_LABEL[tracked.status]}`, `p${codeOf(tracked.status)}`, 1)
      : await button(d, '↩️ Estados', 'f', 1),
  ]);
  return { text: fit(lines), keyboard };
}

/** The page of a season (or of the Specials) that holds an Episode, 10 Episodes per page. */
export async function seasonView(d: ViewDeps, episodeId: number): Promise<View> {
  const ep = await d.catalog.episodeWithShow(episodeId);
  if (!ep) {
    return { text: TEXT.episodeGone, keyboard: [[await button(d, '↩️ Estados', 'f', 1)]] };
  }
  const list = await d.repos.trackedShows.seasonEpisodes(
    d.userId,
    ep.showId,
    ep.isSpecial ? 'specials' : ep.season,
  );
  const index = Math.max(
    list.findIndex((e) => e.id === episodeId),
    0,
  );
  const start = Math.floor(index / SEASON_PAGE_SIZE) * SEASON_PAGE_SIZE;
  const page = list.slice(start, start + SEASON_PAGE_SIZE);
  const title = ep.isSpecial ? 'Especiales' : `Temporada ${ep.season}`;
  const range =
    list.length > SEASON_PAGE_SIZE
      ? ` (${start + 1}–${start + page.length} de ${list.length})`
      : '';
  const keyboard: InlineKeyboard = await Promise.all(
    page.map(async (e) => [
      await button(
        d,
        `${e.watched ? '✅' : '◻️'} ${episodeCode(e)}${e.name ? ` ${clip(e.name, 28)}` : ''}`,
        e.watched ? 'eu' : 'ew',
        e.id,
      ),
    ]),
  );
  const nav = [];
  const prev = list[start - SEASON_PAGE_SIZE];
  const next = list[start + SEASON_PAGE_SIZE];
  if (prev) nav.push(await button(d, '◀️ Anterior', 'v', prev.id));
  if (next) nav.push(await button(d, 'Siguiente ▶️', 'v', next.id));
  if (nav.length > 0) keyboard.push(nav);
  keyboard.push([await button(d, '↩️ Serie', 'o', ep.showId)]);
  return {
    text: `📺 ${clip(ep.showName, 80)}\n${title}${range}\nTocá un capítulo para marcarlo o desmarcarlo.`,
    keyboard,
  };
}

/**
 * A Release Batch alert's Episodes, each with ✅ or ◻️ (the `l` button,
 * FR-31), or undefined if the alert is not this User's or covers nothing
 * now. [✅ Vistos hasta …] marks up to the Batch's last non-Special (FR-22).
 */
export async function batchView(d: ViewDeps, alertId: number): Promise<View | undefined> {
  const list = await d.repos.alerts.batch(d.userId, alertId);
  const first = list[0];
  if (!first) return undefined;
  const lines = [`📺 ${clip(first.showName, 60)} · ${list.length} capítulos del aviso`, ''];
  for (const ep of list.slice(0, BATCH_LIST_MAX)) {
    lines.push(`${ep.watched ? '✅' : '◻️'} ${episodeLine(ep, 40)}`);
  }
  if (list.length > BATCH_LIST_MAX) lines.push(`+${list.length - BATCH_LIST_MAX} más`);
  const keyboard: InlineKeyboard = [];
  const target = upToTarget(list);
  // Offered even when the Batch is all Watched: earlier Episodes may not be (FR-22).
  if (target) {
    keyboard.push([await button(d, `✅ Vistos hasta ${episodeCode(target)}`, 't', target.id)]);
  }
  keyboard.push([await button(d, '📂 Ver temporada', 'v', first.id)]);
  return { text: fit(lines), keyboard };
}

/**
 * A Show's Backlog, from a single-Episode alert's [📋 Pendientes de la serie]
 * (the `b` button): its Aired, Unwatched, non-Special Episodes in story
 * order (FR-24), with [✅ Vistos hasta …] for the last one listed (FR-22):
 * the list is a prefix in story order, so that button marks exactly the
 * Episodes listed. Only the User's own Watching Show has any.
 */
export async function showBacklogView(d: ViewDeps, showId: number): Promise<View> {
  const list = await d.repos.trackedShows.backlogEpisodes(d.userId, d.now, {
    showId,
    limit: BATCH_LIST_MAX,
    storyOrder: true,
  });
  const first = list[0];
  if (!first) {
    const [show, tracked] = await Promise.all([
      d.catalog.show(showId),
      d.repos.trackedShows.get(d.userId, showId),
    ]);
    if (!show) return { text: TEXT.showGone, keyboard: [] };
    if (!tracked) return { text: TEXT.notTracked, keyboard: [] };
    const name = clip(show.name, 80);
    return {
      text:
        tracked.status === 'watching'
          ? `✅ No tenés capítulos pendientes de ${name}.`
          : `📺 ${name} está en ${STATUS_LABEL[tracked.status]}: sus capítulos no cuentan como pendientes.`,
      keyboard: [[await button(d, '📺 Ver serie', 'o', showId)]],
    };
  }
  const total = first.pendingInShow;
  const lines = [
    `📺 ${clip(first.showName, 60)} · ${total} ${total === 1 ? 'pendiente' : 'pendientes'}`,
    '',
  ];
  for (const ep of list) lines.push(`◻️ ${episodeLine(ep, 40)}`);
  if (total > list.length) lines.push(`+${total - list.length} más en la app`);
  const last = list.at(-1)!;
  return {
    text: fit(lines),
    keyboard: [
      [await button(d, `✅ Vistos hasta ${episodeCode(last)}`, 't', last.id)],
      [await button(d, '📂 Ver temporada', 'v', first.id)],
    ],
  };
}

/** After [✅ Vistos hasta …]: what was marked, and the season to check it. */
export async function upToHereDoneView(
  d: ViewDeps,
  ep: { id: number; season: number; number: number; isSpecial: boolean; showName: string },
): Promise<View> {
  return {
    text: `✅ Vistos hasta ${episodeCode(ep)} · ${clip(ep.showName, 80)}`,
    keyboard: [[await button(d, '📂 Ver temporada', 'v', ep.id)]],
  };
}
