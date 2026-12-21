import type { ShowStatus } from '@tet/shared';
import { and, eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import {
  alertEpisodes,
  alerts,
  episodes,
  shows,
  trackedShows,
  users,
  watchStates,
} from '../src/db/schema';
import { createRepositories, type UserId } from '../src/repositories';
import { signCallback } from '../src/security/telegram';
import { TEXT } from '../src/services/bot/messages';
import { SEASON_PAGE_SIZE, SHOWS_PAGE_SIZE } from '../src/services/bot/views';
import { seedTwoUsers, signedInUser } from './fixtures';
import { client } from './http';
import { deliver, fakeTelegram, message, newChatId, press, type SentCall } from './telegram';
import { fakeTvmaze, tvEpisode, tvShow, type FakeTvmaze } from './tvmaze';

const db = createDb(env.DB);
const repos = createRepositories(db);
const SECRET = env.TELEGRAM_WEBHOOK_SECRET!;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let tg: ReturnType<typeof fakeTelegram>;
let tv: FakeTvmaze;
beforeEach(() => {
  tv = fakeTvmaze();
  const tvmaze = vi.mocked(globalThis.fetch).getMockImplementation()!;
  tg = fakeTelegram((input) => tvmaze(input));
});
afterEach(() => vi.restoreAllMocks());

interface Button {
  text: string;
  callback_data: string;
}
const drawn = () =>
  tg.calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText');
const last = (): SentCall => drawn().at(-1)!;
const buttons = (call = last()) =>
  (call.body.reply_markup as { inline_keyboard: Button[][] } | undefined)?.inline_keyboard.flat() ??
  [];
function buttonFor(label: string | RegExp, call = last()): Button {
  const found = buttons(call).find((b) =>
    typeof label === 'string' ? b.text.includes(label) : label.test(b.text),
  );
  if (!found) throw new Error(`no button ${String(label)} in ${JSON.stringify(buttons(call))}`);
  return found;
}
const answers = () =>
  tg.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.body.text);

/** A signed-in User with a Linked Chat. */
async function linkedUser() {
  const { userId, cookie } = await signedInUser();
  const c = client();
  c.cookie = cookie;
  const res = await c.call('/telegram/link-code', { body: {} });
  const { code } = await res.json<{ code: string }>();
  const chatId = newChatId();
  await deliver(message(chatId, `/link ${code}`));
  tg.calls.length = 0;
  return { userId, chatId };
}

let tvmazeSeq = 900_000_000;
interface EpisodeSeed {
  season?: number;
  number: number;
  airedAt: number;
  name?: string;
  isSpecial?: boolean;
}
/** A Show already in the Catalog (no TVmaze fetch), tracked by `userId` with `status`. */
async function seedShow(
  userId: UserId | null,
  name: string,
  status: ShowStatus,
  eps: EpisodeSeed[],
) {
  const [show] = await db
    .insert(shows)
    .values({ tvmazeId: ++tvmazeSeq, name, refreshedAt: 1 })
    .returning({ id: shows.id });
  const ids: number[] = [];
  // D1 caps bound variables per statement: insert a few rows at a time.
  for (let i = 0; i < eps.length; i += 8) {
    const rows = await db
      .insert(episodes)
      .values(
        eps.slice(i, i + 8).map((e) => ({
          showId: show!.id,
          tvmazeId: ++tvmazeSeq,
          season: e.season ?? 1,
          number: e.number,
          name: e.name ?? null,
          airPrecision: 'exact' as const,
          airedAt: e.airedAt,
          isSpecial: e.isSpecial ?? false,
        })),
      )
      .returning({ id: episodes.id });
    ids.push(...rows.map((r) => r.id));
  }
  if (userId) await repos.trackedShows.upsert(userId, show!.id, status, 1);
  return { showId: show!.id, episodeIds: ids };
}

async function send(chatId: number, text: string) {
  const res = await deliver(message(chatId, text));
  expect(res.status).toBe(200);
  return last();
}
async function tap(chatId: number, b: Button) {
  const res = await deliver(press(chatId, b.callback_data));
  expect(res.status).toBe(200);
  return last();
}
const watchedOf = async (userId: UserId, episodeId: number) =>
  (
    await db
      .select()
      .from(watchStates)
      .where(and(eq(watchStates.userId, userId), eq(watchStates.episodeId, episodeId)))
  )[0]?.watched ?? false;

