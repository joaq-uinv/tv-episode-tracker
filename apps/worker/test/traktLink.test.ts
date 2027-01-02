import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import { traktAccounts, traktOauthStates } from '../src/db/schema';
import { createRepositories, type UserId } from '../src/repositories';
import { traktClient } from '../src/providers/trakt';
import { toBase64Url } from '../src/security/crypto';
import { createSession, SESSION_COOKIE } from '../src/security/sessions';
import { decryptToken, encryptToken, TokenDecryptError } from '../src/security/tokenCrypto';
import { BudgetExhaustedError } from '../src/services/scheduler/budget';
import { REFRESH_WINDOW_MS, traktLinkService } from '../src/services/traktLink';
import { signedInUser } from './fixtures';
import { client, ORIGIN } from './http';
import { fakeTrakt } from './trakt';

const db = createDb(env.DB);
const repos = createRepositories(db);
const KEY = env.TOKEN_ENCRYPTION_KEY!;
const CALLBACK = `${ORIGIN}/api/trakt/oauth/callback`;
const DAY = 24 * 60 * 60 * 1000;

afterEach(() => {
  vi.restoreAllMocks();
});

async function signedIn() {
  const { userId, cookie } = await signedInUser();
  const c = client();
  c.cookie = cookie;
  return { userId, c };
}

/** Starts a sign-in; answers the authorize URL's parameters. */
async function start(c: ReturnType<typeof client>) {
  const res = await c.call('/trakt/oauth/start', { body: {} });
  expect(res.status).toBe(200);
  const { url } = await res.json<{ url: string }>();
  return new URL(url);
}

/** Trakt's redirect back, as the browser would follow it. */
async function callback(c: ReturnType<typeof client>, query: Record<string, string>) {
  const res = await c.call(`/trakt/oauth/callback?${new URLSearchParams(query).toString()}`);
  expect(res.status).toBe(302);
  return res.headers.get('Location');
}

async function link(c: ReturnType<typeof client>) {
  const authorize = await start(c);
  return callback(c, { state: authorize.searchParams.get('state')!, code: 'good-code' });
}

const accountOf = async (userId: UserId) =>
  (await db.select().from(traktAccounts).where(eq(traktAccounts.userId, userId)))[0];

