import { asc, eq, inArray, sql } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import {
  episodeAirHistory,
  episodes,
  jobState,
  shows,
  trackedShows,
  users,
} from '../src/db/schema';
import { tvmazeProvider } from '../src/providers/tvmaze';
import { catalogRepository } from '../src/repositories/catalog';
import { catalogRefresh, MAX_SHOWS_PER_TICK } from '../src/services/scheduler/catalogRefresh';
import { runTick, type TickOptions } from '../src/services/scheduler/dispatcher';
import { housekeeping } from '../src/services/scheduler/housekeeping';
import { STEPS } from '../src/services/scheduler/steps';
import { fakeTvmaze, tvEpisode, tvShow, type FakeTvmaze } from './tvmaze';

const db = createDb(env.DB);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2027, 2, 1, 12);

let fake: FakeTvmaze;
let userId: string;
let tvmazeBase = 900_000;

function tick(now: number, opts: Partial<TickOptions> = {}) {
  return runTick(env.DB, [catalogRefresh], {
    now,
    clock: () => now,
    limits: { fetches: 40, queries: 40 },
    lockKey: `lock-${crypto.randomUUID()}`,
    ...opts,
  });
}

/** A Show in the Catalog and in the fake TVmaze, loaded at `loadedAt`; tracked unless told. */
async function seedShow(opts: { loadedAt: number; tracked?: boolean; episodes?: unknown[] }) {
  const tvmazeId = (tvmazeBase += 10);
  const eps = opts.episodes ?? [tvEpisode(tvmazeId + 1, 1, 1, 3, T0)];
  const show = tvShow(tvmazeId, `Serie ${tvmazeId}`);
  fake.shows.set(tvmazeId, { show, episodes: eps });
  const repo = catalogRepository(db);
  const ids = await repo.saveSummaries([
    { tvmazeId, name: show.name, premiered: null, network: null, posterUrl: null },
  ]);
  const id = ids.get(tvmazeId)!;
  const loaded = await tvmazeProvider().show(tvmazeId);
  await repo.saveShow(id, loaded!.show, loaded!.episodes, opts.loadedAt);
  if (opts.tracked !== false) {
    await db.insert(trackedShows).values({ userId, showId: id, status: 'watching' });
  }
  fake.calls.length = 0;
  return { id, tvmazeId };
}

const refreshedAt = async (id: number) =>
  (await db.select({ r: shows.refreshedAt }).from(shows).where(eq(shows.id, id)))[0]?.r;

