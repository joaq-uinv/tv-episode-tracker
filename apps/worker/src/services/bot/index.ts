import type { Db } from '../../db/client';
import type { TelegramClient } from '../../providers/telegram';
import type { catalogRepository } from '../../repositories/catalog';
import type { TrackingService } from '../tracking';
import { hit } from '../../security/rateLimit';
import { linkedUser, redeemLinkCode, signCallback, verifyCallback } from '../../security/telegram';
import { episodeCode, episodeLine, TEXT } from './messages';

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

interface Deps {
  db: Db;
  telegram: TelegramClient;
  catalog: ReturnType<typeof catalogRepository>;
  tracking: TrackingService;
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
  if (chat.type !== 'private') {
    if (text.startsWith('/')) await deps.telegram.sendMessage(chat.id, TEXT.privateOnly);
    return;
  }
  const [command = '', ...args] = text.split(/\s+/);
  const name = command.replace(/@\w+$/, '').toLowerCase();

  // /start CODE is what the t.me deep link sends.
  if ((name === '/link' || name === '/start') && args.length > 0) {
    await link(chat.id, args.join(''), deps);
    return;
  }
  const userId = await linkedUser(deps.db, chat.id);
  if (!userId) {
    await deps.telegram.sendMessage(chat.id, name === '/link' ? TEXT.linkUsage : TEXT.unlinked);
    return;
  }
  // Commands for Linked Chats arrive with the next part of Phase 1d.
  await deps.telegram.sendMessage(chat.id, TEXT.help);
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
    await deps.telegram.answerCallback(query.id, action ? TEXT.unlinked : TEXT.forgedButton);
    return;
  }
  const ep = await deps.catalog.episodeWithShow(action.id);
  if (!ep) {
    await deps.telegram.answerCallback(query.id, TEXT.episodeGone);
    return;
  }
  const watched = action.action === 'w';
  // The callback id is unique per press, so a redelivered press is a duplicate op.
  const [result] = await deps.tracking.applyWatchOps(
    userId,
    [{ opId: `tg:${query.id}`, episodeId: ep.id, watched, changedAt: deps.now }],
    'telegram',
    deps.now,
  );
  if (result?.result === 'not_tracked') {
    await deps.telegram.answerCallback(query.id, TEXT.notTracked);
    return;
  }
  const next = await episodeMessage(ep, watched, chatId, deps.secret);
  await deps.telegram.editMessage(chatId, message.message_id, next.text, next.keyboard);
  await deps.telegram.answerCallback(query.id, watched ? `Visto ${episodeCode(ep)}` : 'Desmarcado');
}