describe('Trakt link (spec FR-60, ADR 0007)', () => {
  it('signs in with PKCE and stores the account with encrypted tokens', async () => {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();

    const authorize = await start(c);
    expect(authorize.origin).toBe('https://auth.trakt.tv');
    expect(authorize.pathname).toBe('/oauth/authorize');
    const params = Object.fromEntries(authorize.searchParams);
    expect(params).toMatchObject({
      response_type: 'code',
      client_id: 'test-trakt-client-id',
      redirect_uri: CALLBACK,
      code_challenge_method: 'S256',
    });
    expect(params.state).toMatch(/^[\w-]{43}$/);

    expect(await callback(c, { state: params.state!, code: 'good-code' })).toBe(
      '/ajustes?trakt=linked',
    );

    // The exchange sends the verifier whose S256 is the challenge, and no secret.
    const exchange = trakt.calls.find((call) => call.url.pathname === '/oauth/token')!;
    expect(exchange.url.origin).toBe('https://auth.trakt.tv');
    expect(exchange.body).toMatchObject({
      code: 'good-code',
      grant_type: 'authorization_code',
      redirect_uri: CALLBACK,
      client_id: 'test-trakt-client-id',
    });
    expect(exchange.body).not.toHaveProperty('client_secret');
    const verifier = exchange.body.code_verifier!;
    expect(verifier).toMatch(/^[\w-]{43,128}$/);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    expect(toBase64Url(new Uint8Array(digest))).toBe(params.code_challenge);
    const settings = trakt.calls.find((call) => call.url.pathname === '/users/settings')!;
    expect(settings.url.origin).toBe('https://api.trakt.tv');
    expect(settings.authorization).toBe('Bearer access-1');

    const row = await accountOf(userId);
    expect(row).toMatchObject({
      traktUserUuid: 'uuid-1',
      traktUserSlug: 'owner',
      status: 'active',
      redirectUri: CALLBACK,
      syncStartedAt: null,
    });
    expect(JSON.stringify(row)).not.toMatch(/access-1|refresh-1|secret@example\.com/);
    expect(await decryptToken(KEY, row!.accessTokenEnc, `${userId}:trakt:access`)).toBe('access-1');
    expect(await decryptToken(KEY, row!.refreshTokenEnc, `${userId}:trakt:refresh`)).toBe(
      'refresh-1',
    );
    expect(row!.expiresAt - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    // The sign-in was used up.
    expect(await repos.trakt.pendingSignIns(userId, 0)).toBe(0);

    expect(await (await c.call('/trakt/link')).json()).toMatchObject({
      available: true,
      linked: true,
      status: 'active',
      username: 'owner',
    });
    // A first link starts the import (spec FR-61), which the scheduler runs.
    expect(await (await c.call('/trakt/import')).json()).toMatchObject({
      status: 'running',
      kind: 'import',
      listing: true,
      preview: null,
    });
  });

  it('accepts a callback once', async () => {
    fakeTrakt();
    const { c } = await signedIn();
    const state = (await start(c)).searchParams.get('state')!;
    expect(await callback(c, { state, code: 'good-code' })).toBe('/ajustes?trakt=linked');
    expect(await callback(c, { state, code: 'good-code' })).toBe('/ajustes?trakt=expired');
  });

  it('refuses an expired sign-in and keeps only the latest one', async () => {
    fakeTrakt();
    const { userId, c } = await signedIn();
    const first = (await start(c)).searchParams.get('state')!;
    const second = (await start(c)).searchParams.get('state')!;
    expect(await repos.trakt.pendingSignIns(userId, 0)).toBe(1);
    expect(await callback(c, { state: first, code: 'good-code' })).toBe('/ajustes?trakt=expired');
    await db
      .update(traktOauthStates)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(traktOauthStates.userId, userId));
    expect(await callback(c, { state: second, code: 'good-code' })).toBe('/ajustes?trakt=expired');
    expect(await accountOf(userId)).toBeUndefined();
  });

  it('links nothing for another User’s sign-in, and leaves it in place', async () => {
    fakeTrakt();
    const owner = await signedIn();
    const other = await signedIn();
    const state = (await start(owner.c)).searchParams.get('state')!;
    expect(await callback(other.c, { state, code: 'good-code' })).toBe('/ajustes?trakt=expired');
    expect(await accountOf(other.userId)).toBeUndefined();
    expect(await repos.trakt.pendingSignIns(owner.userId, 0)).toBe(1);
  });

  it('needs a session on the callback', async () => {
    fakeTrakt();
    const { c } = await signedIn();
    const state = (await start(c)).searchParams.get('state')!;
    const anonymous = client();
    expect(await callback(anonymous, { state, code: 'good-code' })).toBe('/ajustes?trakt=session');
  });

  it('reports a denial and a failed exchange without linking', async () => {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();
    let state = (await start(c)).searchParams.get('state')!;
    expect(await callback(c, { state, error: 'access_denied' })).toBe('/ajustes?trakt=denied');
    state = (await start(c)).searchParams.get('state')!;
    expect(await callback(c, { state, code: 'bad-code' })).toBe('/ajustes?trakt=error');
    state = (await start(c)).searchParams.get('state')!;
    trakt.fail.set('/oauth/token', 'network');
    expect(await callback(c, { state, code: 'good-code' })).toBe('/ajustes?trakt=error');
    // The user lookup fails after the exchange: the fresh token is revoked.
    state = (await start(c)).searchParams.get('state')!;
    trakt.fail.set('/users/settings', { status: 503 });
    expect(await callback(c, { state, code: 'good-code' })).toBe('/ajustes?trakt=error');
    expect([...trakt.revoked]).toEqual(['access-1']);
    expect(await accountOf(userId)).toBeUndefined();
  });

  it('revokes the fresh token when storing the account fails', async () => {
    const trakt = fakeTrakt();
    const { userId } = await signedIn();
    const failing = {
      trakt: {
        ...repos.trakt,
        insertAccount: () => Promise.reject(new Error('D1 down')),
      },
      traktImport: repos.traktImport,
    };
    const service = traktLinkService({
      repos: failing,
      client: traktClient('test-trakt-client-id'),
      key: KEY,
    });
    const authorize = new URL(await service.start(userId, CALLBACK, Date.now()));
    await expect(
      service.finish(
        userId,
        { state: authorize.searchParams.get('state')!, code: 'good-code' },
        CALLBACK,
        Date.now(),
      ),
    ).rejects.toThrow('D1 down');
    expect([...trakt.revoked]).toEqual(['access-1']);
  });

  it('goes back to Ajustes, revoking the fresh token, when something unexpected fails', async () => {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();
    const state = (await start(c)).searchParams.get('state')!;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValue(new Error('boom'));
    expect(await callback(c, { state, code: 'good-code' })).toBe('/ajustes?trakt=error');
    expect([...trakt.revoked]).toEqual(['access-1']);
    expect(await accountOf(userId)).toBeUndefined();
  });

  it('goes back to Ajustes when the session lookup itself fails', async () => {
    fakeTrakt();
    const { c } = await signedIn();
    const state = (await start(c)).searchParams.get('state')!;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // The session cookie is hashed first: make that fail, as a D1 error would.
    vi.spyOn(crypto.subtle, 'digest').mockRejectedValue(new Error('boom'));
    expect(await callback(c, { state, code: 'good-code' })).toBe('/ajustes?trakt=error');
  });

  it('refuses to start while linked, and without the app’s Origin', async () => {
    fakeTrakt();
    const { c } = await signedIn();
    expect((await c.call('/trakt/oauth/start', { body: {}, origin: null })).status).toBe(403);
    await link(c);
    const again = await c.call('/trakt/oauth/start', { body: {} });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'already_linked' });
  });

  it('needs a session for status, start and unlink', async () => {
    const anonymous = client();
    expect((await anonymous.call('/trakt/link')).status).toBe(401);
    expect((await anonymous.call('/trakt/oauth/start', { body: {} })).status).toBe(401);
    expect((await anonymous.call('/trakt/link', { method: 'DELETE' })).status).toBe(401);
  });

  it('unlinks: deletes the account, then revokes the token at Trakt', async () => {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();
    await link(c);
    const res = await c.call('/trakt/link', { method: 'DELETE' });
    expect(await res.json()).toEqual({ revoked: true });
    expect([...trakt.revoked]).toEqual(['access-1']);
    const revoke = trakt.calls.find((call) => call.url.pathname === '/oauth/revoke')!;
    expect(revoke.url.origin).toBe('https://auth.trakt.tv');
    expect(revoke.body).toEqual({ token: 'access-1', client_id: 'test-trakt-client-id' });
    expect(await accountOf(userId)).toBeUndefined();
    expect(await (await c.call('/trakt/link')).json()).toMatchObject({ linked: false });
    // Again: nothing to unlink.
    expect(await (await c.call('/trakt/link', { method: 'DELETE' })).json()).toEqual({
      revoked: false,
    });
  });

  it('unlinks even when Trakt cannot be reached', async () => {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();
    await link(c);
    trakt.fail.set('/oauth/revoke', 'network');
    expect(await (await c.call('/trakt/link', { method: 'DELETE' })).json()).toEqual({
      revoked: false,
    });
    expect(await accountOf(userId)).toBeUndefined();
  });

  it('reconnects a needs_relink account for the same Trakt user only', async () => {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();
    await link(c);
    await db
      .update(traktAccounts)
      .set({ status: 'needs_relink', syncStartedAt: 123 })
      .where(eq(traktAccounts.userId, userId));
    const before = (await accountOf(userId))!;

    // Another Trakt account: refused, its fresh token revoked, nothing changes.
    trakt.user = { uuid: 'uuid-2', slug: 'someone' };
    expect(await link(c)).toBe('/ajustes?trakt=other_account');
    expect([...trakt.revoked]).toEqual(['access-2']);
    expect(await accountOf(userId)).toEqual(before);

    // The same Trakt user, renamed: only the tokens and the slug change.
    trakt.user = { uuid: 'uuid-1', slug: 'owner-renamed' };
    expect(await link(c)).toBe('/ajustes?trakt=reconnected');
    const after = (await accountOf(userId))!;
    expect(after).toMatchObject({
      status: 'active',
      traktUserSlug: 'owner-renamed',
      syncStartedAt: 123,
      linkedAt: before.linkedAt,
    });
    expect(await decryptToken(KEY, after.accessTokenEnc, `${userId}:trakt:access`)).toBe(
      'access-3',
    );
  });
});

