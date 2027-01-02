import { and, eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import {
  episodes,
  jobState,
  shows,
  syncIssues,
  trackedShows,
  traktAccounts,
  traktImports,
  traktImportShows,
  traktOutbox,
  users,
  watchStates,
} from '../src/db/schema';
import { tvmazeProvider } from '../src/providers/tvmaze';
import { createRepositories, type UserId } from '../src/repositories';
import { catalogRepository } from '../src/repositories/catalog';
import { housekeepingRepository } from '../src/repositories/housekeeping';
import { mintUserId } from '../src/security/mintUserId';
import { createSession, SESSION_COOKIE } from '../src/security/sessions';
import { encryptToken } from '../src/security/tokenCrypto';
import { runTick } from '../src/services/scheduler/dispatcher';
import { mergePlays, traktImport } from '../src/services/scheduler/traktImport';
import { client } from './http';
import { tvEpisode, tvShow } from './tvmaze';

/**
 * The Trakt import step (architecture §8, step 8; spec FR-61). Trakt and
 * TVmaze answers are built by hand in the documented shapes (the build
 * environment reaches neither): `/sync/last_activities`,
 * `/sync/watched/shows`, `/sync/history/shows/:id` with `X-Pagination-*`
 * headers, and TVmaze's `/lookup/shows` 301.
 */
const db = createDb(env.DB);
const repos = createRepositories(db);
const KEY = 'test-token-encryption-key-0123456789abcdef';
const STEP_ENV = { TRAKT_CLIENT_ID: 'test-trakt-client-id', TOKEN_ENCRYPTION_KEY: KEY };
const DAY = 86_400_000;
const T0 = Date.UTC(2027, 1, 1, 12);
const D = (days: number) => T0 - days * DAY;
const iso = (ms: number) => new Date(ms).toISOString();

interface FakeWatched {
  ids: { trakt: number; tvdb?: number | null; imdb?: string | null; tmdb?: number | null };
  title: string;
  year?: number;
  seasons: { number: number; episodes: { number: number; last_watched_at: string }[] }[];
}

/** Trakt's sync reads and TVmaze's lookups and Shows, from plain data. */
function fakeApis() {
  const state = {
    calls: [] as string[],
    /** Successive `episodes.watched_at` answers; the last one repeats. */
    activity: ['2027-01-31T10:00:00.000Z'],
    watched: [] as FakeWatched[],
    /** Per Trakt Show id: history pages, each a list of plays. */
    history: new Map<number, { season: number; number: number; watched_at: string }[][]>(),
    /** TVmaze lookups: `thetvdb:123` or `imdb:tt1` → TVmaze id. */
    lookups: new Map<string, number>(),
    tvmaze: new Map<number, { show: unknown; episodes: unknown[] }>(),
    /** Per path: the next status to answer, used once. */
    fail: new Map<string, number>(),
    refreshTokens: new Set<string>(),
    /** 1-based number of the `/sync/last_activities` call to answer 503 (0: none). */
    failActivityCall: 0,
    activityCalls: 0,
  };
  const page = (list: unknown[], pageNo: number, limit: number) => {
    const pages = Math.max(1, Math.ceil(list.length / limit));
    return Response.json(list.slice((pageNo - 1) * limit, pageNo * limit), {
      headers: {
        'X-Pagination-Page': String(pageNo),
        'X-Pagination-Limit': String(limit),
        'X-Pagination-Page-Count': String(pages),
        'X-Pagination-Item-Count': String(list.length),
      },
    });
  };
  const answer = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    state.calls.push(`${url.hostname}${url.pathname}${url.search}`);
    const failure = state.fail.get(url.pathname);
    if (failure) {
      state.fail.delete(url.pathname);
      return Response.json({}, { status: failure });
    }
    if (url.hostname === 'auth.trakt.tv' && url.pathname === '/oauth/token') {
      const body = JSON.parse(init?.body as string) as { refresh_token: string };
      if (!state.refreshTokens.delete(body.refresh_token)) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      state.refreshTokens.add('refresh-new');
      return Response.json({
        access_token: 'access-new',
        refresh_token: 'refresh-new',
        expires_in: 7 * 86_400,
      });
    }
    if (url.hostname === 'api.trakt.tv') {
      const headers = new Headers(init?.headers);
      const auth = headers.get('Authorization') ?? '';
      if (auth === 'Bearer access-broken') return Response.json({}, { status: 500 });
      if (!auth.startsWith('Bearer access-')) return Response.json({}, { status: 401 });
      const pageNo = Number(url.searchParams.get('page') ?? 1);
      const limit = Number(url.searchParams.get('limit') ?? 10);
      if (url.pathname === '/sync/last_activities') {
        if (++state.activityCalls === state.failActivityCall) {
          return Response.json({}, { status: 503 });
        }
        const at = state.activity.length > 1 ? state.activity.shift()! : state.activity[0]!;
        return Response.json({ all: at, episodes: { watched_at: at } });
      }
      if (url.pathname === '/sync/watched/shows') {
        const list = state.watched.map((w) => ({
          plays: 1,
          last_watched_at: '2027-01-01T00:00:00.000Z',
          show: { title: w.title, year: w.year ?? 2020, ids: { slug: 'x', ...w.ids } },
          seasons: w.seasons,
        }));
        return page(list, pageNo, limit);
      }
      const m = /^\/sync\/history\/shows\/(\d+)$/.exec(url.pathname);
      if (m) {
        const pages = state.history.get(Number(m[1])) ?? [[]];
        const plays = (pages[pageNo - 1] ?? []).map((p, i) => ({
          id: i,
          watched_at: p.watched_at,
          action: 'watch',
          type: 'episode',
          episode: { season: p.season, number: p.number, title: 'x', ids: { trakt: i } },
          show: { title: 'x', ids: { trakt: Number(m[1]) } },
        }));
        return Response.json(plays, {
          headers: {
            'X-Pagination-Page': String(pageNo),
            'X-Pagination-Page-Count': String(pages.length),
          },
        });
      }
      return Response.json({}, { status: 404 });
    }
    if (url.hostname === 'api.tvmaze.com') {
      if (url.pathname === '/lookup/shows') {
        const [by, id] = [...url.searchParams.entries()][0]!;
        const tvmazeId = state.lookups.get(`${by}:${id}`);
        return tvmazeId === undefined
          ? new Response(null, { status: 404 })
          : new Response(null, {
              status: 301,
              headers: { Location: `https://api.tvmaze.com/shows/${tvmazeId}` },
            });
      }
      let m = /^\/shows\/(\d+)$/.exec(url.pathname);
      if (m) return Response.json(state.tvmaze.get(Number(m[1]))?.show ?? {}, { status: 200 });
      m = /^\/shows\/(\d+)\/episodes$/.exec(url.pathname);
      if (m) return Response.json(state.tvmaze.get(Number(m[1]))?.episodes ?? []);
    }
    throw new Error(`unexpected fetch ${url.href}`);
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    try {
      return Promise.resolve(answer(input, init));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return state;
}

function tick(now = T0) {
  return runTick(env.DB, [traktImport], {
    now,
    clock: () => now,
    limits: { fetches: 40, queries: 40 },
    lockKey: `lock-${crypto.randomUUID()}`,
    env: STEP_ENV,
  });
}

async function linkedUser(
  opts: {
    id?: string;
    accessToken?: string;
    expiresAt?: number;
    syncStartedAt?: number | null;
    status?: 'active' | 'needs_relink';
  } = {},
): Promise<UserId> {
  const userId = mintUserId(opts.id ?? `user-${crypto.randomUUID()}`);
  await db.insert(users).values({ id: userId, displayName: 'U' });
  await db.insert(traktAccounts).values({
    userId,
    traktUserUuid: `uuid-${userId}`,
    traktUserSlug: 'owner',
    redirectUri: 'https://example.com/api/trakt/oauth/callback',
    accessTokenEnc: await encryptToken(
      KEY,
      opts.accessToken ?? 'access-1',
      `${userId}:trakt:access`,
    ),
    refreshTokenEnc: await encryptToken(KEY, 'refresh-1', `${userId}:trakt:refresh`),
    expiresAt: opts.expiresAt ?? T0 + 6 * DAY,
    syncStartedAt: opts.syncStartedAt ?? null,
    status: opts.status ?? 'active',
  });
  return userId;
}

let tvmazeBase = 50_000;

/** Two Shows in the fake TVmaze; the first is already in the Catalog (loaded). */
async function seedCatalog(fake: ReturnType<typeof fakeApis>) {
  const base = (tvmazeBase += 100);
  const one = tvShow(base + 1, 'Uno');
  const two = tvShow(base + 2, 'Dos');
  const oneEps = [1, 2, 3].map((n) => tvEpisode(base + 10 + n, 1, n, -30 + n, T0));
  oneEps.push(tvEpisode(base + 19, 0, null, -40, T0)); // a Special
  const twoEps = [1, 2].map((n) => tvEpisode(base + 20 + n, 1, n, -20 + n, T0));
  fake.tvmaze.set(base + 1, { show: one, episodes: oneEps });
  fake.tvmaze.set(base + 2, { show: two, episodes: twoEps });
  const catalog = catalogRepository(db);
  const ids = await catalog.saveSummaries([
    { tvmazeId: base + 1, name: 'Uno', premiered: null, network: null, posterUrl: null },
  ]);
  const oneId = ids.get(base + 1)!;
  const loaded = await tvmazeProvider().show(base + 1);
  await catalog.saveShow(oneId, loaded!.show, loaded!.episodes, T0 - 3_600_000);
  fake.calls.length = 0;
  const trakt = { one: base + 1001, two: base + 1002, none: base + 1003 };
  fake.lookups.set(`thetvdb:${400000 + base + 1}`, base + 1);
  fake.lookups.set(`imdb:tt${base + 2}`, base + 2);
  fake.watched = [
    {
      ids: { trakt: trakt.one, tvdb: 400000 + base + 1, imdb: null },
      title: 'Uno',
      seasons: [
        {
          number: 0,
          episodes: [{ number: 1, last_watched_at: iso(D(5)) }],
        },
        {
          number: 1,
          episodes: [
            { number: 1, last_watched_at: iso(D(3)) },
            { number: 2, last_watched_at: iso(D(2)) },
            { number: 9, last_watched_at: iso(D(1)) },
          ],
        },
      ],
    },
    {
      ids: { trakt: trakt.two, tvdb: null, imdb: `tt${base + 2}` },
      title: 'Dos',
      seasons: [{ number: 1, episodes: [{ number: 1, last_watched_at: iso(D(4)) }] }],
    },
    { ids: { trakt: trakt.none, tvdb: 999_999_999 }, title: 'Ninguna', year: 1999, seasons: [] },
  ];
  // Uno's history spans two pages; its first play of S1E1 is on the second.
  fake.history.set(trakt.one, [
    [{ season: 1, number: 1, watched_at: iso(D(3)) }],
    [
      { season: 1, number: 1, watched_at: iso(D(10)) },
      { season: 1, number: 2, watched_at: iso(D(2)) },
    ],
  ]);
  const epIds = async (showId: number) =>
    (
      await db
        .select({ id: episodes.id, s: episodes.season, n: episodes.number })
        .from(episodes)
        .where(eq(episodes.showId, showId))
    ).reduce<Record<string, number>>((m, e) => ({ ...m, [`${e.s}x${e.n}`]: e.id }), {});
  return { base, oneId, trakt, epIds };
}

const importOf = async (userId: UserId) => repos.traktImport.get(userId);

beforeEach(async () => {
  // One database per file: every test starts with no Trakt account but its own.
  await db.delete(traktImportShows);
  await db.delete(traktImports);
  await db.delete(traktOutbox);
  await db.delete(traktAccounts);
  await db.delete(jobState).where(eq(jobState.job, 'traktImport'));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('traktImport step', () => {
  it('imports an account linked before imports existed, then confirms without overriding', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    const { oneId, trakt, epIds } = await seedCatalog(fake);
    const one = await epIds(oneId);
    // In the app: Uno tracked as Paused, S1E3 Watched (Trakt lacks it), S1E2 unmarked.
    await repos.trackedShows.upsert(userId, oneId, 'paused', T0 - 5 * DAY);
    await repos.watchStates.apply(userId, {
      episodeId: one['1x3']!,
      watched: true,
      changedAt: D(6),
      source: 'app',
    });
    await db.insert(watchStates).values({
      userId,
      episodeId: one['1x2']!,
      watched: false,
      changedAt: D(1),
      source: 'app',
    });

    // Tick 1: starts the import, lists Trakt, and matches two Shows (the cap),
    // reading each one's history after its match.
    const first = await tick();
    expect(first.failed).toEqual([]);
    expect(await importOf(userId)).toMatchObject({
      status: 'running',
      kind: 'import',
      showsTotal: 3,
      showsDone: 2,
    });
    const lookups = fake.calls.filter((c) => c.includes('/lookup/shows'));
    expect(lookups).toHaveLength(2);
    // Uno was already loaded; Dos is loaded now (Show and Episodes).
    expect(fake.calls.filter((c) => c.startsWith('api.tvmaze.com/shows/'))).toHaveLength(2);
    expect((await db.select().from(shows).where(eq(shows.id, oneId)))[0]!.traktId).toBe(trakt.one);

    // Tick 2: the third Show (no match), then ready.
    await tick(T0 + 5 * 60_000);
    const imp = await importOf(userId);
    expect(imp).toMatchObject({ status: 'ready', showsDone: 3 });
    // Nothing the User sees changed yet.
    expect(
      await db.select().from(trackedShows).where(eq(trackedShows.userId, userId)),
    ).toHaveLength(1);

    const preview = await repos.traktImport.preview(userId);
    expect(preview.matched.map((m) => [m.name, m.episodes, m.newEpisodes, m.tracked])).toEqual([
      ['Dos', 1, 1, false],
      ['Uno', 2, 1, true],
    ]);
    expect(preview.notMatched).toEqual([{ title: 'Ninguna', year: 1999 }]);
    expect(preview.episodesNotMatched).toBe(2); // Uno's Special and S1E9
    expect(preview.toSend).toBe(1); // S1E3

    expect(await repos.traktImport.confirm(userId, T0 + DAY)).toBe(true);
    expect(await repos.traktImport.confirm(userId, T0 + DAY)).toBe(false);

    const tracked = await db
      .select({ showId: trackedShows.showId, status: trackedShows.status })
      .from(trackedShows)
      .where(eq(trackedShows.userId, userId));
    expect(tracked.find((t) => t.showId === oneId)?.status).toBe('paused');
    expect(tracked.filter((t) => t.status === 'watching')).toHaveLength(1);

    const states = new Map(
      (await db.select().from(watchStates).where(eq(watchStates.userId, userId))).map((s) => [
        s.episodeId,
        s,
      ]),
    );
    // First watched date from the second history page, not the watched list's.
    expect(states.get(one['1x1']!)).toMatchObject({
      watched: true,
      firstWatchedAt: D(10),
      source: 'import',
    });
    // Unmarked in the app: stays Unwatched.
    expect(states.get(one['1x2']!)).toMatchObject({ watched: false, source: 'app' });
    expect(states.get(one['1x3']!)).toMatchObject({ watched: true, source: 'app' });
    expect(states.get(one['0x1'] ?? -1)).toBeUndefined();

    const outbox = await db.select().from(traktOutbox).where(eq(traktOutbox.userId, userId));
    expect(outbox).toEqual([
      expect.objectContaining({
        episodeId: one['1x3'],
        action: 'add',
        status: 'pending',
        watchedAt: D(6),
      }),
    ]);

    expect(await repos.traktImport.issues(userId)).toEqual([
      { kind: 'show_not_matched', title: 'Ninguna', year: 1999, episodes: [] },
      { kind: 'episode_not_matched', title: 'Uno', year: 2020, episodes: ['0x1', '1x9'] },
    ]);
    expect(await repos.trakt.account(userId)).toMatchObject({
      syncStartedAt: T0 + DAY,
      historyCursor: imp!.startedAt,
      lastReconcileAt: T0 + DAY,
    });
    expect(
      await db.select().from(traktImportShows).where(eq(traktImportShows.userId, userId)),
    ).toEqual([]);

    // A Re-import queues nothing for Trakt and keeps the account's sync state.
    fake.watched = fake.watched.slice(0, 2);
    expect(await repos.traktImport.start(userId, 'reimport', T0 + 2 * DAY, true)).toBe(true);
    for (let i = 0; i < 3; i++) await tick(T0 + 2 * DAY + i * 5 * 60_000);
    expect(await importOf(userId)).toMatchObject({ status: 'ready', kind: 'reimport' });
    expect((await repos.traktImport.preview(userId)).toSend).toBe(0);
    expect(await repos.traktImport.confirm(userId, T0 + 3 * DAY)).toBe(true);
    expect(await db.select().from(traktOutbox).where(eq(traktOutbox.userId, userId))).toHaveLength(
      1,
    );
    expect(await repos.trakt.account(userId)).toMatchObject({ syncStartedAt: T0 + DAY });
    // "Ninguna" is no longer on Trakt: its issue is resolved.
    expect((await repos.traktImport.issues(userId)).map((i) => i.title)).toEqual(['Uno']);
  });

  it('lists again when Trakt changes during the listing', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    await seedCatalog(fake);
    fake.activity = ['2027-01-31T10:00:00.000Z', '2027-01-31T11:00:00.000Z'];
    await tick();
    // Restarted after the first pass, then listed again in the same tick.
    expect(fake.calls.filter((c) => c.includes('/sync/watched/shows'))).toHaveLength(2);
    expect(await importOf(userId)).toMatchObject({
      passActivitiesAt: '2027-01-31T11:00:00.000Z',
      showsTotal: 3,
    });
  });

  it('lists a long history: more Shows than one query can bind, over two pages', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    fake.watched = Array.from({ length: 30 }, (_, i) => ({
      ids: { trakt: 90_000 + i, tvdb: 990_000 + i, imdb: `tt${990_000 + i}`, tmdb: i },
      title: `Serie ${i}`,
      seasons: [{ number: 1, episodes: [{ number: 1, last_watched_at: iso(D(1)) }] }],
    }));
    expect((await tick()).failed).toEqual([]);
    expect(await importOf(userId)).toMatchObject({ status: 'running', showsTotal: 30 });
  });

  it('does not leave the listing until the closing check has passed', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    await seedCatalog(fake);
    fake.failActivityCall = 2; // the check after the last page
    const first = await tick();
    expect(first.failed).toEqual(['traktImport']);
    expect(await importOf(userId)).toMatchObject({ status: 'running', showsTotal: 0 });
    expect(JSON.parse((await importOf(userId))!.cursor!)).toMatchObject({ p: 'verify' });
    // The next tick redoes only the check, then goes on to the Shows.
    await tick(T0 + 5 * 60_000);
    expect(await importOf(userId)).toMatchObject({ showsTotal: 3 });
    expect(fake.calls.filter((c) => c.includes('/sync/watched/shows'))).toHaveLength(1);
  });

  it('matches at most 2 Shows a tick over every User', async () => {
    const fake = fakeApis();
    const first = await linkedUser();
    const second = await linkedUser();
    await seedCatalog(fake);
    await tick();
    const matched = await db
      .select({ u: traktImportShows.userId })
      .from(traktImportShows)
      .where(eq(traktImportShows.match, 'matched'));
    expect(matched).toHaveLength(2);
    expect([first, second]).toEqual(expect.arrayContaining(matched.map((m) => m.u)));
  });

  it('skips a User whose import keeps failing, tick after tick, still working for the others', async () => {
    const fake = fakeApis();
    fake.refreshTokens.add('refresh-1');
    // Sorted before the broken User: its refresh (due later) must still run.
    const before = await linkedUser({
      id: `user-0-${crypto.randomUUID()}`,
      syncStartedAt: T0 - DAY,
    });
    const broken = await linkedUser({
      id: `user-1-${crypto.randomUUID()}`,
      accessToken: 'access-broken',
    });
    const after = await linkedUser({ id: `user-2-${crypto.randomUUID()}` });
    await seedCatalog(fake);
    for (let i = 0; i < 3; i++) {
      const result = await tick(T0 + i * 5 * 60_000);
      expect(result.failed).toEqual(['traktImport']);
    }
    expect(await importOf(broken)).toMatchObject({ status: 'running', showsTotal: 0 });
    expect(await importOf(after)).toMatchObject({ status: 'ready', showsTotal: 3 });
    // The first User's token comes due: the next pass still reaches it.
    await db
      .update(traktAccounts)
      .set({ expiresAt: T0 + DAY })
      .where(eq(traktAccounts.userId, before));
    await tick(T0 + 20 * 60_000);
    expect(fake.calls.filter((c) => c.includes('/oauth/token'))).toHaveLength(1);
    expect(fake.refreshTokens).toEqual(new Set(['refresh-new']));
  });

  it('settles a Show the Catalog keeps failing for, so the import still gets ready', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    await seedCatalog(fake);
    // "Dos" needs loading; TVmaze answers 503 for it every time.
    const failing = [...fake.tvmaze.keys()][1]!;
    fake.tvmaze.delete(failing);
    vi.mocked(globalThis.fetch).mockImplementation(
      ((original) => (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.includes(`/shows/${failing}`)) {
          return Promise.resolve(new Response('{}', { status: 503 }));
        }
        return original(input, init);
      })(vi.mocked(globalThis.fetch).getMockImplementation()!),
    );
    for (let i = 0; i < 6; i++) await tick(T0 + i * 5 * 60_000);
    // "Dos" is the last Show left: nothing else succeeds meanwhile, so it
    // is settled only once it has failed for a day, tried at least hourly.
    expect(await importOf(userId)).toMatchObject({ status: 'running' });
    for (let at = T0 + 55 * 60_000; at < T0 + DAY; at += 55 * 60_000) await tick(at);
    expect(await importOf(userId)).toMatchObject({ status: 'running' });
    await tick(T0 + DAY + 30 * 60_000);
    await tick(T0 + DAY + 35 * 60_000);
    expect(await importOf(userId)).toMatchObject({ status: 'ready' });
    const preview = await repos.traktImport.preview(userId);
    expect(preview.matched.map((m) => m.name)).toEqual(['Uno']);
    expect(preview.notMatched.map((n) => n.title).sort()).toEqual(['Dos', 'Ninguna']);
  });

  it('drops no Show during a TVmaze outage: the import resumes once TVmaze is back', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    await seedCatalog(fake);
    const working = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let down = true;
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (down && url.startsWith('https://api.tvmaze.com/')) {
        return Promise.resolve(new Response('{}', { status: 503 }));
      }
      return working(input, init);
    });
    // 45 minutes down: every Show fails, none is counted against.
    for (let i = 0; i < 9; i++) await tick(T0 + i * 5 * 60_000);
    expect(await importOf(userId)).toMatchObject({ status: 'running' });
    down = false;
    for (let i = 9; i < 13; i++) await tick(T0 + i * 5 * 60_000);
    expect(await importOf(userId)).toMatchObject({ status: 'ready' });
    const preview = await repos.traktImport.preview(userId);
    expect(preview.matched.map((m) => m.name)).toEqual(['Dos', 'Uno']);
    expect(preview.notMatched.map((n) => n.title)).toEqual(['Ninguna']);
  });

  it('uses the Catalog copy it holds when reloading a stale Show fails', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    const { oneId } = await seedCatalog(fake);
    await db
      .update(shows)
      .set({ refreshedAt: T0 - 2 * DAY })
      .where(eq(shows.id, oneId));
    const uno = [...fake.tvmaze.keys()][0]!;
    fake.tvmaze.set(uno, { show: fake.tvmaze.get(uno)!.show, episodes: 'broken' as never });
    for (let i = 0; i < 3; i++) await tick(T0 + i * 5 * 60_000);
    expect((await repos.traktImport.preview(userId)).matched.map((m) => m.name)).toContain('Uno');
  });

  it('refuses a watched page whose items it cannot read, rather than an empty history', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    fake.watched = [{ ids: { trakt: 'x' as never }, title: 'Rara', seasons: [] }];
    expect((await tick()).failed).toEqual(['traktImport']);
    expect(await importOf(userId)).toMatchObject({ status: 'running', showsTotal: 0 });
  });

  it('writes nothing for an import that was cancelled, replaced or unlinked meanwhile', async () => {
    const userId = await linkedUser();
    await repos.traktImport.start(userId, 'import', 100);
    const show = {
      traktShowId: 1,
      title: 'x',
      year: null,
      externalIds: { tvdb: null, imdb: null, tmdb: null },
      watched: [],
    };
    await repos.traktImport.saveListPage(userId, 100, {
      first: null,
      shows: [show],
      next: { p: 'shows' },
    });
    await repos.traktImport.cancel(userId);
    await repos.traktImport.start(userId, 'import', 200, true);
    // A unit of the old import finishing late: ignored.
    await repos.traktImport.saveListPage(userId, 100, {
      first: null,
      shows: [show],
      next: { p: 'shows' },
    });
    await repos.traktImport.markReady(userId, 100, 300);
    expect(await importOf(userId)).toMatchObject({ status: 'running', startedAt: 200 });
    expect(await repos.traktImport.nextShow(userId)).toBeUndefined();
    // Nor before the listing is done.
    await repos.traktImport.markReady(userId, 200, 300);
    expect(await importOf(userId)).toMatchObject({ status: 'running' });
    // After an unlink, a late page stages nothing.
    await repos.trakt.unlink(userId);
    await repos.traktImport.saveListPage(userId, 200, {
      first: null,
      shows: [show],
      next: { p: 'shows' },
    });
    expect(
      await db.select().from(traktImportShows).where(eq(traktImportShows.userId, userId)),
    ).toEqual([]);
  });

  it('refreshes a token about to lapse even with no import to run', async () => {
    const fake = fakeApis();
    fake.refreshTokens.add('refresh-1');
    const userId = await linkedUser({ expiresAt: T0 + DAY, syncStartedAt: T0 - DAY });
    await db
      .insert(traktImports)
      .values({ userId, kind: 'import', status: 'confirmed', startedAt: 1 });
    await tick();
    expect(fake.calls.filter((c) => c.includes('/oauth/token'))).toHaveLength(1);
    expect(fake.calls.filter((c) => c.includes('api.trakt.tv'))).toEqual([]);
    // The new pair was stored (the old refresh token is spent).
    expect((await repos.trakt.account(userId))!.expiresAt).not.toBe(T0 + DAY);
    expect(fake.refreshTokens).toEqual(new Set(['refresh-new']));
  });

  it('marks the account needs_relink when Trakt refuses its token, and then skips it', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    await seedCatalog(fake);
    fake.fail.set('/sync/last_activities', 401);
    const result = await tick();
    expect(result.failed).toEqual([]);
    expect(await repos.trakt.account(userId)).toMatchObject({ status: 'needs_relink' });
    fake.calls.length = 0;
    await tick(T0 + 5 * 60_000);
    expect(fake.calls).toEqual([]);
    expect(await importOf(userId)).toMatchObject({ status: 'running' });
  });

  it('waits for the next tick when Trakt rate-limits, without failing', async () => {
    const fake = fakeApis();
    const userId = await linkedUser();
    await seedCatalog(fake);
    fake.fail.set('/sync/watched/shows', 429);
    const result = await tick();
    expect(result.failed).toEqual([]);
    expect(await importOf(userId)).toMatchObject({ status: 'running', showsTotal: 0 });
  });

  it('does nothing without the Trakt secrets', async () => {
    const fake = fakeApis();
    await linkedUser();
    const result = await runTick(env.DB, [traktImport], {
      now: T0,
      clock: () => T0,
      limits: { fetches: 40, queries: 40 },
      lockKey: `lock-${crypto.randomUUID()}`,
      env: {},
    });
    expect(result.failed).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it('keeps each Episode’s earliest play', () => {
    expect(
      mergePlays(
        [
          { s: 1, n: 1, w: 50 },
          { s: 1, n: 2, w: null },
        ],
        [
          { season: 1, number: 1, watchedAt: 20 },
          { season: 1, number: 1, watchedAt: 70 },
          { season: 1, number: 2, watchedAt: 30 },
          { season: 2, number: 1, watchedAt: 40 },
        ],
      ),
    ).toEqual([
      { s: 1, n: 1, w: 20 },
      { s: 1, n: 2, w: 30 },
      { s: 2, n: 1, w: 40 },
    ]);
  });
});

