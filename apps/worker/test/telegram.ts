import { env, exports } from 'cloudflare:workers';
import { vi } from 'vitest';

export interface SentCall {
  method: string;
  body: Record<string, unknown>;
}

/**
 * Records Bot API calls; `failNext` makes the next call answer 500. Any other
 * fetch goes to `other` (e.g. a TVmaze fake's implementation), or fails.
 */
export function fakeTelegram(other?: (input: RequestInfo | URL) => Promise<Response>) {
  const state = {
    calls: [] as SentCall[],
    /** Answers for the next calls, in order: an HTTP status and description, or null for success. */
    failures: [] as ({ status: number; description: string } | null)[],
    /** Shorthand: the next call answers 500. */
    set failNext(on: boolean) {
      if (on) state.failures.push({ status: 500, description: 'boom' });
    },
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.telegram.org') {
      if (other) return other(input);
      throw new Error(`unexpected fetch ${url.href}`);
    }
    const method = url.pathname.split('/').at(-1)!;
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    const body = JSON.parse(raw) as Record<string, unknown>;
    state.calls.push({ method, body });
    const failure = state.failures.shift();
    if (failure) {
      const { status, description } = failure;
      return Promise.resolve(Response.json({ ok: false, description }, { status }));
    }
    const result =
      method === 'getMe'
        ? { username: 'episodios_test_bot' }
        : method === 'sendMessage'
          ? { message_id: 500 + state.calls.length }
          : true;
    return Promise.resolve(Response.json({ ok: true, result }));
  });
  return state;
}

let updateSeq = Math.floor(Math.random() * 1e9);
export const nextUpdateId = () => ++updateSeq;
export const newChatId = () => 1_000_000 + Math.floor(Math.random() * 1e12);

/** Delivers an update to the webhook as Telegram would. */
export function deliver(
  update: Record<string, unknown>,
  secret: string | null = env.TELEGRAM_WEBHOOK_SECRET ?? null,
) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (secret !== null) headers.set('X-Telegram-Bot-Api-Secret-Token', secret);
  return exports.default.fetch('https://example.com/api/telegram/webhook', {
    method: 'POST',
    headers,
    body: JSON.stringify(update),
  });
}

export const message = (chatId: number, text: string, type = 'private') => ({
  update_id: nextUpdateId(),
  message: { message_id: 1, chat: { id: chatId, type }, text },
});

export const press = (
  chatId: number,
  data: string,
  id = crypto.randomUUID(),
  updateId = nextUpdateId(),
) => ({
  update_id: updateId,
  callback_query: { id, data, message: { message_id: 77, chat: { id: chatId, type: 'private' } } },
});
