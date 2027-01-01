import { vi } from 'vitest';

export interface TraktCall {
  url: URL;
  method: string;
  body: Record<string, string>;
  authorization: string | null;
}

/**
 * A fake Trakt (auth.trakt.tv and api.trakt.tv) for the OAuth calls.
 * Issues numbered tokens; `user` is who signs in next. A refresh token
 * works once, as on Trakt. `fail` makes the next call to a path answer an
 * error instead.
 */
export function fakeTrakt() {
  let seq = 0;
  const state = {
    calls: [] as TraktCall[],
    user: { uuid: 'uuid-1', slug: 'owner' },
    /** Valid refresh tokens; each is spent on use. */
    refreshTokens: new Set<string>(),
    /** Per path: the next answer's status and body, used once. */
    fail: new Map<string, { status: number; body?: unknown } | 'network'>(),
    /** Access tokens revoked through /oauth/revoke. */
    revoked: new Set<string>(),
  };
  const issue = () => {
    seq++;
    const refresh = `refresh-${seq}`;
    state.refreshTokens.add(refresh);
    return {
      access_token: `access-${seq}`,
      token_type: 'bearer',
      expires_in: 7 * 24 * 60 * 60,
      refresh_token: refresh,
      scope: 'public',
      created_at: 0,
    };
  };
  const answer = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'auth.trakt.tv' && url.hostname !== 'api.trakt.tv') {
      throw new Error(`unexpected fetch ${url.href}`);
    }
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, string>) : {};
    state.calls.push({
      url,
      method: init?.method ?? 'GET',
      body,
      authorization: headers.get('Authorization'),
    });
    const failure = state.fail.get(url.pathname);
    if (failure) {
      state.fail.delete(url.pathname);
      if (failure === 'network') throw new TypeError('network down');
      return Response.json(failure.body ?? {}, { status: failure.status });
    }
    if (headers.get('trakt-api-key') !== 'test-trakt-client-id') {
      return Response.json({}, { status: 403 });
    }
    switch (url.pathname) {
      case '/oauth/token': {
        if (body.grant_type === 'authorization_code') {
          if (body.code !== 'good-code' || !body.code_verifier) {
            return Response.json(
              { error: 'invalid_grant', error_description: 'bad code' },
              { status: 400 },
            );
          }
          return Response.json(issue());
        }
        if (
          body.grant_type === 'refresh_token' &&
          state.refreshTokens.delete(body.refresh_token!)
        ) {
          return Response.json(issue());
        }
        return Response.json(
          { error: 'invalid_grant', error_description: 'session not found' },
          { status: 400 },
        );
      }
      case '/oauth/revoke':
        state.revoked.add(body.token!);
        return new Response(null, { status: 200 });
      case '/users/settings':
        return Response.json({
          user: {
            username: state.user.slug,
            email: 'secret@example.com',
            ids: { slug: state.user.slug, uuid: state.user.uuid },
          },
        });
      default:
        return Response.json({}, { status: 404 });
    }
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    try {
      return Promise.resolve(answer(input, init));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return state;
}
