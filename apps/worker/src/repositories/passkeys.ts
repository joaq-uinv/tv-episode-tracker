import { and, count, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { passkeys } from '../db/schema';
import type { UserId } from './userId';

/** What a User may see of their own passkeys: never the key material. */
export interface PasskeySummary {
  id: string;
  nickname: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

export type RemovePasskeyResult = 'removed' | 'not_found' | 'last_passkey';

export function passkeysRepository(db: Db) {
  return {
    list(userId: UserId): Promise<PasskeySummary[]> {
      return db
        .select({
          id: passkeys.id,
          nickname: passkeys.nickname,
          createdAt: passkeys.createdAt,
          lastUsedAt: passkeys.lastUsedAt,
        })
        .from(passkeys)
        .where(eq(passkeys.userId, userId))
        .orderBy(passkeys.createdAt);
    },

    /** Credential ids, so registration can exclude authenticators already enrolled. */
    async credentialIds(userId: UserId): Promise<{ id: string; transports: string[] | null }[]> {
      return db
        .select({ id: passkeys.credentialId, transports: passkeys.transports })
        .from(passkeys)
        .where(eq(passkeys.userId, userId));
    },

    /**
     * Revokes one passkey (spec FR-1). The last passkey cannot be removed, so
     * a User is never left with only recovery codes by accident; the check
     * and the delete are one statement.
     */
    async remove(userId: UserId, passkeyId: string): Promise<RemovePasskeyResult> {
      const others = db
        .select({ n: count() })
        .from(passkeys)
        .where(and(eq(passkeys.userId, userId), sql`${passkeys.id} <> ${passkeyId}`));
      const deleted = await db
        .delete(passkeys)
        .where(and(eq(passkeys.userId, userId), eq(passkeys.id, passkeyId), sql`(${others}) > 0`))
        .returning({ id: passkeys.id });
      if (deleted.length > 0) return 'removed';
      const [exists] = await db
        .select({ id: passkeys.id })
        .from(passkeys)
        .where(and(eq(passkeys.userId, userId), eq(passkeys.id, passkeyId)));
      return exists ? 'last_passkey' : 'not_found';
    },
  };
}
