/**
 * The alert queue across all Users, for the `detectAired` and
 * `deliverAlerts` steps (architecture §8). Like `catalogRefresh.ts` and
 * `housekeeping.ts`, a scheduler-only exception to "every user-owned query
 * takes a UserId" (architecture §5): detection finds which Users to alert
 * about an Episode, and delivery reads the alerts that are due and the chat
 * each one goes to. ESLint lets only `services/scheduler/` import it.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * An Episode counts as Aired in the window `(lo, hi]` when its instant is in
 * it, or when a Catalog refresh moved it into the past from the future or
 * from no date (so an Episode dated late, or moved earlier than the window,
 * is still announced), unless that instant is over a week older than the
 * change. Specials never alert (spec FR-23).
 *
 * Changes are taken from `[lo, hi)`, not `(lo, hi]`: a refresh stamps them
 * with its tick time, and `catalogRefresh` runs after `detectAired` in a
 * tick, so a change stamped with the tick time `hi` may come after this
 * window closed; the next window, from `lo = hi`, takes it. Consecutive
 * windows still cover every instant once.
 */
const IN_WINDOW = `
  e.is_special = 0 and e.aired_at is not null and e.aired_at <= ?2 and (
    e.aired_at > ?1 or e.id in (
      select h.episode_id from episode_air_history h
      where h.detected_at >= ?1 and h.detected_at < ?2
        and (h.previous_aired_at is null or h.previous_aired_at > ?1)
        and h.new_aired_at > h.detected_at - ${7 * DAY_MS}
    )
  )`;

/** A Release Batch: a Show's Episodes Airing at one instant (spec FR-31). */
export interface BatchKey {
  showId: number;
  airedAt: number;
}

export interface AiredRow extends BatchKey {
  episodeId: number;
  /** A User to alert, or null when nobody is (the row only moves the cursor). */
  userId: string | null;
  timeZone: string | null;
  quietStart: string | null;
  quietEnd: string | null;
}

export interface NewAlert {
  userId: string;
  deliverAfter: number;
  episodeIds: number[];
}

export interface DueAlert {
  id: number;
  /** Earlier tries that Telegram failed for, for the backoff. */
  attempts: number;
  /** The User's Linked Chat. */
  chatId: number;
  /** The User's Quiet Hours, applied again when a send is retried later. */
  timeZone: string;
  quietStart: string;
  quietEnd: string;
}

export interface AlertEpisode {
  alertId: number;
  id: number;
  showId: number;
  showName: string;
  season: number;
  number: number;
  name: string | null;
  isSpecial: boolean;
  /** Null, or later than the alert's delivery, when a refresh has moved it since. */
  airedAt: number | null;
  airPrecision: 'exact' | 'date' | 'none';
}

