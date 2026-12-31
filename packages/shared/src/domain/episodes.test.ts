import { describe, expect, it } from 'vitest';
import {
  backlog,
  isCompleted,
  nextEpisode,
  previousUnwatched,
  releaseBatches,
  seasonEpisodes,
  upcoming,
  upToHere,
  type EpisodeRef,
} from './episodes';

const NOW = 1_000_000;
let nextId = 1;
function ep(showId: number, season: number, number: number, airedAt: number | null): EpisodeRef {
  return { id: nextId++, showId, season, number, airedAt, isSpecial: season === 0 };
}

describe('nextEpisode', () => {
  const s1 = ep(1, 1, 1, 100);
  const s2 = ep(1, 1, 2, 200);
  const special = ep(1, 0, 1, 50);
  const future = ep(1, 1, 3, NOW + 1);
  const undated = ep(1, 1, 4, null);
  const all = [future, s2, special, s1, undated];

  it('is the earliest Aired, Unwatched, non-Special Episode', () => {
    expect(nextEpisode(all, new Set(), NOW)).toBe(s1);
    expect(nextEpisode(all, new Set([s1.id]), NOW)).toBe(s2);
  });

  it('is undefined when everything Aired is Watched', () => {
    expect(nextEpisode(all, new Set([s1.id, s2.id]), NOW)).toBeUndefined();
  });

  it('counts an Episode airing exactly now as Aired', () => {
    const now = ep(2, 1, 1, NOW);
    expect(nextEpisode([now], new Set(), NOW)).toBe(now);
  });

  it('breaks air-time ties by season and number (a Release Batch)', () => {
    const e2 = ep(3, 2, 2, 500);
    const e1 = ep(3, 2, 1, 500);
    expect(nextEpisode([e2, e1], new Set(), NOW)).toBe(e1);
  });
});

describe('backlog', () => {
  it('groups Aired Unwatched non-Specials of Watching shows, most recent first', () => {
    const a1 = ep(10, 1, 1, 100);
    const a2 = ep(10, 1, 2, 900);
    const b1 = ep(11, 1, 1, 500);
    const bSpecial = ep(11, 0, 1, 600);
    const paused = ep(12, 1, 1, 950);
    const groups = backlog(
      [
        { showId: 11, watching: true, episodes: [b1, bSpecial] },
        { showId: 10, watching: true, episodes: [a2, a1] },
        { showId: 12, watching: false, episodes: [paused] },
      ],
      new Set(),
      NOW,
    );
    expect(groups.map((g) => g.showId)).toEqual([10, 11]);
    expect(groups[0]!.episodes).toEqual([a1, a2]);
    expect(groups[1]!.episodes).toEqual([b1]);
  });

  it('drops a show with nothing pending', () => {
    const a1 = ep(13, 1, 1, 100);
    expect(
      backlog([{ showId: 13, watching: true, episodes: [a1] }], new Set([a1.id]), NOW),
    ).toEqual([]);
  });
});

describe('upcoming', () => {
  it('lists non-Specials of Watching shows airing within the window', () => {
    const soon = ep(20, 1, 1, NOW + 86_400_000);
    const edge = ep(20, 1, 2, NOW + 14 * 86_400_000);
    const late = ep(20, 1, 3, NOW + 14 * 86_400_000 + 1);
    const aired = ep(20, 1, 0, NOW);
    const special = ep(20, 0, 1, NOW + 10);
    const other = ep(21, 1, 1, NOW + 5);
    expect(
      upcoming(
        [
          { showId: 20, watching: true, episodes: [late, edge, soon, aired, special] },
          { showId: 21, watching: false, episodes: [other] },
        ],
        NOW,
        14,
      ),
    ).toEqual([soon, edge]);
  });
});

describe('releaseBatches', () => {
  it('groups Episodes of a Show that Air at the same instant', () => {
    const drop = [ep(30, 2, 1, 700), ep(30, 2, 2, 700), ep(30, 2, 3, 700)];
    const weekly = ep(30, 3, 1, 800);
    const otherShow = ep(31, 1, 1, 700);
    const undated = ep(30, 3, 2, null);
    expect(releaseBatches([weekly, ...drop, otherShow, undated])).toEqual([
      [otherShow],
      drop,
      [weekly],
    ]);
  });
});

describe('marking helpers', () => {
  const e1 = ep(40, 1, 1, 100);
  const e2 = ep(40, 1, 2, 200);
  const e3 = ep(40, 2, 1, 300);
  const sp = ep(40, 0, 1, 150);
  const unaired = ep(40, 2, 2, NOW + 1);
  const eps = [unaired, e3, sp, e2, e1];

  it('previousUnwatched lists earlier Unwatched non-Specials (FR-21)', () => {
    expect(previousUnwatched(eps, new Set([e2.id]), e3, NOW)).toEqual([e1]);
    expect(previousUnwatched(eps, new Set(), e1, NOW)).toEqual([]);
  });

  it('upToHere includes the target and earlier non-Specials (FR-22)', () => {
    expect(upToHere(eps, e3)).toEqual([e1, e2, e3]);
    expect(upToHere(eps, sp)).toEqual([sp]);
  });

  it('seasonEpisodes lists one season in order (FR-22)', () => {
    expect(seasonEpisodes(eps, 2)).toEqual([e3, unaired]);
  });
});

describe('isCompleted', () => {
  const s1 = ep(9, 1, 1, 100);
  const s2 = ep(9, 1, 2, 200);
  const special = ep(9, 0, 1, 150);
  const undated = ep(9, 2, 1, null);
  const show = (episodes: EpisodeRef[], watching = true) => ({ showId: 9, watching, episodes });

  it('is true when every Aired non-Special Episode is Watched and none is due', () => {
    expect(isCompleted(show([s1, s2, special]), new Set([s1.id, s2.id]), NOW)).toBe(true);
  });

  it('is false while an Aired Episode is Unwatched', () => {
    expect(isCompleted(show([s1, s2]), new Set([s1.id]), NOW)).toBe(false);
  });

  it('is false while a non-Special Episode has a future air time', () => {
    const future = ep(9, 1, 3, NOW + 1);
    expect(isCompleted(show([s1, s2, future]), new Set([s1.id, s2.id]), NOW)).toBe(false);
  });

  it('ignores Episodes with no date and Specials, aired or not', () => {
    const futureSpecial = ep(9, 0, 2, NOW + 1);
    const all = [s1, s2, special, futureSpecial, undated];
    expect(isCompleted(show(all), new Set([s1.id, s2.id]), NOW)).toBe(true);
  });

  it('is false with nothing Aired, or for a show that is not Watching', () => {
    expect(isCompleted(show([undated]), new Set(), NOW)).toBe(false);
    expect(isCompleted(show([s1], false), new Set([s1.id]), NOW)).toBe(false);
  });
});