describe('Trakt token refresh (ADR 0007)', () => {
  async function linked() {
    const trakt = fakeTrakt();
    const { userId, c } = await signedIn();
    await link(c);
    const service = traktLinkService({
      repos,
      client: traktClient('test-trakt-client-id'),
      key: KEY,
    });
    const expiresAt = (await accountOf(userId))!.expiresAt;
    return { trakt, userId, service, expiresAt };
  }

  it('waits until at most 2 days are left', async () => {
    const { trakt, userId, service, expiresAt } = await linked();
    const calls = trakt.calls.length;
    expect(await service.refreshIfDue(userId, expiresAt - REFRESH_WINDOW_MS - 1)).toBe('not_due');
    expect(trakt.calls.length).toBe(calls);
  });

  it('stores the new pair, sending the sign-in’s redirect URI', async () => {
    const { trakt, userId, service, expiresAt } = await linked();
    expect(await service.refreshIfDue(userId, expiresAt - REFRESH_WINDOW_MS)).toBe('refreshed');
    const call = trakt.calls.at(-1)!;
    expect(call.url.href).toBe('https://auth.trakt.tv/oauth/token');
    expect(call.body).toMatchObject({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      redirect_uri: CALLBACK,
    });
    const row = (await accountOf(userId))!;
    expect(await decryptToken(KEY, row.refreshTokenEnc, `${userId}:trakt:refresh`)).toBe(
      'refresh-2',
    );
    expect(await decryptToken(KEY, row.accessTokenEnc, `${userId}:trakt:access`)).toBe('access-2');
    expect(row.expiresAt).toBeGreaterThan(expiresAt);
    // The next one is not due for days.
    expect(await service.refreshIfDue(userId, expiresAt - REFRESH_WINDOW_MS)).toBe('not_due');
  });

  it('marks the account needs_relink when Trakt refuses the refresh token', async () => {
    const { trakt, userId, service, expiresAt } = await linked();
    trakt.refreshTokens.clear(); // e.g. a lost answer already spent it
    expect(await service.refreshIfDue(userId, expiresAt)).toBe('needs_relink');
    expect((await accountOf(userId))!.status).toBe('needs_relink');
    // No more refresh attempts; the PWA offers Reconectar.
    expect(await service.refreshIfDue(userId, expiresAt)).toBe('not_due');
    const c = client();
    expect(
      await (await c.call('/trakt/link', { cookie: await cookieOf(userId) })).json(),
    ).toMatchObject({
      status: 'needs_relink',
    });
  });

  it('keeps the account active after a transient failure', async () => {
    const { trakt, userId, service, expiresAt } = await linked();
    trakt.fail.set('/oauth/token', 'network');
    expect(await service.refreshIfDue(userId, expiresAt)).toBe('failed');
    trakt.fail.set('/oauth/token', { status: 503 });
    expect(await service.refreshIfDue(userId, expiresAt)).toBe('failed');
    expect((await accountOf(userId))!.status).toBe('active');
    expect(await service.refreshIfDue(userId, expiresAt)).toBe('refreshed');
  });

  it('lets a budget refusal through to the step, leaving the account as it was', async () => {
    const { userId, expiresAt } = await linked();
    const refusing = traktLinkService({
      repos,
      client: traktClient('test-trakt-client-id', () =>
        Promise.reject(new BudgetExhaustedError('fetches')),
      ),
      key: KEY,
    });
    await expect(refusing.refreshIfDue(userId, expiresAt)).rejects.toSatisfy(
      (e: unknown) => e instanceof Error && e.cause instanceof BudgetExhaustedError,
    );
    expect((await accountOf(userId))!.status).toBe('active');
  });

  it('revokes a refreshed token whose account was unlinked meanwhile', async () => {
    const { trakt, userId, expiresAt } = await linked();
    const racing = traktLinkService({
      repos,
      client: traktClient('test-trakt-client-id', async (input, init) => {
        const res = await fetch(input, init);
        // The unlink lands while Trakt answers the refresh.
        if (new URL(input instanceof Request ? input.url : input).pathname === '/oauth/token')
          await repos.trakt.unlink(userId);
        return res;
      }),
      key: KEY,
    });
    expect(await racing.refreshIfDue(userId, expiresAt)).toBe('failed');
    expect(trakt.revoked.has('access-2')).toBe(true);
  });

  it('treats a response cut mid-body as a transient failure', async () => {
    const { userId, expiresAt } = await linked();
    const cut = traktLinkService({
      repos,
      client: traktClient('test-trakt-client-id', () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new TypeError('connection reset'));
              },
            }),
          ),
        ),
      ),
      key: KEY,
    });
    expect(await cut.refreshIfDue(userId, expiresAt)).toBe('failed');
    expect((await accountOf(userId))!.status).toBe('active');
  });

  it('does not mark needs_relink for a refresh token already replaced', async () => {
    const { userId, expiresAt } = await linked();
    const stale = (await accountOf(userId))!.refreshTokenEnc;
    const service = traktLinkService({
      repos,
      client: traktClient('test-trakt-client-id'),
      key: KEY,
    });
    expect(await service.refreshIfDue(userId, expiresAt)).toBe('refreshed');
    expect(await repos.trakt.markNeedsRelink(userId, stale)).toBe(false);
    expect((await accountOf(userId))!.status).toBe('active');
  });
});

