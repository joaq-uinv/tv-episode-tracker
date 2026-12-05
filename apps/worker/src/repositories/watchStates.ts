import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { episodes, watchStates, WATCH_SOURCES } from '../db/schema';
import type { UserId } from './userId';

export type WatchState = typeof watchStates.$inferSelect;

export interface WatchChange {
  episodeId: number;
  watched: boolean;
  /** When the User made the change (epoch ms); last write wins on this. */
  changedAt: number;
  source: (typeof WATCH_SOURCES)[number];
}

export function watchStatesRepository(db: Db) {
  return {
    async get(userId: UserId, episodeId: number): Promise<WatchState | undefined> {
      const [row] = await db
        .select()
        .from(watchStates)
        .where(and(eq(watchStates.userId, userId), eq(watchStates.episodeId, episodeId)));
      return row;
    },

    listForShow(userId: UserId, showId: number): Promise<WatchState[]> {
      return db
        .select({
          userId: watchStates.userId,
          episodeId: watchStates.episodeId,
          watched: watchStates.watched,
          firstWatchedAt: watchStates.firstWatchedAt,
          changedAt: watchStates.changedAt,
          source: watchStates.source,
        })
        .from(watchStates)
        .innerJoin(episodes, eq(episodes.id, watchStates.episodeId))
        .where(and(eq(watchStates.userId, userId), eq(episodes.showId, showId)));
    },

    /**
     * Applies a change with last-write-wins on changedAt (architecture §7).
     * A change older than, or as old as, the stored one is ignored, so
     * replaying it is a no-op. firstWatchedAt keeps the earliest Watched time.
     */
    async apply(userId: UserId, change: WatchChange): Promise<void> {
      const firstWatchedAt = change.watched ? change.changedAt : null;
      await db
        .insert(watchStates)
        .values({ userId, ...change, firstWatchedAt })
        .onConflictDoUpdate({
          target: [watchStates.userId, watchStates.episodeId],
          set: {
            watched: sql`excluded.watched`,
            changedAt: sql`excluded.changed_at`,
            source: sql`excluded.source`,
            firstWatchedAt: sql`coalesce(min(${watchStates.firstWatchedAt}, excluded.first_watched_at), ${watchStates.firstWatchedAt}, excluded.first_watched_at)`,
          },
          setWhere: sql`excluded.changed_at > ${watchStates.changedAt}`,
        });
    },
  };
}