describe('/help', () => {
  it('lists the commands, for /help, /start and any other text', async () => {
    const { chatId } = await linkedUser();
    for (const text of ['/help', '/start', 'hola', '/nada']) {
      expect((await send(chatId, text)).body.text).toBe(TEXT.help);
    }
    expect(TEXT.help).toContain('/next');
    expect(TEXT.help).toContain('/search');
  });
});

describe('/next', () => {
  it('shows the Next Episode of each Watching show, and ✅ marks it and redraws', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    const faro = await seedShow(userId, 'El Faro', 'watching', [
      { number: 1, airedAt: now - 3 * DAY, name: 'Piloto' },
      { number: 2, airedAt: now - 2 * DAY, name: 'Marea' },
    ]);
    await seedShow(userId, 'Planeada', 'plan_to_watch', [{ number: 1, airedAt: now - DAY }]);
    const call = await send(chatId, '/next');
    expect(call.body.text).toContain('El Faro · S01E01 · "Piloto"');
    expect(call.body.text).not.toContain('Planeada');

    const edited = await tap(chatId, buttonFor('El Faro S01E01'));
    expect(edited.method).toBe('editMessageText');
    expect(edited.body.text).toContain('S01E02 · "Marea"');
    expect(await watchedOf(userId, faro.episodeIds[0]!)).toBe(true);
    expect(answers().at(-1)).toBe('Visto S01E01');
  });

  it('says when nothing is pending', async () => {
    const { chatId } = await linkedUser();
    expect((await send(chatId, '/next')).body.text).toBe(TEXT.nextEmpty);
  });

  it('a redelivered press is applied once and still redraws', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    const s = await seedShow(userId, 'El Faro', 'watching', [
      { number: 1, airedAt: now - 3 * DAY },
      { number: 2, airedAt: now - 2 * DAY },
    ]);
    await send(chatId, '/next');
    const update = press(chatId, buttonFor('S01E01').callback_data);
    tg.failures.push(null, { status: 502, description: 'Bad Gateway' });
    expect((await deliver(update)).status).toBe(500);
    // Meanwhile the User unmarks it in the app: the redelivery must not mark it again.
    await repos.watchStates.apply(userId, {
      episodeId: s.episodeIds[0]!,
      watched: false,
      changedAt: Date.now(),
      source: 'app',
    });
    // Later than the unmark: only the op id dedupe keeps the redelivery from winning.
    await new Promise((r) => setTimeout(r, 5));
    tg.failures.push({ status: 400, description: 'Bad Request: query is too old' });
    expect((await deliver(update)).status).toBe(200);
    expect(await watchedOf(userId, s.episodeIds[0]!)).toBe(false);
    expect(last().method).toBe('editMessageText');
  });
});

