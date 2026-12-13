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

/** One client operation (architecture §7): explicit target state, never a toggle. */
export interface WatchOp {
  opId: string;
  episodeId: number;
  watched: boolean;
  changedAt: number;
}

export type WatchOpResult = 'applied' | 'duplicate' | 'not_tracked';

/** The last-write-wins merge of apply(), in plain SQL for applyOps() (architecture §7). */
const LWW_SET = `
  watched = case when excluded.changed_at > watch_states.changed_at
    then excluded.watched else watch_states.watched end,
  source = case when excluded.changed_at > watch_states.changed_at
    then excluded.source else watch_states.source end,
  changed_at = max(excluded.changed_at, watch_states.changed_at),
  first_watched_at = coalesce(min(watch_states.first_watched_at, excluded.first_watched_at),
    watch_states.first_watched_at, excluded.first_watched_at)`;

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
     * A change older than, or as old as, the stored one leaves watched,
     * changedAt and source alone, so replaying it is a no-op. firstWatchedAt
     * always keeps the earliest Watched time seen, even from a change that
     * loses on changedAt (e.g. an older Trakt play arriving late).
     */
    async apply(userId: UserId, change: WatchChange): Promise<void> {
      const { episodeId, watched, changedAt, source } = change;
      const newer = sql`excluded.changed_at > ${watchStates.changedAt}`;
      await db
        .insert(watchStates)
        .values({
          userId,
          episodeId,
          watched,
          changedAt,
          source,
          firstWatchedAt: watched ? changedAt : null,
        })
        .onConflictDoUpdate({
          target: [watchStates.userId, watchStates.episodeId],
          set: {
            watched: sql`case when ${newer} then excluded.watched else ${watchStates.watched} end`,
            source: sql`case when ${newer} then excluded.source else ${watchStates.source} end`,
            changedAt: sql`max(excluded.changed_at, ${watchStates.changedAt})`,
            firstWatchedAt: sql`coalesce(min(${watchStates.firstWatchedAt}, excluded.first_watched_at), ${watchStates.firstWatchedAt}, excluded.first_watched_at)`,
          },
        });
    },

    /**
     * Applies a batch of client operations (POST /watch-states). An op whose
     * opId this User already sent is skipped; an op for an Episode of a Show
     * the User does not track is refused (CONTEXT.md: Users mark Episodes
     * only for Shows they track). The Watch State upsert and the applied_ops
     * record are one transaction, and both re-check those two conditions in
     * SQL, so a retry or a concurrent duplicate cannot apply an op twice or
     * record one that was not applied. The per-op results are read just
     * before and only describe the outcome.
     */
    async applyOps(
      userId: UserId,
      ops: WatchOp[],
      source: WatchChange['source'],
      now: number,
    ): Promise<{ opId: string; result: WatchOpResult }[]> {
      // The first op with a given opId wins; later copies are duplicates.
      const seen = new Set<string>();
      const unique = ops.filter((op) => !seen.has(op.opId) && seen.add(op.opId));
      const payload = JSON.stringify(
        unique.map((op) => ({
          o: op.opId,
          e: op.episodeId,
          w: op.watched ? 1 : 0,
          c: op.changedAt,
        })),
      );
      const d1 = db.$client;
      const fresh = `from json_each(?2) j
        join episodes e on e.id = j.value ->> 'e'
        join tracked_shows ts on ts.show_id = e.show_id and ts.user_id = ?1
        where not exists (select 1 from applied_ops a
          where a.user_id = ?1 and a.op_id = j.value ->> 'o')`;

      const [applied, tracked] = await Promise.all([
        d1
          .prepare(
            `select a.op_id as opId from json_each(?2) j
             join applied_ops a on a.user_id = ?1 and a.op_id = j.value ->> 'o'`,
          )
          .bind(userId, payload)
          .all<{ opId: string }>(),
        d1
          .prepare(
            `select distinct e.id as episodeId from json_each(?2) j
             join episodes e on e.id = j.value ->> 'e'
             join tracked_shows ts on ts.show_id = e.show_id and ts.user_id = ?1`,
          )
          .bind(userId, payload)
          .all<{ episodeId: number }>(),
      ]);

      await d1.batch([
        d1
          .prepare(
            `insert into watch_states
               (user_id, episode_id, watched, first_watched_at, changed_at, source)
             select ?1, e.id, j.value ->> 'w',
               case when j.value ->> 'w' = 1 then j.value ->> 'c' end, j.value ->> 'c', ?3
             ${fresh}
             order by j.key
             on conflict (user_id, episode_id) do update set ${LWW_SET}`,
          )
          .bind(userId, payload, source),
        d1
          .prepare(
            `insert into applied_ops (user_id, op_id, applied_at)
             select ?1, j.value ->> 'o', ?3 ${fresh}
             on conflict do nothing`,
          )
          .bind(userId, payload, now),
      ]);

      const already = new Set(applied.results.map((r) => r.opId));
      const trackedIds = new Set(tracked.results.map((r) => r.episodeId));
      const firstIndex = new Map<string, WatchOp>();
      for (const op of ops) if (!firstIndex.has(op.opId)) firstIndex.set(op.opId, op);
      return ops.map((op) => ({
        opId: op.opId,
        result:
          firstIndex.get(op.opId) !== op || already.has(op.opId)
            ? 'duplicate'
            : trackedIds.has(op.episodeId)
              ? 'applied'
              : 'not_tracked',
      }));
    },
  };
}
