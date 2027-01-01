import {
  CatalogDataError,
  CatalogRateLimitError,
  type CatalogProvider,
} from '../../providers/catalog';
import { TraktError, traktClient, type TraktClient, type WatchedShow } from '../../providers/trakt';
import { tvmazeProvider } from '../../providers/tvmaze';
import type { UserId } from '../../repositories';
import { catalogRepository } from '../../repositories/catalog';
import type { TraktAccount } from '../../repositories/trakt';
import type {
  ImportCursor,
  StagedEpisode,
  StagedInput,
  StagedShow,
} from '../../repositories/traktImport';
import { describeError, envSecrets } from '../../security/redact';
import { TokenDecryptError, tokenKeyUsable } from '../../security/tokenCrypto';
import { traktUsers, type TraktUser } from '../../security/traktUsers';
import { REFRESH_WINDOW_MS, traktLinkService } from '../traktLink';
import type { Cost } from './budget';
import type { Step, StepContext } from './dispatcher';

/** Watched Shows per page of the listing (small pages keep each parse cheap). */
export const LIST_LIMIT = 25;
/** Plays per page of a Show's history. */
export const HISTORY_LIMIT = 100;
/**
 * Shows matched (and loaded) per tick: the Owner chose 1–2 for CPU on the
 * free plan (2027-01-01); loading a long Show is the heaviest unit.
 */
export const SHOWS_PER_TICK = 2;
const LIST_PAGES_PER_TICK = 4;
const HISTORY_PAGES_PER_TICK = 4;
/**
 * A Show's match starts only while the tick has made fewer subrequests than
 * this: TVmaze allows about 20 calls per 10 s, shared with `catalogRefresh`
 * earlier in the same tick (up to 17), and a match costs up to 4.
 */
export const TVMAZE_FETCHES_BEFORE_MATCH = 12;
const USERS_PAGE = 50;

const USERS_COST: Cost = { queries: 1 };
/** The account read and the new pair stored (or the account marked). */
const REFRESH_COST: Cost = { fetches: 1, queries: 2 };
/** The import row and the account with its token. */
const LOAD_COST: Cost = { queries: 2 };
/** Activity, a page and activity again at the end; the page saved, the listing closed. */
const LIST_COST: Cost = { fetches: 3, queries: 2 };
/** Two lookups and a Show load; next Show, Show row, the load saved, the match saved, ready. */
const MATCH_COST: Cost = { fetches: 4, queries: 5 };
/** One history page; next Show, the page saved, ready. */
const HISTORY_COST: Cost = { fetches: 1, queries: 3 };

const add = (...costs: Cost[]): Cost => ({
  fetches: costs.reduce((n, c) => n + (c.fetches ?? 0), 0),
  queries: costs.reduce((n, c) => n + (c.queries ?? 0), 0),
});

/** Why a User's import work stopped for this tick. */
type Stop = 'budget' | 'later';

/**
 * The Trakt import (architecture §8, step 8; spec FR-61; ADR 0007), and for
 * now the token refresh of every linked account (ADR 0007: the first unit of
 * a User's Trakt work in a tick), until the push and pull steps exist.
 *
 * For each User with a Trakt account (`security/traktUsers.ts`, by id;
 * accounts `needs_relink` are skipped): refresh a token with at most 2 days
 * left; start the import of an account that never had one and never synced
 * (a first link whose import did not start, or one linked before imports
 * existed); then work on a `running` import:
 * 1. list `/sync/watched/shows` page by page into `trakt_import_shows`,
 *    starting again if Trakt's episode activity or item count changed;
 * 2. for each staged Show, match it in the Catalog (TVmaze lookup by TVDB,
 *    then IMDb id) and load it, at most SHOWS_PER_TICK a tick, then read
 *    its Trakt history for first watched dates;
 * 3. mark it `ready`: the preview, confirmed or cancelled in Ajustes.
 * Writes nothing the User sees. The job cursor is the last User handled.
 */