export function alertQueueRepository(d1: D1Database) {
  return {
    /**
     * The next `limit` Release Batches Aired in `(lo, hi]`, after `after` in
     * (Show id, instant) order, with each User to alert about each Episode:
     * Users with a Linked Chat who track the Show as Watching, have not
     * Watched the Episode (FR-37) and were not alerted about it yet. A whole
     * Batch is always on one page.
     */
    async airedBatches(
      lo: number,
      hi: number,
      after: BatchKey | null,
      limit: number,
    ): Promise<AiredRow[]> {
      const { results } = await d1
        .prepare(
          `with batches as (
             select distinct e.show_id, e.aired_at from episodes e
             where ${IN_WINDOW} and (e.show_id, e.aired_at) > (?3, ?4)
             order by e.show_id, e.aired_at limit ?5
           )
           select e.id as episodeId, e.show_id as showId, e.aired_at as airedAt,
             t.user_id as userId, u.time_zone as timeZone,
             u.quiet_start as quietStart, u.quiet_end as quietEnd
           from batches b
           join episodes e on e.show_id = b.show_id and e.aired_at = b.aired_at and ${IN_WINDOW}
           left join tracked_shows t on t.show_id = e.show_id and t.status = 'watching'
             and exists (select 1 from telegram_links l where l.user_id = t.user_id)
             and not exists (select 1 from watch_states w
               where w.user_id = t.user_id and w.episode_id = e.id and w.watched = 1)
             and not exists (select 1 from alert_episodes a
               where a.user_id = t.user_id and a.episode_id = e.id and a.kind = 'new_episode')
           left join users u on u.id = t.user_id
           order by e.show_id, e.aired_at, e.id`,
        )
        .bind(lo, hi, after?.showId ?? 0, after?.airedAt ?? 0, limit)
        .all<AiredRow>();
      return results;
    },

    /**
     * Creates one pending New Episode Alert per entry, in one D1 batch (one
     * transaction). An Episode the User was already alerted about is left
     * out by the unique index, and an alert left with no Episode is removed,
     * so a redone unit creates nothing twice.
     */
    async createNewEpisodeAlerts(alerts: NewAlert[]): Promise<void> {
      if (alerts.length === 0) return;
      await d1.batch(
        alerts.flatMap((a) => [
          d1
            .prepare(
              `insert into alerts (user_id, kind, deliver_after) values (?1, 'new_episode', ?2)`,
            )
            .bind(a.userId, a.deliverAfter),
          // The alert just inserted has the highest id: AUTOINCREMENT, and a D1 batch is
          // one transaction with a single writer. Do not copy this outside a batch.
          d1
            .prepare(
              `insert into alert_episodes (alert_id, user_id, episode_id, kind)
               select (select max(id) from alerts), ?1, j.value, 'new_episode'
               from json_each(?2) j where true
               on conflict do nothing`,
            )
            .bind(a.userId, JSON.stringify(a.episodeIds)),
          d1.prepare(
            `delete from alerts where id = (select max(id) from alerts)
             and not exists (select 1 from alert_episodes ae where ae.alert_id = alerts.id)`,
          ),
        ]),
      );
    },

    /**
     * Pending New Episode Alerts due at `now`, oldest first, each with its own User's
     * Linked Chat; leaves out the chats in `skipChats`. An alert of a User
     * with no Linked Chat is not due: it waits for one.
     */
    async due(now: number, limit: number, skipChats: number[] = []): Promise<DueAlert[]> {
      const { results } = await d1
        .prepare(
          `select a.id, a.attempts, l.chat_id as chatId, u.time_zone as timeZone,
             u.quiet_start as quietStart, u.quiet_end as quietEnd
           from alerts a
           join users u on u.id = a.user_id
           join telegram_links l on l.user_id = a.user_id
           where a.status = 'pending' and a.kind = 'new_episode' and a.deliver_after <= ?1
             and l.chat_id not in (select value from json_each(?3))
           order by a.deliver_after, a.id limit ?2`,
        )
        .bind(now, limit, JSON.stringify(skipChats))
        .all<DueAlert>();
      return results;
    },

    /**
     * The Episodes of these alerts still worth announcing: of Shows the User
     * still tracks as Watching, and not Watched since (FR-37). Story order.
     */
    async episodes(alertIds: number[]): Promise<AlertEpisode[]> {
      if (alertIds.length === 0) return [];
      const { results } = await d1
        .prepare(
          `select ae.alert_id as alertId, e.id, e.show_id as showId, s.name as showName,
             e.season, e.number, e.name, e.is_special as isSpecial,
             e.aired_at as airedAt, e.air_precision as airPrecision
           from alert_episodes ae
           join episodes e on e.id = ae.episode_id
           join shows s on s.id = e.show_id
           where ae.alert_id in (select value from json_each(?1))
             and exists (select 1 from tracked_shows t
               where t.user_id = ae.user_id and t.show_id = e.show_id and t.status = 'watching')
             and not exists (select 1 from watch_states w
               where w.user_id = ae.user_id and w.episode_id = e.id and w.watched = 1)
           order by ae.alert_id, e.season, e.number, e.id`,
        )
        .bind(JSON.stringify(alertIds))
        .all<Omit<AlertEpisode, 'isSpecial'> & { isSpecial: number }>();
      return results.map((r) => ({ ...r, isSpecial: r.isSpecial === 1 }));
    },

    /**
     * Takes Episodes out of an alert, so they can be alerted again: a refresh
     * moved them back to the future, or to no date, before it was sent.
     */
    async release(alertId: number, episodeIds: number[]): Promise<void> {
      await d1
        .prepare(
          `delete from alert_episodes
           where alert_id = ?1 and episode_id in (select value from json_each(?2))`,
        )
        .bind(alertId, JSON.stringify(episodeIds))
        .run();
    },

    /** Records the outcome of one alert: sent (with the message, if one was sent) or failed. */
    async finish(
      id: number,
      status: 'sent' | 'failed',
      now: number,
      messageId: number | null,
    ): Promise<void> {
      await d1
        .prepare(
          `update alerts set status = ?2, attempts = attempts + 1,
             sent_at = case when ?2 = 'sent' then ?3 end, external_message_id = ?4
           where id = ?1`,
        )
        .bind(id, status, now, messageId)
        .run();
    },

    /** Leaves an alert pending, to be tried again at `retryAt`. */
    async retryLater(id: number, retryAt: number): Promise<void> {
      await d1
        .prepare(`update alerts set attempts = attempts + 1, deliver_after = ?2 where id = ?1`)
        .bind(id, retryAt)
        .run();
    },
  };
}
