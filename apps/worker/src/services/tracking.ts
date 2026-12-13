import {
  backlog,
  upcoming,
  type EpisodeRef,
  type ShowStatus,
  type TrackedEpisodes,
} from '@tet/shared';
import type { Db } from '../db/client';
import type { CatalogProvider } from '../providers/catalog';
import type { Repositories, UserId } from '../repositories';
import { catalogRepository, type EpisodeRow, type ShowRow } from '../repositories/catalog';
import type { EpisodeWithShow } from '../repositories/trackedShows';
import type { WatchOp } from '../repositories/watchStates';

/**
 * Tracking use cases (spec FR-10–FR-25). Routes validate and authenticate;
 * this layer combines the Catalog with the User's own data.
 */
/** Backlog Episodes per Show in GET /backlog; the rest are paged per Show. */
export const BACKLOG_PER_SHOW = 50;
export const BACKLOG_PAGE_MAX = 500;
/** Clamp for client clocks (architecture §7). */
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface EpisodeDto {
  id: number;
  season: number;
  number: number;
  name: string | null;
  airedAt: number | null;
  airPrecision: 'exact' | 'date' | 'none';
  isSpecial: boolean;
}

export interface ShowEpisodeDto extends EpisodeDto {
  watched: boolean;
}

function episodeDto(e: EpisodeRow | EpisodeWithShow): EpisodeDto {
  return {
    id: e.id,
    season: e.season,
    number: e.number,
    name: e.name,
    airedAt: e.airedAt,
    airPrecision: e.airPrecision,
    // Raw SQL rows carry SQLite's 0/1.
    isSpecial: Boolean(e.isSpecial),
  };
}

const asRef = (e: EpisodeWithShow): EpisodeWithShow & EpisodeRef => ({
  ...e,
  isSpecial: Boolean(e.isSpecial),
});