describe('/backlog and /upcoming', () => {
  it('/backlog groups pending Episodes by Show, three each with a count', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    await seedShow(
      userId,
      'El Faro',
      'watching',
      [1, 2, 3, 4, 5].map((n) => ({ number: n, airedAt: now - (10 - n) * DAY })),
    );
    await seedShow(userId, 'Ciudad Norte', 'watching', [{ number: 1, airedAt: now - HOUR }]);
    const text = String((await send(chatId, '/backlog')).body.text);
    expect(text.indexOf('Ciudad Norte')).toBeLessThan(text.indexOf('El Faro'));
    expect(text).toContain('El Faro · 5 pendientes');
    expect(text).toContain('S01E03');
    expect(text).not.toContain('S01E04');
    expect(text).toContain('+2 más');
    expect(text).toContain('Ciudad Norte · 1 pendiente\n');
  });

  it('/upcoming lists the next 14 days by day, in the User’s time zone', async () => {
    const { userId, chatId } = await linkedUser();
    await db
      .update(users)
      .set({ timeZone: 'America/Argentina/Buenos_Aires' })
      .where(eq(users.id, userId));
    const now = Date.now();
    await seedShow(userId, 'El Faro', 'watching', [
      { number: 1, airedAt: now + 2 * DAY },
      { number: 2, airedAt: now + 20 * DAY },
    ]);
    const text = String((await send(chatId, '/upcoming')).body.text);
    expect(text).toContain('El Faro S01E01');
    expect(text).not.toContain('S01E02');
    const at = new Date(now + 2 * DAY - 3 * HOUR);
    const hhmm = `${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')}`;
    expect(text).toContain(`${hhmm} · El Faro`);
  });

  it('/upcoming falls back to UTC for a time zone the runtime does not know', async () => {
    const { userId, chatId } = await linkedUser();
    await db.update(users).set({ timeZone: 'Mars/Olympus' }).where(eq(users.id, userId));
    await seedShow(userId, 'El Faro', 'watching', [{ number: 1, airedAt: Date.now() + DAY }]);
    expect((await send(chatId, '/upcoming')).body.text).toContain('El Faro S01E01');
  });

  it('say when there is nothing', async () => {
    const { chatId } = await linkedUser();
    expect((await send(chatId, '/backlog')).body.text).toBe(TEXT.backlogEmpty);
    expect((await send(chatId, '/upcoming')).body.text).toBe(TEXT.upcomingEmpty);
  });

  it('keep long lists under Telegram’s message limit', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    for (let i = 0; i < 14; i++) {
      await seedShow(userId, `${'Una serie de nombre larguísimo '.repeat(6)}${i}`, 'watching', [
        { number: 1, airedAt: now - DAY, name: 'Capítulo '.repeat(30) },
        { number: 2, airedAt: now - DAY + 1, name: 'Capítulo '.repeat(30) },
        { number: 3, airedAt: now - DAY + 2 },
        { number: 4, airedAt: now - DAY + 3 },
      ]);
    }
    const text = String((await send(chatId, '/backlog')).body.text);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain('+2 series más en la app.');
    const next = await send(chatId, '/next');
    expect(String(next.body.text).length).toBeLessThanOrEqual(4096);
    expect(buttons(next)).toHaveLength(14);
  });
});

describe('/search', () => {
  function catalogShow(name: string) {
    const id = ++tvmazeSeq;
    tv.shows.set(id, {
      show: tvShow(id, name),
      episodes: [tvEpisode(id * 10 + 1, 1, 1, -1, Date.now())],
    });
    tv.search.set(name.toLowerCase(), [id]);
    return id;
  }

  it('lists results with add buttons; ➕ Viendo tracks the Show', async () => {
    const { userId, chatId } = await linkedUser();
    catalogShow('Severance');
    const call = await send(chatId, '/search Severance');
    expect(call.body.text).toContain('1. Severance');
    await tap(chatId, buttonFor('1. ➕ Viendo', call));
    const tracked = await db.select().from(trackedShows).where(eq(trackedShows.userId, userId));
    expect(tracked).toEqual([expect.objectContaining({ status: 'watching' })]);
    expect(answers().at(-1)).toBe('✓ Severance: Viendo');
    // An old search button only adds: a tracked Show keeps its Show Status.
    await tap(chatId, buttonFor('1. ⭐ Quiero ver', call));
    expect(answers().at(-1)).toBe('Ya está en tus series: Viendo');
    expect(
      (await db.select().from(trackedShows).where(eq(trackedShows.userId, userId)))[0]?.status,
    ).toBe('watching');
  });

  it('shows the title as typed, and answers when the Catalog fails while adding', async () => {
    const { userId, chatId } = await linkedUser();
    catalogShow('Severance');
    const call = await send(chatId, '/search Severance');
    expect(call.body.text).toContain('Resultados para "Severance"');
    tv.status = 503;
    const res = await deliver(press(chatId, buttonFor('1. ➕ Viendo', call).callback_data));
    expect(res.status).toBe(200);
    expect(answers().at(-1)).toBe(TEXT.tryAgain);
    expect(await db.select().from(trackedShows).where(eq(trackedShows.userId, userId))).toEqual([]);
  });

  it('asks for a title, says when nothing matched, and survives a Catalog failure', async () => {
    const { chatId } = await linkedUser();
    expect((await send(chatId, '/search')).body.text).toBe(TEXT.searchUsage);
    expect((await send(chatId, '/search x')).body.text).toBe(TEXT.searchUsage);
    expect((await send(chatId, '/search nada parecido')).body.text).toBe(TEXT.searchEmpty);
    tv.status = 503;
    expect((await send(chatId, '/search otra cosa')).body.text).toBe(TEXT.searchFailed);
  });

  it('limits searches per chat', async () => {
    const { chatId } = await linkedUser();
    for (let i = 0; i < 10; i++) await send(chatId, `/search serie ${i}`);
    expect((await send(chatId, '/search una más')).body.text).toBe(TEXT.tooManySearches);
    expect(tv.calls).toHaveLength(10);
  });
});

