import { asc, eq, inArray } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import {
  alertEpisodes,
  alerts,
  episodeAirHistory,
  episodes,
  jobState,
  shows,
  telegramLinks,
  trackedShows,
  users,
  watchStates,
} from '../src/db/schema';
import { alertQueueRepository } from '../src/repositories/alertQueue';
import { catalogRepository } from '../src/repositories/catalog';
import { telegramRepository } from '../src/repositories/telegram';
import { mintUserId } from '../src/security/mintUserId';
import { verifyCallback } from '../src/security/telegram';
import { catalogRefresh } from '../src/services/scheduler/catalogRefresh';
import {
  deliverAlerts,
  MAX_SENDS_PER_CHAT,
  MAX_SENDS_PER_TICK,
} from '../src/services/scheduler/deliverAlerts';
import { detectAired, FIRST_WINDOW_MS } from '../src/services/scheduler/detectAired';
import { detectPostponed } from '../src/services/scheduler/detectPostponed';
import { runTick, type Step, type TickOptions } from '../src/services/scheduler/dispatcher';
import { housekeeping } from '../src/services/scheduler/housekeeping';
import { STEPS } from '../src/services/scheduler/steps';
import { traktImport } from '../src/services/scheduler/traktImport';
import { weeklyDigest } from '../src/services/scheduler/weeklyDigest';
import { fakeTelegram } from './telegram';

const db = createDb(env.DB);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SECRET = env.TELEGRAM_WEBHOOK_SECRET!;

// Each test lives in its own stretch of time, far from the others' Episodes:
// the database is shared by the tests of a file.
let base = Date.UTC(2028, 0, 1, 15); // 12:00 in Buenos Aires: outside default Quiet Hours
let T = 0;
let tvmazeId = 7_000_000;
let chatSeq = 9_000_000_000;

function tick(now: number, steps: Step[] = [detectAired], opts: Partial<TickOptions> = {}) {
  return runTick(env.DB, steps, {
    now,
    clock: () => now,
    limits: { fetches: 40, queries: 40 },
    lockKey: `lock-${crypto.randomUUID()}`,
    env,
    ...opts,
  });
}

/** A User with a Linked Chat (unless told), Quiet Hours 00:00–08:00 in Buenos Aires. */
async function user(opts: { linked?: boolean; quiet?: [string, string] } = {}) {
  const id = `user-${crypto.randomUUID()}`;
  const [quietStart, quietEnd] = opts.quiet ?? ['00:00', '08:00'];
  await db.insert(users).values({ id, displayName: 'U', quietStart, quietEnd });
  const chatId = ++chatSeq;
  if (opts.linked !== false) await db.insert(telegramLinks).values({ userId: id, chatId });
  return { id, chatId };
}

async function show(name = 'El Faro') {
  const [row] = await db
    .insert(shows)
    .values({ tvmazeId: (tvmazeId += 100), name, refreshedAt: 1 })
    .returning({ id: shows.id });
  return row!.id;
}

async function episode(
  showId: number,
  airedAt: number | null,
  opts: { season?: number; number?: number; special?: boolean; name?: string } = {},
) {
  const [row] = await db
    .insert(episodes)
    .values({
      showId,
      tvmazeId: ++tvmazeId,
      season: opts.season ?? 1,
      number: opts.number ?? tvmazeId % 1000,
      name: opts.name ?? null,
      airPrecision: airedAt === null ? 'none' : 'exact',
      airedAt,
      isSpecial: opts.special ?? false,
    })
    .returning({ id: episodes.id });
  return row!.id;
}

const track = (userId: string, showId: number, status = 'watching' as const) =>
  db.insert(trackedShows).values({ userId, showId, status });

/** A user's alerts with their Episode ids, oldest first. */
async function alertsOf(userId: string) {
  const rows = await db
    .select()
    .from(alerts)
    .where(eq(alerts.userId, userId))
    .orderBy(asc(alerts.id));
  const eps = rows.length
    ? await db
        .select()
        .from(alertEpisodes)
        .where(
          inArray(
            alertEpisodes.alertId,
            rows.map((r) => r.id),
          ),
        )
    : [];
  return rows.map((r) => ({
    ...r,
    episodeIds: eps
      .filter((e) => e.alertId === r.id)
      .map((e) => e.episodeId)
      .sort((a, b) => a - b),
  }));
}

/** Runs detectAired once with a previous pass at `last`, so its window is (last, now]. */
async function detectWindow(last: number, now: number) {
  await db
    .insert(jobState)
    .values({ job: 'detectAired', lastSuccessAt: last })
    .onConflictDoUpdate({ target: jobState.job, set: { lastSuccessAt: last, cursor: null } });
  return tick(now);
}

