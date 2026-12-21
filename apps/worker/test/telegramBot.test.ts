import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import { alerts, telegramLinkCodes, telegramLinks, watchStates } from '../src/db/schema';
import { createRepositories } from '../src/repositories';
import { redeemLinkCode, signCallback } from '../src/security/telegram';
import { TEXT } from '../src/services/bot/messages';
import { seedTwoUsers, signedInUser } from './fixtures';
import { client } from './http';
import { deliver, fakeTelegram, message, newChatId, press } from './telegram';

const db = createDb(env.DB);
const SECRET = env.TELEGRAM_WEBHOOK_SECRET!;
let tg: ReturnType<typeof fakeTelegram>;
beforeEach(() => {
  tg = fakeTelegram();
});
afterEach(() => vi.restoreAllMocks());

const sent = () => tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text);

async function linkCode(cookie: string) {
  const c = client();
  c.cookie = cookie;
  const res = await c.call('/telegram/link-code', { body: {} });
  expect(res.status).toBe(200);
  return res.json<{ code: string; expiresAt: number; deepLink: string | null }>();
}

async function linkedChat(cookie: string) {
  const chatId = newChatId();
  const { code } = await linkCode(cookie);
  await deliver(message(chatId, `/link ${code}`));
  return chatId;
}

describe('webhook', () => {
  it('refuses requests without the secret, with no Origin needed', async () => {
    expect((await deliver(message(newChatId(), '/start'), null)).status).toBe(401);
    expect((await deliver(message(newChatId(), '/start'), 'wrong')).status).toBe(401);
    expect((await deliver(message(newChatId(), '/start'))).status).toBe(200);
    expect(tg.calls).toHaveLength(1);
  });

  it('processes a redelivered update once (FR-53)', async () => {
    const update = message(newChatId(), '/start');
    await deliver(update);
    await deliver(update);
    expect(sent()).toEqual([TEXT.unlinked]);
  });

  it('answers 500 and forgets the update when handling fails, so a redelivery works', async () => {
    const update = message(newChatId(), '/start');
    tg.failNext = true;
    expect((await deliver(update)).status).toBe(500);
    expect((await deliver(update)).status).toBe(200);
    expect(sent()).toEqual([TEXT.unlinked, TEXT.unlinked]);
  });

  it('acknowledges a permanent Telegram refusal instead of retrying it', async () => {
    const update = message(newChatId(), '/start');
    tg.failures.push({ status: 403, description: 'Forbidden: bot was blocked by the user' });
    expect((await deliver(update)).status).toBe(200);
    expect((await deliver(update)).status).toBe(200);
    expect(sent()).toEqual([TEXT.unlinked]);
  });

  it('acknowledges an update it cannot read', async () => {
    expect((await deliver({ update_id: 'x' })).status).toBe(200);
    expect(tg.calls).toEqual([]);
  });
});

describe('unlinked chats (FR-42)', () => {
  it('get answers to /start and /link only', async () => {
    const chatId = newChatId();
    await deliver(message(chatId, '/next'));
    await deliver(message(chatId, 'hola'));
    await deliver(message(chatId, '/help'));
    await deliver(message(chatId, '/start'));
    await deliver(message(chatId, '/link'));
    expect(sent()).toEqual([TEXT.unlinked, TEXT.linkUsage]);
  });

  it('cannot use buttons, even validly signed ones', async () => {
    const { episodeIds } = await seedTwoUsers();
    const chatId = newChatId();
    await deliver(press(chatId, await signCallback(SECRET, chatId, 'w', episodeIds[1])));
    expect(tg.calls.map((c) => [c.method, c.body.text])).toEqual([
      ['answerCallbackQuery', undefined],
    ]);
  });

  it('groups get no answer and are never linked', async () => {
    const { cookie } = await signedInUser();
    const { code } = await linkCode(cookie);
    await deliver(message(-newChatId(), `/link ${code}`, 'group'));
    await deliver(message(-newChatId(), '/start', 'supergroup'));
    expect(sent()).toEqual([]);
    const chatId = newChatId();
    await deliver(message(chatId, `/link ${code}`));
    expect(sent()).toEqual([TEXT.linked]);
  });

  it('a button press without its message is only acknowledged', async () => {
    await deliver({ update_id: Date.now(), callback_query: { id: 'x', data: 'v1:w:1:AAAAAAAA' } });
    expect(tg.calls.map((c) => [c.method, c.body.text])).toEqual([
      ['answerCallbackQuery', undefined],
    ]);
  });
});

