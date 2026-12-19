import {
  CatalogDataError,
  CatalogRateLimitError,
  CatalogUnavailableError,
} from '../../providers/catalog';
import { tvmazeProvider } from '../../providers/tvmaze';
import { catalogRepository } from '../../repositories/catalog';
import { catalogRefreshRepository } from '../../repositories/catalogRefresh';
import { budgetCut, type Step } from './dispatcher';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Candidates read per query. */
const PAGE = 50;
/**
 * Shows refreshed per tick: two TVmaze calls each, plus the updates list,
 * stays under TVmaze's ~20 calls per 10 s (architecture §11).
 */
export const MAX_SHOWS_PER_TICK = 8;

/** One refreshed Show: its Show and Episode list, then one D1 batch. */
const SHOW_COST = { fetches: 2, queries: 1 };

/**
 * Hourly refresh of tracked Shows from the Catalog (architecture §8): a
 * tracked Show is refreshed when TVmaze lists it as updated since our copy,
 * or when it was last refreshed 24 h ago. Shows are walked in id order; the
 * cursor is the last Show id handled. Each tick of a pass fetches TVmaze's
 * list of Shows updated in the last day (the prelude) before its first
 * candidate; with no tracked Show left it fetches nothing. Changes of
 * an Episode's air instant are recorded in `episode_air_history`.
 */
export const catalogRefresh: Step = {
  name: 'catalogRefresh',
  everyMs: HOUR_MS,
  // The prelude (the updates list) plus one candidate page and one Show.
  unitCost: { fetches: 1 + SHOW_COST.fetches, queries: 1 + SHOW_COST.queries },
  async run(ctx, cursor) {
    const catalog = tvmazeProvider(ctx.fetch);
    const repo = catalogRepository(ctx.db);
    const candidates = catalogRefreshRepository(ctx.db);
    let updated: Map<number, number> | undefined;
    let after = cursor === null ? 0 : Number(cursor);
    let refreshed = 0;
    // Shows left for the next pass after a TVmaze error, and the last error.
    let deferred = 0;
    let inARow = 0;
    let lastError: unknown;

    // Ends the run; if a Show was deferred, as a failure (so it counts
    // towards the self-alert), resuming after the last Show handled.
    const finish = (next: string | null) => {
      if (deferred > 0) {
        throw new Error(`${deferred} Show(s) deferred after TVmaze errors`, { cause: lastError });
      }
      return { cursor: next };
    };

    for (;;) {
      // The next page and one Show, plus the prelude if not fetched yet.
      const next = {
        fetches: SHOW_COST.fetches + (updated ? 0 : 1),
        queries: SHOW_COST.queries + 1,
      };
      if (!ctx.budget.has(next)) return finish(String(after));
      const page = await candidates.candidates(after, PAGE);
      if (page.length === 0) return finish(null);
      // Fetched once a tick, and only when there is a Show to check.
      updated ??= await catalog.updatedShows('day');
      for (const show of page) {
        const changedAt = updated.get(show.tvmazeId);
        const due =
          show.refreshedAt === null ||
          show.refreshedAt <= ctx.now - DAY_MS ||
          // Without TVmaze's own change time, compare with our last refresh.
          (changedAt !== undefined && changedAt > (show.catalogUpdatedAt ?? show.refreshedAt));
        if (due) {
          if (refreshed >= MAX_SHOWS_PER_TICK || !ctx.budget.has(SHOW_COST)) {
            return finish(String(after));
          }
          refreshed++;
          let fetched: Awaited<ReturnType<typeof catalog.show>> | 'deferred';
          try {
            fetched = await catalog.show(show.tvmazeId);
            inARow = 0;
          } catch (error) {
            fetched = handle(error, show.id);
          }
          if (fetched === 'deferred') {
            deferred++;
          } else if (fetched) {
            await repo.saveShow(show.id, fetched.show, fetched.episodes, ctx.now);
          } else if (show.refreshedAt !== null) {
            // Gone from TVmaze, or unusable for this Show: keep our copy and
            // look again in 24 h. A Show never loaded stays unloaded, so
            // tracking still loads it on demand.
            await repo.markRefreshed(show.id, ctx.now, changedAt);
          }
        }
        after = show.id;
        ctx.progress(String(after));
      }
    }

    /**
     * What a failed Show fetch means for the run. A budget cut or a rate
     * limit stops it here, resuming at this Show. A problem with this Show
     * alone skips it until 24 h later. Any other TVmaze error defers this
     * Show to the next pass and lets the others go on, unless the previous
     * Show failed the same way: then TVmaze is down, and the run stops here.
     */
    function handle(error: unknown, showId: number): undefined | 'deferred' {
      if (budgetCut(error, ctx.budget) || error instanceof CatalogRateLimitError) throw error;
      if (error instanceof CatalogDataError) {
        console.warn(
          JSON.stringify({ catalogRefresh: 'show skipped', showId, error: error.message }),
        );
        return undefined;
      }
      if (!(error instanceof CatalogUnavailableError) || ++inARow >= 2) throw error;
      lastError = error;
      console.warn(
        JSON.stringify({ catalogRefresh: 'show deferred', showId, error: error.message }),
      );
      return 'deferred';
    }
  },
};
