import type { Repositories, UserId } from '../repositories';
import type { TraktAccount } from '../repositories/trakt';
import { TraktError, type TraktClient, type TraktTokens } from '../providers/trakt';
import { randomToken, sha256Hex, toBase64Url } from '../security/crypto';
import { decryptToken, encryptToken, TokenDecryptError } from '../security/tokenCrypto';
import { budgetCut } from './scheduler/dispatcher';

/**
 * Linking and unlinking Trakt (spec FR-60, ADR 0007): PKCE sign-in,
 * reconnect after a refused refresh, unlink with revoke, and the early
 * token refresh that the Trakt scheduler steps run first for each User.
 */

export const SIGN_IN_TTL_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A token is refreshed when at most this much of its 7 days is left (ADR 0007). */
export const REFRESH_WINDOW_MS = 2 * DAY_MS;

/** What a finished callback did; the PWA shows a message for each. */
export type CallbackResult =
  'linked' | 'reconnected' | 'denied' | 'expired' | 'other_account' | 'error';

export type RefreshResult = 'not_due' | 'refreshed' | 'needs_relink' | 'failed';

const aad = (userId: UserId, purpose: 'access' | 'refresh' | 'verifier') =>
  `${userId}:trakt:${purpose}`;

export async function hashState(state: string) {
  return sha256Hex(`trakt-oauth-state:${state}`);
}

async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return toBase64Url(new Uint8Array(digest));
}

