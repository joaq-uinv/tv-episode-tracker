import { and, eq, inArray, sql } from 'drizzle-orm';
import type { ShowStatus } from '@tet/shared';
import type { Db } from '../db/client';
import { episodes, trackedShows, watchStates } from '../db/schema';
import type { UserId } from './userId';

export type TrackedShow = typeof trackedShows.$inferSelect;

/** A Tracked Show with its progress, for "Mis series" (spec FR-13, design §3.3). */
export interface TrackedShowOverview {
  showId: number;
  status: ShowStatus;
  name: string;
  posterUrl: string | null;
  /** Aired non-Special Episodes. */
  aired: number;
  /** Aired non-Special Episodes the User has not Watched. */
  unwatched: number;
  nextEpisodeId: number | null;
  /** A Completed Show (CONTEXT.md), listed under "Finalizadas". */
  completed: boolean;
}

/** An Episode row joined with its Show's name, for the Backlog and Upcoming views. */
export interface EpisodeWithShow {
  id: number;
  showId: number;
  showName: string;
  posterUrl: string | null;
  season: number;
  number: number;
  name: string | null;
  airedAt: number | null;
  airPrecision: 'exact' | 'date' | 'none';
  isSpecial: boolean;
}

const episodeWithShow = sql`e.id as "id", e.show_id as "showId", s.name as "showName",
  s.poster_url as "posterUrl", e.season as "season", e.number as "number", e.name as "name",
  e.aired_at as "airedAt", e.air_precision as "airPrecision", e.is_special as "isSpecial"`;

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
          set: {
            status,
            // Only a real change moves the timestamp, so a retried PUT is a no-op.
            statusChangedAt: sql`case when ${trackedShows.status} = excluded.status
              then ${trackedShows.statusChangedAt} else excluded.status_changed_at end`,
          },
        });
    },

    /**
     * Untracks a Show and forgets the User's Watch States for its Episodes
     * (spec FR-12), in one transaction. Returns false if it was not tracked.
     */
    async remove(userId: UserId, showId: number): Promise<boolean> {
      // Deleting again is a no-op (false), so a retried DELETE is harmless.
      const [removed] = await db.batch([
        db.delete(trackedShows).where(owned(userId, showId)).returning({ id: trackedShows.showId }),
        db
          .delete(watchStates)
          .where(
            and(
              eq(watchStates.userId, userId),
              inArray(
                watchStates.episodeId,
                db.select({ id: episodes.id }).from(episodes).where(eq(episodes.showId, showId)),
              ),
            ),
          ),
      ]);
      return removed.length > 0;
    },

    /** Tracked Shows with progress and Next Episode, optionally by Show Status. */
    async overview(
      userId: UserId,
      status: ShowStatus | undefined,
      now: number,
    ): Promise<TrackedShowOverview[]> {
      const pending = sql`e.show_id = ts.show_id and e.is_special = 0 and e.aired_at <= ${now}`;
      const unwatched = sql`not exists (select 1 from watch_states w
        where w.user_id = ts.user_id and w.episode_id = e.id and w.watched = 1)`;
      const rows = await db.all<Omit<TrackedShowOverview, 'completed'> & { upcoming: number }>(sql`
        select ts.show_id as "showId", ts.status as "status", s.name as "name",
          s.poster_url as "posterUrl",
          (select count(*) from episodes e where ${pending}) as "aired",
          (select count(*) from episodes e where ${pending} and ${unwatched}) as "unwatched",
          (select e.id from episodes e where ${pending} and ${unwatched}
            order by e.aired_at, e.season, e.number, e.id limit 1) as "nextEpisodeId",
          exists (select 1 from episodes e where e.show_id = ts.show_id and e.is_special = 0
            and e.aired_at > ${now}) as "upcoming"
        from tracked_shows ts join shows s on s.id = ts.show_id
        where ts.user_id = ${userId} ${status ? sql`and ts.status = ${status}` : sql``}
        order by s.name collate nocase, s.id`);
      return rows.map(({ upcoming, ...r }) => ({
        ...r,
        completed: r.status === 'watching' && r.aired > 0 && r.unwatched === 0 && !upcoming,
      }));
    },

    /**
     * Aired, Unwatched, non-Special Episodes of the User's Watching shows
     * (the Backlog), in air order per Show, at most `limit` per Show; with
     * `after` (an Episode id), only those after it in air order, so paging
     * survives Episodes being marked between pages. Each row also carries its Show's full pending count and
     * most recent pending air time, so a page of rows still orders the
     * Shows correctly (spec FR-24). `showId` narrows it to one Show.
     * `storyOrder` orders by season and number instead (not with `after`).
     */
    async backlogEpisodes(
      userId: UserId,
      now: number,
      page: { limit: number; after?: number; showId?: number; storyOrder?: boolean },
    ): Promise<(EpisodeWithShow & { pendingInShow: number; latestAiredAt: number })[]> {
      return db.all(sql`
        select * from (
        select *, row_number() over (partition by "showId"
          order by ${
            page.storyOrder
              ? sql`"season", "number", "id"`
              : sql`"airedAt", "season", "number", "id"`
          }) as "rank"
        from (
          select ${episodeWithShow},
            count(*) over (partition by e.show_id) as "pendingInShow",
            max(e.aired_at) over (partition by e.show_id) as "latestAiredAt"
          from tracked_shows ts
          join shows s on s.id = ts.show_id
          join episodes e on e.show_id = ts.show_id
          where ts.user_id = ${userId} and ts.status = 'watching'
            ${page.showId === undefined ? sql`` : sql`and ts.show_id = ${page.showId}`}
            and e.is_special = 0 and e.aired_at <= ${now}
            and not exists (select 1 from watch_states w
              where w.user_id = ts.user_id and w.episode_id = e.id and w.watched = 1)
        ) where ${
          page.after === undefined
            ? sql`true`
            : sql`("airedAt", "season", "number", "id") > (select aired_at, season, number, id
                from episodes where id = ${page.after})`
        }
        ) where "rank" <= ${page.limit}
        order by "showId", "rank"`);
    },

    /**
     * A Show at a glance, for the bot's Show view: the first Episode of each
     * season (Specials as one group, last) and, for this User, how many
     * non-Special Episodes have Aired and how many of those are Watched.
     */
    async showOutline(
      userId: UserId,
      showId: number,
      now: number,
    ): Promise<{
      seasons: { season: number; isSpecial: boolean; firstEpisodeId: number }[];
      aired: number;
      watched: number;
    }> {
      // One scan: the window keeps each season's first Episode and carries the
      // Show-wide counts on every row.
      const rows = await db.all<{
        season: number;
        isSpecial: number;
        firstEpisodeId: number;
        aired: number;
        watched: number;
      }>(sql`
        select "season", "isSpecial", "firstEpisodeId", "aired", "watched" from (
          select e.season as "season", e.is_special as "isSpecial", e.id as "firstEpisodeId",
            row_number() over (
              partition by e.is_special, case when e.is_special = 1 then 0 else e.season end
              order by e.season, e.number, e.id) as "rank",
            sum(case when e.is_special = 0 and e.aired_at <= ${now} then 1 else 0 end)
              over () as "aired",
            sum(case when e.is_special = 0 and e.aired_at <= ${now} and w.watched = 1
              then 1 else 0 end) over () as "watched"
          from episodes e
          left join watch_states w on w.episode_id = e.id and w.user_id = ${userId}
          where e.show_id = ${showId})
        where "rank" = 1
        order by "isSpecial", "season"`);
      return {
        seasons: rows.map((r) => ({
          season: r.season,
          isSpecial: Boolean(r.isSpecial),
          firstEpisodeId: r.firstEpisodeId,
        })),
        aired: rows[0]?.aired ?? 0,
        watched: rows[0]?.watched ?? 0,
      };
    },

    /** One season of a Show (or its Specials), in order, with this User's Watch States. */
    async seasonEpisodes(
      userId: UserId,
      showId: number,
      season: number | 'specials',
    ): Promise<
      {
        id: number;
        season: number;
        number: number;
        name: string | null;
        isSpecial: boolean;
        watched: boolean;
      }[]
    > {
      const rows = await db.all<{
        id: number;
        season: number;
        number: number;
        name: string | null;
        isSpecial: number;
        watched: number;
      }>(sql`
        select e.id as "id", e.season as "season", e.number as "number", e.name as "name",
          e.is_special as "isSpecial", coalesce(w.watched, 0) as "watched"
        from episodes e
        left join watch_states w on w.episode_id = e.id and w.user_id = ${userId}
        where e.show_id = ${showId} and ${
          season === 'specials'
            ? sql`e.is_special = 1`
            : sql`e.is_special = 0 and e.season = ${season}`
        }
        order by e.season, e.number, e.id`);
      return rows.map((r) => ({ ...r, isSpecial: Boolean(r.isSpecial), watched: r.watched === 1 }));
    },

    /** Non-Special Episodes of Watching shows airing in (from, until]. */
    upcomingEpisodes(userId: UserId, from: number, until: number): Promise<EpisodeWithShow[]> {
      return db.all(sql`
        select ${episodeWithShow}
        from tracked_shows ts
        join shows s on s.id = ts.show_id
        join episodes e on e.show_id = ts.show_id
        where ts.user_id = ${userId} and ts.status = 'watching' and e.is_special = 0
          and e.aired_at > ${from} and e.aired_at <= ${until}
        order by e.aired_at, e.season, e.number, e.id
        limit 500`);
    },
  };
}