beforeEach(async () => {
  base += 30 * DAY;
  T = base;
  await db
    .delete(jobState)
    .where(
      inArray(jobState.job, ['detectAired', 'detectPostponed', 'deliverAlerts', 'weeklyDigest']),
    );
  // Alerts of earlier tests would be due: start from none.
  await db.delete(alertEpisodes);
  await db.delete(alerts);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('alert steps', () => {
  it('run first, deliverAlerts, detectAired then detectPostponed, as architecture §8 orders them', () => {
    expect(STEPS).toEqual([
      deliverAlerts,
      detectAired,
      detectPostponed,
      catalogRefresh,
      traktImport,
      weeklyDigest,
      housekeeping,
    ]);
  });
});

describe('detectAired', () => {
  it('creates one alert per User for an Episode that Aired in the window, due now', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ep = await episode(s, T - 2 * MIN);
    expect(await detectWindow(T - 5 * MIN, T)).toMatchObject({ ran: ['detectAired'] });
    const [a, ...rest] = await alertsOf(u.id);
    expect(rest).toHaveLength(0);
    expect(a).toMatchObject({
      kind: 'new_episode',
      status: 'pending',
      deliverAfter: T,
      episodeIds: [ep],
    });
  });

  it('groups a Release Batch into one alert, and Episodes at other instants apart', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const batch = [
      await episode(s, T - MIN, { number: 1 }),
      await episode(s, T - MIN, { number: 2 }),
      await episode(s, T - MIN, { number: 3 }),
    ];
    const later = await episode(s, T - 30_000, { number: 4 });
    await detectWindow(T - 5 * MIN, T);
    const got = await alertsOf(u.id);
    expect(got.map((a) => a.episodeIds)).toEqual([batch, [later]]);
  });

  it('leaves out Specials, Watched Episodes, Shows not Watching and Users with no Linked Chat', async () => {
    const u = await user();
    const unlinked = await user({ linked: false });
    const s = await show();
    const paused = await show();
    await track(u.id, s);
    await track(unlinked.id, s);
    await track(u.id, paused, 'paused' as 'watching');
    await episode(s, T - MIN, { special: true });
    const watched = await episode(s, T - MIN, { number: 5 });
    await db.insert(watchStates).values({
      userId: u.id,
      episodeId: watched,
      watched: true,
      changedAt: T - 2 * MIN,
      source: 'app',
    });
    await episode(paused, T - MIN);
    await detectWindow(T - 5 * MIN, T);
    expect(await alertsOf(u.id)).toHaveLength(0);
    expect(await alertsOf(unlinked.id)).toHaveLength(0);
  });

  it('only looks at the window: not before it, not after its end', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    await episode(s, T - 5 * MIN); // the window's start is excluded
    const atEnd = await episode(s, T); // its end is included
    await episode(s, T + 1); // not Aired yet
    await episode(s, null);
    await detectWindow(T - 5 * MIN, T);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[atEnd]]);
  });

  it('alerts each User once per Episode, however often the window is redone', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ep = await episode(s, T - MIN);
    await detectWindow(T - 5 * MIN, T);
    await detectWindow(T - 5 * MIN, T);
    await detectWindow(T - 10 * MIN, T + 5 * MIN);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[ep]]);
  });

  it('covers only the Episodes of a Batch not alerted yet', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const first = await episode(s, T - MIN, { number: 1 });
    await detectWindow(T - 5 * MIN, T);
    const second = await episode(s, T - MIN, { number: 2 }); // added to the Batch later
    await detectWindow(T - 5 * MIN, T);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[first], [second]]);
  });

  it('alerts each User of a Show on their own terms', async () => {
    const a = await user();
    const b = await user();
    const s = await show();
    await track(a.id, s);
    await track(b.id, s);
    const ep1 = await episode(s, T - MIN, { number: 1 });
    const ep2 = await episode(s, T - MIN, { number: 2 });
    await db.insert(watchStates).values({
      userId: b.id,
      episodeId: ep1,
      watched: true,
      changedAt: T - 2 * MIN,
      source: 'app',
    });
    await detectWindow(T - 5 * MIN, T);
    expect((await alertsOf(a.id)).map((x) => x.episodeIds)).toEqual([[ep1, ep2]]);
    expect((await alertsOf(b.id)).map((x) => x.episodeIds)).toEqual([[ep2]]);
  });

  it('holds an alert inside Quiet Hours until they end, in the User’s zone', async () => {
    // 02:00 in Buenos Aires (UTC-3) on the test's day.
    const day = new Date(T);
    const at2am = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 5);
    const at8am = at2am + 6 * HOUR;
    const u = await user();
    const s = await show();
    await track(u.id, s);
    await episode(s, at2am - MIN);
    await detectWindow(at2am - 5 * MIN, at2am);
    expect((await alertsOf(u.id))[0]?.deliverAfter).toBe(at8am);
  });

  it('looks back 15 minutes on its first pass, not at all of history', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    await episode(s, T - FIRST_WINDOW_MS); // just outside
    const inside = await episode(s, T - FIRST_WINDOW_MS + 1);
    await tick(T); // no job_state row: the first pass
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[inside]]);
  });

  it('leaves no gap between consecutive passes', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    await tick(T);
    const e1 = await episode(s, T + 4 * MIN);
    const e2 = await episode(s, T + 5 * MIN);
    const e3 = await episode(s, T + 7 * MIN);
    await tick(T + 5 * MIN);
    await tick(T + 10 * MIN);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[e1], [e2], [e3]]);
  });

  it('announces an Episode a Catalog refresh in the window moved into the past', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    // Dated (or moved) to before the window by a refresh during it: from no date…
    const fromNone = await episode(s, T - HOUR, { number: 1 });
    // …and from the future.
    const fromFuture = await episode(s, T - HOUR, { number: 2 });
    // Already in the past before: alerted (or not) by an earlier window.
    const fromPast = await episode(s, T - HOUR, { number: 3 });
    // Over a week older than the change: too late to announce.
    const ancient = await episode(s, T - 8 * DAY, { number: 4 });
    await db.insert(episodeAirHistory).values([
      { episodeId: fromNone, previousAiredAt: null, newAiredAt: T - HOUR, detectedAt: T - MIN },
      {
        episodeId: fromFuture,
        previousAiredAt: T + DAY,
        newAiredAt: T - HOUR,
        detectedAt: T - MIN,
      },
      {
        episodeId: fromPast,
        previousAiredAt: T - 2 * HOUR,
        newAiredAt: T - HOUR,
        detectedAt: T - MIN,
      },
      { episodeId: ancient, previousAiredAt: null, newAiredAt: T - 8 * DAY, detectedAt: T - MIN },
    ]);
    await detectWindow(T - 5 * MIN, T);
    const got = (await alertsOf(u.id)).flatMap((a) => a.episodeIds);
    expect(got.sort((a, b) => a - b)).toEqual([fromNone, fromFuture].sort((a, b) => a - b));
  });

  it('takes a change a Catalog refresh stamped with the closing tick time in the next window', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    // catalogRefresh runs after detectAired in a tick, stamping the tick time.
    const ep = await episode(s, T - DAY);
    await db
      .insert(episodeAirHistory)
      .values({ episodeId: ep, previousAiredAt: null, newAiredAt: T - DAY, detectedAt: T });
    await detectWindow(T - 5 * MIN, T);
    expect(await alertsOf(u.id)).toHaveLength(0);
    await tick(T + 5 * MIN); // the next pass: (T, T + 5 min]
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[ep]]);
    await tick(T + 10 * MIN);
    expect(await alertsOf(u.id)).toHaveLength(1);
  });

  it('restarts the pass from a cursor it cannot read, creating nothing twice', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ep = await episode(s, T - MIN);
    await detectWindow(T - 5 * MIN, T);
    await db
      .update(jobState)
      .set({ cursor: 'garbage', passStartedAt: T, lastSuccessAt: T - 5 * MIN })
      .where(eq(jobState.job, 'detectAired'));
    const ep2 = await episode(s, T - 30_000);
    await tick(T + 5 * MIN);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[ep], [ep2]]);
  });

  it('announces an Episode the Catalog first lists after it Aired', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const repo = catalogRepository(db);
    const [row] = await db.select().from(shows).where(eq(shows.id, s));
    const catalogShow = {
      tvmazeId: row!.tvmazeId,
      tvdbId: null,
      imdbId: null,
      name: 'El Faro',
      status: 'Running',
      networkCountry: null,
      networkTimeZone: null,
      posterUrl: null,
      backgroundUrl: null,
      updatedAt: null,
    };
    const ep = (n: number, airstamp: string) => ({
      tvmazeId: row!.tvmazeId + 50 + n,
      season: 1,
      number: n,
      name: null,
      airdate: airstamp.slice(0, 10),
      airtime: airstamp.slice(11, 16),
      airstamp,
      runtime: null,
      isSpecial: false,
    });
    const old = new Date(T - 7 * DAY).toISOString();
    const late = new Date(T - HOUR).toISOString();
    await repo.saveShow(s, catalogShow, [ep(1, old)], T - DAY); // the first load
    await repo.saveShow(s, catalogShow, [ep(1, old), ep(2, late)], T); // a refresh lists ep 2
    await repo.saveShow(s, catalogShow, [ep(1, old), ep(2, late)], T); // and is redone
    await tick(T, [detectAired]); // first pass: the change belongs to the next window
    await tick(T + 5 * MIN, [detectAired]);
    const [listed] = await db
      .select({ id: episodes.id })
      .from(episodes)
      .where(eq(episodes.tvmazeId, row!.tvmazeId + 52));
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[listed!.id]]);
    const history = await db
      .select()
      .from(episodeAirHistory)
      .where(eq(episodeAirHistory.episodeId, listed!.id));
    expect(history).toHaveLength(1);
  });

  it('announces an Episode listed after it Aired even if the Show had no Episodes yet', async () => {
    const u = await user();
    const s = await show(); // loaded before (refreshed_at set), with no Episodes
    await track(u.id, s);
    const [row] = await db.select().from(shows).where(eq(shows.id, s));
    const airstamp = new Date(T - HOUR).toISOString();
    await catalogRepository(db).saveShow(
      s,
      {
        tvmazeId: row!.tvmazeId,
        tvdbId: null,
        imdbId: null,
        name: 'El Faro',
        status: 'Running',
        networkCountry: null,
        networkTimeZone: null,
        posterUrl: null,
        backgroundUrl: null,
        updatedAt: null,
      },
      [
        {
          tvmazeId: row!.tvmazeId + 77,
          season: 1,
          number: 1,
          name: null,
          airdate: airstamp.slice(0, 10),
          airtime: airstamp.slice(11, 16),
          airstamp,
          runtime: null,
          isSpecial: false,
        },
      ],
      T - MIN,
    );
    await detectWindow(T - 5 * MIN, T);
    expect(await alertsOf(u.id)).toHaveLength(1);
  });

  it('pages through many Batches and resumes after the last one handled', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ids: number[] = [];
    for (let i = 0; i < 60; i++) ids.push(await episode(s, T - 60 * MIN + i * 1000));
    await detectWindow(T - 61 * MIN, T);
    const first = await alertsOf(u.id);
    expect(first.length).toBe(60);
    // Smaller budget: one page per tick, resumed from the cursor.
    const v = await user();
    await track(v.id, s);
    await db
      .update(jobState)
      .set({ lastSuccessAt: T - 61 * MIN, cursor: null, passStartedAt: null })
      .where(eq(jobState.job, 'detectAired'));
    await tick(T + MIN, [detectAired], { limits: { fetches: 40, queries: 6 } });
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'detectAired'));
    expect(state?.cursor).not.toBeNull();
    expect((await alertsOf(v.id)).length).toBe(50);
    await tick(T + 6 * MIN, [detectAired], { limits: { fetches: 40, queries: 6 } });
    expect((await alertsOf(v.id)).length).toBe(60);
  });
});