beforeEach(async () => {
  // One file, one database: start every test from no tracked Shows and no pass.
  await db.delete(trackedShows);
  await db.delete(jobState).where(eq(jobState.job, 'catalogRefresh'));
  userId = `user-${crypto.randomUUID()}`;
  await db.insert(users).values({ id: userId, displayName: 'U' });
  fake = fakeTvmaze();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('catalogRefresh step', () => {
  it('is registered before housekeeping, as architecture §8 orders them', () => {
    expect(STEPS.indexOf(catalogRefresh)).toBeLessThan(STEPS.indexOf(housekeeping));
  });

  it('refreshes tracked Shows TVmaze lists as updated, and records changed air times', async () => {
    const changed = await seedShow({
      loadedAt: T0 - HOUR,
      episodes: [tvEpisode(1, 1, 1, 3, T0), tvEpisode(2, 1, 2, 10, T0)].map((e, i) => ({
        ...e,
        id: tvmazeBase + 11 + i,
      })),
    });
    const quiet = await seedShow({ loadedAt: T0 - HOUR });
    const untracked = await seedShow({ loadedAt: T0 - HOUR, tracked: false });

    // TVmaze moved episode 1 a week later, kept episode 2, and added episode 3.
    const entry = fake.shows.get(changed.tvmazeId)!;
    const [e1, e2] = entry.episodes as ReturnType<typeof tvEpisode>[];
    entry.episodes = [
      tvEpisode(e1!.id, 1, 1, 10, T0),
      e2,
      tvEpisode(changed.tvmazeId + 50, 1, 3, 17, T0),
    ];
    entry.show = tvShow(changed.tvmazeId, 'Serie', { updated: 1_765_000_000 + 60 });
    fake.updates = {
      [changed.tvmazeId]: 1_765_000_000 + 60,
      [quiet.tvmazeId]: 1_765_000_000, // not newer than our copy
      [untracked.tvmazeId]: 1_765_000_000 + 60,
    };

    const r = await tick(T0);
    expect(r).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(fake.calls).toEqual([
      '/updates/shows?since=day',
      `/shows/${changed.tvmazeId}`,
      `/shows/${changed.tvmazeId}/episodes?specials=1`,
    ]);
    expect(await refreshedAt(changed.id)).toBe(T0);
    expect(await refreshedAt(quiet.id)).toBe(T0 - HOUR);
    expect(await refreshedAt(untracked.id)).toBe(T0 - HOUR);

    const eps = await db
      .select()
      .from(episodes)
      .where(eq(episodes.showId, changed.id))
      .orderBy(asc(episodes.number));
    expect(eps.map((e) => e.number)).toEqual([1, 2, 3]);
    const history = await db
      .select()
      .from(episodeAirHistory)
      .where(
        inArray(
          episodeAirHistory.episodeId,
          eps.map((e) => e.id),
        ),
      );
    expect(history).toEqual([
      expect.objectContaining({
        episodeId: eps[0]!.id,
        previousAiredAt: T0 + 3 * DAY,
        newAiredAt: T0 + 10 * DAY,
        detectedAt: T0,
      }),
      // A new Episode of a Show that had Episodes: from no date.
      expect.objectContaining({
        episodeId: eps[2]!.id,
        previousAiredAt: null,
        newAiredAt: T0 + 17 * DAY,
        detectedAt: T0,
      }),
    ]);
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    expect(state).toMatchObject({ cursor: null, lastSuccessAt: T0, consecutiveFailures: 0 });
  });

  it('refreshes a tracked Show last refreshed 24 h ago even if TVmaze does not list it', async () => {
    const stale = await seedShow({ loadedAt: T0 - DAY });
    const fresh = await seedShow({ loadedAt: T0 - DAY + 1 });
    await tick(T0);
    expect(await refreshedAt(stale.id)).toBe(T0);
    expect(await refreshedAt(fresh.id)).toBe(T0 - DAY + 1);
    // An unchanged refresh records no history.
    const eps = await db
      .select({ id: episodes.id })
      .from(episodes)
      .where(eq(episodes.showId, stale.id));
    const history = await db
      .select({ n: sql<number>`count(*)` })
      .from(episodeAirHistory)
      .where(
        inArray(
          episodeAirHistory.episodeId,
          eps.map((e) => e.id),
        ),
      );
    expect(history[0]?.n).toBe(0);
  });

  it(`refreshes at most ${MAX_SHOWS_PER_TICK} Shows a tick and resumes after the last one`, async () => {
    const seeded = [];
    for (let i = 0; i < MAX_SHOWS_PER_TICK + 2; i++)
      seeded.push(await seedShow({ loadedAt: T0 - DAY }));
    const r1 = await tick(T0);
    expect(r1.ran).toEqual(['catalogRefresh']);
    expect(fake.calls).toHaveLength(1 + 2 * MAX_SHOWS_PER_TICK);
    const [mid] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    expect(mid).toMatchObject({
      cursor: String(seeded[MAX_SHOWS_PER_TICK - 1]!.id),
      passStartedAt: T0,
    });

    fake.calls.length = 0;
    await tick(T0 + 5 * 60_000);
    expect(fake.calls).toHaveLength(1 + 2 * 2);
    for (const s of seeded.slice(MAX_SHOWS_PER_TICK))
      expect(await refreshedAt(s.id)).toBe(T0 + 5 * 60_000);
    const [done] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    expect(done).toMatchObject({ cursor: null, passStartedAt: null, lastSuccessAt: T0 });
  });

  it('stops before a Show the budget cannot cover, and goes on next tick', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    // The updates list and one Show: three fetches.
    const r = await tick(T0, { limits: { fetches: 3, queries: 40 } });
    expect(r).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await refreshedAt(a.id)).toBe(T0);
    expect(await refreshedAt(b.id)).toBe(T0 - DAY);
    await tick(T0 + 5 * 60_000);
    expect(await refreshedAt(b.id)).toBe(T0 + 5 * 60_000);
  });

  it('keeps a Show TVmaze no longer has, and retries it a day later rather than every hour', async () => {
    const gone = await seedShow({ loadedAt: T0 - DAY });
    fake.shows.delete(gone.tvmazeId);
    const r = await tick(T0);
    expect(r).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await refreshedAt(gone.id)).toBe(T0);
    const eps = await db.select().from(episodes).where(eq(episodes.showId, gone.id));
    expect(eps).toHaveLength(1);
    fake.calls.length = 0;
    await tick(T0 + HOUR);
    expect(fake.calls).toEqual(['/updates/shows?since=day']);
  });

  it('runs hourly, and counts a TVmaze outage as a failure', async () => {
    await seedShow({ loadedAt: T0 - DAY });
    expect((await tick(T0)).ran).toEqual(['catalogRefresh']);
    expect((await tick(T0 + HOUR - 1)).ran).toEqual([]);
    fake.status = 503;
    const r = await tick(T0 + HOUR);
    expect(r).toMatchObject({ ran: [], failed: ['catalogRefresh'] });
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    expect(state?.lastError).toContain('TVmaze answered 503');
  });
});