describe('/shows', () => {
  it('goes from the status menu to a page, a Show, a season, and marks Episodes', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    const faro = await seedShow(userId, 'El Faro', 'watching', [
      { season: 1, number: 1, airedAt: now - 3 * DAY, name: 'Piloto' },
      { season: 1, number: 2, airedAt: now - 2 * DAY },
      { season: 2, number: 1, airedAt: now + 3 * DAY },
      { season: 0, number: 1, airedAt: now - DAY, isSpecial: true },
    ]);
    await seedShow(userId, 'Otra', 'paused', []);

    const menu = await send(chatId, '/shows');
    expect(buttons(menu).map((b) => b.text)).toEqual([
      'Viendo (1)',
      'Quiero ver (0)',
      'Pausadas (1)',
      'Abandonadas (0)',
    ]);
    const page = await tap(chatId, buttonFor('Viendo (1)'));
    expect(page.body.text).toBe('Viendo (1)');
    const show = await tap(chatId, buttonFor('El Faro · 2 sin ver', page));
    expect(show.body.text).toContain('Estado: Viendo');
    expect(show.body.text).toContain('Vistos: 0 de 2 emitidos');
    expect(buttons(show).map((b) => b.text)).toEqual(
      expect.arrayContaining(['• Viendo', 'T1', 'T2', 'Especiales', '↩️ Viendo']),
    );

    const season = await tap(chatId, buttonFor('T1', show));
    expect(season.body.text).toContain('Temporada 1');
    const marked = await tap(chatId, buttonFor('◻️ S01E01 Piloto', season));
    expect(await watchedOf(userId, faro.episodeIds[0]!)).toBe(true);
    expect(buttonFor('✅ S01E01', marked)).toBeTruthy();
    await tap(chatId, buttonFor('✅ S01E01', marked));
    expect(await watchedOf(userId, faro.episodeIds[0]!)).toBe(false);

    const specials = await tap(chatId, buttonFor('Especiales', show));
    expect(specials.body.text).toContain('Especiales');
    expect(buttons(specials).map((b) => b.text)).toContain('◻️ Especial 1');

    const paused = await tap(chatId, buttonFor('Pausada', show));
    expect(paused.body.text).toContain('Estado: Pausada');
    expect(answers().at(-1)).toBe('Pausada');
    const back = await tap(chatId, buttonFor('↩️ Pausadas', paused));
    expect(back.body.text).toBe('Pausadas (2)');
    const statuses = await tap(chatId, buttonFor('↩️ Estados', back));
    expect(buttons(statuses).map((b) => b.text)).toContain('Pausadas (2)');
  });

  it('pages Shows and long seasons', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    for (let i = 0; i < SHOWS_PAGE_SIZE + 1; i++) {
      await seedShow(userId, `Serie ${String(i).padStart(2, '0')}`, 'dropped', []);
    }
    await send(chatId, '/shows');
    const first = await tap(chatId, buttonFor('Abandonadas (9)'));
    expect(first.body.text).toBe('Abandonadas (9) · página 1 de 2');
    const second = await tap(chatId, buttonFor('Siguiente ▶️', first));
    expect(buttons(second).map((b) => b.text)).toEqual(['Serie 08', '◀️ Anterior', '↩️ Estados']);

    const long = await seedShow(
      userId,
      'Larga',
      'watching',
      Array.from({ length: SEASON_PAGE_SIZE + 3 }, (_, i) => ({
        number: i + 1,
        airedAt: now - DAY,
      })),
    );
    await send(chatId, '/next');
    const pageOne = await tap(chatId, {
      text: '',
      callback_data: await signCallback(SECRET, chatId, 'v', long.episodeIds[0]!),
    });
    expect(pageOne.body.text).toContain(`(1–${SEASON_PAGE_SIZE} de ${SEASON_PAGE_SIZE + 3})`);
    const pageTwo = await tap(chatId, buttonFor('Siguiente ▶️', pageOne));
    expect(pageTwo.body.text).toContain(`(${SEASON_PAGE_SIZE + 1}–${SEASON_PAGE_SIZE + 3} de`);
    // Marking on page two redraws page two.
    const marked = await tap(chatId, buttonFor('◻️ S01E12', pageTwo));
    expect(marked.body.text).toContain(`(${SEASON_PAGE_SIZE + 1}–`);
  });

  it('answers when the Catalog fails while opening a Show it has not loaded yet', async () => {
    const { chatId } = await linkedUser();
    const [show] = await db
      .insert(shows)
      .values({ tvmazeId: ++tvmazeSeq, name: 'Sin cargar' })
      .returning({ id: shows.id });
    tv.status = 503;
    const opened = await tap(chatId, {
      text: '',
      callback_data: await signCallback(SECRET, chatId, 'o', show!.id),
    });
    expect(opened.body.text).toBe(TEXT.tryAgain);
  });

  it('says when there are no Shows', async () => {
    const { chatId } = await linkedUser();
    expect((await send(chatId, '/shows')).body.text).toBe(TEXT.showsEmpty);
  });
});

