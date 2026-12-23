import { sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import type { UserId } from './userId';

/** An Episode of a Release Batch alert, with this User's Watch State. */
export interface BatchEpisode {
  id: number;
  showId: number;
  showName: string;
  season: number;
  number: number;
  name: string | null;
  isSpecial: boolean;
  watched: boolean;
}

/** A User's own alerts, as the bot's buttons read them (the scheduler uses alertQueue.ts). */
export function alertsRepository(db: Db) {
  return {
    /**
     * The Episodes a New Episode Alert of this User covers, in story order;
     * empty for an alert of another User, or one that no longer exists.
     */
    async batch(userId: UserId, alertId: number): Promise<BatchEpisode[]> {
      const rows = await db.all<{
        id: number;
        showId: number;
        showName: string;
        season: number;
        number: number;
        name: string | null;
        isSpecial: number;
        watched: number;
      }>(sql`
        select e.id as "id", e.show_id as "showId", s.name as "showName", e.season as "season",
          e.number as "number", e.name as "name", e.is_special as "isSpecial",
          coalesce(w.watched, 0) as "watched"
        from alerts a
        join alert_episodes ae on ae.alert_id = a.id and ae.user_id = a.user_id
        join episodes e on e.id = ae.episode_id
        join shows s on s.id = e.show_id
        left join watch_states w on w.episode_id = e.id and w.user_id = a.user_id
        where a.id = ${alertId} and a.user_id = ${userId} and a.kind = 'new_episode'
        order by e.season, e.number, e.id`);
      return rows.map((r) => ({ ...r, isSpecial: Boolean(r.isSpecial), watched: r.watched === 1 }));
    },

    /** How many of this User's alerts wait to be sent (Ajustes → Estado del sistema). */
    async pendingCount(userId: UserId): Promise<number> {
      const [row] = await db.all<{ n: number }>(
        sql`select count(*) as n from alerts where user_id = ${userId} and status = 'pending'`,
      );
      return row?.n ?? 0;
    },
  };
}
