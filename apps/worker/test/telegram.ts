import { env, exports } from 'cloudflare:workers';
import { vi } from 'vitest';

export interface SentCall {
  method: string;
  body: Record<string, unknown>;
}

/** Records Bot API calls; `failNext` makes the next call answer 500. Any other fetch fails. */
export function fakeTelegram() {
  const state = { calls: [] as SentCall[], failNext: false };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.telegram.org') throw new Error(`unexpected fetch ${url.href}`);
    const method = url.pathname.split('/').at(-1)!;
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    const body = JSON.parse(raw) as Record<string, unknown>;
    state.calls.push({ method, body });
    if (state.failNext) {
      state.failNext = false;
      return Promise.resolve(Response.json({ ok: false, description: 'boom' }, { status: 500 }));
    }
    if (method === 'getMe')
      return Response.json({ ok: true, result: { username: 'episodios_test_bot' } });
    return Response.json({ ok: true, result: true });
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

export const press = (chatId: number, data: string, id = crypto.randomUUID()) => ({
  update_id: nextUpdateId(),
  callback_query: { id, data, message: { message_id: 77, chat: { id: chatId, type: 'private' } } },
});
