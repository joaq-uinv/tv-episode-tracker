import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import {
  alertEpisodes,
  alerts,
  passkeys,
  recoveryCodes,
  sessions,
  shows,
  syncIssues,
  telegramLinkCodes,
  telegramLinks,
  trackedShows,
  traktAccounts,
  traktImports,
  traktImportShows,
  traktOauthStates,
  traktOutbox,
  users,
  watchStates,
} from '../src/db/schema';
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
    user: await db.select().from(users).where(eq(users.id, b)),
    telegramLinks: await db.select().from(telegramLinks).where(eq(telegramLinks.userId, b)),
    telegramLinkCodes: await db
      .select()
      .from(telegramLinkCodes)
      .where(eq(telegramLinkCodes.userId, b)),
    traktAccounts: await db.select().from(traktAccounts).where(eq(traktAccounts.userId, b)),
    traktOauthStates: await db
      .select()
      .from(traktOauthStates)
      .where(eq(traktOauthStates.userId, b)),
    traktImports: await db.select().from(traktImports).where(eq(traktImports.userId, b)),
    traktImportShows: await db
      .select()
      .from(traktImportShows)
      .where(eq(traktImportShows.userId, b)),
    traktOutbox: await db.select().from(traktOutbox).where(eq(traktOutbox.userId, b)),
    syncIssues: await db.select().from(syncIssues).where(eq(syncIssues.userId, b)),
  };
}

/** Links a Trakt account for `userId` (imports start only for a linked account). */
async function linkTrakt(db: TwoUsers['db'], userId: string) {
  await db.insert(traktAccounts).values({
    userId,
    traktUserUuid: `uuid-${userId}`,
    traktUserSlug: 'a',
    redirectUri: 'r',
    accessTokenEnc: 'x',
    refreshTokenEnc: 'y',
    expiresAt: 1,
  });
}

/** A User created before any other, so neither A nor B is the Owner. */
async function seedEarliestUser(db: TwoUsers['db']) {
  await db
    .insert(users)
    .values({ id: 'user-earliest-owner', displayName: 'Owner', createdAt: -1 })
    .onConflictDoNothing();
}