describe('catalogRefresh with nothing tracked', () => {
  it('completes its pass without calling TVmaze', async () => {
    const r = await tick(T0 + 30 * DAY);
    expect(r).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(fake.calls).toEqual([]);
  });
});

describe('catalogRefresh, after review run 1', () => {
  const historyFor = async (showId: number) => {
    const eps = await db
      .select({ id: episodes.id })
      .from(episodes)
      .where(eq(episodes.showId, showId));
    return db
      .select()
      .from(episodeAirHistory)
      .where(
        inArray(
          episodeAirHistory.episodeId,
          eps.map((e) => e.id),
        ),
      );
  };

  it('records a dated Episode losing its date and an undated one getting one, once each', async () => {
    const base = tvmazeBase + 10;
    const s = await seedShow({
      loadedAt: T0 - DAY,
      episodes: [tvEpisode(base + 1, 1, 1, 3, T0), tvEpisode(base + 2, 1, 2, null, T0)],
    });
    expect(await historyFor(s.id)).toEqual([]); // the first load records nothing
    fake.shows.get(s.tvmazeId)!.episodes = [
      tvEpisode(base + 1, 1, 1, null, T0),
      tvEpisode(base + 2, 1, 2, 5, T0),
    ];
    await tick(T0);
    // A later refresh with the same data records nothing more.
    await tick(T0 + DAY);
    const rows = await historyFor(s.id);
    expect(rows.map((r) => [r.previousAiredAt, r.newAiredAt]).sort()).toEqual(
      [
        [T0 + 3 * DAY, null],
        [null, T0 + 5 * DAY],
      ].sort(),
    );
  });

  it('refreshes a Show tracked by two Users once', async () => {
    const s = await seedShow({ loadedAt: T0 - DAY });
    const other = `user-${crypto.randomUUID()}`;
    await db.insert(users).values({ id: other, displayName: 'O' });
    await db.insert(trackedShows).values({ userId: other, showId: s.id, status: 'paused' });
    await tick(T0);
    expect(fake.calls).toEqual([
      '/updates/shows?since=day',
      `/shows/${s.tvmazeId}`,
      `/shows/${s.tvmazeId}/episodes?specials=1`,
    ]);
  });

  it('loads a tracked Show that was never loaded', async () => {
    const tvmazeId = (tvmazeBase += 10);
    fake.shows.set(tvmazeId, {
      show: tvShow(tvmazeId, 'Nueva'),
      episodes: [tvEpisode(tvmazeId + 1, 1, 1, 2, T0)],
    });
    const ids = await catalogRepository(db).saveSummaries([
      { tvmazeId, name: 'Nueva', premiered: null, network: null, posterUrl: null },
    ]);
    const id = ids.get(tvmazeId)!;
    await db.insert(trackedShows).values({ userId, showId: id, status: 'watching' });
    await tick(T0);
    expect(await refreshedAt(id)).toBe(T0);
    expect(await db.select().from(episodes).where(eq(episodes.showId, id))).toHaveLength(1);
  });

  it('defers a Show TVmaze fails for and goes on with the others, without a failure', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    const c = await seedShow({ loadedAt: T0 - DAY });
    fake.failing.add(b.tvmazeId);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await tick(T0);
    expect(r).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(String(warn.mock.calls[0]?.[0])).toContain('show deferred');
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    // The pass ended: every Show was handled.
    expect(state).toMatchObject({ cursor: null, consecutiveFailures: 0 });
    expect(await refreshedAt(a.id)).toBe(T0);
    expect(await refreshedAt(b.id)).toBe(T0 - DAY); // not marked: the next pass retries it
    expect(await refreshedAt(c.id)).toBe(T0);

    // The next pass, an hour later, retries b.
    fake.failing.clear();
    fake.calls.length = 0;
    await tick(T0 + HOUR);
    expect(fake.calls).toContain(`/shows/${b.tvmazeId}`);
    expect(await refreshedAt(b.id)).toBe(T0 + HOUR);
  });

  it('stops at the first of two Shows in a row that TVmaze fails for: an outage', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    const c = await seedShow({ loadedAt: T0 - DAY });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fake.failing.add(a.tvmazeId).add(b.tvmazeId);
    const r = await tick(T0);
    expect(r).toMatchObject({ failed: ['catalogRefresh'] });
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    // a was deferred and passed; the run stopped at b.
    expect(state).toMatchObject({ cursor: String(a.id) });
    expect(await refreshedAt(c.id)).toBe(T0 - DAY);
  });

  it('stops at once on a rate limit, resuming at that Show', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    await seedShow({ loadedAt: T0 - DAY });
    fake.status = 429;
    const r = await tick(T0);
    expect(r).toMatchObject({ failed: ['catalogRefresh'] });
    // Only the updates list was asked for: it was refused first.
    expect(fake.calls).toEqual(['/updates/shows?since=day']);
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    expect(state).toMatchObject({ cursor: null });
    expect(state?.lastError).toContain('rate limit');
    expect(await refreshedAt(a.id)).toBe(T0 - DAY);
  });

  it('skips a Show TVmaze answers unusably for, and goes on with the next one', async () => {
    const poison = await seedShow({ loadedAt: T0 - DAY });
    const next = await seedShow({ loadedAt: T0 - DAY });
    fake.shows.get(poison.tvmazeId)!.episodes = { not: 'a list' } as unknown as unknown[];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await tick(T0);
    expect(r).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await refreshedAt(poison.id)).toBe(T0);
    expect(await refreshedAt(next.id)).toBe(T0);
    expect(String(warn.mock.calls[0]?.[0])).toContain('episode list missing');
    // Retried a day later, not every hour.
    fake.calls.length = 0;
    await tick(T0 + HOUR);
    expect(fake.calls).toEqual(['/updates/shows?since=day']);
    await tick(T0 + DAY);
    expect(fake.calls).toContain(`/shows/${poison.tvmazeId}`);
  });
});