export const traktImport: Step = {
  name: 'traktImport',
  everyMs: 0,
  unitCost: add(USERS_COST, REFRESH_COST, LOAD_COST, MATCH_COST),
  async run(ctx, cursor) {
    const clientId = ctx.env.TRAKT_CLIENT_ID?.trim();
    const key = ctx.env.TOKEN_ENCRYPTION_KEY;
    if (!clientId || !tokenKeyUsable(key)) return { cursor: null };
    const client = traktClient(clientId, ctx.fetch);
    const link = traktLinkService({ repos: ctx.repos, client, key });
    const catalog = tvmazeProvider(ctx.fetch);
    // The cursor is "<last User handled>|<units this pass>": the count makes
    // each progress call move it, as the dispatcher requires.
    let after = cursor === null ? '' : cursor.slice(0, cursor.lastIndexOf('|'));
    let units = cursor === null ? 0 : Number(cursor.slice(cursor.lastIndexOf('|') + 1)) || 0;
    const here = () => `${after}|${units}`;
    const progress = () => {
      units++;
      ctx.progress(here());
    };

    for (;;) {
      if (!ctx.budget.has(USERS_COST)) return { cursor: here() };
      const users = await traktUsers(ctx.db, after, USERS_PAGE);
      if (users.length === 0) return { cursor: null };
      for (const user of users) {
        const stop = await forUser(user);
        if (stop === 'budget') return { cursor: here() };
        after = user.userId;
        progress();
      }
    }

    /** One User's Trakt work this tick; 'budget' stops the whole run. */
    async function forUser(user: TraktUser): Promise<Stop | undefined> {
      if (user.status !== 'active') return undefined;
      const { userId } = user;
      if (user.expiresAt - ctx.now <= REFRESH_WINDOW_MS) {
        if (!ctx.budget.has(REFRESH_COST)) return 'budget';
        const refreshed = await link.refreshIfDue(userId, ctx.now);
        progress();
        // Marked needs_relink, or a Trakt error to retry next tick.
        if (refreshed === 'needs_relink' || refreshed === 'failed') return undefined;
      }
      let status = user.importStatus;
      if (status === null && user.syncStartedAt === null) {
        if (!ctx.budget.has({ queries: 1 })) return 'budget';
        if (await ctx.repos.traktImport.start(userId, 'import', ctx.now)) status = 'running';
        progress();
      }
      if (status !== 'running') return undefined;
      if (!ctx.budget.has(LOAD_COST)) return 'budget';
      const [imp, account] = await Promise.all([
        ctx.repos.traktImport.get(userId),
        ctx.repos.trakt.account(userId),
      ]);
      if (imp?.status !== 'running' || account?.status !== 'active') return undefined;
      let token: string;
      try {
        token = await link.accessToken(userId, account);
      } catch (error) {
        if (!(error instanceof TokenDecryptError)) throw error;
        await ctx.repos.trakt.markNeedsRelink(userId, account.refreshTokenEnc);
        return undefined;
      }
      try {
        return await importWork(ctx, {
          userId,
          account,
          token,
          client,
          catalog,
          cursor: imp.cursor === null ? null : (JSON.parse(imp.cursor) as ImportCursor),
          passActivitiesAt: imp.passActivitiesAt,
          passItemCount: imp.passItemCount,
          progress,
        });
      } catch (error) {
        if (error instanceof TraktError && error.status === 401) {
          // The token was revoked on Trakt's side: only a new sign-in helps.
          await ctx.repos.trakt.markNeedsRelink(userId, account.refreshTokenEnc);
          return undefined;
        }
        if (error instanceof TraktError && error.status === 429) return 'later';
        throw error;
      }
    }
  },
};

interface ImportInput {
  userId: UserId;
  account: TraktAccount;
  token: string;
  client: TraktClient;
  catalog: CatalogProvider;
  cursor: ImportCursor | null;
  passActivitiesAt: string | null;
  passItemCount: number | null;
  progress: () => void;
}