/** A sent New Episode Alert of `userId` covering `eps`. */
async function sentAlert(userId: UserId, eps: number[]) {
  const [row] = await db
    .insert(alerts)
    .values({ userId, kind: 'new_episode', deliverAfter: 0, status: 'sent' })
    .returning({ id: alerts.id });
  await db.insert(alertEpisodes).values(
    eps.map((episodeId) => ({
      alertId: row!.id,
      userId,
      episodeId,
      kind: 'new_episode' as const,
    })),
  );
  return row!.id;
}

describe('alert buttons (FR-22, FR-31, FR-51)', () => {
  async function seedBatch() {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    const { showId, episodeIds } = await seedShow(userId, 'Ciudad Norte', 'watching', [
      { season: 1, number: 1, airedAt: now - 30 * DAY },
      { season: 1, number: 2, airedAt: now - 29 * DAY },
      { season: 1, number: 3, airedAt: now + 30 * DAY },
      { season: 0, number: 1, airedAt: now - 20 * DAY, isSpecial: true },
      { season: 2, number: 1, airedAt: now - HOUR, name: 'Piloto' },
      { season: 2, number: 2, airedAt: now - HOUR },
      { season: 2, number: 3, airedAt: now - HOUR },
      { season: 2, number: 4, airedAt: now + 7 * DAY },
    ]);
    const [s1e1, s1e2, s1e3, special, s2e1, s2e2, s2e3, s2e4] = episodeIds as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    await repos.watchStates.apply(userId, {
      episodeId: s1e1,
      watched: true,
      changedAt: 1,
      source: 'app',
    });
    const alertId = await sentAlert(userId, [s2e1, s2e2, s2e3]);
    const ids = { s1e1, s1e2, s1e3, special, s2e1, s2e2, s2e3, s2e4 };
    return { userId, chatId, showId, alertId, ids };
  }
  const signed = async (chatId: number, action: 't' | 'l' | 'b', id: number) => ({
    text: '',
    callback_data: await signCallback(SECRET, chatId, action, id),
  });

  it('📋 Ver lista lists the Batch with its Watch States', async () => {
    const { chatId, alertId } = await seedBatch();
    const list = await tap(chatId, await signed(chatId, 'l', alertId));
    expect(list.method).toBe('editMessageText');
    expect(list.body.text).toBe(
      '📺 Ciudad Norte · 3 capítulos del aviso\n\n◻️ S02E01 · "Piloto"\n◻️ S02E02\n◻️ S02E03',
    );
    expect(buttons(list).map((b) => b.text)).toEqual([
      '✅ Vistos hasta S02E03',
      '📂 Ver temporada',
    ]);
    const season = await tap(chatId, buttonFor('Ver temporada', list));
    expect(season.body.text).toContain('Temporada 2');
  });

  it('✅ Vistos hasta marks every Aired Episode up to there, once', async () => {
    const { userId, chatId, alertId, ids } = await seedBatch();
    const list = await tap(chatId, await signed(chatId, 'l', alertId));
    const upTo = buttonFor('Vistos hasta', list);
    const done = await tap(chatId, upTo);
    expect(answers().at(-1)).toBe('✓ 4 marcados');
    expect(done.body.text).toBe('✅ Vistos hasta S02E03 · Ciudad Norte');
    expect(buttons(done).map((b) => b.text)).toEqual(['📂 Ver temporada']);
    const state = async (): Promise<Record<string, boolean>> =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(ids).map(async ([k, id]): Promise<[string, boolean]> => [
            k,
            await watchedOf(userId, id),
          ]),
        ),
      );
    // Not the Special, not S01E03 (not Aired yet), not S02E04 (after the Batch).
    expect(await state()).toEqual({
      s1e1: true,
      s1e2: true,
      s1e3: false,
      special: false,
      s2e1: true,
      s2e2: true,
      s2e3: true,
      s2e4: false,
    });
    const rows = await db.select().from(watchStates).where(eq(watchStates.userId, userId));
    expect(rows.filter((r) => r.source === 'telegram')).toHaveLength(4);
    // Pressed again: nothing left to mark.
    await tap(chatId, upTo);
    expect(answers().at(-1)).toBe('Ya estaban vistos');
    // The list now shows them Watched, and still offers mark-up-to for earlier Episodes.
    const again = await tap(chatId, await signed(chatId, 'l', alertId));
    expect(again.body.text).toContain('✅ S02E03');
    expect(buttons(again).map((b) => b.text)).toEqual([
      '✅ Vistos hasta S02E03',
      '📂 Ver temporada',
    ]);
    await repos.watchStates.apply(userId, {
      episodeId: ids.s1e2,
      watched: false,
      changedAt: Date.now() + 1,
      source: 'app',
    });
    await tap(chatId, buttonFor('Vistos hasta', again));
    expect(answers().at(-1)).toBe('✓ 1 marcado');
    expect(await watchedOf(userId, ids.s1e2)).toBe(true);
  });

  it('names the last Aired Episode when the target was moved to the future', async () => {
    const { userId, chatId, ids } = await seedBatch();
    await db
      .update(episodes)
      .set({ airedAt: Date.now() + DAY })
      .where(eq(episodes.id, ids.s2e3));
    const done = await tap(chatId, await signed(chatId, 't', ids.s2e3));
    expect(done.body.text).toBe('✅ Vistos hasta S02E02 · Ciudad Norte');
    expect(answers().at(-1)).toBe('✓ 3 marcados');
    expect(await watchedOf(userId, ids.s2e3)).toBe(false);
    // Nothing Aired up to there: only an answer.
    const future = await seedShow(userId, 'Estreno', 'watching', [
      { season: 1, number: 1, airedAt: Date.now() + DAY },
    ]);
    await tap(chatId, await signed(chatId, 't', future.episodeIds[0]!));
    expect(answers().at(-1)).toBe(TEXT.notAiredYet);
    expect(await watchedOf(userId, future.episodeIds[0]!)).toBe(false);
  });

  it('a redelivered ✅ Vistos hasta press is applied once', async () => {
    const { userId, chatId, ids } = await seedBatch();
    const update = press(chatId, await signCallback(SECRET, chatId, 't', ids.s2e3), 'cb-up-to');
    tg.failures.push(null, { status: 502, description: 'Bad Gateway' });
    expect((await deliver(update)).status).toBe(500);
    expect((await deliver(update)).status).toBe(200);
    const edits = tg.calls.filter((c) => c.method === 'editMessageText');
    expect(edits.at(-1)?.body.text).toBe('✅ Vistos hasta S02E03 · Ciudad Norte');
    const rows = await db.select().from(watchStates).where(eq(watchStates.userId, userId));
    expect(rows.filter((r) => r.watched)).toHaveLength(5);
  });

  it('answers for an alert or Episode that is gone, and an untracked Show', async () => {
    const { userId, chatId, showId, alertId, ids } = await seedBatch();
    await tap(chatId, await signed(chatId, 'l', alertId + 1000));
    expect(answers().at(-1)).toBe(TEXT.alertGone);
    // Only New Episode Alerts are listed.
    const [digest] = await db
      .insert(alerts)
      .values({ userId, kind: 'digest', deliverAfter: 0, status: 'sent' })
      .returning({ id: alerts.id });
    await db
      .insert(alertEpisodes)
      .values({ alertId: digest!.id, userId, episodeId: ids.s2e1, kind: 'digest' });
    await tap(chatId, await signed(chatId, 'l', digest!.id));
    expect(answers().at(-1)).toBe(TEXT.alertGone);
    await tap(chatId, await signed(chatId, 't', 999_999_999));
    expect(answers().at(-1)).toBe(TEXT.episodeGone);
    await repos.trackedShows.remove(userId, showId);
    await tap(chatId, await signed(chatId, 't', ids.s2e3));
    expect(answers().at(-1)).toBe(TEXT.notTracked);
    expect(await watchedOf(userId, ids.s2e1)).toBe(false);
    expect(tg.calls.filter((c) => c.method === 'editMessageText')).toHaveLength(0);
  });

  it('📋 Pendientes de la serie lists the Show’s Backlog, with Vistos hasta', async () => {
    const { userId, chatId, showId, ids } = await seedBatch();
    const list = await tap(chatId, await signed(chatId, 'b', showId));
    expect(list.method).toBe('editMessageText');
    // Not the Special, nor Episodes not Aired yet; S01E01 is Watched.
    expect(list.body.text).toBe(
      '📺 Ciudad Norte · 4 pendientes\n\n◻️ S01E02\n◻️ S02E01 · "Piloto"\n◻️ S02E02\n◻️ S02E03',
    );
    expect(buttons(list).map((b) => b.text)).toEqual([
      '✅ Vistos hasta S02E03',
      '📂 Ver temporada',
    ]);
    const season = await tap(chatId, buttonFor('Ver temporada', list));
    expect(season.body.text).toContain('Temporada 1');
    const done = await tap(chatId, buttonFor('Vistos hasta', list));
    expect(answers().at(-1)).toBe('✓ 4 marcados');
    expect(done.body.text).toBe('✅ Vistos hasta S02E03 · Ciudad Norte');
    expect(await watchedOf(userId, ids.s1e3)).toBe(false);
    // Nothing left: says so, with the Show.
    const empty = await tap(chatId, await signed(chatId, 'b', showId));
    expect(empty.body.text).toBe('✅ No tenés capítulos pendientes de Ciudad Norte.');
    expect(buttons(empty).map((b) => b.text)).toEqual(['📺 Ver serie']);
  });

  it('caps a long Backlog at 30 lines in story order, and Vistos hasta marks just those', async () => {
    const { userId, chatId } = await linkedUser();
    const now = Date.now();
    // 33 Episodes; S01E02 was backfilled, so it Aired after all the others.
    const { showId, episodeIds } = await seedShow(
      userId,
      'Larga',
      'watching',
      Array.from({ length: 33 }, (_, i) => ({
        season: 1,
        number: i + 1,
        airedAt: i === 1 ? now - DAY : now - (40 - i) * DAY,
      })),
    );
    const list = await tap(chatId, await signed(chatId, 'b', showId));
    const text = String(list.body.text);
    const lines = text.split('\n');
    expect(lines[0]).toBe('📺 Larga · 33 pendientes');
    expect(lines.slice(2, 5)).toEqual(['◻️ S01E01', '◻️ S01E02', '◻️ S01E03']);
    expect(text).toContain('◻️ S01E30');
    expect(text).not.toContain('S01E31');
    expect(text.endsWith('+3 más en la app')).toBe(true);
    await tap(chatId, buttonFor('Vistos hasta S01E30', list));
    expect(answers().at(-1)).toBe('✓ 30 marcados');
    const watched = await Promise.all(episodeIds.map((id) => watchedOf(userId, id)));
    expect(watched.map((w, i) => (w ? i + 1 : 0)).filter(Boolean)).toEqual(
      Array.from({ length: 30 }, (_, i) => i + 1),
    );
  });

  it('says why a Show has no Backlog: not Watching, or gone from the Catalog', async () => {
    const { userId, chatId } = await linkedUser();
    const { showId } = await seedShow(userId, 'Quieta', 'paused', [
      { season: 1, number: 1, airedAt: Date.now() - DAY },
    ]);
    const paused = await tap(chatId, await signed(chatId, 'b', showId));
    expect(paused.body.text).toBe(
      '📺 Quieta está en Pausada: sus capítulos no cuentan como pendientes.',
    );
    expect(buttons(paused).map((b) => b.text)).toEqual(['📺 Ver serie']);
    const gone = await tap(chatId, await signed(chatId, 'b', 999_999_999));
    expect(gone.body.text).toBe(TEXT.showGone);
  });

  it('never lists another User’s alert, nor marks for them', async () => {
    const victim = await seedBatch();
    const { userId, chatId } = await linkedUser();
    await tap(chatId, await signed(chatId, 'l', victim.alertId));
    expect(answers().at(-1)).toBe(TEXT.alertGone);
    await tap(chatId, await signed(chatId, 't', victim.ids.s2e3));
    expect(answers().at(-1)).toBe(TEXT.notTracked);
    expect(await watchedOf(victim.userId, victim.ids.s2e1)).toBe(false);
    expect(await watchedOf(userId, victim.ids.s2e1)).toBe(false);
    // A button signed for the victim's chat fails in this one.
    await tap(chatId, {
      text: '',
      callback_data: await signCallback(SECRET, victim.chatId, 'l', victim.alertId),
    });
    expect(answers().at(-1)).toBe(TEXT.forgedButton);
    expect(tg.calls.filter((c) => c.method === 'editMessageText')).toHaveLength(0);
    // The victim's Show, which this User does not track: no Backlog shown.
    const backlog = await tap(chatId, await signed(chatId, 'b', victim.showId));
    expect(backlog.body.text).toBe(TEXT.notTracked);
  });
});

