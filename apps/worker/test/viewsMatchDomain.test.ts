import { backlog, isCompleted, nextEpisode, upcoming, type EpisodeRef } from '@tet/shared';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { episodes, shows, users } from '../src/db/schema';
import { createRepositories } from '../src/repositories';
import { mintUserId } from '../src/security/mintUserId';

/**
 * The Worker answers Backlog, Next Episode, Upcoming and Completed Shows in SQL; the rules
 * live in packages/shared/src/domain. On random data, both must agree.
 */
const db = createDb(env.DB);
const repos = createRepositories(db);
let tvmaze = 5_000_000;

function rng(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

describe('SQL views agree with the domain rules', () => {
  it.each([1, 2, 3, 4, 5])('random data, seed %i', async (seed) => {
    const rand = rng(seed);
    const now = 1_000_000;
    const user = mintUserId(`user-${crypto.randomUUID()}`);
    await db.insert(users).values({ id: user, displayName: 'R' });
    const tracked: { showId: number; watching: boolean; episodes: EpisodeRef[] }[] = [];
    const watched = new Set<number>();

    for (let s = 0; s < 4; s++) {
      const [show] = await db
        .insert(shows)
        .values({ tvmazeId: ++tvmaze, name: `S${seed}-${s}`, refreshedAt: 1 })
        .returning({ id: shows.id });
      const count = 3 + Math.floor(rand() * 12);
      const values = Array.from({ length: count }, (_, i) => {
        const special = rand() < 0.15;
        const roll = rand();
        // Some share an air time (batches), some are unaired or undated.
        const airedAt = roll < 0.1 ? null : Math.floor(rand() * 4) * 100_000 + (roll < 0.3 ? 0 : i);
        return {
          showId: show!.id,
          tvmazeId: ++tvmaze,
          season: special ? 0 : 1 + Math.floor(i / 5),
          number: special ? i + 1 : (i % 5) + 1,
          airPrecision: airedAt === null ? ('none' as const) : ('exact' as const),
          airedAt: airedAt === null ? null : airedAt + (rand() < 0.4 ? now : 0),
          isSpecial: special,
        };
      });
      const rows = await db.insert(episodes).values(values).returning();
      const status = (['watching', 'watching', 'paused', 'plan_to_watch'] as const)[s]!;
      await repos.trackedShows.upsert(user, show!.id, status, 1);
      for (const r of rows) {
        if (rand() < 0.4) {
          watched.add(r.id);
          await repos.watchStates.apply(user, {
            episodeId: r.id,
            watched: true,
            changedAt: 2,
            source: 'app',
          });
        } else if (rand() < 0.2) {
          await repos.watchStates.apply(user, {
            episodeId: r.id,
            watched: false,
            changedAt: 2,
            source: 'app',
          });
        }
      }
      tracked.push({ showId: show!.id, watching: status === 'watching', episodes: rows });
    }

    const overview = await repos.trackedShows.overview(user, undefined, now);
    for (const t of tracked) {
      const row = overview.find((o) => o.showId === t.showId)!;
      expect(row.nextEpisodeId).toBe(nextEpisode(t.episodes, watched, now)?.id ?? null);
      expect(row.completed).toBe(isCompleted(t, watched, now));
    }

    const sqlBacklog = await repos.trackedShows.backlogEpisodes(user, now, { limit: 1000 });
    const expected = backlog(tracked, watched, now).flatMap((g) => g.episodes.map((e) => e.id));
    expect(sqlBacklog.map((r) => r.id).sort()).toEqual([...expected].sort());
    for (const g of backlog(tracked, watched, now)) {
      const rows = sqlBacklog.filter((r) => r.showId === g.showId);
      expect(rows.map((r) => r.id)).toEqual(g.episodes.map((e) => e.id));
      for (const r of rows) {
        expect(r.latestAiredAt).toBe(g.latestAiredAt);
        expect(r.pendingInShow).toBe(g.episodes.length);
      }
    }
    // A page limit keeps each Show's count and latest time over all of it.
    const firstOnly = await repos.trackedShows.backlogEpisodes(user, now, { limit: 1 });
    for (const g of backlog(tracked, watched, now)) {
      const [row] = firstOnly.filter((r) => r.showId === g.showId);
      expect(row).toMatchObject({
        id: g.episodes[0]!.id,
        latestAiredAt: g.latestAiredAt,
        pendingInShow: g.episodes.length,
      });
    }

    const sqlUpcoming = await repos.trackedShows.upcomingEpisodes(user, now, now + 14 * 86_400_000);
    expect(sqlUpcoming.map((r) => r.id)).toEqual(upcoming(tracked, now, 14).map((e) => e.id));
  });

  it('agrees on Completed Shows in hand-picked cases', async () => {
    const now = 1_000_000;
    const user = mintUserId(`user-${crypto.randomUUID()}`);
    await db.insert(users).values({ id: user, displayName: 'C' });
    const watched = new Set<number>();
    // [future regular, future Special, undated, extra aired unwatched, status, nothing Aired]
    const cases = [
      [false, false, false, false, 'watching'],
      [false, true, false, false, 'watching'],
      [false, false, true, false, 'watching'],
      [false, true, true, false, 'watching'],
      [true, false, false, false, 'watching'],
      [false, false, false, true, 'watching'],
      [false, false, false, false, 'paused'],
      [false, true, true, false, 'watching', true],
    ] as const;
    const tracked: { showId: number; watching: boolean; episodes: EpisodeRef[] }[] = [];
    for (const [futureRegular, futureSpecial, undated, unwatched, status, noneAired] of cases) {
      const [show] = await db
        .insert(shows)
        .values({ tvmazeId: ++tvmaze, name: `C-${tvmaze}`, refreshedAt: 1 })
        .returning({ id: shows.id });
      const ep = (season: number, number: number, airedAt: number | null) => ({
        showId: show!.id,
        tvmazeId: ++tvmaze,
        season,
        number,
        airPrecision: airedAt === null ? ('none' as const) : ('exact' as const),
        airedAt,
        isSpecial: season === 0,
      });
      // With nothing Aired, the Show has only a future Special and an undated Episode.
      const values = noneAired ? [] : [ep(1, 1, now - 200), ep(1, 2, now)];
      if (futureRegular) values.push(ep(1, 3, now + 1));
      if (futureSpecial) values.push(ep(0, 1, now + 1));
      if (undated) values.push(ep(2, 1, null));
      if (unwatched) values.push(ep(1, 4, now - 100));
      const rows = await db.insert(episodes).values(values).returning();
      await repos.trackedShows.upsert(user, show!.id, status, 1);
      for (const r of noneAired ? [] : rows.slice(0, 2)) {
        watched.add(r.id);
        await repos.watchStates.apply(user, {
          episodeId: r.id,
          watched: true,
          changedAt: 2,
          source: 'app',
        });
      }
      tracked.push({ showId: show!.id, watching: status === 'watching', episodes: rows });
    }
    const overview = await repos.trackedShows.overview(user, undefined, now);
    const got = tracked.map((t) => overview.find((o) => o.showId === t.showId)!.completed);
    expect(got).toEqual(tracked.map((t) => isCompleted(t, watched, now)));
    expect(got).toEqual([true, true, true, true, false, false, false, false]);
  });
});
