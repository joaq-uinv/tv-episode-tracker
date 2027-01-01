import { and, eq, gt } from 'drizzle-orm';
import type { Db } from '../db/client';
import {
  syncIssues,
  traktAccounts,
  traktImports,
  traktImportShows,
  traktOauthStates,
  traktOutbox,
} from '../db/schema';
import type { UserId } from './userId';

export type TraktAccount = typeof traktAccounts.$inferSelect;

export interface StoredTokens {
  accessTokenEnc: string;
  refreshTokenEnc: string;
  expiresAt: number;
}

/**
 * A User's Trakt link (spec FR-60, ADR 0007): the account row with its
 * encrypted tokens, and the PKCE sign-ins in progress. Every method is
 * scoped by `userId`.
 */
export function traktRepository(db: Db) {
  return {
    async account(userId: UserId): Promise<TraktAccount | undefined> {
      const [row] = await db.select().from(traktAccounts).where(eq(traktAccounts.userId, userId));
      return row;
    },

    /** Stores a new sign-in and drops the User's earlier ones: only the latest can finish. */
    async startSignIn(
      userId: UserId,
      stateHash: string,
      codeVerifierEnc: string,
      expiresAt: number,
    ) {
      await db.batch([
        db.delete(traktOauthStates).where(eq(traktOauthStates.userId, userId)),
        db.insert(traktOauthStates).values({ stateHash, userId, codeVerifierEnc, expiresAt }),
      ]);
    },

    /**
     * Takes (deletes) the User's sign-in with this state, answering its
     * encrypted verifier if it has not expired. Another User's state is
     * neither answered nor deleted. A second callback with the same state
     * finds nothing, so a callback is accepted once.
     */
    async takeSignIn(userId: UserId, stateHash: string, now: number): Promise<string | undefined> {
      const [row] = await db
        .delete(traktOauthStates)
        .where(and(eq(traktOauthStates.userId, userId), eq(traktOauthStates.stateHash, stateHash)))
        .returning({
          codeVerifierEnc: traktOauthStates.codeVerifierEnc,
          expiresAt: traktOauthStates.expiresAt,
        });
      return row && row.expiresAt > now ? row.codeVerifierEnc : undefined;
    },

    /** A first link. False if the User already has an account (a concurrent link won). */
    async insertAccount(
      userId: UserId,
      account: { traktUserUuid: string; traktUserSlug: string; redirectUri: string } & StoredTokens,
      now: number,
    ): Promise<boolean> {
      const rows = await db
        .insert(traktAccounts)
        .values({ userId, ...account, status: 'active', linkedAt: now })
        .onConflictDoNothing()
        .returning({ userId: traktAccounts.userId });
      return rows.length > 0;
    },

    /**
     * Reconnect (ADR 0007): new tokens for the Trakt user already linked,
     * which becomes `active`; nothing else changes (sync state, outbox,
     * cursors). False if the account is gone or is another Trakt user.
     */
    async reconnect(
      userId: UserId,
      traktUserUuid: string,
      update: { traktUserSlug: string; redirectUri: string } & StoredTokens,
    ): Promise<boolean> {
      const rows = await db
        .update(traktAccounts)
        .set({ ...update, status: 'active' })
        .where(
          and(eq(traktAccounts.userId, userId), eq(traktAccounts.traktUserUuid, traktUserUuid)),
        )
        .returning({ userId: traktAccounts.userId });
      return rows.length > 0;
    },

    /**
     * Stores a refreshed pair, only if the refresh token used is still the
     * stored one (a concurrent refresh or a relink did not replace it).
     */
    async replaceTokens(userId: UserId, usedRefreshTokenEnc: string, tokens: StoredTokens) {
      const rows = await db
        .update(traktAccounts)
        .set(tokens)
        .where(
          and(
            eq(traktAccounts.userId, userId),
            eq(traktAccounts.refreshTokenEnc, usedRefreshTokenEnc),
          ),
        )
        .returning({ userId: traktAccounts.userId });
      return rows.length > 0;
    },

    /**
     * Marks the account `needs_relink` after Trakt refused its refresh
     * token, only if that token is still the stored one: a refresh token a
     * concurrent refresh or a relink already replaced says nothing about
     * the current one.
     */
    async markNeedsRelink(userId: UserId, refusedRefreshTokenEnc: string): Promise<boolean> {
      const rows = await db
        .update(traktAccounts)
        .set({ status: 'needs_relink' })
        .where(
          and(
            eq(traktAccounts.userId, userId),
            eq(traktAccounts.refreshTokenEnc, refusedRefreshTokenEnc),
          ),
        )
        .returning({ userId: traktAccounts.userId });
      return rows.length > 0;
    },

    /**
     * Unlink: deletes the account, the User's sign-ins in progress, outbox,
     * import (with its staged Shows) and sync issues in one batch, answering
     * the deleted row (for the revoke) if there was one. The reconcile set
     * joins this batch when its table exists (architecture §6,
     * `DELETE /trakt/link`).
     */
    async unlink(userId: UserId): Promise<TraktAccount | undefined> {
      const [deleted] = await db.batch([
        db.delete(traktAccounts).where(eq(traktAccounts.userId, userId)).returning(),
        db.delete(traktOauthStates).where(eq(traktOauthStates.userId, userId)),
        db.delete(traktOutbox).where(eq(traktOutbox.userId, userId)),
        db.delete(traktImportShows).where(eq(traktImportShows.userId, userId)),
        db.delete(traktImports).where(eq(traktImports.userId, userId)),
        db.delete(syncIssues).where(eq(syncIssues.userId, userId)),
      ]);
      return deleted[0];
    },

    /** Sign-ins of the User still valid at `now` (tests and diagnostics). */
    async pendingSignIns(userId: UserId, now: number): Promise<number> {
      const rows = await db
        .select({ stateHash: traktOauthStates.stateHash })
        .from(traktOauthStates)
        .where(and(eq(traktOauthStates.userId, userId), gt(traktOauthStates.expiresAt, now)));
      return rows.length;
    },
  };
}