describe('catalogRefresh, after review run 2', () => {
  it('does not refetch a skipped Show every hour while TVmaze lists it as updated', async () => {
    const poison = await seedShow({ loadedAt: T0 - DAY });
    fake.shows.get(poison.tvmazeId)!.episodes = { not: 'a list' } as unknown as unknown[];
    fake.updates = { [poison.tvmazeId]: Math.floor((T0 - HOUR) / 1000) };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await tick(T0);
    expect(await refreshedAt(poison.id)).toBe(T0);
    fake.calls.length = 0;
    await tick(T0 + HOUR);
    expect(fake.calls).toEqual(['/updates/shows?since=day']);
  });

  it('leaves a never-loaded Show unloaded when TVmaze answers unusably', async () => {
    const tvmazeId = (tvmazeBase += 10);
    fake.shows.set(tvmazeId, {
      show: tvShow(tvmazeId, 'Rota'),
      episodes: { no: 1 } as unknown as unknown[],
    });
    const ids = await catalogRepository(db).saveSummaries([
      { tvmazeId, name: 'Rota', premiered: null, network: null, posterUrl: null },
    ]);
    const id = ids.get(tvmazeId)!;
    await db.insert(trackedShows).values({ userId, showId: id, status: 'watching' });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await tick(T0);
    expect(await refreshedAt(id)).toBeNull();
  });
});

