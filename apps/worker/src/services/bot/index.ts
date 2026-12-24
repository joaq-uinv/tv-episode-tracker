import { describeForLog } from '../../security/redact';
import { isAired, upToHere } from '@tet/shared';
import type { Db } from '../../db/client';
import type { TelegramClient } from '../../providers/telegram';
import type { Repositories, UserId } from '../../repositories';
import type { catalogRepository } from '../../repositories/catalog';
import type { TrackingService } from '../tracking';
import { hit } from '../../security/rateLimit';
import {
  linkedUser,
  redeemLinkCode,
  signCallback,
  STATUS_CODES,
  verifyCallback,
  type CallbackAction,
  type StatusCode,
} from '../../security/telegram';
import { clip, episodeCode, episodeLine, STATUS_LABEL, TEXT } from './messages';
import {
  backlogView,
  batchView,
  showBacklogView,
  nextView,
  searchView,
  seasonView,
  showsPageView,
  showView,
  statusMenuView,
  upcomingView,
  upToHereDoneView,
  type View,
  type ViewDeps,
} from './views';

/** The parts of a Telegram Update the bot reads (allowed_updates: message, callback_query). */
export interface Update {
  update_id: number;
  message?: {
    message_id: number;
    chat: { id: number; type: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: { message_id: number; chat: { id: number; type: string } };
  };
}

/** /link attempts per chat (a link code has 40 bits; this keeps guessing hopeless). */
const LINK_RULE = { bucket: 'tg-link', limit: 5, windowMs: 15 * 60 * 1000 };
/** /search per chat: each one calls the Catalog (TVmaze allows about 20 calls per 10 s). */
const SEARCH_RULE = { bucket: 'tg-search', limit: 10, windowMs: 60 * 1000 };

interface Deps {
  db: Db;
  telegram: TelegramClient;
  catalog: ReturnType<typeof catalogRepository>;
  tracking: TrackingService;
  repos: Repositories;
  secret: string;
  now: number;
}

/**
 * Handles one Update (architecture §9). Only private chats are served; an
 * unlinked chat gets /start and /link and nothing else (spec FR-42).
 */
export async function handleUpdate(update: Update, deps: Deps): Promise<void> {
  if (update.message) await onMessage(update.message, deps);
  else if (update.callback_query) await onCallback(update.callback_query, deps);
}

async function onMessage(message: NonNullable<Update['message']>, deps: Deps) {
  const { chat } = message;
  const text = message.text?.trim() ?? '';
  // Groups and channels are never served, not even with a reply.
  if (chat.type !== 'private') return;
  const [command = '', ...args] = text.split(/\s+/);
  const name = command.replace(/@\w+$/, '').toLowerCase();

  // /start CODE is what the t.me deep link sends.
  if ((name === '/link' || name === '/start') && args.length > 0) {
    await link(chat.id, args.join(''), deps);
    return;
  }
  const userId = await linkedUser(deps.db, chat.id);
  if (!userId) {
    // FR-42: an unlinked chat gets answers to /start and /link only.
    if (name === '/start') await deps.telegram.sendMessage(chat.id, TEXT.unlinked);
    else if (name === '/link') await deps.telegram.sendMessage(chat.id, TEXT.linkUsage);
    return;
  }
  const view = viewDeps(deps, chat.id, userId);
  const send = (v: View) => deps.telegram.sendMessage(chat.id, v.text, v.keyboard);
  switch (name) {
    case '/next':
      return send(await nextView(view));
    case '/backlog':
      return send(await backlogView(view));
    case '/upcoming':
      return send(await upcomingView(view));
    case '/shows':
      return send(await statusMenuView(view));
    case '/search':
      return search(chat.id, args.join(' '), view, deps);
    default:
      // /help, /start and anything else.
      return deps.telegram.sendMessage(chat.id, TEXT.help);
  }
}

const viewDeps = (deps: Deps, chatId: number, userId: UserId): ViewDeps => ({
  tracking: deps.tracking,
  repos: deps.repos,
  catalog: deps.catalog,
  secret: deps.secret,
  chatId,
  userId,
  now: deps.now,
});

async function search(chatId: number, query: string, view: ViewDeps, deps: Deps) {
  const q = query.trim().replace(/\s+/g, ' ');
  if ([...q].length < 2 || [...q].length > 100) {
    await deps.telegram.sendMessage(chatId, TEXT.searchUsage);
    return;
  }
  if ((await hit(deps.db, `tg-search:${chatId}`, SEARCH_RULE, deps.now)) > SEARCH_RULE.limit) {
    await deps.telegram.sendMessage(chatId, TEXT.tooManySearches);
    return;
  }
  let result: View;
  try {
    result = await searchView(view, q);
  } catch (error) {
    // The Catalog failed: say so rather than have Telegram redeliver the search.
    console.warn(describeForLog(error));
    result = { text: TEXT.searchFailed, keyboard: [] };
  }
  await deps.telegram.sendMessage(chatId, result.text, result.keyboard);
}

async function link(chatId: number, code: string, deps: Deps) {
  const count = await hit(deps.db, `tg-link:${chatId}`, LINK_RULE, deps.now);
  if (count > LINK_RULE.limit) {
    await deps.telegram.sendMessage(chatId, TEXT.tooManyTries);
    return;
  }
  const result = await redeemLinkCode(deps.db, code, chatId, deps.now);
  const reply =
    result === 'linked' ? TEXT.linked : result === 'chat_taken' ? TEXT.chatTaken : TEXT.linkInvalid;
  await deps.telegram.sendMessage(chatId, reply);
}

/** "📺 Show\nS02E05 · "Name"" with [✅ Visto], or the watched form with [↩️ Desmarcar]. */
export async function episodeMessage(
  ep: {
    id: number;
    season: number;
    number: number;
    isSpecial: boolean;
    name: string | null;
    showName: string;
  },
  watched: boolean,
  chatId: number,
  secret: string,
) {
  if (watched) {
    return {
      text: `✅ Visto · ${ep.showName} ${episodeCode(ep)}`,
      keyboard: [
        [{ text: '↩️ Desmarcar', callback_data: await signCallback(secret, chatId, 'u', ep.id) }],
      ],
    };
  }
  return {
    text: `📺 ${ep.showName}\n${episodeLine(ep)}`,
    keyboard: [
      [{ text: '✅ Visto', callback_data: await signCallback(secret, chatId, 'w', ep.id) }],
    ],
  };
}

async function onCallback(query: NonNullable<Update['callback_query']>, deps: Deps) {
  const message = query.message;
  if (!message || message.chat.type !== 'private' || !query.data) {
    await deps.telegram.answerCallback(query.id);
    return;
  }
  const chatId = message.chat.id;
  const action = await verifyCallback(deps.secret, chatId, query.data);
  const userId = action && (await linkedUser(deps.db, chatId));
  if (!action || !userId) {
    // An unlinked chat learns nothing; a linked one is told the button is stale.
    await deps.telegram.answerCallback(query.id, action ? undefined : TEXT.forgedButton);
    return;
  }
  const view = viewDeps(deps, chatId, userId);
  const redraw = async (next: View, answer?: string) => {
    await answerQuietly(deps, query.id, answer);
    await deps.telegram.editMessage(chatId, message.message_id, next.text, next.keyboard);
  };
  const { action: name, id } = action;
  switch (name) {
    case 'w':
    case 'u':
    case 'nw':
    case 'ew':
    case 'eu':
      return markEpisode(name, id, query.id, view, deps, redraw);
    case 'v':
      return redraw(await seasonView(view, id));
    case 't':
      return markUpTo(id, query.id, view, deps, redraw);
    case 'l': {
      const list = await batchView(view, id);
      if (!list) return answerQuietly(deps, query.id, TEXT.alertGone);
      return redraw(list);
    }
    case 'b':
      return redraw(await showBacklogView(view, id));
    case 'o':
      return redraw(await showView(view, id));
    case 'f':
      return redraw(await statusMenuView(view));
  }
  const kind = name[0] as 'p' | 's' | 'a';
  const status = STATUS_CODES[name[1] as StatusCode];
  if (kind === 'p') return redraw(await showsPageView(view, name[1] as StatusCode, id));
  // 'a' (from an old /search message) only adds (FR-10): a Show already tracked keeps
  // its Show Status. 's' (from the Show view) sets it (FR-12). Either is a no-op when
  // redelivered.
  if (kind === 'a') {
    const current = await deps.repos.trackedShows.get(userId, id);
    if (current) {
      await answerQuietly(deps, query.id, `Ya está en tus series: ${STATUS_LABEL[current.status]}`);
      return;
    }
  }
  let result: 'ok' | 'not_found';
  try {
    result = await deps.tracking.track(userId, id, status, deps.now);
  } catch (error) {
    // The Catalog failed while loading the Show: say so rather than retry for minutes.
    console.warn(describeForLog(error));
    await answerQuietly(deps, query.id, TEXT.tryAgain);
    return;
  }
  if (result === 'not_found') {
    await answerQuietly(deps, query.id, TEXT.showGone);
    return;
  }
  if (kind === 's') return redraw(await showView(view, id), STATUS_LABEL[status]);
  const show = await deps.catalog.show(id);
  await answerQuietly(
    deps,
    query.id,
    `✓ ${clip(show?.name ?? 'Serie', 150)}: ${STATUS_LABEL[status]}`,
  );
}

/**
 * Watched/Unwatched from a button (FR-51). The callback id is unique per
 * press, so a redelivered press is a duplicate op. FR-21: the bot marks only
 * that Episode.
 */
async function markEpisode(
  name: Extract<CallbackAction, 'w' | 'u' | 'nw' | 'ew' | 'eu'>,
  episodeId: number,
  queryId: string,
  view: ViewDeps,
  deps: Deps,
  redraw: (next: View, answer?: string) => Promise<void>,
) {
  const ep = await deps.catalog.episodeWithShow(episodeId);
  if (!ep) {
    await deps.telegram.answerCallback(queryId, TEXT.episodeGone);
    return;
  }
  const watched = name.endsWith('w');
  const [result] = await deps.tracking.applyWatchOps(
    view.userId,
    [{ opId: `tg:${queryId}`, episodeId: ep.id, watched, changedAt: deps.now }],
    'telegram',
    deps.now,
  );
  if (result?.result === 'not_tracked') {
    await deps.telegram.answerCallback(queryId, TEXT.notTracked);
    return;
  }
  const answer = watched ? `Visto ${episodeCode(ep)}` : 'Desmarcado';
  if (name === 'nw') return redraw(await nextView(view), answer);
  if (name === 'ew' || name === 'eu') return redraw(await seasonView(view, ep.id), answer);
  return redraw(await episodeMessage(ep, watched, view.chatId, deps.secret), answer);
}

/** Watch ops per applyWatchOps call (one D1 batch each). */
const UP_TO_CHUNK = 500;

/**
 * [✅ Vistos hasta …] (FR-22, FR-51): marks Watched every Aired, still
 * Unwatched Episode up to this one in story order (non-Specials, plus the
 * Episode itself), and names the last Aired one in the edited message. Each op id is the press plus the Episode, so a
 * redelivered press is a duplicate.
 */
async function markUpTo(
  episodeId: number,
  queryId: string,
  view: ViewDeps,
  deps: Deps,
  redraw: (next: View, answer?: string) => Promise<void>,
) {
  const ep = await deps.catalog.episodeWithShow(episodeId);
  if (!ep) {
    await deps.telegram.answerCallback(queryId, TEXT.episodeGone);
    return;
  }
  if (!(await deps.repos.trackedShows.get(view.userId, ep.showId))) {
    await deps.telegram.answerCallback(queryId, TEXT.notTracked);
    return;
  }
  const watched = new Set(
    (await deps.repos.watchStates.listForShow(view.userId, ep.showId))
      .filter((s) => s.watched)
      .map((s) => s.episodeId),
  );
  const aired = upToHere(await deps.catalog.episodes(ep.showId), ep).filter((e) =>
    isAired(e, deps.now),
  );
  // Moved to the future since the alert: the message names the last Aired one instead.
  const last = aired.at(-1);
  if (!last) {
    await deps.telegram.answerCallback(queryId, TEXT.notAiredYet);
    return;
  }
  const pending = aired.filter((e) => !watched.has(e.id));
  let marked = 0;
  for (let i = 0; i < pending.length; i += UP_TO_CHUNK) {
    const results = await deps.tracking.applyWatchOps(
      view.userId,
      pending.slice(i, i + UP_TO_CHUNK).map((e) => ({
        opId: `tg:${queryId}:${e.id}`,
        episodeId: e.id,
        watched: true,
        changedAt: deps.now,
      })),
      'telegram',
      deps.now,
    );
    if (results.some((r) => r.result === 'not_tracked')) {
      // Untracked meanwhile.
      await deps.telegram.answerCallback(queryId, TEXT.notTracked);
      return;
    }
    marked += results.filter((r) => r.result === 'applied').length;
  }
  const answer =
    marked === 0 ? 'Ya estaban vistos' : `✓ ${marked} ${marked === 1 ? 'marcado' : 'marcados'}`;
  return redraw(await upToHereDoneView(view, { ...last, showName: ep.showName }), answer);
}

/**
 * Answers a button press, best effort, before the message is edited: the
 * button stops spinning even if the edit then fails, and on a redelivery
 * after a failed edit Telegram refuses a second answer, which must not stop
 * the edit from being retried.
 */
async function answerQuietly(deps: Deps, queryId: string, text?: string) {
  try {
    await deps.telegram.answerCallback(queryId, text);
  } catch {
    // The edit still shows the result.
  }
}
