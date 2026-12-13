import { and, count, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { recoveryCodes, users } from '../db/schema';
import type { UserId } from './userId';

export interface Profile {
  displayName: string;
  timeZone: string;
  locale: string;
}

export function usersRepository(db: Db) {
  return {
    async profile(userId: UserId): Promise<Profile | undefined> {
      const [row] = await db
        .select({ displayName: users.displayName, timeZone: users.timeZone, locale: users.locale })
        .from(users)
        .where(eq(users.id, userId));
      return row;
    },

    async unusedRecoveryCodes(userId: UserId): Promise<number> {
      const [row] = await db
        .select({ n: count() })
        .from(recoveryCodes)
        .where(and(eq(recoveryCodes.userId, userId), isNull(recoveryCodes.usedAt)));
      return row?.n ?? 0;
    },
  };
}
