/**
 * Trakt API client (ADR 0007): PKCE sign-in, token exchange and refresh,
 * revoke, the signed-in user, and the reads of the import (episode
 * activity, the watched Shows, a Show's history). OAuth routes live on
 * auth.trakt.tv, every other call on api.trakt.tv. There is no Client
 * Secret. Each call is one subrequest. Tokens never appear in an error.
 */

export const TRAKT_AUTH = 'https://auth.trakt.tv';
export const TRAKT_API = 'https://api.trakt.tv';
const USER_AGENT = 'tv-episode-tracker/0.1';

export interface TraktTokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms when the access token expires. */
  expiresAt: number;
}

export interface TraktUser {
  uuid: string;
  slug: string;
}

/**
 * A Trakt call that failed. `oauthError` is the OAuth error code of a
 * token call's 400 (e.g. `invalid_grant`: the code or refresh token can no
 * longer be exchanged); `status` 0 is a network error.
 */
export class TraktError extends Error {
  constructor(
    readonly call: string,
    readonly status: number,
    readonly oauthError: string | null = null,
    options?: { cause: unknown },
    /** Seconds Trakt asked to wait (a 429's `Retry-After`). */
    readonly retryAfter: number | null = null,
  ) {
    super(`Trakt ${call} failed: ${status}${oauthError ? ` ${oauthError}` : ''}`, options);
    this.name = 'TraktError';
  }
}

export interface TraktClient {
  /** The authorize URL for a PKCE sign-in (S256). */
  authorizeUrl(input: { redirectUri: string; state: string; codeChallenge: string }): string;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<TraktTokens>;
  /** Single-use: the refresh token sent is spent even if the answer is lost. */
  refresh(input: { refreshToken: string; redirectUri: string }): Promise<TraktTokens>;
  revoke(accessToken: string): Promise<void>;
  user(accessToken: string): Promise<TraktUser>;
  /** `episodes.watched_at` of `/sync/last_activities` (null if absent). */
  episodeActivity(accessToken: string): Promise<string | null>;
  /** One page of `/sync/watched/shows`. */
  watchedShows(accessToken: string, page: number, limit: number): Promise<Page<WatchedShow>>;
  /** One page of `/sync/history/shows/:id`: every play of that Show's Episodes. */
  showHistory(
    accessToken: string,
    traktShowId: number,
    page: number,
    limit: number,
  ): Promise<Page<Play>>;
}

export interface Page<T> {
  items: T[];
  /** From `X-Pagination-Page-Count` (at least 1). */
  pageCount: number;
  /** From `X-Pagination-Item-Count` (null if absent). */
  itemCount: number | null;
}

export interface WatchedShow {
  traktId: number;
  title: string;
  year: number | null;
  tvdb: number | null;
  imdb: string | null;
  tmdb: number | null;
  /** Watched Episodes with Trakt's last watched instant (epoch ms, or null). */
  episodes: { season: number; number: number; lastWatchedAt: number | null }[];
}

export interface Play {
  season: number;
  number: number;
  /** Epoch ms. */
  watchedAt: number;
}

/**
 * `fetcher` defaults to the global `fetch`; scheduled steps pass their
 * metered one so each call counts against the tick's budget. `now` stamps
 * token expiry (read before each call, so the expiry is never late).
 */
