import { describeError, envSecrets } from '../../security/redact';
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

/** Consecutive Show failures that mean TVmaze itself is down or changed. */
const MAX_DEFERRED_IN_A_ROW = 2;
const MAX_SKIPPED_IN_A_ROW = 3;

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
    // Consecutive Shows that TVmaze failed for (deferred), or answered
    // unusably for (skipped); any other answer resets both.
    let deferredInARow = 0;
    let skippedInARow = 0;

    for (;;) {
      // The next page and one Show, plus the prelude if not fetched yet.
      const next = {
        fetches: SHOW_COST.fetches + (updated ? 0 : 1),
        queries: SHOW_COST.queries + 1,
      };
      if (!ctx.budget.has(next)) return { cursor: String(after) };
      const page = await candidates.candidates(after, PAGE);
      if (page.length === 0) return { cursor: null };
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
            return { cursor: String(after) };
          }
          refreshed++;
          let fetched: Awaited<ReturnType<typeof catalog.show>> | 'deferred';
          try {
            fetched = await catalog.show(show.tvmazeId);
            deferredInARow = 0;
            skippedInARow = 0;
          } catch (error) {
            fetched = handle(error, show.id);
          }
          if (fetched === 'deferred') {
            // Not marked: the next pass retries it.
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
     * limit stops it here (a failure), resuming at this Show. A problem with
     * this Show alone skips it until 24 h later; any other TVmaze error
     * defers it to the next pass. Either way the others go on, and the run
     * is not a failure: a single Show that keeps failing shows only in the
     * logs. But a pattern means TVmaze is down or changed, and stops the run
     * here as a failure: two deferrals in a row, or three skips in a row.
     */
    function handle(error: unknown, showId: number): undefined | 'deferred' {
      if (budgetCut(error) || error instanceof CatalogRateLimitError) throw error;
      if (error instanceof CatalogDataError) {
        deferredInARow = 0; // TVmaze answered
        if (++skippedInARow >= MAX_SKIPPED_IN_A_ROW) throw error;
        console.warn(
          JSON.stringify({
            catalogRefresh: 'show skipped',
            showId,
            error: describeError(error, envSecrets(ctx.env)),
          }),
        );
        return undefined;
      }
      if (!(error instanceof CatalogUnavailableError)) throw error;
      skippedInARow = 0;
      if (++deferredInARow >= MAX_DEFERRED_IN_A_ROW) throw error;
      console.warn(
        JSON.stringify({
          catalogRefresh: 'show deferred',
          showId,
          error: describeError(error, envSecrets(ctx.env)),
        }),
      );
      return 'deferred';
    }
  },
};