describe('deliverAlerts', () => {
  async function pendingAlert(userId: string, eps: number[], deliverAfter = T): Promise<number> {
    const [row] = await db
      .insert(alerts)
      .values({ userId, kind: 'new_episode', deliverAfter })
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
  const deliver = (now: number, opts: Partial<TickOptions> = {}) =>
    tick(now, [deliverAlerts], opts);
  const alertRow = async (id: number) =>
    (await db.select().from(alerts).where(eq(alerts.id, id)))[0]!;
  const sends = (tg: ReturnType<typeof fakeTelegram>) =>
    tg.calls.filter((c) => c.method === 'sendMessage');

  it('sends a single-Episode alert with [✅ Visto] and marks it sent with the message id', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show('El Faro');
    await track(u.id, s);
    const ep = await episode(s, T - 10 * MIN, { season: 2, number: 5, name: 'Marea alta' });
    const id = await pendingAlert(u.id, [ep]);
    expect(await deliver(T)).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    const [call] = sends(tg);
    expect(call?.body.chat_id).toBe(u.chatId);
    expect(call?.body.text).toBe('📺 El Faro\nS02E05 · "Marea alta"\nSalió hoy 11:50');
    const [visto, pending] = (
      call?.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }
    ).inline_keyboard[0]!;
    expect(visto?.text).toBe('✅ Visto');
    expect(await verifyCallback(SECRET, u.chatId, visto!.callback_data)).toEqual({
      action: 'w',
      id: ep,
    });
    expect(pending?.text).toBe('📋 Pendientes de la serie');
    expect(await verifyCallback(SECRET, u.chatId, pending!.callback_data)).toEqual({
      action: 'b',
      id: s,
    });
    expect(await alertRow(id)).toMatchObject({
      status: 'sent',
      sentAt: T,
      attempts: 1,
      externalMessageId: expect.any(Number) as number,
    });
  });

  it('sends a Release Batch as one message with [📋 Ver lista] and [✅ Vistos hasta …]', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show('Ciudad Norte');
    await track(u.id, s);
    const eps = [];
    for (let n = 1; n <= 12; n++) eps.push(await episode(s, T - HOUR, { season: 2, number: n }));
    const id = await pendingAlert(u.id, eps);
    await deliver(T);
    const [call] = sends(tg);
    const text = String(call?.body.text);
    expect(text.split('\n')[0]).toBe('📺 Ciudad Norte · 12 capítulos nuevos (T2)');
    expect(text).toContain('S02E10');
    expect(text).not.toContain('S02E11');
    expect(text).toContain('+2 más');
    const [list, upTo] = (
      call?.body.reply_markup as { inline_keyboard: { text: string; callback_data: string }[][] }
    ).inline_keyboard[0]!;
    expect(list?.text).toBe('📋 Ver lista');
    expect(await verifyCallback(SECRET, u.chatId, list!.callback_data)).toEqual({
      action: 'l',
      id,
    });
    expect(upTo?.text).toBe('✅ Vistos hasta S02E12');
    expect(await verifyCallback(SECRET, u.chatId, upTo!.callback_data)).toEqual({
      action: 't',
      id: eps[11],
    });
  });

  it('offers no [✅ Vistos hasta …] for a Batch of Specials only', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const eps = [];
    for (let n = 1; n <= 2; n++) {
      eps.push(await episode(s, T - HOUR, { season: 0, number: n, special: true }));
    }
    await pendingAlert(u.id, eps);
    await deliver(T);
    const keyboard = (sends(tg)[0]?.body.reply_markup as { inline_keyboard: { text: string }[][] })
      .inline_keyboard;
    expect(keyboard.flat().map((b) => b.text)).toEqual(['📋 Ver lista']);
  });

  it('waits for an alert that is not due yet', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const id = await pendingAlert(u.id, [await episode(s, T - HOUR)], T + HOUR);
    await deliver(T);
    expect(sends(tg)).toHaveLength(0);
    await deliver(T + HOUR);
    expect(sends(tg)).toHaveLength(1);
    expect((await alertRow(id)).status).toBe('sent');
  });

  it('leaves out Episodes Watched since, and sends nothing when none is left', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const e1 = await episode(s, T - HOUR, { number: 1 });
    const e2 = await episode(s, T - HOUR, { number: 2 });
    const both = await pendingAlert(u.id, [e1, e2]);
    const e3 = await episode(s, T - HOUR, { number: 3 });
    const none = await pendingAlert(u.id, [e3]);
    await db.insert(watchStates).values(
      [e1, e3].map((episodeId) => ({
        userId: u.id,
        episodeId,
        watched: true,
        changedAt: T - MIN,
        source: 'app' as const,
      })),
    );
    await deliver(T);
    expect(sends(tg)).toHaveLength(1);
    expect(String(sends(tg)[0]?.body.text)).toMatch(/^📺 El Faro\nS01E02\n/);
    expect(await alertRow(both)).toMatchObject({ status: 'sent' });
    expect(await alertRow(none)).toMatchObject({ status: 'sent', externalMessageId: null });
  });

  it('takes out an Episode moved back to the future, and alerts it again when it Airs', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const stays = await episode(s, T - HOUR, { number: 1 });
    const moved = await episode(s, T - HOUR, { number: 2 });
    const id = await pendingAlert(u.id, [stays, moved]);
    // A refresh moved it a day later while the alert waited.
    await db
      .update(episodes)
      .set({ airedAt: T + DAY })
      .where(eq(episodes.id, moved));
    await deliver(T);
    expect(String(sends(tg)[0]?.body.text)).toMatch(/^📺 El Faro\nS01E01\n/);
    expect((await alertRow(id)).status).toBe('sent');
    // detectAired alerts it when it Airs.
    await detectWindow(T + DAY - 5 * MIN, T + DAY);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[stays], [moved]]);
  });

  it('marks failed an alert whose chat refuses the bot, and goes on', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocked = await user();
    const gone = await user();
    const fine = await user();
    const s = await show();
    for (const x of [blocked, gone, fine]) await track(x.id, s);
    const ep = await episode(s, T - HOUR);
    const a = await pendingAlert(blocked.id, [ep]);
    const b = await pendingAlert(gone.id, [ep]);
    const c = await pendingAlert(fine.id, [ep]);
    tg.failures.push(
      { status: 403, description: 'Forbidden: bot was blocked by the user' },
      { status: 400, description: 'Bad Request: chat not found' },
    );
    expect(await deliver(T)).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    expect((await alertRow(a)).status).toBe('failed');
    expect((await alertRow(b)).status).toBe('failed');
    expect((await alertRow(c)).status).toBe('sent');
  });

  it('closes a User’s pending alerts when they unlink, so a later link gets no backlog', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ep = await episode(s, T - HOUR);
    const pending = await pendingAlert(u.id, [ep], T + 6 * HOUR);
    const [digestRow] = await db
      .insert(alerts)
      .values({ userId: u.id, kind: 'digest', deliverAfter: T })
      .returning({ id: alerts.id });
    const [notice] = await db
      .insert(alerts)
      .values({ userId: u.id, kind: 'postponement', deliverAfter: T })
      .returning({ id: alerts.id });
    const [sent] = await db
      .insert(alerts)
      .values({
        userId: u.id,
        kind: 'new_episode',
        deliverAfter: T - DAY,
        status: 'sent',
        sentAt: T - DAY,
        externalMessageId: 7,
      })
      .returning({ id: alerts.id });
    await telegramRepository(db).unlink(mintUserId(u.id), T);
    for (const id of [pending, digestRow!.id, notice!.id])
      expect(await alertRow(id)).toMatchObject({
        status: 'sent',
        sentAt: T,
        externalMessageId: null,
      });
    expect(await alertRow(sent!.id)).toMatchObject({ sentAt: T - DAY, externalMessageId: 7 });
    await db.insert(telegramLinks).values({ userId: u.id, chatId: u.chatId });
    await deliver(T + DAY);
    expect(sends(tg)).toHaveLength(0);
    // Nor alerted again: the Episode had Aired when the alert was closed.
    await detectWindow(T - 2 * HOUR, T + DAY);
    expect(await alertsOf(u.id)).toHaveLength(4);
  });

  it('does not send an alert whose User has no Linked Chat (a guard: unlinking closes them)', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const id = await pendingAlert(u.id, [await episode(s, T - HOUR)]);
    await db.delete(telegramLinks).where(eq(telegramLinks.userId, u.id));
    await deliver(T);
    expect(sends(tg)).toHaveLength(0);
    expect((await alertRow(id)).status).toBe('pending');
    await db.insert(telegramLinks).values({ userId: u.id, chatId: u.chatId });
    await deliver(T + 5 * MIN);
    expect((await alertRow(id)).status).toBe('sent');
  });

  it.each([
    [401, 'Unauthorized'],
    [404, 'Not Found'],
    [409, 'Conflict'],
  ])(
    'fails the run on a %i, losing nothing and holding back no other alert',
    async (status, description) => {
      const tg = fakeTelegram();
      const u = await user();
      const v = await user();
      const s = await show();
      await track(u.id, s);
      await track(v.id, s);
      const ep = await episode(s, T - HOUR);
      const a = await pendingAlert(u.id, [ep]);
      const b = await pendingAlert(v.id, [ep]);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      // a refused; then, next tick, b sent and a refused again.
      tg.failures.push({ status, description }, null, { status, description });
      expect(await deliver(T)).toMatchObject({ failed: ['deliverAlerts'] });
      expect(sends(tg)).toHaveLength(1);
      // Retried later, behind the others, so it cannot hold them back.
      expect(await alertRow(a)).toMatchObject({
        status: 'pending',
        attempts: 1,
        deliverAfter: T + 5 * MIN,
      });
      expect((await alertRow(b)).status).toBe('pending');
      // Still refused: the run fails again, but b, now first, is sent.
      expect(await deliver(T + 5 * MIN)).toMatchObject({ failed: ['deliverAlerts'] });
      expect((await alertRow(b)).status).toBe('sent');
      expect(await alertRow(a)).toMatchObject({ status: 'pending', attempts: 2 });
      await deliver(T + 15 * MIN);
      expect((await alertRow(a)).status).toBe('sent');
    },
  );

  it('retries a 400 not about the chat without stopping the run or ever giving it up', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const u = await user();
    const v = await user();
    const s = await show();
    await track(u.id, s);
    await track(v.id, s);
    const poison = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 1 })]);
    const other = await pendingAlert(v.id, [await episode(s, T - HOUR, { number: 2 })]);
    await db.update(alerts).set({ attempts: 20 }).where(eq(alerts.id, poison));
    tg.failures.push({ status: 400, description: 'Bad Request: something new' });
    // The other User's alert, behind it, still goes out in the same tick.
    expect(await deliver(T)).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    expect((await alertRow(other)).status).toBe('sent');
    expect(await alertRow(poison)).toMatchObject({
      status: 'pending',
      attempts: 21,
      deliverAfter: T + HOUR,
    });
  });

  it('fails the run at a second 400 in a row: our messages may be broken', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const a = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 1 })]);
    const b = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 2 })]);
    tg.failures.push(
      { status: 400, description: 'Bad Request: message text is empty' },
      { status: 400, description: 'Bad Request: message text is empty' },
    );
    expect(await deliver(T)).toMatchObject({ failed: ['deliverAlerts'] });
    expect((await alertRow(a)).status).toBe('pending');
    expect((await alertRow(b)).status).toBe('pending');
  });

  it('retries a failed send no earlier than the end of the User’s Quiet Hours', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const day = new Date(T);
    const before = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 2, 58); // 23:58 local
    const u = await user({ quiet: ['00:00', '08:00'] });
    const s = await show();
    await track(u.id, s);
    const id = await pendingAlert(u.id, [await episode(s, before - HOUR)], before);
    tg.failNext = true;
    await deliver(before);
    expect((await alertRow(id)).deliverAfter).toBe(before + 2 * MIN + 8 * HOUR);
  });

  it('retries a Telegram failure later, with a backoff, and goes on with the next alert', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const a = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 1 })]);
    const b = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 2 })]);
    tg.failNext = true;
    expect(await deliver(T)).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    expect(await alertRow(a)).toMatchObject({
      status: 'pending',
      attempts: 1,
      deliverAfter: T + 5 * MIN,
    });
    expect((await alertRow(b)).status).toBe('sent');
    tg.failNext = true;
    await deliver(T + 5 * MIN);
    expect(await alertRow(a)).toMatchObject({ attempts: 2, deliverAfter: T + 15 * MIN });
    await deliver(T + 15 * MIN);
    expect((await alertRow(a)).status).toBe('sent');
  });

  it('stops as a failure at a second Telegram failure in a row, losing nothing', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ids = [];
    for (let n = 1; n <= 3; n++) {
      ids.push(await pendingAlert(u.id, [await episode(s, T - HOUR, { number: n })]));
    }
    tg.failNext = true;
    tg.failNext = true;
    expect(await deliver(T)).toMatchObject({ failed: ['deliverAlerts'] });
    expect(await alertRow(ids[0]!)).toMatchObject({ status: 'pending', attempts: 1 });
    expect(await alertRow(ids[1]!)).toMatchObject({ status: 'pending', attempts: 0 });
    expect((await alertRow(ids[2]!)).status).toBe('pending');
    // Telegram back: the next tick sends what is due.
    await deliver(T + 5 * MIN);
    expect(await Promise.all(ids.map(async (id) => (await alertRow(id)).status))).toEqual([
      'sent',
      'sent',
      'sent',
    ]);
  });

  it('counts only Telegram failures in a row: a sent alert in between resets the count', async () => {
    const tg = fakeTelegram();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ids = [];
    for (let n = 1; n <= 3; n++) {
      ids.push(await pendingAlert(u.id, [await episode(s, T - HOUR, { number: n })]));
    }
    tg.failures.push({ status: 500, description: 'boom' }, null, {
      status: 500,
      description: 'boom',
    });
    expect(await deliver(T)).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    expect(await Promise.all(ids.map(async (id) => (await alertRow(id)).status))).toEqual([
      'pending',
      'sent',
      'pending',
    ]);
  });

  it('stops at once on a Telegram rate limit', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const a = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 1 })]);
    const b = await pendingAlert(u.id, [await episode(s, T - HOUR, { number: 2 })]);
    tg.failures.push({ status: 429, description: 'Too Many Requests: retry after 5' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Not a failure: the rest wait for the next tick.
    expect(await deliver(T)).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    expect(sends(tg)).toHaveLength(1);
    expect(await alertRow(a)).toMatchObject({ status: 'pending', attempts: 0, deliverAfter: T });
    expect((await alertRow(b)).status).toBe('pending');
    await deliver(T + 5 * MIN);
    expect((await alertRow(a)).status).toBe('sent');
  });

  it(`sends at most ${MAX_SENDS_PER_CHAT} messages to one chat a tick, and goes on with others`, async () => {
    const tg = fakeTelegram();
    const u = await user();
    const v = await user();
    const s = await show();
    await track(u.id, s);
    await track(v.id, s);
    const mine = [];
    for (let n = 0; n < MAX_SENDS_PER_CHAT + 2; n++) {
      mine.push(await pendingAlert(u.id, [await episode(s, T - HOUR, { number: n + 1 })]));
    }
    const other = await pendingAlert(v.id, [await episode(s, T - HOUR, { number: 99 })]);
    await deliver(T);
    expect(sends(tg).filter((c) => c.body.chat_id === u.chatId)).toHaveLength(MAX_SENDS_PER_CHAT);
    expect((await alertRow(other)).status).toBe('sent');
    await deliver(T + 5 * MIN);
    for (const id of mine) expect((await alertRow(id)).status).toBe('sent');
  });

  it('reaches a newer alert of another chat behind a full page of a capped chat', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const v = await user();
    const s = await show();
    await track(u.id, s);
    await track(v.id, s);
    for (let n = 0; n < 25; n++) {
      await pendingAlert(u.id, [await episode(s, T - HOUR, { number: n + 1 })], T - HOUR);
    }
    const other = await pendingAlert(v.id, [await episode(s, T - HOUR, { number: 99 })]);
    const r = await deliver(T);
    expect(r).toMatchObject({ ran: ['deliverAlerts'], failed: [] });
    expect((await alertRow(other)).status).toBe('sent');
    expect(sends(tg)).toHaveLength(MAX_SENDS_PER_CHAT + 1);
  });

  it(`sends at most ${MAX_SENDS_PER_TICK} messages a tick, oldest first`, async () => {
    const tg = fakeTelegram();
    const s = await show();
    const ep = await episode(s, T - HOUR);
    const ids = [];
    for (let n = 0; n < MAX_SENDS_PER_TICK + 3; n++) {
      const u = await user();
      await track(u.id, s);
      ids.push(await pendingAlert(u.id, [ep], T - n * 1000));
    }
    await deliver(T);
    expect(sends(tg)).toHaveLength(MAX_SENDS_PER_TICK);
    // The 3 created last are the oldest due: sent first.
    for (const id of ids.slice(-3)) expect((await alertRow(id)).status).toBe('sent');
    await deliver(T + 5 * MIN);
    expect(sends(tg)).toHaveLength(MAX_SENDS_PER_TICK + 3);
  });

  it('sends nothing while the bot is not configured', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const id = await pendingAlert(u.id, [await episode(s, T - HOUR)]);
    await deliver(T, { env: { ...env, TELEGRAM_BOT_TOKEN: '' } });
    expect(sends(tg)).toHaveLength(0);
    expect((await alertRow(id)).status).toBe('pending');
  });
});

