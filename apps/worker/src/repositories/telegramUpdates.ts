import { eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { telegramUpdates } from '../db/schema';

/** Webhook dedupe by update_id (spec FR-53). Operational data: no owner, no UserId. */
export function telegramUpdatesRepository(db: Db) {
  return {
    /** True the first time an update_id is seen. */
    async claim(updateId: number): Promise<boolean> {
      const rows = await db
        .insert(telegramUpdates)
        .values({ updateId })
        .onConflictDoNothing()
        .returning({ updateId: telegramUpdates.updateId });
      return rows.length > 0;
    },

    /** Forgets an update whose handling failed, so Telegram's redelivery is processed. */
    async release(updateId: number): Promise<void> {
      await db.delete(telegramUpdates).where(eq(telegramUpdates.updateId, updateId));
    },
  };
}