const cases: IsolationCase[] = [
  {
    covers: 'alerts.batch',
    name: 'does not return the Episodes of B’s alert',
    async run({ db, repos, a, b, episodeIds }) {
      const [alert] = await db
        .insert(alerts)
        .values({ userId: b, kind: 'new_episode', deliverAfter: 0, status: 'sent' })
        .returning({ id: alerts.id });
      await db.insert(alertEpisodes).values(
        episodeIds.map((episodeId) => ({
          alertId: alert!.id,
          userId: b,
          episodeId,
          kind: 'new_episode' as const,
        })),
      );
      expect(await repos.alerts.batch(b, alert!.id)).toHaveLength(2);
      expect(await repos.alerts.batch(a, alert!.id)).toEqual([]);
    },
  },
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
      expect(await repos.passkeys.remove(a, bPasskeyIds[0])).toBe(false);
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
    covers: 'users.updateSettings',
    name: 'changes only A’s own settings',
    async run({ repos, a }) {
      await repos.users.updateSettings(a, { quietStart: '21:00', digestEnabled: false });
      expect(await repos.users.profile(a)).toMatchObject({ quietStart: '21:00' });
    },
  },
  {
    covers: 'telegram.link',
    name: 'does not report B’s Linked Chat',
    async run({ repos, a }) {
      expect(await repos.telegram.link(a)).toBeUndefined();
    },
  },
  {
    covers: 'telegram.replaceLinkCode',
    name: 'voids only A’s own codes',
    async run({ repos, a }) {
      await repos.telegram.replaceLinkCode(a, `a-${a}`, 9e15, 1);
    },
  },
  {
    covers: 'telegram.unlink',
    name: 'does not unlink B’s chat or close B’s pending alerts',
    async run({ db, repos, a, b }) {
      const [alert] = await db
        .insert(alerts)
        .values({ userId: b, kind: 'new_episode', deliverAfter: 0 })
        .returning({ id: alerts.id });
      await repos.telegram.unlink(a, 1);
      const [row] = await db.select().from(alerts).where(eq(alerts.id, alert!.id));
      expect(row).toMatchObject({ status: 'pending', sentAt: null });
    },
  },
  {
    covers: 'trakt.account',
    name: 'does not report B’s Trakt account',
    async run({ repos, a }) {
      expect(await repos.trakt.account(a)).toBeUndefined();
    },
  },
  {
    covers: 'trakt.startSignIn',
    name: 'replaces only A’s own sign-ins',
    async run({ repos, a }) {
      await repos.trakt.startSignIn(a, `a-${a}`, 'v', 9e15);
      expect(await repos.trakt.pendingSignIns(a, 0)).toBe(1);
    },
  },
  {
    covers: 'trakt.takeSignIn',
    name: 'neither answers nor deletes B’s sign-in',
    async run({ repos, a, bTraktStateHash }) {
      expect(await repos.trakt.takeSignIn(a, bTraktStateHash, 0)).toBeUndefined();
    },
  },
  {
    covers: 'trakt.pendingSignIns',
    name: 'does not count B’s sign-ins',
    async run({ repos, a }) {
      expect(await repos.trakt.pendingSignIns(a, 0)).toBe(0);
    },
  },
  {
    covers: 'trakt.insertAccount',
    name: 'links A only, even for B’s Trakt user',
    async run({ repos, a }) {
      const tokens = { accessTokenEnc: 'x', refreshTokenEnc: 'y', expiresAt: 5 };
      const account = { traktUserUuid: 'trakt-uuid-B', traktUserSlug: 's', redirectUri: 'r' };
      expect(await repos.trakt.insertAccount(a, { ...account, ...tokens }, 1)).toBe(true);
    },
  },
  {
    covers: 'trakt.reconnect',
    name: 'does not touch B’s account, even with B’s Trakt user',
    async run({ repos, a }) {
      const update = {
        traktUserSlug: 's',
        redirectUri: 'r',
        accessTokenEnc: 'x',
        refreshTokenEnc: 'y',
        expiresAt: 5,
      };
      expect(await repos.trakt.reconnect(a, 'trakt-uuid-B', update)).toBe(false);
    },
  },
  {
    covers: 'trakt.replaceTokens',
    name: 'does not replace B’s tokens, even given B’s refresh token',
    async run({ repos, a, b }) {
      const tokens = { accessTokenEnc: 'x', refreshTokenEnc: 'y', expiresAt: 5 };
      expect(await repos.trakt.replaceTokens(a, `refresh-${b}`, tokens)).toBe(false);
    },
  },
  {
    covers: 'trakt.markNeedsRelink',
    name: 'does not mark B’s account, even given B’s refresh token',
    async run({ repos, a, b }) {
      expect(await repos.trakt.markNeedsRelink(a, `refresh-${b}`)).toBe(false);
    },
  },
  {
    covers: 'trakt.unlink',
    name: 'deletes neither B’s account nor B’s sign-ins',
    async run({ repos, a }) {
      expect(await repos.trakt.unlink(a)).toBeUndefined();
    },
  },
  {
    covers: 'traktImport.get',
    name: 'does not return B’s import',
    async run({ repos, a }) {
      expect(await repos.traktImport.get(a)).toBeUndefined();
    },
  },
  {
    covers: 'traktImport.start',
    name: 'starts A’s own import, leaving B’s ready one and its staged Shows',
    async run({ db, repos, a }) {
      await linkTrakt(db, a);
      expect(await repos.traktImport.start(a, 'reimport', 1, true)).toBe(true);
      expect(await repos.traktImport.get(a)).toMatchObject({ status: 'running' });
    },
  },
  {
    covers: 'traktImport.saveListPage',
    name: 'stages for A only, even a first page (which clears staged rows)',
    async run({ db, repos, a, bTraktShowId }) {
      await linkTrakt(db, a);
      await repos.traktImport.start(a, 'import', 1);
      const show = {
        traktShowId: bTraktShowId,
        title: 'x',
        year: null,
        externalIds: { tvdb: null, imdb: null, tmdb: null },
        watched: [],
      };
      await repos.traktImport.saveListPage(a, 1, {
        first: { activityAt: 'x', itemCount: 1 },
        shows: [show],
        next: { p: 'shows' },
      });
      expect(await repos.traktImport.nextShow(a)).toMatchObject({ title: 'x' });
    },
  },
  {
    covers: 'traktImport.finishListing',
    name: 'does not touch B’s import',
    async run({ repos, a }) {
      await repos.traktImport.finishListing(a, 5_000);
      expect(await repos.traktImport.get(a)).toBeUndefined();
    },
  },
  {
    covers: 'traktImport.restartListing',
    name: 'deletes none of B’s staged Shows',
    async run({ repos, a }) {
      await repos.traktImport.restartListing(a, 5_000);
    },
  },
  {
    covers: 'traktImport.nextShow',
    name: 'does not return B’s staged Show',
    async run({ repos, a }) {
      expect(await repos.traktImport.nextShow(a)).toBeUndefined();
    },
  },
  {
    covers: 'traktImport.saveMatch',
    name: 'changes neither B’s staged Show nor the Show’s Trakt id',
    async run({ db, repos, a, bTraktShowId, showId }) {
      await repos.traktImport.saveMatch(a, 5_000, bTraktShowId, showId, 9e15);
      await repos.traktImport.saveMatch(a, 5_000, bTraktShowId, null, 9e15);
      const [row] = await db.select({ t: shows.traktId }).from(shows).where(eq(shows.id, showId));
      expect(row?.t).toBeNull();
    },
  },
  {
    covers: 'traktImport.recordShowFailure',
    name: 'neither counts nor settles B’s staged Show',
    async run({ repos, a, bTraktShowId }) {
      for (let i = 0; i < 3; i++) {
        expect(await repos.traktImport.recordShowFailure(a, 5_000, bTraktShowId, 9e15)).toBe(false);
      }
    },
  },
  {
    covers: 'traktImport.saveHistory',
    name: 'does not write B’s staged Episodes',
    async run({ repos, a, bTraktShowId }) {
      await repos.traktImport.saveHistory(
        a,
        5_000,
        bTraktShowId,
        [{ s: 9, n: 9, w: 1 }],
        null,
        9e15,
      );
    },
  },
  {
    covers: 'traktImport.markReady',
    name: 'does not mark B’s import',
    async run({ repos, a }) {
      await repos.traktImport.markReady(a, 5_000, 1);
    },
  },
  {
    covers: 'traktImport.preview',
    name: 'shows none of B’s staged Shows or marks',
    async run({ repos, a }) {
      expect(await repos.traktImport.preview(a)).toEqual({
        matched: [],
        notMatched: [],
        episodesNotMatched: 0,
        toSend: 0,
      });
    },
  },
  {
    covers: 'traktImport.confirm',
    name: 'confirms nothing of B’s ready import',
    async run({ repos, a }) {
      expect(await repos.traktImport.confirm(a, 1)).toBe(false);
    },
  },
  {
    covers: 'traktImport.cancel',
    name: 'does not cancel B’s import',
    async run({ repos, a }) {
      expect(await repos.traktImport.cancel(a)).toBe(false);
    },
  },
  {
    covers: 'traktImport.issues',
    name: 'does not list B’s sync issues',
    async run({ repos, a }) {
      expect(await repos.traktImport.issues(a)).toEqual([]);
    },
  },
  {
    covers: 'users.isOwner',
    name: 'is false for A when another User is the earliest',
    async run({ db, repos, a }) {
      await seedEarliestUser(db);
      expect(await repos.users.isOwner(a)).toBe(false);
    },
  },
  {
    covers: 'alerts.pendingCount',
    name: 'does not count B’s pending alerts',
    async run({ db, repos, a, b }) {
      await db.insert(alerts).values({ userId: b, kind: 'new_episode', deliverAfter: 0 });
      expect(await repos.alerts.pendingCount(a)).toBe(0);
    },
  },
  {
    covers: 'users.unusedRecoveryCodes',
    name: 'does not count B’s recovery codes',
    async run({ repos, a }) {
      expect(await repos.users.unusedRecoveryCodes(a)).toBe(0);
    },
  },
  {
    covers: 'trackedShows.overview',
    name: 'does not list B’s Tracked Shows',
    async run({ repos, a }) {
      expect(await repos.trackedShows.overview(a, undefined, 1e15)).toEqual([]);
    },
  },
  {
    covers: 'trackedShows.backlogEpisodes',
    name: 'does not return B’s Backlog',
    async run({ repos, a }) {
      expect(await repos.trackedShows.backlogEpisodes(a, 1e15, { limit: 50 })).toEqual([]);
    },
  },
  {
    covers: 'trackedShows.showOutline',
    name: 'does not count B’s Watch States',
    async run({ repos, a, showId }) {
      expect(await repos.trackedShows.showOutline(a, showId, 1e15)).toMatchObject({
        aired: 2,
        watched: 0,
      });
    },
  },
  {
    covers: 'trackedShows.seasonEpisodes',
    name: 'does not show B’s Watch States',
    async run({ repos, a, showId }) {
      const eps = await repos.trackedShows.seasonEpisodes(a, showId, 1);
      expect(eps.map((e) => e.watched)).toEqual([false, false]);
    },
  },
  {
    covers: 'trackedShows.upcomingEpisodes',
    name: 'does not return B’s Upcoming',
    async run({ repos, a }) {
      expect(await repos.trackedShows.upcomingEpisodes(a, 0, 1e15)).toEqual([]);
    },
  },
  {
    covers: 'watchStates.applyOps',
    name: 'refuses ops on B’s Show and never writes B’s rows',
    async run({ repos, a, showId, episodeIds }) {
      const ops = [
        { opId: 'x1', episodeId: episodeIds[0], watched: false, changedAt: 99_000 },
        { opId: 'x2', episodeId: episodeIds[1], watched: true, changedAt: 99_000 },
      ];
      expect(
        (await repos.watchStates.applyOps(a, ops, 'app', 99_000)).map((r) => r.result),
      ).toEqual(['not_tracked', 'not_tracked']);
      // Even when A tracks the same Show, only A's rows change.
      await repos.trackedShows.upsert(a, showId, 'watching', 99_000);
      await repos.watchStates.applyOps(a, ops, 'app', 99_000);
      expect(await repos.watchStates.get(a, episodeIds[0])).toMatchObject({ watched: false });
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
    name: 'GET /system/status answers 403 to A when another User is the Owner',
    async run({ db }, cookie) {
      await seedEarliestUser(db);
      const res = await client().call('/system/status', { cookie });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
    },
  },
  {
    name: 'GET /me returns A’s own profile',
    async run(_ctx, cookie) {
      const res = await client().call('/me', { cookie });
      expect(await res.json()).toMatchObject({ displayName: 'A', recoveryCodesLeft: 0 });
    },
  },
  {
    name: 'PATCH /me/settings changes A only, even with a smuggled userId',
    async run({ b }, cookie) {
      const res = await client().call('/me/settings', {
        cookie,
        method: 'PATCH',
        body: { userId: b, digestEnabled: false },
      });
      expect(res.status).toBe(400);
      const ok = await client().call('/me/settings', {
        cookie,
        method: 'PATCH',
        body: { timeZone: 'UTC' },
      });
      expect(await ok.json()).toMatchObject({ displayName: 'A', timeZone: 'UTC' });
    },
  },
  {
    name: 'Telegram: A sees, replaces and unlinks only A’s own link',
    async run(_ctx, cookie) {
      expect(await (await client().call('/telegram/link', { cookie })).json()).toMatchObject({
        linked: false,
      });
      expect((await client().call('/telegram/link-code', { cookie, body: {} })).status).toBe(200);
      expect((await client().call('/telegram/link', { cookie, method: 'DELETE' })).status).toBe(
        204,
      );
    },
  },
  {
    name: 'Trakt: A sees, starts, finishes and unlinks only A’s own link',
    async run({ b }, cookie) {
      const status = await client().call('/trakt/link', { cookie });
      expect(await status.json()).toMatchObject({ linked: false, username: null });
      const start = await client().call('/trakt/oauth/start', { cookie, body: { userId: b } });
      expect(start.status).toBe(200);
      // A state A never started is refused; B's sign-in stays (snapshot).
      const cb = await client().call(`/trakt/oauth/callback?state=${b}&code=c`, { cookie });
      expect(cb.headers.get('Location')).toBe('/ajustes?trakt=expired');
      const del = await client().call('/trakt/link', { cookie, method: 'DELETE' });
      expect(await del.json()).toEqual({ revoked: false });
    },
  },
  {
    name: 'Trakt import: A sees, confirms, cancels and restarts only A’s own import',
    async run(_ctx, cookie) {
      const status = await client().call('/trakt/import', { cookie });
      expect(await status.json()).toMatchObject({ status: 'none', preview: null, issues: [] });
      const confirm = await client().call('/trakt/import/confirm', { cookie, body: {} });
      expect(confirm.status).toBe(409);
      expect((await client().call('/trakt/import', { cookie, method: 'DELETE' })).status).toBe(200);
      // A has no Trakt account: nothing to import from.
      expect((await client().call('/trakt/reimport', { cookie, body: {} })).status).toBe(409);
    },
  },
  {
    name: 'GET /shows lists none of B’s Tracked Shows',
    async run(_ctx, cookie) {
      expect(await (await client().call('/shows', { cookie })).json()).toEqual({ shows: [] });
    },
  },
  {
    name: 'GET /shows/:id shows A’s view of B’s Show (not tracked, nothing Watched)',
    async run({ showId }, cookie) {
      const body = await (
        await client().call(`/shows/${showId}`, { cookie })
      ).json<{
        tracked: unknown;
        seasons: { episodes: { watched: boolean }[] }[];
      }>();
      expect(body.tracked).toBeNull();
      expect(body.seasons.flatMap((s) => s.episodes).some((e) => e.watched)).toBe(false);
    },
  },
  {
    name: 'PUT /shows/:id tracks it for A only',
    async run({ showId }, cookie) {
      const res = await client().call(`/shows/${showId}`, {
        method: 'PUT',
        body: { status: 'dropped' },
        cookie,
      });
      expect(res.status).toBe(200);
    },
  },
  {
    name: 'DELETE /shows/:id leaves B’s Tracked Show and Watch States alone',
    async run({ showId }, cookie) {
      const res = await client().call(`/shows/${showId}`, { method: 'DELETE', cookie });
      expect(res.status).toBe(204);
    },
  },
  {
    name: 'when A tracks the same Show, A’s views ignore B’s Watch States',
    async run({ showId, episodeIds }, cookie) {
      const c = client();
      c.cookie = cookie;
      await c.call(`/shows/${showId}`, { method: 'PUT', body: { status: 'watching' } });
      // B has Episode 1 Watched; for A it is still the Next Episode.
      const list = await (
        await c.call('/shows')
      ).json<{
        shows: { nextEpisodeId: number; unwatched: number }[];
      }>();
      expect(list.shows).toEqual([
        expect.objectContaining({ nextEpisodeId: episodeIds[0], unwatched: 2 }),
      ]);
      const backlog = await (
        await c.call('/backlog')
      ).json<{
        shows: { episodes: { id: number }[] }[];
      }>();
      expect(backlog.shows[0]!.episodes.map((e) => e.id)).toEqual(episodeIds);
      const page = await (
        await c.call(`/backlog?showId=${showId}`)
      ).json<{
        episodes: { id: number }[];
      }>();
      expect(page.episodes.map((e) => e.id)).toEqual(episodeIds);
      const detail = await (
        await c.call(`/shows/${showId}`)
      ).json<{
        seasons: { episodes: { watched: boolean }[] }[];
      }>();
      expect(detail.seasons.flatMap((s) => s.episodes).map((e) => e.watched)).toEqual([
        false,
        false,
      ]);
      // A marks and unmarks; B's rows are checked by the snapshot.
      await c.call('/watch-states', {
        body: {
          ops: [
            { opId: 'a1', episodeId: episodeIds[0], watched: false, changedAt: 99_000 },
            { opId: 'a2', episodeId: episodeIds[1], watched: true, changedAt: 99_000 },
          ],
        },
      });
      await c.call(`/shows/${showId}`, { method: 'DELETE' });
    },
  },
  {
    name: 'GET /backlog and /upcoming are empty for A',
    async run(_ctx, cookie) {
      expect(await (await client().call('/backlog', { cookie })).json()).toEqual({ shows: [] });
      expect(await (await client().call('/upcoming', { cookie })).json()).toEqual({ episodes: [] });
    },
  },
  {
    name: 'POST /watch-states refuses B’s Episodes and ignores a smuggled userId',
    async run({ b, episodeIds }, cookie) {
      const res = await client().call('/watch-states', {
        cookie,
        body: {
          userId: b,
          ops: [
            { opId: 'o1', episodeId: episodeIds[0], watched: false, changedAt: 99_000, userId: b },
          ],
        },
      });
      expect(await res.json()).toEqual({ results: [{ opId: 'o1', result: 'not_tracked' }] });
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
