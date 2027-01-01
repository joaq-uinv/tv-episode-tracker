import {
  CatalogDataError,
  CatalogRateLimitError,
  CatalogUnavailableError,
  type CatalogEpisode,
  type CatalogProvider,
  type CatalogShow,
  type CatalogShowSummary,
} from './catalog';

/**
 * TVmaze (https://www.tvmaze.com/api), no key needed. Data is CC BY-SA:
 * the PWA credits TVmaze. Payloads are checked by hand rather than with Zod:
 * a long-running Show has hundreds of Episodes, and the request must stay
 * within the 10 ms CPU budget (architecture §11).
 */
const BASE = 'https://api.tvmaze.com';
export const MAX_SEARCH_RESULTS = 20;
const USER_AGENT = 'tv-episode-tracker (personal, non-commercial)';
/** Client errors that are not about one request: auth, access, timeouts. */
const OUTAGE_4XX = new Set([401, 403, 407, 408, 425]);

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const int = (v: unknown): number | null => (Number.isInteger(v) ? (v as number) : null);
const obj = (v: unknown): Json | null => (isObj(v) ? v : null);

function image(show: Json, size: 'medium' | 'original'): string | null {
  const url = str(obj(show.image)?.[size]);
  return url?.startsWith('https://') ? url : null;
}

/** The network, or else the web channel (streaming services). */
function channel(show: Json): Json | null {
  return obj(show.network) ?? obj(show.webChannel);
}

function summary(show: Json): CatalogShowSummary | undefined {
  const tvmazeId = int(show.id);
  const name = str(show.name);
  if (tvmazeId === null || name === null) return undefined;
  return {
    tvmazeId,
    name,
    premiered: str(show.premiered),
    network: str(channel(show)?.name),
    posterUrl: image(show, 'medium'),
  };
}

function fullShow(show: Json): CatalogShow | undefined {
  const base = summary(show);
  if (!base) return undefined;
  const country = obj(channel(show)?.country);
  const externals = obj(show.externals);
  const updated = int(show.updated);
  return {
    tvmazeId: base.tvmazeId,
    name: base.name,
    tvdbId: int(externals?.thetvdb),
    imdbId: str(externals?.imdb),
    status: str(show.status),
    networkCountry: str(country?.code),
    networkTimeZone: str(country?.timezone),
    posterUrl: base.posterUrl,
    backgroundUrl: image(show, 'original'),
    updatedAt: updated === null ? null : updated * 1000,
  };
}

/** Regular Episodes keep their numbers; Specials become season 0, numbered in order. */
function episodes(list: unknown[]): CatalogEpisode[] {
  const out: CatalogEpisode[] = [];
  let specials = 0;
  for (const raw of list) {
    if (!isObj(raw)) continue;
    const tvmazeId = int(raw.id);
    const season = int(raw.season);
    const number = int(raw.number);
    if (tvmazeId === null) continue;
    const type = str(raw.type) ?? 'regular';
    const isSpecial = type !== 'regular' || number === null || season === null;
    out.push({
      tvmazeId,
      season: isSpecial ? 0 : season,
      number: isSpecial ? ++specials : number,
      name: str(raw.name),
      airdate: str(raw.airdate),
      airtime: str(raw.airtime),
      airstamp: str(raw.airstamp),
      runtime: int(raw.runtime),
      isSpecial,
    });
  }
  return out;
}

