/**
 * The alert queue across all Users, for the `detectAired`,
 * `detectPostponed`, `weeklyDigest` and `deliverAlerts` steps (architecture §8). Like `catalogRefresh.ts` and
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

/** A move later than this is a postponement; a smaller one is a correction. */
export const POSTPONED_BY_MS = 60 * 60 * 1000;

/**
 * Episodes a Catalog refresh in `[lo, hi)` (stamped like `IN_WINDOW`'s
 * changes) moved from a known instant, whose instant now is at least an hour
 * later than that one and has not come by `hi`, with the latest such change.
 * Never a Special, never a row from no date. Comparing with the instant now,
 * not the row's new one, makes a postponement taken back a correction.
 * Driven by the history's `detected_at` index, so a quiet tick reads nothing.
 */
const POSTPONED = `
  select e.id as episode_id, e.show_id, max(h.detected_at) as detected_at
  from episode_air_history h
  join episodes e on e.id = h.episode_id
  where h.detected_at >= ?1 and h.detected_at < ?2 and h.previous_aired_at is not null
    and e.is_special = 0 and e.aired_at > ?2
    and e.aired_at >= h.previous_aired_at + ${POSTPONED_BY_MS}
  group by e.id`;

/**
 * The User `t.user_id` was alerted about Episode `e` at its instant now: a New
 * Episode Alert for it is pending, failed, or was sent at or after that
 * instant, or sent before it with a message and no Postponement Notice made
 * since. So an Episode postponed after its alert is alerted again when it
 * Airs at its new instant (FR-30), but not when the postponement is undone
 * back to an instant already out when it was alerted, nor after a mere
 * correction. An alert closed without a message (as by an unlink) before the
 * Episode's instant now told the User nothing: the Episode is alerted when it
 * Airs then.
 */
const ALERTED = `
  select 1 from alert_episodes a join alerts aa on aa.id = a.alert_id
  where a.user_id = t.user_id and a.episode_id = e.id and a.kind = 'new_episode'
    and not (aa.status = 'sent' and aa.sent_at < e.aired_at and (
      aa.external_message_id is null or exists (
        select 1 from alert_episodes p join alerts pa on pa.id = p.alert_id
        where p.user_id = a.user_id and p.episode_id = e.id and p.kind = 'postponement'
          and pa.created_at >= aa.sent_at)))`;

/** The User `?1` has a Linked Chat. */
const LINKED = `exists (select 1 from telegram_links l where l.user_id = ?1)`;

/** Alert kinds the queue creates and delivers so far. */
export type QueuedKind = 'new_episode' | 'postponement';
export type DeliveredKind = QueuedKind | 'digest' | 'system';

/** An Episode a User was alerted about and that was postponed. */
export interface PostponedRow {
  episodeId: number;
  showId: number;
  /** A User to notify, or null when nobody is (the row only moves the cursor). */
  userId: string | null;
  timeZone: string | null;
  quietStart: string | null;
  quietEnd: string | null;
}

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
  createdAt: number;
  kind: DeliveredKind;
  /** The alert's own User, for a Weekly Digest's Episodes. */
  userId: string;
  /** Whether the User still wants the Weekly Digest (FR-35). */
  digestEnabled: boolean;
  /** Earlier tries that Telegram failed for, for the backoff. */
  attempts: number;
  /** The User's Linked Chat. */
  chatId: number;
  /** The User's Quiet Hours, applied again when a send is retried later. */
  timeZone: string;
  quietStart: string;
  quietEnd: string;
}

/** A User who wants the Weekly Digest and has a Linked Chat. */
export interface DigestUser {
  userId: string;
  timeZone: string;
  quietStart: string;
  quietEnd: string;
}

export interface NewDigest {
  userId: string;
  deliverAfter: number;
}

/**
 * A Digest made this recently means this week's exists: longer than any
 * gap between two zones' Monday 09:00 (26 hours, UTC+14 to UTC−12), so a
 * User who changes time zone mid-week gets one, and shorter than a week.
 */
export const DIGEST_DEDUPE_MS = 3 * 24 * 60 * 60 * 1000;

