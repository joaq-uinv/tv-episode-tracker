import { asc, eq, gt } from 'drizzle-orm';
import type { Db } from '../db/client';
import { traktAccounts, traktImports } from '../db/schema';
import type { UserId } from '../repositories/userId';
import { mintUserId } from './mintUserId';

/** What the Trakt scheduler steps need to decide whether a User has work. */
export interface TraktUser {
  userId: UserId;
  status: 'active' | 'needs_relink';
  /** When the access token expires (epoch ms). */
  expiresAt: number;
  syncStartedAt: number | null;
  /** The User's import, if one was ever started. */
  importStatus: (typeof traktImports.$inferSelect)['status'] | null;
}

/**
 * The Users with a linked Trakt account, by id, after `afterId` (architecture
 * §5.1): the way the Trakt scheduler steps get a UserId. A stored Trakt link
 * is a credential the User created by signing in to Trakt from their own
 * session, as a Linked Chat is for the bot. Steps then act for one User at a
 * time, only through repository methods that take that UserId. No tokens are
 * returned here.
 */
export async function traktUsers(db: Db, afterId: string, limit: number): Promise<TraktUser[]> {
  const rows = await db
    .select({
      userId: traktAccounts.userId,
      status: traktAccounts.status,
      expiresAt: traktAccounts.expiresAt,
      syncStartedAt: traktAccounts.syncStartedAt,
      importStatus: traktImports.status,
    })
    .from(traktAccounts)
    .leftJoin(traktImports, eq(traktImports.userId, traktAccounts.userId))
    .where(gt(traktAccounts.userId, afterId))
    .orderBy(asc(traktAccounts.userId))
    .limit(limit);
  return rows.map((r) => ({ ...r, userId: mintUserId(r.userId) }));
}