describe('isolation and forged buttons', () => {
  it('shows only the pressing User’s own data', async () => {
    const seed = await seedTwoUsers();
    const { userId, chatId } = await linkedUser();
    // B tracks El Faro as Watching with Episode 1 Watched; A (this User) does not track it.
    const show = await tap(chatId, {
      text: '',
      callback_data: await signCallback(SECRET, chatId, 'o', seed.showId),
    });
    expect(show.body.text).toContain('No está en tus series.');
    expect(show.body.text).not.toContain('Vistos: 1');
    const season = await tap(chatId, buttonFor('T1', show));
    expect(buttons(season).map((b) => b.text)).toEqual(
      expect.arrayContaining(['◻️ S01E01', '◻️ S01E02']),
    );
    // Marking an Episode of a Show the User does not track changes nothing.
    await tap(chatId, buttonFor('◻️ S01E01', season));
    expect(answers().at(-1)).toBe(TEXT.notTracked);
    expect(await watchedOf(userId, seed.episodeIds[0])).toBe(false);
    expect(await watchedOf(seed.b, seed.episodeIds[0])).toBe(true);
    // Setting a status tracks it for this User only.
    await tap(chatId, buttonFor('Quiero ver', show));
    expect(
      (await db.select().from(trackedShows).where(eq(trackedShows.showId, seed.showId)))
        .map((t) => `${t.userId === userId ? 'me' : 'b'}:${t.status}`)
        .sort(),
    ).toEqual(['b:watching', 'me:plan_to_watch']);
  });

  it('refuses new actions signed for another chat or with an unknown action', async () => {
    const { chatId } = await linkedUser();
    const other = newChatId();
    for (const data of [
      await signCallback(SECRET, other, 'o', 1),
      await signCallback(SECRET, other, 'pw', 1),
      'v1:zz:1:AAAAAAAA',
      'v1:pww:1:AAAAAAAA',
    ]) {
      await tap(chatId, { text: '', callback_data: data });
      expect(answers().at(-1)).toBe(TEXT.forgedButton);
    }
    expect(tg.calls.filter((c) => c.method === 'editMessageText')).toHaveLength(0);
  });
});
