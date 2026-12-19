/**
 * Minimal Telegram Bot API client (https://core.telegram.org/bots/api).
 * Each call is one subrequest; a failed call throws TelegramError.
 */
export interface InlineButton {
  text: string;
  callback_data: string;
}
export type InlineKeyboard = InlineButton[][];

export interface TelegramClient {
  /** Sends a message; answers its message id (null if Telegram did not say). */
  sendMessage(chatId: number, text: string, keyboard?: InlineKeyboard): Promise<number | null>;
  editMessage(
    chatId: number,
    messageId: number,
    text: string,
    keyboard?: InlineKeyboard,
  ): Promise<void>;
  answerCallback(callbackQueryId: string, text?: string): Promise<void>;
  /** The bot's username, for the t.me deep link. */
  username(): Promise<string>;
}

export class TelegramError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly description: string,
  ) {
    super(`Telegram ${method} failed: ${status} ${description}`);
    this.name = 'TelegramError';
  }
}

/**
 * `fetcher` defaults to the global `fetch`; scheduled steps pass their
 * metered one so each call counts against the tick's budget.
 */
export function telegramClient(
  token: string,
  fetcher: typeof fetch = (...args) => fetch(...args),
): TelegramClient {
  async function call(method: string, body: Record<string, unknown>): Promise<unknown> {
    const res = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return (await res.json<{ result?: unknown }>()).result;
    let description = '';
    try {
      const body = await res.json<{ description?: unknown }>();
      if (typeof body.description === 'string') description = body.description;
    } catch {
      // Not JSON; the status says enough.
    }
    // Editing a message to the text it already has is not an error for us.
    if (res.status === 400 && description.includes('message is not modified')) return undefined;
    throw new TelegramError(method, res.status, description);
  }
  const markup = (keyboard?: InlineKeyboard) =>
    keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {};
  const done = () => undefined;
  return {
    sendMessage: (chatId, text, keyboard) =>
      call('sendMessage', { chat_id: chatId, text, ...markup(keyboard) }).then((result) => {
        const id = (result as { message_id?: unknown } | undefined)?.message_id;
        return typeof id === 'number' ? id : null;
      }),
    editMessage: (chatId, messageId, text, keyboard) =>
      call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...markup(keyboard ?? []),
      }).then(done),
    answerCallback: (callbackQueryId, text) =>
      call('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text ? { text } : {}),
      }).then(done),
    async username() {
      const me = (await call('getMe', {})) as { username?: unknown } | undefined;
      if (typeof me?.username !== 'string') throw new TelegramError('getMe', 200, 'no username');
      return me.username;
    },
  };
}
