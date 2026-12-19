import { vi } from 'vitest';

/**
 * TVmaze responses in the API's documented shape (https://www.tvmaze.com/api),
 * built by hand: the build environment cannot reach api.tvmaze.com. Field
 * names and types follow real payloads (`/search/shows`, `/shows/:id`,
 * `/shows/:id/episodes?specials=1`, `/updates/shows`).
 */
const DAY = 86_400_000;

export function tvShow(id: number, name: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    url: `https://www.tvmaze.com/shows/${id}/x`,
    name,
    type: 'Scripted',
    language: 'Spanish',
    genres: ['Drama'],
    status: 'Running',
    runtime: 50,
    premiered: '2025-03-01',
    officialSite: null,
    schedule: { time: '22:00', days: ['Sunday'] },
    network: {
      id: 1,
      name: 'Canal Sur',
      country: { name: 'Argentina', code: 'AR', timezone: 'America/Argentina/Buenos_Aires' },
      officialSite: null,
    },
    webChannel: null,
    externals: { tvrage: null, thetvdb: 400000 + id, imdb: `tt${id}` },
    image: {
      medium: `https://static.tvmaze.com/uploads/images/medium_portrait/1/${id}.jpg`,
      original: `https://static.tvmaze.com/uploads/images/original_untouched/1/${id}.jpg`,
    },
    summary: '<p>Una serie.</p>',
    updated: 1_765_000_000,
    _links: { self: { href: `https://api.tvmaze.com/shows/${id}` } },
    ...overrides,
  };
}

/** An Episode airing `offsetDays` from `now` at the given UTC time (null offset: no date). */
export function tvEpisode(
  id: number,
  season: number,
  number: number | null,
  offsetDays: number | null,
  now: number,
  extra: Record<string, unknown> = {},
) {
  const at = offsetDays === null ? null : new Date(now + offsetDays * DAY);
  return {
    id,
    url: `https://www.tvmaze.com/episodes/${id}/x`,
    name: `Capítulo ${id}`,
    season,
    number,
    type: number === null ? 'significant_special' : 'regular',
    airdate: at ? at.toISOString().slice(0, 10) : '',
    airtime: at ? '22:00' : '',
    airstamp: at ? at.toISOString().replace('.000Z', '+00:00') : null,
    runtime: 50,
    rating: { average: null },
    image: null,
    summary: null,
    ...extra,
  };
}

export interface FakeTvmaze {
  shows: Map<number, { show: unknown; episodes: unknown[] }>;
  search: Map<string, number[]>;
  updates: Record<string, unknown>;
  calls: string[];
  status?: number;
  /** Show ids whose `/shows/:id` answers 503. */
  failing: Set<number>;
  /** Show ids whose `/shows/:id` answers 429. */
  limited: Set<number>;
}

/** Answers TVmaze URLs from `data`; any other fetch fails the test. */
export function fakeTvmaze(data: Partial<FakeTvmaze> = {}): FakeTvmaze {
  const state: FakeTvmaze = {
    shows: data.shows ?? new Map<number, { show: unknown; episodes: unknown[] }>(),
    search: data.search ?? new Map<string, number[]>(),
    updates: data.updates ?? {},
    calls: [],
    failing: data.failing ?? new Set<number>(),
    limited: data.limited ?? new Set<number>(),
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input) => Promise.resolve(answer(input)));
  function answer(input: RequestInfo | URL): Response {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.tvmaze.com') throw new Error(`unexpected fetch ${url.href}`);
    state.calls.push(url.pathname + url.search);
    if (state.status) return new Response('{}', { status: state.status });
    const json = (body: unknown) => Response.json(body);
    let m;
    if (url.pathname === '/search/shows') {
      const ids = state.search.get(url.searchParams.get('q') ?? '') ?? [];
      return json(ids.map((id) => ({ score: 0.9, show: state.shows.get(id)?.show })));
    }
    if ((m = /^\/shows\/(\d+)$/.exec(url.pathname))) {
      if (state.failing.has(Number(m[1]))) return new Response('{}', { status: 503 });
      if (state.limited.has(Number(m[1]))) return new Response('{}', { status: 429 });
      const s = state.shows.get(Number(m[1]));
      return s ? json(s.show) : new Response('{"name":"Not Found"}', { status: 404 });
    }
    if ((m = /^\/shows\/(\d+)\/episodes$/.exec(url.pathname))) {
      const s = state.shows.get(Number(m[1]));
      return s ? json(s.episodes) : new Response('{}', { status: 404 });
    }
    if (url.pathname === '/updates/shows') return json(state.updates);
    return new Response('{}', { status: 404 });
  }
  return state;
}