describe('failing staged Shows', () => {
  const HOUR = 3_600_000;

  /** A running import at T0 with pending staged Shows, by Trakt id. */
  async function stagedImport(ids: number[]) {
    const userId = await linkedUser();
    expect(await repos.traktImport.start(userId, 'import', T0)).toBe(true);
    // One row a query: D1 binds at most 100 parameters.
    for (const traktShowId of ids) {
      await db.insert(traktImportShows).values({
        userId,
        traktShowId,
        title: `Show ${traktShowId}`,
        externalIds: { tvdb: null, imdb: null, tmdb: null },
        watched: [],
      });
    }
    const fail = (id: number, at: number) =>
      repos.traktImport.recordShowFailure(userId, T0, id, at);
    const succeed = (id: number, at = T0) => repos.traktImport.saveMatch(userId, T0, id, null, at);
    const next = async () => (await repos.traktImport.nextShow(userId))?.traktShowId;
    return { userId, fail, succeed, next };
  }

  it('tries a failed Show again after others succeed, and settles it on a third counted failure an hour on', async () => {
    const { fail, succeed, next } = await stagedImport([1, 2, 3, 4, 5, 6]);
    expect(await next()).toBe(1);
    // Its first failure counts; it waits its turn.
    expect(await fail(1, T0)).toBe(false);
    expect(await next()).toBe(2);
    await succeed(2, T0 + 60_000);
    expect(await next()).toBe(3);
    await succeed(3, T0 + 2 * 60_000);
    // Two other units succeeded: its turn again, before the untried ones.
    expect(await next()).toBe(1);
    expect(await fail(1, T0 + 3 * 60_000)).toBe(false);
    expect(await next()).toBe(4);
    await succeed(4, T0 + 4 * 60_000);
    expect(await next()).toBe(5);
    await succeed(5, T0 + 30 * 60_000);
    // A third counted failure, but within the hour of failing: not settled.
    expect(await next()).toBe(1);
    expect(await fail(1, T0 + 40 * 60_000)).toBe(false);
    await succeed(6, T0 + 50 * 60_000);
    // A fourth, an hour on: settled, with no day to wait.
    expect(await fail(1, T0 + 61 * 60_000)).toBe(true);
    expect(await next()).toBeUndefined();
  });

  it('settles on a counted failure once failing for an hour, but not in an outage after it', async () => {
    const { fail, succeed, next } = await stagedImport([1, 2, 3, 4, 5, 6]);
    await fail(1, T0);
    await succeed(2, T0 + 5 * 60_000);
    await succeed(3, T0 + 10 * 60_000);
    await fail(1, T0 + 15 * 60_000);
    await succeed(4, T0 + 20 * 60_000);
    // Three counted failures within the hour: not settled.
    expect(await fail(1, T0 + 25 * 60_000)).toBe(false);
    // Then everything fails for hours: no success, no counted failure, nothing settled.
    for (let at = T0 + 30 * 60_000; at <= T0 + 5 * 3_600_000; at += 5 * 60_000) {
      const id = (await next())!;
      expect(await fail(id, at)).toBe(false);
    }
    // Another Show succeeds again: the next failure counts, and settles it.
    await succeed(6, T0 + 5 * 3_600_000 + 60_000);
    expect(await fail(1, T0 + 5 * 3_600_000 + 2 * 60_000)).toBe(true);
  });

  it('settles a failing Show after 3 counted failures among healthy ones', async () => {
    const { fail, succeed, next } = await stagedImport([1, 2, 3, 4, 5, 6, 7, 8]);
    const settled: number[] = [];
    for (let i = 0; i < 20; i++) {
      const id = await next();
      if (id === undefined) break;
      if (id === 1) {
        if (await fail(1, T0 + i * 10 * 60_000)) settled.push(i);
      } else await succeed(id, T0 + i * 10 * 60_000);
    }
    expect(await next()).toBeUndefined();
    // Failed on turns 0 and 3, then the third counted failure an hour on.
    expect(settled).toEqual([6]);
  });

  it('takes turns between Shows that all fail, so none blocks the others', async () => {
    const { fail, next } = await stagedImport([1, 2, 3]);
    const order: number[] = [];
    for (let i = 0; i < 6; i++) {
      const id = (await next())!;
      order.push(id);
      expect(await fail(id, T0 + i * 60_000)).toBe(false);
    }
    expect(order).toEqual([1, 2, 3, 1, 2, 3]);
  });

  it('settles the last Show left only after a day of failures with no long gap', async () => {
    const { fail, next } = await stagedImport([1]);
    expect(await fail(1, T0)).toBe(false);
    // Two hours with no try (say, the link broken): the run starts again.
    expect(await fail(1, T0 + 2 * HOUR)).toBe(false);
    expect(await fail(1, T0 + 25 * HOUR)).toBe(false);
    let at = T0 + 25 * HOUR;
    let settledAt: number | null = null;
    while (settledAt === null && at < T0 + 60 * HOUR) {
      at += 5 * 60_000;
      if (await fail(1, at)) settledAt = at;
    }
    expect(settledAt).toBe(T0 + 49 * HOUR);
    expect(await next()).toBeUndefined();
  });

  it('settles the Shows left once every one of them has been failing for a day', async () => {
    const { fail, next } = await stagedImport([1, 2]);
    const settledAt: number[] = [];
    for (let at = T0; at <= T0 + 26 * HOUR; at += 5 * 60_000) {
      const id = await next();
      if (id === undefined) break;
      if (await fail(id, at)) settledAt.push(at);
    }
    expect(await next()).toBeUndefined();
    expect(settledAt).toHaveLength(2);
    expect(settledAt[0]).toBeGreaterThanOrEqual(T0 + 24 * HOUR);
    expect(settledAt[1]).toBeLessThanOrEqual(T0 + 24 * HOUR + 10 * 60_000);
  });

  it('starts failing runs again after a gap, even when the first unit after it succeeds', async () => {
    const { fail, succeed } = await stagedImport([1, 2, 3, 4]);
    // Two counted failures, then two days with no unit run (the link broken).
    expect(await fail(1, T0)).toBe(false);
    await succeed(2, T0 + 60_000);
    expect(await fail(1, T0 + 2 * 60_000)).toBe(false);
    await succeed(3, T0 + 2 * DAY);
    // Counted, and the third, but its run began again with the gap: not settled.
    expect(await fail(1, T0 + 2 * DAY + 60_000)).toBe(false);
    // An hour into the new run, a counted failure settles it.
    await succeed(4, T0 + 2 * DAY + 30 * 60_000);
    expect(await fail(1, T0 + 2 * DAY + 62 * 60_000)).toBe(true);
  });

  it('settles many Shows that all keep failing once they have failed for a day', async () => {
    const ids = Array.from({ length: 15 }, (_, i) => i + 1);
    const { fail, next } = await stagedImport(ids);
    const settledAt: number[] = [];
    for (let at = T0; at <= T0 + 30 * HOUR; at += 5 * 60_000) {
      const id = await next();
      if (id === undefined) break;
      if (await fail(id, at)) settledAt.push(at);
    }
    expect(await next()).toBeUndefined();
    expect(settledAt).toHaveLength(15);
    expect(settledAt[0]).toBeGreaterThanOrEqual(T0 + 24 * HOUR);
    expect(settledAt[14]).toBeLessThanOrEqual(T0 + 27 * HOUR);
  });

  it('does not settle a Show for failing a day while other Shows are still pending', async () => {
    const { fail } = await stagedImport([1, 2]);
    for (let at = T0; at <= T0 + 30 * HOUR; at += 30 * 60_000) {
      expect(await fail(1, at)).toBe(false);
    }
  });
});