export function traktLinkService(deps: {
  repos: Pick<Repositories, 'trakt' | 'traktImport'>;
  client: TraktClient;
  /** TOKEN_ENCRYPTION_KEY, already checked usable. */
  key: string;
}) {
  const { repos, client, key } = deps;

  async function sealTokens(userId: UserId, tokens: TraktTokens) {
    return {
      accessTokenEnc: await encryptToken(key, tokens.accessToken, aad(userId, 'access')),
      refreshTokenEnc: await encryptToken(key, tokens.refreshToken, aad(userId, 'refresh')),
      expiresAt: tokens.expiresAt,
    };
  }

  /** Best effort: a token Trakt keeps only leaves an unused connection there. */
  async function revokeQuietly(accessToken: string): Promise<boolean> {
    try {
      await client.revoke(accessToken);
      return true;
    } catch {
      return false;
    }
  }

  /** Stores a finished sign-in: a first link, or a reconnect of the same Trakt user. */
  async function store(
    userId: UserId,
    tokens: TraktTokens,
    traktUser: { uuid: string; slug: string },
    redirectUri: string,
    now: number,
  ): Promise<CallbackResult> {
    const sealed = await sealTokens(userId, tokens);
    const existing = await repos.trakt.account(userId);
    if (!existing) {
      const inserted = await repos.trakt.insertAccount(
        userId,
        { traktUserUuid: traktUser.uuid, traktUserSlug: traktUser.slug, redirectUri, ...sealed },
        now,
      );
      if (inserted) {
        // A first link starts the import (spec FR-61). If this write fails,
        // the traktImport step starts it on its next tick all the same.
        try {
          await repos.traktImport.start(userId, 'import', now);
        } catch {
          // Linked all the same; see above.
        }
        return 'linked';
      }
    }
    const reconnected = await repos.trakt.reconnect(userId, traktUser.uuid, {
      traktUserSlug: traktUser.slug,
      redirectUri,
      ...sealed,
    });
    if (reconnected) return 'reconnected';
    await revokeQuietly(tokens.accessToken);
    return 'other_account';
  }

  return {
    /**
     * Starts a PKCE sign-in: a fresh `state` (stored hashed) and verifier
     * (stored encrypted), valid 10 minutes; answers Trakt's authorize URL.
     */
    async start(userId: UserId, redirectUri: string, now: number): Promise<string> {
      const state = randomToken(32);
      // 32 random bytes → 43 base64url characters, within PKCE's 43–128 of A-Z a-z 0-9 - _.
      const verifier = randomToken(32);
      await repos.trakt.startSignIn(
        userId,
        await hashState(state),
        await encryptToken(key, verifier, aad(userId, 'verifier')),
        now + SIGN_IN_TTL_MS,
      );
      return client.authorizeUrl({
        redirectUri,
        state,
        codeChallenge: await pkceChallenge(verifier),
      });
    },

    /**
     * Finishes a sign-in for the signed-in User. The state must be one this
     * User started, unexpired and unused. A first link stores the account;
     * a link for an existing account (`needs_relink` or not) only replaces
     * the tokens, and only for the same Trakt user: another Trakt account is
     * refused and its fresh token revoked (ADR 0007). A first link starts
     * an import; a reconnect does not.
     */
    async finish(
      userId: UserId,
      params: { state?: string | undefined; code?: string | undefined; error?: string | undefined },
      redirectUri: string,
      now: number,
    ): Promise<CallbackResult> {
      if (!params.state) return 'error';
      const verifierEnc = await repos.trakt.takeSignIn(userId, await hashState(params.state), now);
      if (!verifierEnc) return 'expired';
      if (params.error) return params.error === 'access_denied' ? 'denied' : 'error';
      if (!params.code) return 'error';

      let verifier: string;
      try {
        verifier = await decryptToken(key, verifierEnc, aad(userId, 'verifier'));
      } catch (error) {
        if (error instanceof TokenDecryptError) return 'error';
        throw error;
      }

      let tokens: TraktTokens;
      let traktUser: { uuid: string; slug: string };
      try {
        tokens = await client.exchangeCode({
          code: params.code,
          codeVerifier: verifier,
          redirectUri,
        });
      } catch (error) {
        if (error instanceof TraktError) return 'error';
        throw error;
      }
      try {
        traktUser = await client.user(tokens.accessToken);
      } catch (error) {
        await revokeQuietly(tokens.accessToken);
        if (error instanceof TraktError) return 'error';
        throw error;
      }

      try {
        return await store(userId, tokens, traktUser, redirectUri, now);
      } catch (error) {
        // Not stored: revoke, so no connection is left at Trakt.
        await revokeQuietly(tokens.accessToken);
        throw error;
      }
    },

    /**
     * Unlinks: deletes the account (and sign-ins in progress) first, then
     * revokes its token at Trakt, best effort. Answers whether Trakt
     * confirmed the revoke; false also when nothing was linked.
     */
    async unlink(userId: UserId): Promise<boolean> {
      const deleted = await repos.trakt.unlink(userId);
      if (!deleted) return false;
      let accessToken: string;
      try {
        accessToken = await decryptToken(key, deleted.accessTokenEnc, aad(userId, 'access'));
      } catch {
        return false;
      }
      return revokeQuietly(accessToken);
    },

    /** The account's access token, decrypted; throws TokenDecryptError if unreadable. */
    accessToken(userId: UserId, account: Pick<TraktAccount, 'accessTokenEnc'>): Promise<string> {
      return decryptToken(key, account.accessTokenEnc, aad(userId, 'access'));
    },

    /**
     * Refreshes the User's token when at most 2 days are left (ADR 0007):
     * the new pair is stored before anything uses it. Not retryable (a
     * refresh token works once): `invalid_grant` marks the account
     * `needs_relink`; any other failure leaves it as it was, for a later
     * tick. Meant as the first unit of a User's Trakt work in a tick.
     */
    async refreshIfDue(userId: UserId, now: number): Promise<RefreshResult> {
      const account: TraktAccount | undefined = await repos.trakt.account(userId);
      if (!account || account.status !== 'active') return 'not_due';
      if (account.expiresAt - now > REFRESH_WINDOW_MS) return 'not_due';
      let refreshToken: string;
      try {
        refreshToken = await decryptToken(key, account.refreshTokenEnc, aad(userId, 'refresh'));
      } catch (error) {
        if (!(error instanceof TokenDecryptError)) throw error;
        // Unreadable (e.g. the key changed): only a new sign-in helps.
        await repos.trakt.markNeedsRelink(userId, account.refreshTokenEnc);
        return 'needs_relink';
      }
      let tokens: TraktTokens;
      try {
        tokens = await client.refresh({ refreshToken, redirectUri: account.redirectUri });
      } catch (error) {
        // A budget refusal or deadline cut is the step's to handle (it resumes later).
        if (budgetCut(error)) throw error;
        if (error instanceof TraktError && error.oauthError === 'invalid_grant') {
          await repos.trakt.markNeedsRelink(userId, account.refreshTokenEnc);
          return 'needs_relink';
        }
        if (error instanceof TraktError) return 'failed';
        throw error;
      }
      const stored = await repos.trakt.replaceTokens(
        userId,
        account.refreshTokenEnc,
        await sealTokens(userId, tokens),
      );
      if (stored) return 'refreshed';
      // Unlinked (or relinked) meanwhile: the fresh token is nobody's, so it goes.
      await revokeQuietly(tokens.accessToken);
      return 'failed';
    },
  };
}

export type TraktLinkService = ReturnType<typeof traktLinkService>;
