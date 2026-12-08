import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { trackedShows, watchStates } from '../src/db/schema';
import { createRepositories } from '../src/repositories';
import type { WatchChange } from '../src/repositories/watchStates';
import { seedTwoUsers, type TwoUsers } from './fixtures';

/**
 * Isolation suite (spec NFR-3, architecture §5): every read and write that
 * User A can trigger is run against User B's data, and must neither return
 * nor change it. Each case names the repository method it covers; the
 * completeness test below fails when a method has no case. Endpoints and bot
 * actions join this suite in Phase 1.
 */
interface IsolationCase {
  covers: string;
  name: string;
  run: (ctx: TwoUsers) => Promise<void>;
}

/** All of B's user-owned rows, read without going through the repositories. */
async function snapshotB({ db, b }: TwoUsers) {
  return {
    trackedShows: await db.select().from(trackedShows).where(eq(trackedShows.userId, b)),
    watchStates: await db.select().from(watchStates).where(eq(watchStates.userId, b)),
  };
}

const cases: IsolationCase[] = [
  {
    covers: 'trackedShows.list',
    name: 'does not return B’s Tracked Shows',
    async run({ repos, a }) {
      expect(await repos.trackedShows.list(a)).toEqual([]);
    },
  },
  {
    covers: 'trackedShows.get',
    name: 'does not return B’s Tracked Show',
    async run({ repos, a, showId }) {
      expect(await repos.trackedShows.get(a, showId)).toBeUndefined();
    },
  },
  {
    covers: 'trackedShows.upsert',
    name: 'by A leaves B’s Tracked Show alone',
    async run({ repos, a, showId }) {
      await repos.trackedShows.upsert(a, showId, 'dropped', 20_000);
      expect(await repos.trackedShows.get(a, showId)).toMatchObject({ status: 'dropped' });
    },
  },
  {
    covers: 'trackedShows.remove',
    name: 'by A does not untrack B',
    async run({ repos, a, showId }) {
      await repos.trackedShows.remove(a, showId);
    },
  },
  {
    covers: 'watchStates.get',
    name: 'does not return B’s Watch State',
    async run({ repos, a, episodeIds }) {
      expect(await repos.watchStates.get(a, episodeIds[0])).toBeUndefined();
    },
  },
  {
    covers: 'watchStates.listForShow',
    name: 'does not return B’s Watch States',
    async run({ repos, a, showId }) {
      expect(await repos.watchStates.listForShow(a, showId)).toEqual([]);
    },
  },
  {
    covers: 'watchStates.apply',
    name: 'by A leaves B’s Watch States alone',
    async run({ repos, a, episodeIds }) {
      await repos.watchStates.apply(a, {
        episodeId: episodeIds[0],
        watched: false,
        changedAt: 99_000,
        source: 'app',
      });
      await repos.watchStates.apply(a, {
        episodeId: episodeIds[1],
        watched: true,
        changedAt: 99_000,
        source: 'app',
      });
    },
  },
  {
    covers: 'watchStates.apply',
    name: 'ignores a smuggled userId field in the change',
    async run({ repos, a, b, episodeIds }) {
      const smuggled = {
        episodeId: episodeIds[0],
        watched: false,
        changedAt: 99_000,
        source: 'app',
        userId: b,
      } as WatchChange;
      await repos.watchStates.apply(a, smuggled);
      expect(await repos.watchStates.get(a, episodeIds[0])).toMatchObject({ watched: false });
    },
  },
];

describe('User isolation', () => {
  it.each(cases)('$covers $name', async ({ run }) => {
    const ctx = await seedTwoUsers();
    const before = await snapshotB(ctx);
    await run(ctx);
    expect(await snapshotB(ctx)).toEqual(before);
  });

  it('has a case for every repository method', () => {
    const repos = createRepositories(createDb(env.DB));
    const methods = Object.entries(repos).flatMap(([repo, methodsOf]) =>
      Object.keys(methodsOf).map((method) => `${repo}.${method}`),
    );
    const covered = new Set(cases.map((c) => c.covers));
    expect(methods.filter((m) => !covered.has(m))).toEqual([]);
  });
});