describe('Trakt import routes', () => {
  async function session(userId: UserId) {
    const token = await createSession(db, userId, undefined, Date.now());
    const c = client();
    c.cookie = `${SESSION_COOKIE}=${token}`;
    return c;
  }

  it('shows progress, refuses a second import, cancels, and starts again', async () => {
    const userId = await linkedUser();
    const c = await session(userId);
    expect(await (await c.call('/trakt/import')).json()).toMatchObject({ status: 'none' });
    expect((await c.call('/trakt/reimport', { body: {} })).status).toBe(200);
    expect(await (await c.call('/trakt/import')).json()).toMatchObject({
      status: 'running',
      kind: 'import',
      listing: true,
    });
    expect((await c.call('/trakt/reimport', { body: {} })).status).toBe(409);
    expect((await c.call('/trakt/import/confirm', { body: {} })).status).toBe(409);
    expect((await c.call('/trakt/import', { method: 'DELETE' })).status).toBe(200);
    expect(await (await c.call('/trakt/import')).json()).toMatchObject({ status: 'cancelled' });
    // A cancelled first import is not restarted by the scheduler, only by the User.
    fakeApis();
    await tick();
    expect(await importOf(userId)).toMatchObject({ status: 'cancelled' });
    expect((await c.call('/trakt/reimport', { body: {} })).status).toBe(200);
  });

  it('answers the preview once ready', async () => {
    const userId = await linkedUser();
    await db
      .insert(traktImports)
      .values({ userId, kind: 'import', status: 'ready', startedAt: 1, showsTotal: 0 });
    const c = await session(userId);
    expect(await (await c.call('/trakt/import')).json()).toMatchObject({
      status: 'ready',
      preview: { matched: [], notMatched: [], episodesNotMatched: 0, toSend: 0 },
    });
    expect((await c.call('/trakt/import/confirm', { body: {} })).status).toBe(200);
    expect((await repos.trakt.account(userId))!.syncStartedAt).not.toBeNull();
  });

  it('unlinking deletes the import, its staged Shows, the outbox and the sync issues', async () => {
    const userId = await linkedUser();
    await repos.traktImport.start(userId, 'import', 1);
    await repos.traktImport.saveListPage(userId, 1, {
      first: null,
      shows: [
        {
          traktShowId: 1,
          title: 'x',
          year: null,
          externalIds: { tvdb: null, imdb: null, tmdb: null },
          watched: [],
        },
      ],
      next: { p: 'shows' },
    });
    await db.insert(syncIssues).values({
      userId,
      kind: 'show_not_matched',
      externalRef: '{"trakt":1}',
      details: { title: 'x', year: null },
      createdAt: 1,
    });
    await repos.trakt.unlink(userId);
    expect(await importOf(userId)).toBeUndefined();
    expect(
      await db.select().from(traktImportShows).where(eq(traktImportShows.userId, userId)),
    ).toEqual([]);
    expect(await db.select().from(syncIssues).where(eq(syncIssues.userId, userId))).toEqual([]);
  });
});

