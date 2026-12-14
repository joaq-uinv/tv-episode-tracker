import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { telegramLinkCodes, telegramLinks } from '../db/schema';
import type { UserId } from './userId';

/** A User's own side of Telegram linking (spec FR-42); redeeming lives in security/telegram. */
export function telegramRepository(db: Db) {
  return {
    async link(userId: UserId): Promise<{ linkedAt: number } | undefined> {
      const [row] = await db
        .select({ linkedAt: telegramLinks.linkedAt })
        .from(telegramLinks)
        .where(eq(telegramLinks.userId, userId));
      return row;
    },

    /** Stores a new code's hash and voids the User's earlier unused codes. */
    async replaceLinkCode(userId: UserId, codeHash: string, expiresAt: number, now: number) {
      await db.batch([
        db
          .update(telegramLinkCodes)
          .set({ usedAt: now })
          .where(and(eq(telegramLinkCodes.userId, userId), isNull(telegramLinkCodes.usedAt))),
        db.insert(telegramLinkCodes).values({ codeHash, userId, expiresAt }),
      ]);
    },

    async unlink(userId: UserId): Promise<void> {
      await db.delete(telegramLinks).where(eq(telegramLinks.userId, userId));
    },
  };
}