export function trackingService(db: Db, repos: Repositories, catalog: CatalogProvider) {
  const shows = catalogRepository(db);

  /** Loads a Show's Episodes from the Catalog the first time it is needed. */
  async function ensureLoaded(show: ShowRow, now: number): Promise<ShowRow | undefined> {
    if (show.refreshedAt !== null) return show;
    const fetched = await catalog.show(show.tvmazeId);
    if (!fetched) return undefined;
    await shows.saveShow(show.id, fetched.show, fetched.episodes, now);
    return shows.show(show.id);
  }

  return {
    /** Catalog search; results get local ids so they can be tracked (FR-10). */
    async search(query: string) {
      const results = await catalog.search(query);
      const ids = await shows.saveSummaries(results);
      return results.flatMap((r) => {
        const id = ids.get(r.tvmazeId);
        return id === undefined
          ? []
          : [
              {
                id,
                name: r.name,
                premiered: r.premiered,
                network: r.network,
                posterUrl: r.posterUrl,
              },
            ];
      });
    },

    /** Track a Show or change its Show Status (FR-10, FR-12). */
    async track(userId: UserId, showId: number, status: ShowStatus, now: number) {
      const show = await shows.show(showId);
      if (!show) return 'not_found' as const;
      if (!(await ensureLoaded(show, now))) return 'not_found' as const;
      await repos.trackedShows.upsert(userId, showId, status, now);
      return 'ok' as const;
    },

    untrack(userId: UserId, showId: number) {
      return repos.trackedShows.remove(userId, showId);
    },

    async list(userId: UserId, status: ShowStatus | undefined, now: number) {
      const rows = await repos.trackedShows.overview(userId, status, now);
      return rows.map((r) => ({ ...r, watchedAired: r.aired - r.unwatched }));
    },

    /** Show detail (FR-14): seasons with Watch States, Specials apart. */
    async detail(userId: UserId, showId: number, now: number) {
      const stored = await shows.show(showId);
      const show = stored && (await ensureLoaded(stored, now));
      if (!show) return undefined;
      const [eps, states, tracked] = await Promise.all([
        shows.episodes(showId),
        repos.watchStates.listForShow(userId, showId),
        repos.trackedShows.get(userId, showId),
      ]);
      const watched = new Set(states.filter((s) => s.watched).map((s) => s.episodeId));
      const seasons = new Map<number, ShowEpisodeDto[]>();
      const specials: ShowEpisodeDto[] = [];
      for (const e of eps) {
        const dto = { ...episodeDto(e), watched: watched.has(e.id) };
        const season = seasons.get(e.season);
        if (dto.isSpecial) specials.push(dto);
        else if (season) season.push(dto);
        else seasons.set(e.season, [dto]);
      }
      return {
        id: show.id,
        name: show.name,
        status: show.status,
        posterUrl: show.posterUrl,
        backgroundUrl: show.backgroundUrl,
        networkCountry: show.networkCountry,
        tracked: tracked ? { status: tracked.status, addedAt: tracked.addedAt } : null,
        seasons: [...seasons.entries()]
          .sort(([a], [b]) => a - b)
          .map(([season, episodes]) => ({ season, episodes })),
        specials,
      };
    },

    /**
     * The Backlog grouped by Show, most recently Aired first (FR-24): the
     * first BACKLOG_PER_SHOW Episodes of each Show plus its full count; the
     * rest of a Show's Backlog comes from backlogPage().
     */
    async backlog(userId: UserId, now: number) {
      const rows = (
        await repos.trackedShows.backlogEpisodes(userId, now, { limit: BACKLOG_PER_SHOW })
      ).map((r) => ({ ...asRef(r), pendingInShow: r.pendingInShow, showLatest: r.latestAiredAt }));
      const byShow = new Map<number, typeof rows>();
      for (const r of rows) {
        const list = byShow.get(r.showId);
        if (list) list.push(r);
        else byShow.set(r.showId, [r]);
      }
      const input: TrackedEpisodes<(typeof rows)[number]>[] = [...byShow.entries()].map(
        ([showId, episodes]) => ({ showId, watching: true, episodes }),
      );
      // The domain rule groups and orders within a Show; across Shows the
      // order uses each Show's latest pending air time over *all* its
      // pending Episodes, not only the ones returned.
      return backlog(input, new Set(), now)
        .map((g) => {
          const first = g.episodes[0]!;
          return {
            showId: g.showId,
            showName: first.showName,
            posterUrl: first.posterUrl,
            pending: first.pendingInShow,
            latestAiredAt: first.showLatest,
            episodes: g.episodes.map(episodeDto),
          };
        })
        .sort((a, b) => b.latestAiredAt - a.latestAiredAt || a.showId - b.showId);
    },

    /**
     * More of one Show's Backlog, in air order (FR-24 "all"): the Episodes
     * after `after` (the last Episode id the client has), so Episodes marked
     * between pages do not shift the next page. `pending` counts the
     * Show's whole Backlog; it is null on an empty page.
     */
    async backlogPage(userId: UserId, showId: number, after: number | undefined, now: number) {
      const rows = await repos.trackedShows.backlogEpisodes(userId, now, {
        showId,
        limit: BACKLOG_PAGE_MAX,
        ...(after === undefined ? {} : { after }),
      });
      return {
        showId,
        pending: rows[0]?.pendingInShow ?? null,
        episodes: rows.map(episodeDto),
      };
    },

    /** Episodes of Watching shows airing in the next `days` days (FR-25). */
    async upcoming(userId: UserId, now: number, days: number) {
      const rows = (
        await repos.trackedShows.upcomingEpisodes(userId, now, now + days * 86_400_000)
      ).map(asRef);
      return upcoming([{ showId: 0, watching: true, episodes: rows }], now, days).map((e) => ({
        ...episodeDto(e),
        showId: e.showId,
        showName: e.showName,
        posterUrl: e.posterUrl,
      }));
    },

    /** Applies Watched/Unwatched ops (FR-20–FR-22; architecture §7). */
    applyWatchOps(userId: UserId, ops: WatchOp[], source: 'app' | 'telegram', now: number) {
      const clamped = ops.map((op) => ({
        ...op,
        changedAt: Math.min(op.changedAt, now + MAX_CLOCK_SKEW_MS),
      }));
      return repos.watchStates.applyOps(userId, clamped, source, now);
    },
  };
}

export type TrackingService = ReturnType<typeof trackingService>;
