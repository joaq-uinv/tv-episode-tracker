/**
 * Pure tracking rules over a Show's Episodes (CONTEXT.md "Next Episode",
 * "Backlog", "Release Batch"; spec FR-21–FR-25, FR-31). The Worker's SQL
 * views follow these rules, and tests check they agree.
 */
export interface EpisodeRef {
  id: number;
  showId: number;
  season: number;
  number: number;
  /** Effective air instant (epoch ms), or null if it has no date. */
  airedAt: number | null;
  isSpecial: boolean;
}

export function isAired(ep: Pick<EpisodeRef, 'airedAt'>, now: number): boolean {
  return ep.airedAt !== null && ep.airedAt <= now;
}

/** Air order: air instant, then season and number (Episodes with no date last). */
export function byAirOrder(a: EpisodeRef, b: EpisodeRef): number {
  const at = (a.airedAt ?? Infinity) - (b.airedAt ?? Infinity);
  if (at !== 0 && !Number.isNaN(at)) return at;
  return a.season - b.season || a.number - b.number || a.id - b.id;
}

/** Story order, used for "previous" and "up to here": season, then number. */
export function byStoryOrder(a: EpisodeRef, b: EpisodeRef): number {
  return a.season - b.season || a.number - b.number || a.id - b.id;
}

/** The earliest Aired, Unwatched, non-Special Episode of a Show, if any. */
export function nextEpisode<E extends EpisodeRef>(
  episodes: readonly E[],
  watched: ReadonlySet<number>,
  now: number,
): E | undefined {
  let best: E | undefined;
  for (const ep of episodes) {
    if (ep.isSpecial || watched.has(ep.id) || !isAired(ep, now)) continue;
    if (!best || byAirOrder(ep, best) < 0) best = ep;
  }
  return best;
}

export interface TrackedEpisodes<E extends EpisodeRef> {
  showId: number;
  /** Only Watching shows count towards the Backlog. */
  watching: boolean;
  episodes: readonly E[];
}

export interface BacklogGroup<E extends EpisodeRef> {
  showId: number;
  /** In air order, so the first one is the Show's Next Episode. */
  episodes: E[];
  latestAiredAt: number;
}

/**
 * All Aired, Unwatched, non-Special Episodes of Watching shows, grouped by
 * Show; groups with the most recently Aired Episode first (spec FR-24).
 */
export function backlog<E extends EpisodeRef>(
  shows: readonly TrackedEpisodes<E>[],
  watched: ReadonlySet<number>,
  now: number,
): BacklogGroup<E>[] {
  const groups: BacklogGroup<E>[] = [];
  for (const show of shows) {
    if (!show.watching) continue;
    const pending = show.episodes
      .filter((ep) => !ep.isSpecial && !watched.has(ep.id) && isAired(ep, now))
      .sort(byAirOrder);
    if (pending.length === 0) continue;
    groups.push({
      showId: show.showId,
      episodes: pending,
      latestAiredAt: Math.max(...pending.map((ep) => ep.airedAt!)),
    });
  }
  return groups.sort((a, b) => b.latestAiredAt - a.latestAiredAt || a.showId - b.showId);
}

/**
 * A Completed Show (CONTEXT.md): a Watching show with at least one Aired
 * non-Special Episode, all of them Watched, and no non-Special Episode with a
 * future air time. Episodes with no date do not count as upcoming, so a show
 * waiting for a date is Completed until one is announced. Specials are left
 * out (spec FR-23).
 */
export function isCompleted<E extends EpisodeRef>(
  show: TrackedEpisodes<E>,
  watched: ReadonlySet<number>,
  now: number,
): boolean {
  if (!show.watching) return false;
  let aired = 0;
  for (const ep of show.episodes) {
    if (ep.isSpecial || ep.airedAt === null) continue;
    if (ep.airedAt > now) return false;
    if (!watched.has(ep.id)) return false;
    aired++;
  }
  return aired > 0;
}

/**
 * Episodes of Watching shows that Air in (now, now + days] (spec FR-25),
 * in air order. Specials are left out, as everywhere else (FR-23).
 */
export function upcoming<E extends EpisodeRef>(
  shows: readonly TrackedEpisodes<E>[],
  now: number,
  days: number,
): E[] {
  const until = now + days * 86_400_000;
  return shows
    .filter((s) => s.watching)
    .flatMap((s) =>
      s.episodes.filter(
        (ep) => !ep.isSpecial && ep.airedAt !== null && ep.airedAt > now && ep.airedAt <= until,
      ),
    )
    .sort(byAirOrder);
}

/**
 * Release Batches (spec FR-31): a Show's Episodes that Air at the same
 * instant. Returns every group, singletons included, in air order.
 */
export function releaseBatches<E extends EpisodeRef>(episodes: readonly E[]): E[][] {
  const groups = new Map<string, E[]>();
  for (const ep of [...episodes].sort(byAirOrder)) {
    if (ep.airedAt === null) continue;
    const key = `${ep.showId}:${ep.airedAt}`;
    const group = groups.get(key);
    if (group) group.push(ep);
    else groups.set(key, [ep]);
  }
  return [...groups.values()];
}

/**
 * The Unwatched non-Special Episodes before `target` in story order, which
 * the PWA offers to mark too (spec FR-21). Unaired ones are left out.
 */
export function previousUnwatched<E extends EpisodeRef>(
  episodes: readonly E[],
  watched: ReadonlySet<number>,
  target: EpisodeRef,
  now: number,
): E[] {
  return episodes
    .filter(
      (ep) =>
        !ep.isSpecial &&
        ep.id !== target.id &&
        !watched.has(ep.id) &&
        isAired(ep, now) &&
        byStoryOrder(ep, target) < 0,
    )
    .sort(byStoryOrder);
}

/** "Mark everything up to here" (FR-22): non-Specials up to and including `target`. */
export function upToHere<E extends EpisodeRef>(episodes: readonly E[], target: EpisodeRef): E[] {
  return episodes
    .filter((ep) => (ep.id === target.id || !ep.isSpecial) && byStoryOrder(ep, target) <= 0)
    .sort(byStoryOrder);
}

/** "Mark whole season" (FR-22). */
export function seasonEpisodes<E extends EpisodeRef>(episodes: readonly E[], season: number): E[] {
  return episodes.filter((ep) => ep.season === season).sort(byStoryOrder);
}