describe('TVmaze errors, as the refresh sees them', () => {
  // The provider alone: no database, any TVmaze id.
  const answer = async (status: number) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      return Promise.resolve(
        url.includes('/shows/') ? new Response('{}', { status }) : Response.json({}),
      );
    });
    return tvmazeProvider()
      .show(123)
      .then(
        () => 'ok',
        (e: unknown) => (e as Error).name,
      );
  };

  it('treats a 400, 410 or 422 as about the Show, and 401, 403, 408 or a 5xx as an outage', async () => {
    expect(await answer(400)).toBe('CatalogDataError');
    expect(await answer(410)).toBe('CatalogDataError');
    expect(await answer(422)).toBe('CatalogDataError');
    expect(await answer(401)).toBe('CatalogUnavailableError');
    expect(await answer(403)).toBe('CatalogUnavailableError');
    expect(await answer(408)).toBe('CatalogUnavailableError');
    expect(await answer(500)).toBe('CatalogUnavailableError');
    expect(await answer(429)).toBe('CatalogRateLimitError');
  });

  it('reports the outage when one call fails for the Show and the other for TVmaze', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      // The Show (asked first) fails as a problem with the Show; the episode
      // list, later, as an outage.
      return !url.endsWith('/episodes?specials=1')
        ? Promise.resolve(new Response('{}', { status: 400 }))
        : new Promise((resolve) =>
            setTimeout(() => resolve(new Response('{}', { status: 503 })), 10),
          );
    });
    const name = await tvmazeProvider()
      .show(123)
      .then(
        () => 'ok',
        (e: unknown) => (e as Error).name,
      );
    expect(name).toBe('CatalogUnavailableError');
  });
});

describe('catalogRefresh rate limit on a Show', () => {
  it('stops at once, before the next Show, resuming at the limited one', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    fake.limited.add(a.tvmazeId);
    const r = await tick(T0);
    expect(r).toMatchObject({ failed: ['catalogRefresh'] });
    expect(await refreshedAt(b.id)).toBe(T0 - DAY);
    const [state] = await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh'));
    expect(state).toMatchObject({ cursor: null });
  });
});

