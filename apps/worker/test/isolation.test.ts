import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { passkeys, recoveryCodes, sessions, trackedShows, watchStates } from '../src/db/schema';
import { createRepositories } from '../src/repositories';
import { createSession, SESSION_COOKIE } from '../src/security/sessions';
import type { WatchChange } from '../src/repositories/watchStates';
import { seedTwoUsers, type TwoUsers } from './fixtures';
import { client } from './http';

/**
 * Isolation suite (spec NFR-3, architecture §5): every read and write that
 * User A can trigger is run against User B's data, and must neither return
 * nor change it. Each case names the repository method it covers; the
 * completeness test below fails when a method has no case. The HTTP cases
 * call each authenticated endpoint as A, aimed at B's entities.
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
    passkeys: await db.select().from(passkeys).where(eq(passkeys.userId, b)),
    recoveryCodes: await db.select().from(recoveryCodes).where(eq(recoveryCodes.userId, b)),
    sessions: await db.select().from(sessions).where(eq(sessions.userId, b)),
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
  {
    covers: 'passkeys.list',
    name: 'does not return B’s passkeys',
    async run({ repos, a }) {
      expect(await repos.passkeys.list(a)).toEqual([]);
    },
  },
  {
    covers: 'passkeys.credentialIds',
    name: 'does not return B’s credential ids',
    async run({ repos, a }) {
      expect(await repos.passkeys.credentialIds(a)).toEqual([]);
    },
  },
  {
    covers: 'passkeys.remove',
    name: 'by A does not revoke B’s passkey',
    async run({ repos, a, bPasskeyIds }) {
      expect(await repos.passkeys.remove(a, bPasskeyIds[0])).toBe('not_found');
    },
  },
  {
    covers: 'users.profile',
    name: 'returns only A’s own profile',
    async run({ repos, a }) {
      expect(await repos.users.profile(a)).toMatchObject({ displayName: 'A' });
    },
  },
  {
    covers: 'users.unusedRecoveryCodes',
    name: 'does not count B’s recovery codes',
    async run({ repos, a }) {
      expect(await repos.users.unusedRecoveryCodes(a)).toBe(0);
    },
  },
];

/** Authenticated endpoints, called as A against B's entities. */
const httpCases: { name: string; run: (ctx: TwoUsers, cookie: string) => Promise<void> }[] = [
  {
    name: 'GET /auth/passkeys lists none of B’s passkeys',
    async run(_ctx, cookie) {
      const res = await client().call('/auth/passkeys', { cookie });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ passkeys: [] });
    },
  },
  {
    name: 'DELETE /auth/passkeys/:id answers 404 for B’s passkey',
    async run({ bPasskeyIds }, cookie) {
      const res = await client().call(`/auth/passkeys/${bPasskeyIds[0]}`, {
        method: 'DELETE',
        cookie,
      });
      expect(res.status).toBe(404);
    },
  },
  {
    name: 'GET /me returns A’s own profile',
    async run(_ctx, cookie) {
      const res = await client().call('/me', { cookie });
      expect(await res.json()).toMatchObject({ displayName: 'A', recoveryCodesLeft: 0 });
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

  it.each(httpCases)('HTTP: $name', async ({ run }) => {
    const ctx = await seedTwoUsers();
    const token = await createSession(ctx.db, ctx.a, undefined, Date.now());
    const before = await snapshotB(ctx);
    await run(ctx, `${SESSION_COOKIE}=${token}`);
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