/** Units of one User's running import, within this tick's caps and budget. */
async function importWork(ctx: StepContext, input: ImportInput): Promise<Stop | undefined> {
  const { userId, token, client, catalog, progress } = input;
  const repo = ctx.repos.traktImport;
  let cursor: ImportCursor = input.cursor ?? { p: 'list', page: 1 };
  let pass = { activityAt: input.passActivitiesAt, itemCount: input.passItemCount };
  let listPages = 0;
  let matches = 0;
  let historyPages = 0;

  for (;;) {
    if (cursor.p === 'list') {
      if (listPages >= LIST_PAGES_PER_TICK) return 'later';
      if (!ctx.budget.has(LIST_COST)) return 'budget';
      const { page } = cursor;
      let first: { activityAt: string | null; itemCount: number | null } | null = null;
      if (page === 1) first = { activityAt: await client.episodeActivity(token), itemCount: null };
      const res = await client.watchedShows(token, page, LIST_LIMIT);
      if (first) {
        first.itemCount = res.itemCount;
        pass = first;
      }
      const last = page >= res.pageCount;
      await repo.saveListPage(userId, {
        first,
        shows: res.items.map(staged),
        next: last ? { p: 'shows' } : { p: 'list', page: page + 1 },
      });
      listPages++;
      if (last) {
        const activityAt = await client.episodeActivity(token);
        const changed =
          activityAt !== pass.activityAt ||
          (res.itemCount !== null && pass.itemCount !== null && res.itemCount !== pass.itemCount);
        if (changed) {
          // Items may have moved between pages: list again from page 1.
          await repo.restartListing(userId);
          cursor = { p: 'list', page: 1 };
        } else {
          await repo.finishListing(userId);
          cursor = { p: 'shows' };
        }
      } else {
        cursor = { p: 'list', page: page + 1 };
      }
      progress();
      continue;
    }

    // The staged Shows.
    if (!ctx.budget.has(HISTORY_COST)) return 'budget';
    const show = await repo.nextShow(userId);
    if (!show) {
      await repo.markReady(userId, ctx.now);
      progress();
      return undefined;
    }
    if (show.match === 'pending') {
      if (matches >= SHOWS_PER_TICK) return 'later';
      if (ctx.budget.used.fetches >= TVMAZE_FETCHES_BEFORE_MATCH) return 'later';
      if (!ctx.budget.has(MATCH_COST)) return 'budget';
      matches++;
      let showId: number | null;
      try {
        showId = await match(ctx, catalog, show);
      } catch (error) {
        // TVmaze asked to slow down: the rest waits for the next tick.
        if (error instanceof CatalogRateLimitError) return 'later';
        throw error;
      }
      await repo.saveMatch(userId, show.traktShowId, showId);
      progress();
      continue;
    }
    // Matched: its history, a page at a time, for first watched dates.
    if (historyPages >= HISTORY_PAGES_PER_TICK) return 'later';
    const page = show.historyPage ?? 1;
    let plays: Awaited<ReturnType<TraktClient['showHistory']>>;
    try {
      plays = await client.showHistory(token, show.traktShowId, page, HISTORY_LIMIT);
    } catch (error) {
      // Trakt no longer knows the Show: keep the watched list's own dates.
      if (!(error instanceof TraktError && error.status === 404)) throw error;
      plays = { items: [], pageCount: page, itemCount: null };
    }
    historyPages++;
    await repo.saveHistory(
      userId,
      show.traktShowId,
      mergePlays(show.watched, plays.items),
      page >= plays.pageCount ? null : page + 1,
    );
    progress();
  }
}

/** A watched Show as staged: each Episode's date starts as Trakt's last watched. */
function staged(show: WatchedShow): StagedInput {
  return {
    traktShowId: show.traktId,
    title: show.title,
    year: show.year,
    externalIds: { tvdb: show.tvdb, imdb: show.imdb, tmdb: show.tmdb },
    watched: show.episodes.map((e) => ({ s: e.season, n: e.number, w: e.lastWatchedAt })),
  };
}

/**
 * Keeps each Episode's earliest instant: a play is never later than the
 * Episode's last watched date, so the minimum over the history's pages is
 * the first watched date. An Episode with plays but missing from the watched
 * list is added.
 */
export function mergePlays(
  watched: StagedEpisode[],
  plays: { season: number; number: number; watchedAt: number }[],
): StagedEpisode[] {
  const byKey = new Map(watched.map((e) => [`${e.s}x${e.n}`, { ...e }]));
  for (const p of plays) {
    const key = `${p.season}x${p.number}`;
    const known = byKey.get(key);
    if (!known) byKey.set(key, { s: p.season, n: p.number, w: p.watchedAt });
    else if (known.w === null || p.watchedAt < known.w) known.w = p.watchedAt;
  }
  return [...byKey.values()];
}

/**
 * The Catalog Show for a Trakt Show, loaded: looked up by TVDB id, then IMDb
 * id (a 404 is no match); null when there is none, or TVmaze answers
 * unusably for it (it is then listed as not matched).
 */
async function match(
  ctx: StepContext,
  catalog: CatalogProvider,
  show: StagedShow,
): Promise<number | null> {
  const { tvdb, imdb } = show.externalIds;
  try {
    let tvmazeId: number | undefined;
    if (tvdb !== null) tvmazeId = await catalog.lookup('thetvdb', String(tvdb));
    if (tvmazeId === undefined && imdb !== null) tvmazeId = await catalog.lookup('imdb', imdb);
    if (tvmazeId === undefined) return null;
    const shows = catalogRepository(ctx.db);
    const row = await shows.showForTvmaze(tvmazeId, show.title);
    if (row.refreshedAt === null) {
      const fetched = await catalog.show(tvmazeId);
      if (!fetched) return null;
      await shows.saveShow(row.id, fetched.show, fetched.episodes, ctx.now);
    }
    return row.id;
  } catch (error) {
    if (!(error instanceof CatalogDataError)) throw error;
    console.warn(
      JSON.stringify({
        traktImport: 'show not matched: catalog answered unusably',
        traktShowId: show.traktShowId,
        error: describeError(error, envSecrets(ctx.env)),
      }),
    );
    return null;
  }
}