/** An Episode a Weekly Digest lists, with how many the Digest has in all. */
export interface DigestEpisode {
  showName: string;
  season: number;
  number: number;
  isSpecial: boolean;
  airedAt: number;
  airPrecision: 'exact' | 'date' | 'none';
  total: number;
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
     * Watched the Episode (FR-37) and were not alerted about it at this
     * instant (see `ALERTED`). A whole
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
             and not exists (${ALERTED})
           left join users u on u.id = t.user_id
           order by e.show_id, e.aired_at, e.id`,
        )
        .bind(lo, hi, after?.showId ?? 0, after?.airedAt ?? 0, limit)
        .all<AiredRow>();
      return results;
    },

    /**
     * The next `limit` Shows, after Show id `after`, with Episodes postponed
     * in `[lo, hi)` (spec FR-34), with each User to notify about each one:
     * Users who were sent a New Episode Alert or a Postponement Notice for
     * it, still have a Linked Chat, track the Show as Watching and have not
     * Watched it, and have no notice for it pending, made at or after that
     * change (this unit is being redone) or sent after it (a pending one, and
     * one sent later, show the instant as it is when sent; one sent in the
     * change's own tick went out before the refresh, which runs last). An
     * alert closed without a message does not count as sent. A Show's
     * Episodes are on one page.
     */
    async postponed(lo: number, hi: number, after: number, limit: number): Promise<PostponedRow[]> {
      const { results } = await d1
        .prepare(
          `with postponed as (${POSTPONED}),
           moved as (
             select distinct show_id from postponed where show_id > ?3
             order by show_id limit ?4
           )
           select p.episode_id as episodeId, p.show_id as showId, t.user_id as userId,
             u.time_zone as timeZone, u.quiet_start as quietStart, u.quiet_end as quietEnd
           from moved m
           join postponed p on p.show_id = m.show_id
           left join tracked_shows t on t.show_id = p.show_id and t.status = 'watching'
             and exists (select 1 from telegram_links l where l.user_id = t.user_id)
             and not exists (select 1 from watch_states w
               where w.user_id = t.user_id and w.episode_id = p.episode_id and w.watched = 1)
             and exists (select 1 from alert_episodes ae join alerts a on a.id = ae.alert_id
               where ae.user_id = t.user_id and ae.episode_id = p.episode_id
                 and ae.kind in ('new_episode', 'postponement') and a.status = 'sent'
                 and a.external_message_id is not null)
             and not exists (select 1 from alert_episodes ae join alerts a on a.id = ae.alert_id
               where ae.user_id = t.user_id and ae.episode_id = p.episode_id
                 and ae.kind = 'postponement'
                 and (a.status = 'pending' or a.created_at >= p.detected_at
                   or a.sent_at > p.detected_at))
           left join users u on u.id = t.user_id
           order by p.show_id, p.episode_id`,
        )
        .bind(lo, hi, after, limit)
        .all<PostponedRow>();
      return results;
    },

    /**
     * Creates one pending alert of `kind` per entry, made at `now`, in one
     * D1 batch (one transaction). A New Episode Alert leaves out Episodes
     * the User was already alerted about (the unique index; an Episode
     * alerted again at a new instant is first taken out of its earlier, sent
     * alert), and an alert left with no Episode is removed, so a redone unit
     * creates nothing twice.
     */
    async createAlerts(kind: QueuedKind, alerts: NewAlert[], now: number): Promise<void> {
      // Every statement of an alert checks the Linked Chat again, so an unlink that
      // committed since the Users were read creates nothing: all of them skip
      // together (one transaction), and none acts on another alert's `max(id)`.
      if (alerts.length === 0) return;
      await d1.batch(
        alerts.flatMap((a) => {
          const episodeIds = JSON.stringify(a.episodeIds);
          const statements = [
            // Alerted again at a new instant (see ALERTED): the earlier, sent alert gives up
            // the Episode. A pending one, as after a redone unit, keeps it, and the unique
            // index then leaves the Episode out of this alert.
            ...(kind === 'new_episode'
              ? [
                  d1
                    .prepare(
                      `delete from alert_episodes where user_id = ?1 and kind = 'new_episode'
                       and episode_id in (select value from json_each(?2))
                       and alert_id in (select id from alerts where status = 'sent')
                       and ${LINKED}`,
                    )
                    .bind(a.userId, episodeIds),
                ]
              : []),
            d1
              .prepare(
                `insert into alerts (user_id, kind, deliver_after, created_at)
                 select ?1, ?3, ?2, ?4 where ${LINKED}`,
              )
              .bind(a.userId, a.deliverAfter, kind, now),
            // The alert just inserted has the highest id: AUTOINCREMENT, and a D1 batch is
            // one transaction with a single writer. Do not copy this outside a batch.
            d1
              .prepare(
                `insert into alert_episodes (alert_id, user_id, episode_id, kind)
                 select (select max(id) from alerts), ?1, j.value, ?3
                 from json_each(?2) j where ${LINKED}
                 on conflict do nothing`,
              )
              .bind(a.userId, episodeIds, kind),
            d1
              .prepare(
                `delete from alerts where id = (select max(id) from alerts)
                 and not exists (select 1 from alert_episodes ae where ae.alert_id = alerts.id)
                 and ${LINKED}`,
              )
              .bind(a.userId),
          ];
          return statements;
        }),
      );
    },

    /**
     * The next `limit` Users after `after` (by id) who want the Weekly
     * Digest, have a Linked Chat and have no Digest made since `since`.
     */
    async digestUsers(after: string, since: number, limit: number): Promise<DigestUser[]> {
      const { results } = await d1
        .prepare(
          `select u.id as userId, u.time_zone as timeZone,
             u.quiet_start as quietStart, u.quiet_end as quietEnd
           from users u
           where u.digest_enabled = 1 and u.id > ?1
             and exists (select 1 from telegram_links l where l.user_id = u.id)
             and not exists (select 1 from alerts a
               where a.user_id = u.id and a.kind = 'digest' and a.created_at >= ?3)
           order by u.id limit ?2`,
        )
        .bind(after, limit, since)
        .all<DigestUser>();
      return results;
    },

    /**
     * Creates this week's pending Weekly Digest for each entry, made at
     * `now`, in one D1 batch, unless the User has one made since `since`
     * (see `DIGEST_DEDUPE_MS`): a redone unit creates nothing twice. An
     * older Digest still pending (it waited for Telegram) is closed without
     * a message: this one replaces it. A User unlinked since being read gets
     * none.
     */
    async createDigests(digests: NewDigest[], since: number, now: number): Promise<void> {
      if (digests.length === 0) return;
      await d1.batch(
        digests.flatMap((g) => [
          d1
            .prepare(
              `insert into alerts (user_id, kind, deliver_after, created_at)
               select ?1, 'digest', ?2, ?4
               where ${LINKED} and not exists (select 1 from alerts
                 where user_id = ?1 and kind = 'digest' and created_at >= ?3)`,
            )
            .bind(g.userId, g.deliverAfter, since, now),
          // Only older ones: the Digest just made (or kept, when redone) is within `since`.
          d1
            .prepare(
              `update alerts set status = 'sent', sent_at = ?3
               where user_id = ?1 and kind = 'digest' and status = 'pending' and created_at < ?2`,
            )
            .bind(g.userId, since, now),
        ]),
      );
    },

    /**
     * A User's Weekly Digest Episodes: non-Specials of Shows tracked as
     * Watching airing in `(from, until]`, in air order, the first `limit`,
     * each with the count of all of them.
     */
    async digestEpisodes(
      userId: string,
      from: number,
      until: number,
      limit: number,
    ): Promise<DigestEpisode[]> {
      const { results } = await d1
        .prepare(
          `select s.name as showName, e.season, e.number, e.is_special as isSpecial,
             e.aired_at as airedAt, e.air_precision as airPrecision,
             count(*) over () as total
           from tracked_shows t
           join shows s on s.id = t.show_id
           join episodes e on e.show_id = t.show_id
           where t.user_id = ?1 and t.status = 'watching' and e.is_special = 0
             and e.aired_at > ?2 and e.aired_at <= ?3
           order by e.aired_at, s.name, e.season, e.number, e.id
           limit ?4`,
        )
        .bind(userId, from, until, limit)
        .all<Omit<DigestEpisode, 'isSpecial'> & { isSpecial: number }>();
      return results.map((r) => ({ ...r, isSpecial: r.isSpecial === 1 }));
    },

    /**
     * Pending New Episode Alerts, Postponement Notices, Weekly Digests and
     * `system` alerts due at `now`, oldest first, each with its own User's Linked Chat; leaves out
     * the chats in `skipChats`. An alert of a User with no Linked Chat is not
     * due (unlinking closes them all; this is a guard).
     */
    async due(now: number, limit: number, skipChats: number[] = []): Promise<DueAlert[]> {
      const { results } = await d1
        .prepare(
          `select a.id, a.created_at as createdAt, a.kind, a.user_id as userId, u.digest_enabled as digestEnabled,
             a.attempts, l.chat_id as chatId, u.time_zone as timeZone,
             u.quiet_start as quietStart, u.quiet_end as quietEnd
           from alerts a
           join users u on u.id = a.user_id
           join telegram_links l on l.user_id = a.user_id
           where a.status = 'pending' and a.kind in ('new_episode', 'postponement', 'digest', 'system')
             and a.deliver_after <= ?1
             and l.chat_id not in (select value from json_each(?3))
           order by a.deliver_after, a.id limit ?2`,
        )
        .bind(now, limit, JSON.stringify(skipChats))
        .all<Omit<DueAlert, 'digestEnabled'> & { digestEnabled: number }>();
      return results.map((r) => ({ ...r, digestEnabled: r.digestEnabled === 1 }));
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
     * Takes Episodes out of a New Episode Alert, so they can be alerted
     * again: a refresh moved them back to the future, or to no date, before
     * it was sent.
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

    /**
     * Records the outcome of one alert: sent (with the message, if one was
     * sent) or failed. Only a pending alert: one an unlink closed during the
     * send stays closed.
     */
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
           where id = ?1 and status = 'pending'`,
        )
        .bind(id, status, now, messageId)
        .run();
    },

    /** Holds a pending alert until `at` (Quiet Hours), not counting a try. */
    async hold(id: number, at: number): Promise<void> {
      await d1
        .prepare(`update alerts set deliver_after = ?2 where id = ?1 and status = 'pending'`)
        .bind(id, at)
        .run();
    },

    /** Leaves a pending alert pending, to be tried again at `retryAt`. */
    async retryLater(id: number, retryAt: number): Promise<void> {
      await d1
        .prepare(
          `update alerts set attempts = attempts + 1, deliver_after = ?2
           where id = ?1 and status = 'pending'`,
        )
        .bind(id, retryAt)
        .run();
    },
  };
}