describe('alert queue', () => {
  it('creates nothing twice when the same alerts are created again', async () => {
    const u = await user();
    const s = await show();
    const ep = await episode(s, T - MIN);
    const queue = alertQueueRepository(env.DB);
    const alert = { userId: u.id, deliverAfter: T, episodeIds: [ep] };
    await queue.createAlerts('new_episode', [alert], T);
    await queue.createAlerts('new_episode', [alert], T);
    expect((await alertsOf(u.id)).map((a) => a.episodeIds)).toEqual([[ep]]);
  });

  it('creates nothing for a User unlinked since they were read, touching no other alert', async () => {
    const u = await user({ linked: false });
    const v = await user();
    const s = await show();
    const ep = await episode(s, T - MIN);
    const old = await episode(s, T - DAY);
    const queue = alertQueueRepository(env.DB);
    // U was sent an alert for `old` before unlinking.
    const [sent] = await db
      .insert(alerts)
      .values({ userId: u.id, kind: 'new_episode', deliverAfter: 0, status: 'sent', sentAt: 1 })
      .returning({ id: alerts.id });
    await db
      .insert(alertEpisodes)
      .values({ alertId: sent!.id, userId: u.id, episodeId: old, kind: 'new_episode' });
    // Another User's Digest has the highest id and no Episodes.
    const [d] = await db
      .insert(alerts)
      .values({ userId: v.id, kind: 'digest', deliverAfter: T })
      .returning({ id: alerts.id });
    await queue.createAlerts(
      'new_episode',
      [{ userId: u.id, deliverAfter: T, episodeIds: [ep, old] }],
      T,
    );
    await queue.createAlerts(
      'postponement',
      [{ userId: u.id, deliverAfter: T, episodeIds: [ep] }],
      T,
    );
    await queue.createDigests([{ userId: u.id, deliverAfter: T }], T - DAY, T);
    expect((await alertsOf(u.id)).map((a) => a.id)).toEqual([sent!.id]);
    expect(await db.select().from(alerts).where(eq(alerts.id, d!.id))).toHaveLength(1);
    // No Episode row anywhere for U but the sent alert's, none on V's Digest.
    const rows = await db.select().from(alertEpisodes).where(eq(alertEpisodes.userId, u.id));
    expect(rows.map((r) => [r.alertId, r.episodeId])).toEqual([[sent!.id, old]]);
  });

  it('leaves an alert an unlink closed during its send closed', async () => {
    const u = await user();
    const [a] = await db
      .insert(alerts)
      .values({ userId: u.id, kind: 'new_episode', deliverAfter: T, status: 'sent', sentAt: T })
      .returning({ id: alerts.id });
    const queue = alertQueueRepository(env.DB);
    await queue.finish(a!.id, 'sent', T + MIN, 42);
    await queue.finish(a!.id, 'failed', T + MIN, null);
    await queue.retryLater(a!.id, T + HOUR);
    const [row] = await db.select().from(alerts).where(eq(alerts.id, a!.id));
    expect(row).toMatchObject({ status: 'sent', sentAt: T, externalMessageId: null, attempts: 0 });
  });
});