export function traktClient(
  clientId: string,
  fetcher: typeof fetch = (...args) => fetch(...args),
  now: () => number = Date.now,
): TraktClient {
  async function post(call: string, path: string, body: Record<string, string>) {
    let res: Response;
    try {
      res = await fetcher(`${TRAKT_AUTH}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          'trakt-api-key': clientId,
          'trakt-api-version': '2',
        },
        body: JSON.stringify(body),
        redirect: 'manual',
      });
    } catch (error) {
      // The cause keeps a scheduler budget refusal recognizable (architecture §8).
      throw new TraktError(call, 0, null, { cause: error });
    }
    return res;
  }

  async function tokens(call: string, body: Record<string, string>): Promise<TraktTokens> {
    const sentAt = now();
    const res = await post(call, '/oauth/token', body);
    if (!res.ok) {
      const parsed = await jsonObject(res, call);
      const oauthError =
        typeof parsed.error === 'string' && /^[a-z_]{1,64}$/.test(parsed.error)
          ? parsed.error
          : null;
      throw new TraktError(call, res.status, oauthError);
    }
    const data = await jsonObject(res, call);
    const { access_token, refresh_token, expires_in } = data;
    if (
      typeof access_token !== 'string' ||
      !access_token ||
      typeof refresh_token !== 'string' ||
      !refresh_token ||
      typeof expires_in !== 'number' ||
      !(expires_in > 0)
    ) {
      throw new TraktError(call, res.status, 'bad_response');
    }
    return {
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresAt: sentAt + expires_in * 1000,
    };
  }

  return {
    authorizeUrl({ redirectUri, state, codeChallenge }) {
      const url = new URL('/oauth/authorize', TRAKT_AUTH);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      }).toString();
      return url.href;
    },

    exchangeCode({ code, codeVerifier, redirectUri }) {
      return tokens('token', {
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier,
      });
    },

    refresh({ refreshToken, redirectUri }) {
      return tokens('refresh', {
        refresh_token: refreshToken,
        client_id: clientId,
        redirect_uri: redirectUri,
        grant_type: 'refresh_token',
      });
    },

    async revoke(accessToken) {
      const res = await post('revoke', '/oauth/revoke', {
        token: accessToken,
        client_id: clientId,
      });
      if (!res.ok) throw new TraktError('revoke', res.status);
    },

    async user(accessToken) {
      let res: Response;
      try {
        res = await fetcher(`${TRAKT_API}/users/settings`, {
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': USER_AGENT,
            'trakt-api-key': clientId,
            'trakt-api-version': '2',
            Authorization: `Bearer ${accessToken}`,
          },
          redirect: 'manual',
        });
      } catch (error) {
        throw new TraktError('user', 0, null, { cause: error });
      }
      if (!res.ok) throw new TraktError('user', res.status);
      const data = (await jsonObject(res, 'user')) as {
        user?: { ids?: { uuid?: unknown; slug?: unknown } };
      };
      const uuid = data.user?.ids?.uuid;
      const slug = data.user?.ids?.slug;
      if (typeof uuid !== 'string' || !uuid || typeof slug !== 'string' || !slug) {
        throw new TraktError('user', res.status, 'bad_response');
      }
      // Only the ids are kept: the settings also carry the e-mail, never stored.
      return { uuid: uuid.slice(0, 64), slug: slug.slice(0, 64) };
    },

    async episodeActivity(accessToken) {
      const { body } = await apiGet('activity', '/sync/last_activities', accessToken);
      const at = obj(obj(body)?.episodes)?.watched_at;
      return typeof at === 'string' && at.length <= 64 ? at : null;
    },

    async watchedShows(accessToken, page, limit) {
      // If a page comes without seasons (the default shape changed before, ADR
      // 0007), the Show's history still gives its Episodes.
      const { body, res } = await apiGet(
        'watched',
        `/sync/watched/shows?page=${page}&limit=${limit}`,
        accessToken,
      );
      // Anything but a list is not an empty history: read as one, it would
      // let a confirm start sync with nothing imported.
      if (!Array.isArray(body)) throw new TraktError('watched', res.status, 'bad_response');
      const items = body.flatMap((raw): WatchedShow[] => {
        const show = obj(obj(raw)?.show);
        const ids = obj(show?.ids);
        const traktId = int(ids?.trakt);
        const title = typeof show?.title === 'string' ? show.title.slice(0, 200) : null;
        if (traktId === null || title === null) return [];
        const episodes: WatchedShow['episodes'] = [];
        const seasons = obj(raw)?.seasons;
        for (const season of Array.isArray(seasons) ? seasons : []) {
          const s = int(obj(season)?.number);
          const eps = obj(season)?.episodes;
          if (s === null || !Array.isArray(eps)) continue;
          for (const ep of eps) {
            const n = int(obj(ep)?.number);
            if (n === null) continue;
            episodes.push({
              season: s,
              number: n,
              lastWatchedAt: instant(obj(ep)?.last_watched_at),
            });
          }
        }
        const imdb = ids?.imdb;
        return [
          {
            traktId,
            title,
            year: int(show?.year),
            tvdb: int(ids?.tvdb),
            imdb: typeof imdb === 'string' && /^tt\d{1,12}$/.test(imdb) ? imdb : null,
            tmdb: int(ids?.tmdb),
            episodes,
          },
        ];
      });
      // Items of a shape this client cannot read: not an empty page.
      if (body.length > 0 && items.length === 0) {
        throw new TraktError('watched', res.status, 'bad_response');
      }
      return { items, ...pagination(res) };
    },

    async showHistory(accessToken, traktShowId, page, limit) {
      const { body, res } = await apiGet(
        'history',
        `/sync/history/shows/${traktShowId}?page=${page}&limit=${limit}`,
        accessToken,
      );
      if (!Array.isArray(body)) throw new TraktError('history', res.status, 'bad_response');
      const items = body.flatMap((raw): Play[] => {
        const ep = obj(obj(raw)?.episode);
        const season = int(ep?.season);
        const number = int(ep?.number);
        const watchedAt = instant(obj(raw)?.watched_at);
        return season === null || number === null || watchedAt === null
          ? []
          : [{ season, number, watchedAt }];
      });
      return { items, ...pagination(res) };
    },
  };

  /** A signed-in GET on api.trakt.tv; any answer but 2xx is a TraktError. */
  async function apiGet(call: string, path: string, accessToken: string) {
    let res: Response;
    try {
      res = await fetcher(`${TRAKT_API}${path}`, {
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': USER_AGENT,
          'trakt-api-key': clientId,
          'trakt-api-version': '2',
          Authorization: `Bearer ${accessToken}`,
        },
        redirect: 'manual',
      });
    } catch (error) {
      throw new TraktError(call, 0, null, { cause: error });
    }
    if (!res.ok) {
      const after = Number(res.headers.get('Retry-After'));
      // Drain the body so the connection is released; its content is not needed.
      await res.body?.cancel();
      throw new TraktError(call, res.status, null, undefined, after > 0 ? after : null);
    }
    let body: unknown;
    let text: string;
    try {
      text = await res.text();
    } catch (error) {
      throw new TraktError(call, 0, null, { cause: error });
    }
    try {
      body = JSON.parse(text);
    } catch {
      throw new TraktError(call, res.status, 'bad_response');
    }
    return { body, res };
  }
}

const obj = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const int = (v: unknown): number | null => (Number.isSafeInteger(v) ? (v as number) : null);

/** An ISO instant as epoch ms; null if absent or unreadable. */
function instant(v: unknown): number | null {
  if (typeof v !== 'string' || v.length > 40) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function pagination(res: Response): { pageCount: number; itemCount: number | null } {
  const pages = Number(res.headers.get('X-Pagination-Page-Count'));
  const items = res.headers.get('X-Pagination-Item-Count');
  return {
    pageCount: Number.isSafeInteger(pages) && pages > 0 ? pages : 1,
    itemCount: items !== null && Number.isSafeInteger(Number(items)) ? Number(items) : null,
  };
}

/**
 * The response body as an object; {} when it is not JSON or not an object.
 * A body read that fails (a reset, or a cut at a tick's deadline) is a
 * TraktError whose cause keeps a budget refusal recognizable (architecture §8).
 */
async function jsonObject(res: Response, call: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await res.text();
  } catch (error) {
    throw new TraktError(call, 0, null, { cause: error });
  }
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