describe('token encryption', () => {
  it('round-trips and is bound to its key, owner and purpose', async () => {
    const sealed = await encryptToken(KEY, 'tok', 'u1:trakt:access');
    expect(sealed).toMatch(/^v1\./);
    expect(sealed).not.toContain('tok');
    expect(await encryptToken(KEY, 'tok', 'u1:trakt:access')).not.toBe(sealed);
    expect(await decryptToken(KEY, sealed, 'u1:trakt:access')).toBe('tok');
    await expect(decryptToken(KEY, sealed, 'u2:trakt:access')).rejects.toBeInstanceOf(
      TokenDecryptError,
    );
    await expect(decryptToken(KEY, sealed, 'u1:trakt:refresh')).rejects.toBeInstanceOf(
      TokenDecryptError,
    );
    await expect(
      decryptToken('another-key-0123456789abcdef0123456789', sealed, 'u1:trakt:access'),
    ).rejects.toBeInstanceOf(TokenDecryptError);
    await expect(decryptToken(KEY, 'v1.!!', 'u1:trakt:access')).rejects.toBeInstanceOf(
      TokenDecryptError,
    );
  });
});

async function cookieOf(userId: UserId) {
  return `${SESSION_COOKIE}=${await createSession(db, userId, undefined, Date.now())}`;
}