describe('alerts end to end', () => {
  it('announces an Episode within two ticks of it Airing', async () => {
    const tg = fakeTelegram();
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const steps = [deliverAlerts, detectAired];
    await tick(T, steps);
    await episode(s, T + 2 * MIN);
    await tick(T + 5 * MIN, steps); // detected
    expect(tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(0);
    await tick(T + 10 * MIN, steps); // delivered
    expect(tg.calls.filter((c) => c.method === 'sendMessage')).toHaveLength(1);
  });
});

describe('Postponement Notices (FR-34)', () => {
  /** A sent New Episode Alert of `userId` covering `eps`. */
  async function sentAlert(userId: string, eps: number[]) {
    const [row] = await db
      .insert(alerts)
      .values({
        userId,
        kind: 'new_episode',
        deliverAfter: T - DAY,
        status: 'sent',
        // Sent a few minutes after the Episodes of alerted() Aired.
        sentAt: T - 55 * MIN,
        externalMessageId: 1,
      })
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
  /** A refresh at `detectedAt` moved `ep` from `from` to `to`. */
  async function move(ep: number, from: number | null, to: number | null, detectedAt = T - MIN) {
    await db.update(episodes).set({ airedAt: to }).where(eq(episodes.id, ep));
    await db
      .insert(episodeAirHistory)
      .values({ episodeId: ep, previousAiredAt: from, newAiredAt: to, detectedAt });
  }
  /** Runs detectPostponed once with a previous pass at `last`, so its window is [last, now). */
  async function postponedWindow(last: number, now: number) {
    await db
      .insert(jobState)
      .values({ job: 'detectPostponed', lastSuccessAt: last })
      .onConflictDoUpdate({ target: jobState.job, set: { lastSuccessAt: last, cursor: null } });
    return tick(now, [detectPostponed]);
  }
  const notices = async (userId: string) =>
    (await alertsOf(userId)).filter((a) => a.kind === 'postponement');
  /** An alerted User and an Episode of a Watching show that Aired an hour ago. */
  async function alerted(opts: Parameters<typeof user>[0] = {}) {
    const u = await user(opts);
    const s = await show('El Faro');
    await track(u.id, s);
    const ep = await episode(s, T - HOUR, { season: 2, number: 6 });
    await sentAlert(u.id, [ep]);
    return { u, s, ep };
  }

  it('creates one notice for a User alerted about an Episode moved later, due now', async () => {
    const { u, s, ep } = await alerted();
    const other = await user();
    await track(other.id, s);
    const pending = await user();
    await track(pending.id, s);
    const [row] = await db
      .insert(alerts)
      .values({ userId: pending.id, kind: 'new_episode', deliverAfter: T })
      .returning({ id: alerts.id });
    await db
      .insert(alertEpisodes)
      .values({ alertId: row!.id, userId: pending.id, episodeId: ep, kind: 'new_episode' });
    await move(ep, T - HOUR, T + DAY);
    expect(await postponedWindow(T - 5 * MIN, T)).toMatchObject({
      ran: ['detectPostponed'],
      failed: [],
    });
    expect(await notices(u.id)).toMatchObject([
      { status: 'pending', deliverAfter: T, episodeIds: [ep] },
    ]);
    // Never alerted, or the alert not sent yet: nothing to postpone for them.
    expect(await notices(other.id)).toEqual([]);
    expect(await notices(pending.id)).toEqual([]);
  });

  it('ignores corrections under an hour, moves earlier, rows from no date and past instants', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const eps = [];
    for (let n = 1; n <= 6; n++) eps.push(await episode(s, T - HOUR, { number: n }));
    await sentAlert(u.id, eps);
    await move(eps[0]!, T - 30 * MIN, T + 20 * MIN); // a correction
    // Postponed, then brought back: 50 minutes later in all, a correction.
    await move(eps[5]!, T - 30 * MIN, T + DAY, T - 2 * MIN);
    await move(eps[5]!, T + DAY, T + 20 * MIN);
    await move(eps[1]!, T - HOUR, T - 2 * HOUR); // earlier
    await move(eps[2]!, null, T + DAY); // from no date
    await move(eps[3]!, T - 3 * HOUR, T - HOUR); // later, but already Aired again
    await move(eps[4]!, T - HOUR, T + HOUR); // exactly two hours later: a postponement
    await postponedWindow(T - 5 * MIN, T);
    expect((await notices(u.id)).map((n) => n.episodeIds)).toEqual([[eps[4]]]);
  });

  it('skips Watched Episodes, Shows no longer Watching, unlinked Users and Specials', async () => {
    const watched = await alerted();
    await db.insert(watchStates).values({
      userId: watched.u.id,
      episodeId: watched.ep,
      watched: true,
      changedAt: 1,
      source: 'app',
    });
    await move(watched.ep, T - HOUR, T + DAY);
    const paused = await alerted();
    await db
      .update(trackedShows)
      .set({ status: 'paused' })
      .where(eq(trackedShows.userId, paused.u.id));
    await move(paused.ep, T - HOUR, T + DAY);
    const unlinked = await alerted();
    await db.delete(telegramLinks).where(eq(telegramLinks.userId, unlinked.u.id));
    await move(unlinked.ep, T - HOUR, T + DAY);
    const special = await alerted();
    const sp = await episode(special.s, T - HOUR, { special: true });
    await sentAlert(special.u.id, [sp]);
    await move(sp, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    for (const x of [watched, paused, unlinked, special]) expect(await notices(x.u.id)).toEqual([]);
  });

  it('creates nothing twice when redone', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    await postponedWindow(T - 5 * MIN, T);
    expect(await notices(u.id)).toHaveLength(1);
  });

  it('tells each later postponement once the earlier notice was sent, not while it waits', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    // Moved again while the first notice waits: that one will show the instant as it is then.
    await move(ep, T + DAY, T + 2 * DAY, T + 4 * MIN);
    await postponedWindow(T, T + 5 * MIN);
    expect(await notices(u.id)).toHaveLength(1);
    await db
      .update(alerts)
      .set({ status: 'sent', sentAt: T + 6 * MIN, externalMessageId: 2 })
      .where(eq(alerts.userId, u.id));
    // Moved again after it was sent: told again.
    await move(ep, T + 2 * DAY, T + 3 * DAY, T + 9 * MIN);
    await postponedWindow(T + 5 * MIN, T + 10 * MIN);
    expect((await notices(u.id)).map((n) => n.status)).toEqual(['sent', 'pending']);
    await postponedWindow(T + 5 * MIN, T + 10 * MIN);
    expect(await notices(u.id)).toHaveLength(2);
  });

  it('does not tell a move again when the notice sent since already shows it', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    // Moved again, and the waiting notice is sent (with the new instant) before the move is read.
    await move(ep, T + DAY, T + 2 * DAY, T + 4 * MIN);
    await db
      .update(alerts)
      .set({ status: 'sent', sentAt: T + 5 * MIN, externalMessageId: 2 })
      .where(eq(alerts.userId, u.id));
    await postponedWindow(T, T + 5 * MIN);
    expect(await notices(u.id)).toHaveLength(1);
  });

  it('tells a move stamped in the tick the earlier notice was sent in', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    // Sent at T+5 by deliverAlerts, then moved again by the refresh later in that tick.
    await db
      .update(alerts)
      .set({ status: 'sent', sentAt: T + 5 * MIN, externalMessageId: 2 })
      .where(eq(alerts.userId, u.id));
    await move(ep, T + DAY, T + 2 * DAY, T + 5 * MIN);
    await postponedWindow(T + 5 * MIN, T + 10 * MIN);
    expect(await notices(u.id)).toHaveLength(2);
  });

  it('does not count an alert closed without a message as alerted', async () => {
    const { u, ep } = await alerted();
    await db.update(alerts).set({ externalMessageId: null }).where(eq(alerts.userId, u.id));
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    expect(await notices(u.id)).toEqual([]);
  });

  it('alerts again when a postponement is corrected to an instant after the first alert', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    // Corrected to half an hour ago: after the first alert went out, before the notice.
    await move(ep, T + DAY, T - 30 * MIN, T + 4 * MIN);
    await detectWindow(T, T + 5 * MIN);
    const fresh = (await alertsOf(u.id)).filter(
      (a) => a.kind === 'new_episode' && a.status === 'pending',
    );
    expect(fresh.map((a) => a.episodeIds)).toEqual([[ep]]);
    // Redone: still one.
    await detectWindow(T, T + 5 * MIN);
    expect((await alertsOf(u.id)).filter((a) => a.kind === 'new_episode')).toHaveLength(2);
  });

  it('does not alert again after a correction with no notice since the alert', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + HOUR);
    await postponedWindow(T - 5 * MIN, T);
    await detectWindow(T + 55 * MIN, T + HOUR + 5 * MIN);
    // The second alert is sent; then a 30-minute correction, which Airs too.
    await db
      .update(alerts)
      .set({ status: 'sent', sentAt: T + HOUR + 5 * MIN, externalMessageId: 3 })
      .where(eq(alerts.status, 'pending'));
    await move(ep, T + HOUR, T + HOUR + 30 * MIN, T + HOUR + 10 * MIN);
    await detectWindow(T + HOUR + 25 * MIN, T + HOUR + 35 * MIN);
    expect((await alertsOf(u.id)).filter((a) => a.kind === 'new_episode')).toHaveLength(2);
  });

  it('tells a later postponement after a notice closed without a message', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    // Undone; the notice then goes out with nothing left to tell.
    await move(ep, T + DAY, T - HOUR, T + 4 * MIN);
    await db
      .update(alerts)
      .set({ status: 'sent', sentAt: T + 5 * MIN })
      .where(eq(alerts.kind, 'postponement'));
    await move(ep, T - HOUR, T + 2 * DAY, T + 9 * MIN);
    await postponedWindow(T + 5 * MIN, T + 10 * MIN);
    expect(await notices(u.id)).toHaveLength(2);
  });

  it('does not alert again when a postponement is undone', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    // Back to its first instant, already past: it was alerted then.
    await move(ep, T + DAY, T - HOUR, T + 4 * MIN);
    await detectWindow(T, T + 5 * MIN);
    expect(
      (await alertsOf(u.id)).filter((a) => a.status === 'pending' && a.kind === 'new_episode'),
    ).toEqual([]);
  });

  it('alerts the Episode again when it Airs at its new instant (FR-30)', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + HOUR);
    await postponedWindow(T - 5 * MIN, T);
    expect(await notices(u.id)).toHaveLength(1);
    await detectWindow(T + 55 * MIN, T + HOUR + 5 * MIN);
    const fresh = (await alertsOf(u.id)).filter(
      (a) => a.kind === 'new_episode' && a.status === 'pending',
    );
    expect(fresh.map((a) => a.episodeIds)).toEqual([[ep]]);
  });

  it('alerts an Episode moved to the future after an unlink closed its alert, when it Airs', async () => {
    const u = await user();
    const s = await show();
    await track(u.id, s);
    const ep = await episode(s, T - HOUR);
    const [row] = await db
      .insert(alerts)
      .values({ userId: u.id, kind: 'new_episode', deliverAfter: T + 6 * HOUR })
      .returning({ id: alerts.id });
    await db
      .insert(alertEpisodes)
      .values({ alertId: row!.id, userId: u.id, episodeId: ep, kind: 'new_episode' });
    await telegramRepository(db).unlink(mintUserId(u.id), T);
    await move(ep, T - HOUR, T + DAY, T + HOUR);
    await db.insert(telegramLinks).values({ userId: u.id, chatId: u.chatId });
    await detectWindow(T + DAY - 5 * MIN, T + DAY + 5 * MIN);
    const fresh = (await alertsOf(u.id)).filter((a) => a.status === 'pending');
    expect(fresh.map((a) => a.episodeIds)).toEqual([[ep]]);
  });

  it('groups a Show’s postponed Episodes in one notice, per Show', async () => {
    const u = await user();
    const s1 = await show('El Faro');
    const s2 = await show('Ciudad Norte');
    await track(u.id, s1);
    await track(u.id, s2);
    const a = await episode(s1, T - HOUR, { number: 1 });
    const b = await episode(s1, T - HOUR, { number: 2 });
    const c = await episode(s2, T - HOUR, { number: 1 });
    await sentAlert(u.id, [a, b]);
    await sentAlert(u.id, [c]);
    for (const ep of [a, b, c]) await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    expect((await notices(u.id)).map((n) => n.episodeIds)).toEqual([[a, b], [c]]);
  });

  it('holds a notice through Quiet Hours', async () => {
    const night = Date.UTC(2028, 0, 1, 6) + (base - Date.UTC(2028, 0, 1, 15)); // 03:00 in Buenos Aires
    T = night;
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY);
    await postponedWindow(T - 5 * MIN, T);
    expect((await notices(u.id))[0]?.deliverAfter).toBe(T + 5 * HOUR);
  });

  it('takes changes stamped in [last success, pass start): one at the pass start is the next window’s', async () => {
    const { u, ep } = await alerted();
    await move(ep, T - HOUR, T + DAY, T);
    await postponedWindow(T - 5 * MIN, T);
    expect(await notices(u.id)).toEqual([]);
    await postponedWindow(T, T + 5 * MIN);
    expect(await notices(u.id)).toHaveLength(1);
  });

  it('pages Shows across ticks when the budget runs out', async () => {
    const u = await user();
    const eps: number[] = [];
    for (let i = 0; i < 25; i++) {
      const s = await show(`Show ${i}`);
      await track(u.id, s);
      const ep = await episode(s, T - HOUR);
      await sentAlert(u.id, [ep]);
      await move(ep, T - HOUR, T + DAY);
      eps.push(ep);
    }
    await db
      .insert(jobState)
      .values({ job: 'detectPostponed', lastSuccessAt: T - 5 * MIN })
      .onConflictDoUpdate({
        target: jobState.job,
        set: { lastSuccessAt: T - 5 * MIN, cursor: null },
      });
    // Room for one unit only: 20 Shows, then the rest next tick.
    await tick(T, [detectPostponed], { limits: { fetches: 40, queries: 6 } });
    expect(await notices(u.id)).toHaveLength(20);
    await tick(T + 5 * MIN, [detectPostponed]);
    expect((await notices(u.id)).flatMap((n) => n.episodeIds).sort((x, y) => x - y)).toEqual(
      [...eps].sort((x, y) => x - y),
    );
  });

  describe('delivery', () => {
    const sends = (tg: ReturnType<typeof fakeTelegram>) =>
      tg.calls.filter((c) => c.method === 'sendMessage');
    async function notice(userId: string, eps: number[], deliverAfter = T) {
      const [row] = await db
        .insert(alerts)
        .values({ userId, kind: 'postponement', deliverAfter })
        .returning({ id: alerts.id });
      await db.insert(alertEpisodes).values(
        eps.map((episodeId) => ({
          alertId: row!.id,
          userId,
          episodeId,
          kind: 'postponement' as const,
        })),
      );
      return row!.id;
    }

    it('sends "⏰ Show S02E06 se pospuso para …" with no buttons, then marks it sent', async () => {
      const tg = fakeTelegram();
      const { u, ep } = await alerted();
      await db
        .update(episodes)
        .set({ airedAt: T + DAY })
        .where(eq(episodes.id, ep));
      const id = await notice(u.id, [ep]);
      await tick(T, [deliverAlerts]);
      const [call] = sends(tg);
      expect(call?.body.chat_id).toBe(u.chatId);
      expect(call?.body.text).toBe('⏰ El Faro S02E06 se pospuso para mañana 12:00.');
      expect(call?.body.reply_markup).toBeUndefined();
      expect((await alertsOf(u.id)).find((a) => a.id === id)).toMatchObject({
        status: 'sent',
        externalMessageId: expect.any(Number) as number,
      });
    });

    it('names the day further ahead, and says when there is no date', async () => {
      const tg = fakeTelegram();
      const { u, ep } = await alerted();
      await db
        .update(episodes)
        .set({ airedAt: T + 3 * DAY })
        .where(eq(episodes.id, ep));
      await notice(u.id, [ep]);
      await tick(T, [deliverAlerts]);
      expect(sends(tg)[0]?.body.text).toMatch(
        /^⏰ El Faro S02E06 se pospuso para el [a-záéíóúñ]+ \d\d\/\d\d 12:00\.$/,
      );
      const other = await alerted();
      await db.update(episodes).set({ airedAt: null }).where(eq(episodes.id, other.ep));
      await notice(other.u.id, [other.ep]);
      await tick(T + MIN, [deliverAlerts]);
      expect(sends(tg)[1]?.body.text).toBe('⏰ El Faro S02E06 se pospuso sin fecha.');
    });

    it('lists several Episodes, and leaves out those Aired since', async () => {
      const tg = fakeTelegram();
      const u = await user();
      const s = await show('Ciudad Norte');
      await track(u.id, s);
      const later = await episode(s, T + DAY, { season: 2, number: 1 });
      const undated = await episode(s, null, { season: 2, number: 2 });
      const aired = await episode(s, T - MIN, { season: 2, number: 3 });
      await notice(u.id, [later, undated, aired]);
      await tick(T, [deliverAlerts]);
      expect(sends(tg)[0]?.body.text).toBe(
        '⏰ Ciudad Norte: se pospusieron 2 capítulos\n\nS02E01 → mañana 12:00\nS02E02 → sin fecha',
      );
    });

    it('sends nothing when every Episode has Aired since, and marks it sent', async () => {
      const tg = fakeTelegram();
      const { u, ep } = await alerted();
      const id = await notice(u.id, [ep]);
      await tick(T, [deliverAlerts]);
      expect(sends(tg)).toHaveLength(0);
      expect((await alertsOf(u.id)).find((a) => a.id === id)).toMatchObject({
        status: 'sent',
        externalMessageId: null,
      });
    });

    it('detection and delivery work end to end in one tick after a refresh', async () => {
      const tg = fakeTelegram();
      const { u, ep } = await alerted();
      await move(ep, T - HOUR, T + DAY, T - 5 * MIN);
      await db
        .insert(jobState)
        .values({ job: 'detectPostponed', lastSuccessAt: T - 5 * MIN })
        .onConflictDoUpdate({
          target: jobState.job,
          set: { lastSuccessAt: T - 5 * MIN, cursor: null },
        });
      await tick(T, [detectPostponed]);
      await tick(T + 5 * MIN, [deliverAlerts]);
      expect(sends(tg).map((c) => c.body.text)).toEqual([
        expect.stringContaining('se pospuso') as string,
      ]);
      expect(await notices(u.id)).toMatchObject([{ status: 'sent' }]);
    });
  });
});

