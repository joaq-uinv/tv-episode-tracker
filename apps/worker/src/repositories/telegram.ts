import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { alerts, telegramLinkCodes, telegramLinks } from '../db/schema';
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

    /**
     * Unlinks the User's chat and, in the same D1 batch, closes their pending
     * New Episode Alerts, Postponement Notices and Weekly Digests without a
     * message (`sent`, no message id): unlinking cancels their delivery, so a
     * later link, maybe to another chat, gets no backlog (spec FR-42). A
     * `system` alert (about the service, for the Owner) is not the User's
     * backlog and is left alone.
     */
    async unlink(userId: UserId, now: number): Promise<void> {
      await db.batch([
        db.delete(telegramLinks).where(eq(telegramLinks.userId, userId)),
        db
          .update(alerts)
          .set({ status: 'sent', sentAt: now })
          .where(
            and(
              eq(alerts.userId, userId),
              eq(alerts.status, 'pending'),
              inArray(alerts.kind, ['new_episode', 'postponement', 'digest']),
            ),
          ),
      ]);
    },
  };
}
