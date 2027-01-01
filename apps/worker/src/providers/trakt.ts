/**
 * Trakt API client, for now the OAuth part (ADR 0007): PKCE sign-in, token
 * exchange and refresh, revoke, and the signed-in user. OAuth routes live on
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
