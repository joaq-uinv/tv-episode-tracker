import { and, eq } from 'drizzle-orm';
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
     * Revokes one of the User's passkeys (spec FR-1: any of them, the last
     * one included; the User can still sign in with a recovery code).
     */
    async remove(userId: UserId, passkeyId: string): Promise<boolean> {
      const deleted = await db
        .delete(passkeys)
        .where(and(eq(passkeys.userId, userId), eq(passkeys.id, passkeyId)))
        .returning({ id: passkeys.id });
      return deleted.length > 0;
    },
  };
}
