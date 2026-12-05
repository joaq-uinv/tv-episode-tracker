import { describe, expect, it } from 'vitest';
import { seedTwoUsers, type TwoUsers } from './fixtures';

/**
 * Isolation suite (spec NFR-3, architecture §5): every read and write that
 * User A can trigger is run against User B's data, and must neither return
 * nor change it. Add a case for every new repository method, endpoint and
 * bot action.
 */
interface IsolationCase {
  name: string;
  run(ctx: TwoUsers): Promise<void>;
}

async function expectBUnchanged({ repos, b, showId, episodeIds }: TwoUsers) {
  expect(await repos.trackedShows.get(b, showId)).toMatchObject({ status: 'watching' });
  expect(await repos.watchStates.get(b, episodeIds[0])).toMatchObject({ watched: true });
  expect(await repos.watchStates.get(b, episodeIds[1])).toBeUndefined();
}

const cases: IsolationCase[] = [
  {
    name: 'trackedShows.list does not return B’s Tracked Shows',
    async run({ repos, a }) {
      expect(await repos.trackedShows.list(a)).toEqual([]);
    },
  },
  {
    name: 'trackedShows.get does not return B’s Tracked Show',
    async run({ repos, a, showId }) {
      expect(await repos.trackedShows.get(a, showId)).toBeUndefined();
    },
  },
  {
    name: 'trackedShows.upsert by A leaves B’s Show Status alone',
    async run({ repos, a, showId }) {
      await repos.trackedShows.upsert(a, showId, 'dropped', 20_000);
      expect(await repos.trackedShows.get(a, showId)).toMatchObject({ status: 'dropped' });
    },
  },
  {
    name: 'trackedShows.remove by A does not untrack B',
    async run({ repos, a, showId }) {
      await repos.trackedShows.remove(a, showId);
    },
  },
  {
    name: 'watchStates.get does not return B’s Watch State',
    async run({ repos, a, episodeIds }) {
      expect(await repos.watchStates.get(a, episodeIds[0])).toBeUndefined();
    },
  },
  {
    name: 'watchStates.listForShow does not return B’s Watch States',
    async run({ repos, a, showId }) {
      expect(await repos.watchStates.listForShow(a, showId)).toEqual([]);
    },
  },
  {
    name: 'watchStates.apply by A leaves B’s Watch States alone',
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
];

describe('User isolation', () => {
  it.each(cases)('$name', async ({ run }) => {
    const ctx = await seedTwoUsers();
    await run(ctx);
    await expectBUnchanged(ctx);
  });
});
