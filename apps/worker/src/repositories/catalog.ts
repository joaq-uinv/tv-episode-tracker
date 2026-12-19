import { airedAt } from '@tet/shared';
import { and, asc, eq, exists, gt, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { episodes, shows, trackedShows } from '../db/schema';
import type { CatalogEpisode, CatalogShow, CatalogShowSummary } from '../providers/catalog';

/**
 * Shared Catalog data (Shows, Episodes): reference data with no owner, so
 * these methods take no UserId and are not part of createRepositories().
 * Rows are upserted by tvmaze_id and never deleted (architecture §4, §7).
 */
export type ShowRow = typeof shows.$inferSelect;
export type EpisodeRow = typeof episodes.$inferSelect;

export function catalogRepository(db: Db) {
  return {
    /**
     * Records search results so they have local ids. Only the summary fields
     * are written; a Show already loaded keeps the rest.
     */
    async saveSummaries(list: CatalogShowSummary[]): Promise<Map<number, number>> {
      if (list.length === 0) return new Map();
      const rows = await db
        .insert(shows)
        .values(list.map((s) => ({ tvmazeId: s.tvmazeId, name: s.name, posterUrl: s.posterUrl })))
        .onConflictDoUpdate({
          target: shows.tvmazeId,
          set: { name: sql`excluded.name`, posterUrl: sql`excluded.poster_url` },
        })
        .returning({ id: shows.id, tvmazeId: shows.tvmazeId });
      return new Map(rows.map((r) => [r.tvmazeId, r.id]));
    },

    async show(showId: number): Promise<ShowRow | undefined> {
      const [row] = await db.select().from(shows).where(eq(shows.id, showId));
      return row;
    },

    /** One Episode with its Show's name, for bot messages. */
    async episodeWithShow(
      episodeId: number,
    ): Promise<(EpisodeRow & { showName: string }) | undefined> {
      const [row] = await db
        .select({ episode: episodes, showName: shows.name })
        .from(episodes)
        .innerJoin(shows, eq(shows.id, episodes.showId))
        .where(eq(episodes.id, episodeId));
      return row ? { ...row.episode, showName: row.showName } : undefined;
    },

    episodes(showId: number): Promise<EpisodeRow[]> {
      return db
        .select()
        .from(episodes)
        .where(eq(episodes.showId, showId))
        .orderBy(asc(episodes.season), asc(episodes.number), asc(episodes.id));
    },

    /**
     * Tracked Shows after `afterId`, in id order, for the `catalogRefresh`
     * step (architecture §8). Reads `tracked_shows` only to ask whether
     * anyone tracks a Show; it returns Catalog fields, never user data
     * (architecture §5).
     */
    refreshCandidates(
      afterId: number,
      limit: number,
    ): Promise<Pick<ShowRow, 'id' | 'tvmazeId' | 'catalogUpdatedAt' | 'refreshedAt'>[]> {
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

    /** Records a refresh attempt that found nothing to store. */
    async markRefreshed(showId: number, now: number): Promise<void> {
      await db.update(shows).set({ refreshedAt: now }).where(eq(shows.id, showId));
    },

    /**
     * Stores a Show and all its Episodes from the Catalog, computing each
     * Episode's effective air instant, and records in `episode_air_history`
     * every stored Episode whose air instant changed. One D1 batch (one
     * transaction): the history, the Show row and every Episode, sent as one
     * JSON parameter, so a Show with hundreds of Episodes is still three
     * statements.
     */
    async saveShow(
      showId: number,
      show: CatalogShow,
      list: CatalogEpisode[],
      now: number,
    ): Promise<void> {
      const eps = list.map((e) => {
        const air = airedAt(e, show.networkTimeZone);
        return {
          t: e.tvmazeId,
          s: e.season,
          n: e.number,
          nm: e.name,
          d: e.airdate,
          st: e.airstamp,
          p: air.precision,
          a: air.airedAt,
          r: e.runtime,
          sp: e.isSpecial ? 1 : 0,
        };
      });
      const d1 = db.$client;
      const payload = JSON.stringify(eps);
      await d1.batch([
        // Before the upsert, which overwrites the old instants.
        d1
          .prepare(
            `insert into episode_air_history (episode_id, previous_aired_at, new_aired_at, detected_at)
             select e.id, e.aired_at, j.value ->> 'a', ?3
             from json_each(?2) j
             join episodes e on e.tvmaze_id = j.value ->> 't' and e.show_id = ?1
             where e.aired_at is not (j.value ->> 'a')`,
          )
          .bind(showId, payload, now),
        d1
          .prepare(
            `update shows set tvdb_id = ?, imdb_id = ?, name = ?, status = ?, network_country = ?,
               network_time_zone = ?, poster_url = ?, background_url = ?, catalog_updated_at = ?,
               refreshed_at = ?
             where id = ? and tvmaze_id = ?`,
          )
          .bind(
            show.tvdbId,
            show.imdbId,
            show.name,
            show.status,
            show.networkCountry,
            show.networkTimeZone,
            show.posterUrl,
            show.backgroundUrl,
            show.updatedAt,
            now,
            showId,
            show.tvmazeId,
          ),
        d1
          .prepare(
            `insert into episodes (show_id, tvmaze_id, season, number, name, air_date, airstamp,
               air_precision, aired_at, runtime, is_special)
             select ?1, j.value ->> 't', j.value ->> 's', j.value ->> 'n', j.value ->> 'nm',
               j.value ->> 'd', j.value ->> 'st', j.value ->> 'p', j.value ->> 'a',
               j.value ->> 'r', j.value ->> 'sp'
             from json_each(?2) j where true
             on conflict (tvmaze_id) do update set
               season = excluded.season, number = excluded.number, name = excluded.name,
               air_date = excluded.air_date, airstamp = excluded.airstamp,
               air_precision = excluded.air_precision, aired_at = excluded.aired_at,
               runtime = excluded.runtime, is_special = excluded.is_special
             where episodes.show_id = excluded.show_id`,
          )
          .bind(showId, payload),
      ]);
    },
  };
}

export type CatalogRepository = ReturnType<typeof catalogRepository>;