describe('Weekly Digest (FR-35)', () => {
  /** The first Monday 09:00 in Buenos Aires (12:00 UTC) after T. */
  function nextMonday() {
    const d = new Date(T);
    const days = (8 - d.getUTCDay()) % 7 || 7;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days, 12);
  }
  const digestRun = (now: number) => tick(now, [weeklyDigest]);
  const digests = async (userId: string) =>
    (await alertsOf(userId)).filter((a) => a.kind === 'digest');

  it('creates one Digest from Monday 09:00 for Users who want it and have a Linked Chat', async () => {
    const monday = nextMonday();
    const u = await user();
    const off = await user();
    await db.update(users).set({ digestEnabled: false }).where(eq(users.id, off.id));
    const unlinked = await user({ linked: false });
    await digestRun(monday - MIN);
    expect(await digests(u.id)).toEqual([]);
    expect(await digestRun(monday)).toMatchObject({ ran: ['weeklyDigest'], failed: [] });
    expect(await digests(u.id)).toMatchObject([
      { status: 'pending', deliverAfter: monday, createdAt: monday },
    ]);
    expect(await digests(off.id)).toEqual([]);
    expect(await digests(unlinked.id)).toEqual([]);
    // Redone, or later that day: still one.
    await digestRun(monday);
    await digestRun(monday + 5 * HOUR);
    expect(await digests(u.id)).toHaveLength(1);
    // Next week: another.
    await digestRun(monday + 7 * DAY);
    expect(await digests(u.id)).toHaveLength(2);
  });

  it('skips a week whose Monday was missed, and reads nothing outside Sunday–Tuesday', async () => {
    const monday = nextMonday();
    const u = await user();
    await digestRun(monday - 7 * DAY + DAY);
    expect(await digests(u.id)).toEqual([]);
    const wednesday = await digestRun(monday + 2 * DAY);
    expect(wednesday).toMatchObject({ ran: ['weeklyDigest'], failed: [] });
    // Only the dispatcher's own queries, as for a step that does nothing.
    const noop: Step = {
      name: 'weeklyDigest',
      everyMs: 0,
      unitCost: { fetches: 0, queries: 1 },
      run: () => Promise.resolve({ cursor: null }),
    };
    expect(wednesday.used.queries).toBe((await tick(monday + 2 * DAY, [noop])).used.queries);
    expect(await digests(u.id)).toEqual([]);
  });

  it('follows each User’s time zone and Quiet Hours', async () => {
    const monday = nextMonday();
    const tokyo = await user();
    await db.update(users).set({ timeZone: 'Asia/Tokyo' }).where(eq(users.id, tokyo.id));
    const late = await user({ quiet: ['08:00', '10:00'] });
    // Monday 09:00 in Tokyo is 00:00 UTC.
    await digestRun(monday - 12 * HOUR);
    expect(await digests(tokyo.id)).toMatchObject([{ deliverAfter: monday - 12 * HOUR }]);
    expect(await digests(late.id)).toEqual([]);
    await digestRun(monday);
    expect(await digests(late.id)).toMatchObject([{ deliverAfter: monday + HOUR }]);
  });

  it('makes one Digest a week even when the User changes time zone mid-week', async () => {
    const monday = nextMonday();
    const u = await user();
    await db.update(users).set({ timeZone: 'Asia/Tokyo' }).where(eq(users.id, u.id));
    await digestRun(monday - 12 * HOUR);
    await db
      .update(users)
      .set({ timeZone: 'America/Argentina/Buenos_Aires' })
      .where(eq(users.id, u.id));
    await digestRun(monday);
    expect(await digests(u.id)).toHaveLength(1);
  });

  it('closes an older Digest still pending when next week’s is made', async () => {
    const monday = nextMonday();
    const u = await user();
    const [old] = await db
      .insert(alerts)
      .values({
        userId: u.id,
        kind: 'digest',
        deliverAfter: monday - 7 * DAY,
        createdAt: monday - 7 * DAY,
      })
      .returning({ id: alerts.id });
    await digestRun(monday);
    await digestRun(monday);
    const all = await digests(u.id);
    expect(
      all.map((d) => [d.id === old!.id ? 'old' : 'new', d.status, d.externalMessageId]),
    ).toEqual([
      ['old', 'sent', null],
      ['new', 'pending', null],
    ]);
  });

  it('pages Users across ticks when the budget runs out', async () => {
    const monday = nextMonday();
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) ids.push((await user()).id);
    await tick(monday, [weeklyDigest], { limits: { fetches: 40, queries: 6 } });
    await tick(monday + 5 * MIN, [weeklyDigest]);
    for (const id of ids) expect(await digests(id)).toHaveLength(1);
  });

  describe('delivery', () => {
    const sends = (tg: ReturnType<typeof fakeTelegram>) =>
      tg.calls.filter((c) => c.method === 'sendMessage');
    async function digest(userId: string, createdAt = T) {
      const [row] = await db
        .insert(alerts)
        .values({ userId, kind: 'digest', deliverAfter: T, createdAt })
        .returning({ id: alerts.id });
      return row!.id;
    }

    it('lists the next 7 days of Watching shows by day, with no buttons', async () => {
      const tg = fakeTelegram();
      const u = await user();
      const faro = await show('El Faro');
      const norte = await show('Ciudad Norte');
      const paused = await show('Pausada');
      await track(u.id, faro);
      await track(u.id, norte);
      await db.insert(trackedShows).values({ userId: u.id, showId: paused, status: 'paused' });
      await episode(faro, T + 11 * HOUR, { season: 2, number: 6 }); // today 23:00
      await episode(norte, T + DAY, { season: 1, number: 3 }); // tomorrow 12:00
      await episode(faro, T + DAY + HOUR, { special: true });
      await episode(paused, T + DAY);
      await episode(faro, T - HOUR); // Aired
      await episode(faro, T + 8 * DAY); // too far
      const id = await digest(u.id);
      await tick(T, [deliverAlerts]);
      const [call] = sends(tg);
      expect(call?.body.chat_id).toBe(u.chatId);
      expect(call?.body.text).toBe(
        [
          '🗓️ Esta semana en tus series:',
          '',
          'Hoy:',
          '   23:00 · El Faro S02E06',
          '',
          'Mañana:',
          '   12:00 · Ciudad Norte S01E03',
        ].join('\n'),
      );
      expect(call?.body.reply_markup).toBeUndefined();
      expect((await alertsOf(u.id)).find((a) => a.id === id)).toMatchObject({ status: 'sent' });
    });

    it('lists at most 20 Episodes, then says how many more', async () => {
      const tg = fakeTelegram();
      const u = await user();
      const s = await show('Diaria');
      await track(u.id, s);
      for (let n = 1; n <= 23; n++) await episode(s, T + n * HOUR, { number: n });
      await digest(u.id);
      await tick(T, [deliverAlerts]);
      const text = String(sends(tg)[0]?.body.text);
      expect(text.split('\n').filter((l) => l.startsWith('   '))).toHaveLength(20);
      expect(text.endsWith('\n\n+3 capítulos más en la app.')).toBe(true);
    });

    it('sends a late Digest, listing the next 7 days from then', async () => {
      const tg = fakeTelegram();
      const u = await user();
      const s = await show();
      await track(u.id, s);
      await episode(s, T + HOUR);
      const late = await digest(u.id, T - 5 * DAY);
      await tick(T, [deliverAlerts]);
      expect(sends(tg)).toHaveLength(1);
      expect((await alertsOf(u.id)).find((a) => a.id === late)?.externalMessageId).not.toBeNull();
    });

    it('sends nothing when nothing airs, or the User turned it off since', async () => {
      const tg = fakeTelegram();
      const u = await user();
      const empty = await digest(u.id);
      const v = await user();
      const s = await show();
      await track(v.id, s);
      await episode(s, T + HOUR);
      await db.update(users).set({ digestEnabled: false }).where(eq(users.id, v.id));
      const off = await digest(v.id);
      await tick(T, [deliverAlerts]);
      expect(sends(tg)).toHaveLength(0);
      for (const [userId, id] of [
        [u.id, empty],
        [v.id, off],
      ] as const) {
        expect((await alertsOf(userId)).find((a) => a.id === id)).toMatchObject({
          status: 'sent',
          externalMessageId: null,
        });
      }
    });
  });
});