describe('housekeeping of unanswered imports', () => {
  it('cancels an import left ready for 30 days and deletes its staged Shows', async () => {
    const stale = await linkedUser();
    const fresh = await linkedUser();
    const now = T0 + 40 * DAY;
    for (const [userId, readyAt] of [
      [stale, now - 31 * DAY],
      [fresh, now - 29 * DAY],
    ] as const) {
      await db
        .insert(traktImports)
        .values({ userId, kind: 'import', status: 'ready', startedAt: 1, readyAt });
      await db.insert(traktImportShows).values({
        userId,
        traktShowId: 1,
        title: 'x',
        externalIds: { tvdb: null, imdb: null, tmdb: null },
        watched: [],
        match: 'not_matched',
      });
    }
    await housekeepingRepository(env.DB).purge(now);
    expect(await importOf(stale)).toMatchObject({ status: 'cancelled' });
    expect(await importOf(fresh)).toMatchObject({ status: 'ready' });
    const staged = await db
      .select({ u: traktImportShows.userId })
      .from(traktImportShows)
      .where(and(eq(traktImportShows.traktShowId, 1)));
    expect(staged.map((s) => s.u)).toEqual([fresh]);
  });
});

describe('TVmaze lookup', () => {
  it('reads the Show id from the redirect, one subrequest, and answers a 404 as no match', async () => {
    const fake = fakeApis();
    fake.lookups.set('thetvdb:81189', 169);
    const tvmaze = tvmazeProvider();
    expect(await tvmaze.lookup('thetvdb', '81189')).toBe(169);
    expect(await tvmaze.lookup('imdb', 'tt0000001')).toBeUndefined();
    expect(fake.calls).toEqual([
      'api.tvmaze.com/lookup/shows?thetvdb=81189',
      'api.tvmaze.com/lookup/shows?imdb=tt0000001',
    ]);
  });
});