export function tvmazeProvider(
  fetcher: typeof fetch = (...args) => fetch(...args),
): CatalogProvider {
  async function get(path: string): Promise<unknown> {
    let res: Response;
    try {
      res = await fetcher(`${BASE}${path}`, { headers: { 'User-Agent': USER_AGENT } });
    } catch (error) {
      // The cause keeps a scheduler budget refusal recognizable (architecture §8).
      throw new CatalogUnavailableError(`TVmaze unreachable: ${String(error)}`, 30, {
        cause: error,
      });
    }
    if (res.status === 404) return undefined;
    if (res.status === 429) {
      const after = Number(res.headers.get('Retry-After'));
      throw new CatalogRateLimitError(after > 0 ? after : 10);
    }
    if (!res.ok) {
      // A 5xx, an auth or access refusal (a block of our IP) or a timeout is
      // about TVmaze or us; another 4xx is about this request alone.
      const Err =
        res.status < 500 && !OUTAGE_4XX.has(res.status)
          ? CatalogDataError
          : CatalogUnavailableError;
      throw new Err(`TVmaze answered ${res.status}`);
    }
    try {
      return await res.json();
    } catch (error) {
      // The read can also be cut off by the scheduler's deadline: keep the cause.
      throw new CatalogUnavailableError('TVmaze sent invalid JSON', 30, { cause: error });
    }
  }

  return {
    async search(query) {
      const body = await get(`/search/shows?q=${encodeURIComponent(query)}`);
      if (!Array.isArray(body)) return [];
      // TVmaze returns about 10 hits; the cap bounds what search stores.
      return body.slice(0, MAX_SEARCH_RESULTS).flatMap((hit) => {
        const show = obj(obj(hit)?.show);
        const s = show && summary(show);
        return s ? [s] : [];
      });
    },

    async show(tvmazeId) {
      const settled = await Promise.allSettled([
        get(`/shows/${tvmazeId}`),
        get(`/shows/${tvmazeId}/episodes?specials=1`),
      ]);
      // If both failed: a rate limit first, then an outage or a budget cut,
      // then a problem with this Show alone.
      const failures: unknown[] = settled.flatMap((r) =>
        r.status === 'rejected' ? [r.reason as unknown] : [],
      );
      const worst =
        failures.find((e) => e instanceof CatalogRateLimitError) ??
        failures.find((e) => !(e instanceof CatalogDataError)) ??
        failures[0];
      if (worst !== undefined) {
        throw worst instanceof Error
          ? worst
          : new CatalogUnavailableError('TVmaze call failed', 30, { cause: worst });
      }
      const [show, eps] = settled.map((r) => (r as PromiseFulfilledResult<unknown>).value);
      if (!isObj(show)) return undefined;
      const parsed = fullShow(show);
      if (!parsed) throw new CatalogDataError('TVmaze show payload without id or name');
      // A known Show without an Episode list is a bad answer, not an empty
      // Show: storing it would mark the Show loaded with no Episodes.
      if (!Array.isArray(eps)) throw new CatalogDataError('TVmaze episode list missing');
      return { show: parsed, episodes: episodes(eps) };
    },

    /**
     * TVmaze answers a lookup with a 301 to the Show; the redirect is not
     * followed, so a lookup is one subrequest: the id is read from its
     * `Location` (architecture §8, `traktImport`). A 404 is no match.
     */
    async lookup(by, id) {
      let res: Response;
      try {
        res = await fetcher(`${BASE}/lookup/shows?${by}=${encodeURIComponent(id)}`, {
          headers: { 'User-Agent': USER_AGENT },
          redirect: 'manual',
        });
      } catch (error) {
        throw new CatalogUnavailableError(`TVmaze unreachable: ${String(error)}`, 30, {
          cause: error,
        });
      }
      await res.body?.cancel();
      if (res.status === 404) return undefined;
      if (res.status === 429) {
        const after = Number(res.headers.get('Retry-After'));
        throw new CatalogRateLimitError(after > 0 ? after : 10);
      }
      if (res.status === 301 || res.status === 302) {
        const match = /\/shows\/(\d{1,10})\/?$/.exec(res.headers.get('Location') ?? '');
        if (match) return Number(match[1]);
        throw new CatalogDataError('TVmaze lookup redirect without a Show id');
      }
      const Err =
        res.status < 500 && !OUTAGE_4XX.has(res.status)
          ? CatalogDataError
          : CatalogUnavailableError;
      throw new Err(`TVmaze lookup answered ${res.status}`);
    },

    async updatedShows(since) {
      const body = await get(`/updates/shows?since=${since}`);
      const out = new Map<number, number>();
      if (!isObj(body)) return out;
      for (const [id, at] of Object.entries(body)) {
        const n = Number(id);
        if (Number.isInteger(n) && Number.isInteger(at)) out.set(n, (at as number) * 1000);
      }
      return out;
    },
  };
}