describe('linking', () => {
  it('links with /link and with the deep link, and reports it in Ajustes', async () => {
    const { cookie } = await signedInUser();
    const c = client();
    c.cookie = cookie;
    expect(await (await c.call('/telegram/link')).json()).toMatchObject({
      available: true,
      linked: false,
    });
    const first = await linkCode(cookie);
    expect(first.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(first.deepLink).toBe(`https://t.me/episodios_test_bot?start=${first.code}`);
    const chatId = newChatId();
    await deliver(message(chatId, `/start ${first.code}`));
    expect(sent()).toEqual([TEXT.linked]);
    expect(await (await c.call('/telegram/link')).json()).toMatchObject({ linked: true });
    await deliver(message(chatId, '/help'));
    expect(sent().at(-1)).toBe(TEXT.help);
  });

  it('accepts a code typed in lower case with spaces', async () => {
    const { cookie } = await signedInUser();
    const { code } = await linkCode(cookie);
    const chatId = newChatId();
    await deliver(message(chatId, `/link ${code.slice(0, 4).toLowerCase()} ${code.slice(4)}`));
    expect(sent()).toEqual([TEXT.linked]);
  });

  it('uses a code once, and a new code voids the previous one', async () => {
    const { cookie } = await signedInUser();
    const old = await linkCode(cookie);
    const current = await linkCode(cookie);
    await deliver(message(newChatId(), `/link ${old.code}`));
    const chatId = newChatId();
    await deliver(message(chatId, `/link ${current.code}`));
    await deliver(message(newChatId(), `/link ${current.code}`));
    expect(sent()).toEqual([TEXT.linkInvalid, TEXT.linked, TEXT.linkInvalid]);
  });

  it('links only the winning chat when two chats use a code in the same millisecond', async () => {
    const { cookie, userId } = await signedInUser();
    const { code } = await linkCode(cookie);
    const [first, second] = [newChatId(), newChatId()];
    const now = Date.now();
    const results = await Promise.all([
      redeemLinkCode(db, code, first, now),
      redeemLinkCode(db, code, second, now),
    ]);
    expect(results.filter((r) => r === 'linked')).toHaveLength(1);
    const winner = results[0] === 'linked' ? first : second;
    expect(await db.select().from(telegramLinks).where(eq(telegramLinks.userId, userId))).toEqual([
      expect.objectContaining({ chatId: winner }),
    ]);
  });

  it('refuses an expired code', async () => {
    const { cookie } = await signedInUser();
    const { code } = await linkCode(cookie);
    await db.update(telegramLinkCodes).set({ expiresAt: Date.now() - 1 });
    await deliver(message(newChatId(), `/link ${code}`));
    expect(sent()).toEqual([TEXT.linkInvalid]);
  });

  it('moves a User to a new chat, and never takes a chat from another User', async () => {
    const a = await signedInUser('A');
    const b = await signedInUser('B');
    const first = await linkedChat(a.cookie);
    const second = await linkedChat(a.cookie);
    expect(await db.select().from(telegramLinks).where(eq(telegramLinks.userId, a.userId))).toEqual(
      [expect.objectContaining({ chatId: second })],
    );
    const { code } = await linkCode(b.cookie);
    await deliver(message(second, `/link ${code}`));
    expect(sent().at(-1)).toBe(TEXT.chatTaken);
    await deliver(message(first, '/start'));
    expect(sent().at(-1)).toBe(TEXT.unlinked);
  });

  it('limits /link attempts per chat', async () => {
    const chatId = newChatId();
    for (let i = 0; i < 6; i++) await deliver(message(chatId, '/link 00000000'));
    expect(
      sent()
        .slice(0, 5)
        .every((t) => t === TEXT.linkInvalid),
    ).toBe(true);
    expect(sent()[5]).toBe(TEXT.tooManyTries);
  });

  it('unlinks from Ajustes, closing the User’s pending alerts', async () => {
    const { userId, cookie } = await signedInUser();
    const chatId = await linkedChat(cookie);
    const [alert] = await db
      .insert(alerts)
      .values({ userId, kind: 'new_episode', deliverAfter: 0 })
      .returning({ id: alerts.id });
    const [system] = await db
      .insert(alerts)
      .values({ userId, kind: 'system', deliverAfter: 0 })
      .returning({ id: alerts.id });
    const c = client();
    c.cookie = cookie;
    const before = Date.now();
    expect((await c.call('/telegram/link', { method: 'DELETE' })).status).toBe(204);
    const [row] = await db.select().from(alerts).where(eq(alerts.id, alert!.id));
    expect(row).toMatchObject({ status: 'sent', externalMessageId: null });
    expect(row!.sentAt).toBeGreaterThanOrEqual(before);
    const [left] = await db.select().from(alerts).where(eq(alerts.id, system!.id));
    expect(left).toMatchObject({ status: 'pending', sentAt: null });
    expect((await c.call('/telegram/link', { method: 'DELETE' })).status).toBe(204);
    await deliver(message(chatId, '/start'));
    expect(sent().at(-1)).toBe(TEXT.unlinked);
  });

  it('answers "linked" when Telegram redelivers a /link whose reply failed', async () => {
    const { cookie } = await signedInUser();
    const { code } = await linkCode(cookie);
    const chatId = newChatId();
    const update = message(chatId, `/link ${code}`);
    tg.calls.length = 0;
    tg.failNext = true;
    expect((await deliver(update)).status).toBe(500);
    expect((await deliver(update)).status).toBe(200);
    expect(sent()).toEqual([TEXT.linked, TEXT.linked]);
  });

  it('does not use up a code when the chat belongs to another User', async () => {
    const a = await signedInUser('A');
    const b = await signedInUser('B');
    const chatA = await linkedChat(a.cookie);
    const { code } = await linkCode(b.cookie);
    await deliver(message(chatA, `/link ${code}`));
    const chatB = newChatId();
    await deliver(message(chatB, `/link ${code}`));
    expect(sent().slice(-2)).toEqual([TEXT.chatTaken, TEXT.linked]);
  });

  it('limits link codes per User', async () => {
    const { cookie } = await signedInUser();
    const c = client();
    c.cookie = cookie;
    const statuses = [];
    for (let i = 0; i < 11; i++)
      statuses.push((await c.call('/telegram/link-code', { body: {} })).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('needs a session and a same-origin request', async () => {
    expect((await client().call('/telegram/link-code', { body: {} })).status).toBe(401);
    const { cookie } = await signedInUser();
    const res = await client().call('/telegram/link-code', {
      body: {},
      cookie,
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });
});

describe('buttons (FR-51, architecture §5.4)', () => {
  async function setup() {
    const seed = await seedTwoUsers();
    const { createSession, SESSION_COOKIE } = await import('../src/security/sessions');
    const token = await createSession(db, seed.b, undefined, Date.now());
    const chatId = await linkedChat(`${SESSION_COOKIE}=${token}`);
    tg.calls.length = 0;
    return { ...seed, chatId };
  }
  const stateOf = async (userId: string, episodeId: number) =>
    (await db.select().from(watchStates).where(eq(watchStates.episodeId, episodeId))).find(
      (s) => s.userId === userId,
    );

  it('"✅ Visto" marks the Episode and edits the message to "↩️ Desmarcar"', async () => {
    const { b, episodeIds, chatId } = await setup();
    await deliver(press(chatId, await signCallback(SECRET, chatId, 'w', episodeIds[1])));
    expect(await stateOf(b, episodeIds[1])).toMatchObject({ watched: true, source: 'telegram' });
    const edit = tg.calls.find((c) => c.method === 'editMessageText')!;
    expect(edit.body).toMatchObject({
      chat_id: chatId,
      message_id: 77,
      text: '✅ Visto · El Faro S01E02',
    });
    expect(JSON.stringify(edit.body.reply_markup)).toContain('↩️ Desmarcar');
    await deliver(press(chatId, await signCallback(SECRET, chatId, 'u', episodeIds[1])));
    expect(await stateOf(b, episodeIds[1])).toMatchObject({ watched: false });
  });

  it('a redelivered press (same callback id) is applied once', async () => {
    const { b, episodeIds, chatId } = await setup();
    const data = await signCallback(SECRET, chatId, 'w', episodeIds[1]);
    await deliver(press(chatId, data, 'cb-1'));
    await new Promise((r) => setTimeout(r, 5));
    await deliver(press(chatId, data, 'cb-1'));
    const rows = await db.select().from(watchStates).where(eq(watchStates.userId, b));
    expect(rows.filter((r) => r.episodeId === episodeIds[1])).toHaveLength(1);
  });

  it('retries the edit when Telegram redelivers a press whose edit failed', async () => {
    const { episodeIds, chatId } = await setup();
    const update = press(chatId, await signCallback(SECRET, chatId, 'w', episodeIds[1]));
    tg.failures.push(null, { status: 502, description: 'Bad Gateway' });
    expect((await deliver(update)).status).toBe(500);
    tg.failures.push({ status: 400, description: 'Bad Request: query is too old' });
    expect((await deliver(update)).status).toBe(200);
    const edits = tg.calls.filter((c) => c.method === 'editMessageText');
    expect(edits).toHaveLength(2);
    expect(JSON.stringify(edits[1]!.body.reply_markup)).toContain('↩️ Desmarcar');
  });

  it('refuses forged buttons and buttons signed for another chat', async () => {
    const { b, episodeIds, chatId } = await setup();
    const other = newChatId();
    await deliver(press(chatId, await signCallback(SECRET, other, 'w', episodeIds[1])));
    await deliver(press(chatId, `v1:w:${episodeIds[1]}:AAAAAAAA`));
    await deliver(press(chatId, 'v1:x:1:AAAAAAAA'));
    await deliver(
      press(
        chatId,
        await signCallback('another-secret-0123456789abcdef!!', chatId, 'w', episodeIds[1]),
      ),
    );
    expect(await stateOf(b, episodeIds[1])).toBeUndefined();
    expect(tg.calls.map((c) => c.body.text)).toEqual(Array(4).fill(TEXT.forgedButton));
  });

  it('does not mark Episodes of Shows the User does not track', async () => {
    const seed = await seedTwoUsers();
    const { createSession, SESSION_COOKIE } = await import('../src/security/sessions');
    const token = await createSession(db, seed.a, undefined, Date.now());
    const chatId = await linkedChat(`${SESSION_COOKIE}=${token}`);
    await deliver(press(chatId, await signCallback(SECRET, chatId, 'w', seed.episodeIds[1])));
    expect(await stateOf(seed.a, seed.episodeIds[1])).toBeUndefined();
    expect(tg.calls.at(-1)?.body.text).toBe(TEXT.notTracked);
  });
});

describe('repositories', () => {
  it('replaceLinkCode stores only a hash', async () => {
    const { userId } = await signedInUser();
    await createRepositories(db).telegram.replaceLinkCode(
      userId,
      'hash-x',
      Date.now() + 1000,
      Date.now(),
    );
    const rows = await db
      .select()
      .from(telegramLinkCodes)
      .where(eq(telegramLinkCodes.userId, userId));
    expect(rows).toEqual([expect.objectContaining({ codeHash: 'hash-x', usedAt: null })]);
  });
});
