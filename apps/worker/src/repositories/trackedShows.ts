import { and, eq } from 'drizzle-orm';
import type { ShowStatus } from '@tet/shared';
import type { Db } from '../db/client';
import { trackedShows } from '../db/schema';
import type { UserId } from './userId';

export type TrackedShow = typeof trackedShows.$inferSelect;

export function trackedShowsRepository(db: Db) {
  const owned = (userId: UserId, showId: number) =>
    and(eq(trackedShows.userId, userId), eq(trackedShows.showId, showId));

  return {
    list(userId: UserId): Promise<TrackedShow[]> {
      return db.select().from(trackedShows).where(eq(trackedShows.userId, userId));
    },

    async get(userId: UserId, showId: number): Promise<TrackedShow | undefined> {
      const [row] = await db.select().from(trackedShows).where(owned(userId, showId));
      return row;
    },

    /** Idempotent: the same call twice leaves the same state. */
    async upsert(userId: UserId, showId: number, status: ShowStatus, now: number): Promise<void> {
      await db
        .insert(trackedShows)
        .values({ userId, showId, status, addedAt: now, statusChangedAt: now })
        .onConflictDoUpdate({
          target: [trackedShows.userId, trackedShows.showId],
          set: { status, statusChangedAt: now },
        });
    },

    async remove(userId: UserId, showId: number): Promise<void> {
      await db.delete(trackedShows).where(owned(userId, showId));
    },
  };
}