describe('catalogRefresh, after review run 3', () => {
  const cursor = async () =>
    (await db.select().from(jobState).where(eq(jobState.job, 'catalogRefresh')))[0]?.cursor;

  it('goes on when the deferred Shows are not in a row', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    const c = await seedShow({ loadedAt: T0 - DAY });
    const d = await seedShow({ loadedAt: T0 - DAY });
    fake.failing.add(a.tvmazeId).add(c.tvmazeId);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await tick(T0)).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await refreshedAt(b.id)).toBe(T0);
    expect(await refreshedAt(d.id)).toBe(T0);
    expect(await cursor()).toBeNull(); // the pass ended
  });

  it('does not count a skip between two deferrals as TVmaze being down', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    const c = await seedShow({ loadedAt: T0 - DAY });
    const d = await seedShow({ loadedAt: T0 - DAY });
    fake.failing.add(a.tvmazeId).add(c.tvmazeId);
    fake.shows.get(b.tvmazeId)!.episodes = { not: 'a list' } as unknown as unknown[];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await tick(T0)).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await refreshedAt(b.id)).toBe(T0); // skipped: marked
    expect(await refreshedAt(d.id)).toBe(T0);
  });

  it('stops as a failure at the third Show in a row TVmaze answers unusably for', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    const c = await seedShow({ loadedAt: T0 - DAY });
    const d = await seedShow({ loadedAt: T0 - DAY });
    for (const s of [a, b, c]) {
      fake.shows.get(s.tvmazeId)!.episodes = { not: 'a list' } as unknown as unknown[];
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await tick(T0)).toMatchObject({ failed: ['catalogRefresh'] });
    // a and b were skipped and passed; the run stopped at c, and d waits.
    expect(await cursor()).toBe(String(b.id));
    expect(await refreshedAt(b.id)).toBe(T0);
    expect(await refreshedAt(c.id)).toBe(T0 - DAY);
    expect(await refreshedAt(d.id)).toBe(T0 - DAY);
  });

  it('goes on after two skips in a row followed by a good Show', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    await seedShow({ loadedAt: T0 - DAY });
    const d = await seedShow({ loadedAt: T0 - DAY });
    const e = await seedShow({ loadedAt: T0 - DAY });
    for (const s of [a, b, d, e]) {
      fake.shows.get(s.tvmazeId)!.episodes = { not: 'a list' } as unknown as unknown[];
    }
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await tick(T0)).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await cursor()).toBeNull(); // the pass ended
  });

  it('does not count a deferral between skips towards three skips in a row', async () => {
    const a = await seedShow({ loadedAt: T0 - DAY });
    const b = await seedShow({ loadedAt: T0 - DAY });
    const c = await seedShow({ loadedAt: T0 - DAY });
    const d = await seedShow({ loadedAt: T0 - DAY });
    for (const s of [a, b, d]) {
      fake.shows.get(s.tvmazeId)!.episodes = { not: 'a list' } as unknown as unknown[];
    }
    fake.failing.add(c.tvmazeId);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await tick(T0)).toMatchObject({ ran: ['catalogRefresh'], failed: [] });
    expect(await refreshedAt(d.id)).toBe(T0);
  });

  it('waits 10 s on a 429 whose Retry-After is zero or negative', async () => {
    for (const value of ['0', '-5']) {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('{}', { status: 429, headers: { 'Retry-After': value } }),
      );
      const e = await tvmazeProvider()
        .show(123)
        .catch((err: unknown) => err as { retryAfterSeconds: number });
      expect(e).toMatchObject({ name: 'CatalogRateLimitError', retryAfterSeconds: 10 });
      vi.restoreAllMocks();
    }
  });

  it('reports a rate limit when one call is limited and the other fails as an outage', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input instanceof Request ? input.url : input);
      return url.endsWith('/episodes?specials=1')
        ? new Promise((resolve) =>
            setTimeout(() => resolve(new Response('{}', { status: 429 })), 10),
          )
        : Promise.resolve(new Response('{}', { status: 503 }));
    });
    const name = await tvmazeProvider()
      .show(123)
      .then(
        () => 'ok',
        (e: unknown) => (e as Error).name,
      );
    expect(name).toBe('CatalogRateLimitError');
  });
});
