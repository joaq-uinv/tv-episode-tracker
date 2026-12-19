import { and, asc, eq, exists, gt, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { shows, trackedShows } from '../db/schema';

/**
 * The `catalogRefresh` step's one query over a user-owned table without a
 * `UserId` (architecture §5): it asks only whether anyone tracks a Show and
 * returns Catalog fields, never user data. ESLint lets only the scheduler
 * import this module.
 */
export function catalogRefreshRepository(db: Db) {
  return {
    /** Tracked Shows after `afterId`, in id order. */
    candidates(afterId: number, limit: number) {
      return db
        .select({
          id: shows.id,
          tvmazeId: shows.tvmazeId,
          catalogUpdatedAt: shows.catalogUpdatedAt,
          refreshedAt: shows.refreshedAt,
        })
        .from(shows)
        .where(
          and(
            gt(shows.id, afterId),
            exists(
              db
                .select({ one: sql`1` })
                .from(trackedShows)
                .where(eq(trackedShows.showId, shows.id)),
            ),
          ),
        )
        .orderBy(asc(shows.id))
        .limit(limit);
    },
  };
}
