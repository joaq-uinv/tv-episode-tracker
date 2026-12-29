import { and, asc, count, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { recoveryCodes, users } from '../db/schema';
import type { UserId } from './userId';

export interface Profile {
  displayName: string;
  timeZone: string;
  locale: string;
  quietStart: string;
  quietEnd: string;
  digestEnabled: boolean;
}

/** What a User can change from Ajustes (spec FR-32, FR-35; architecture §6). */
export type SettingsPatch = Partial<
  Pick<Profile, 'displayName' | 'timeZone' | 'quietStart' | 'quietEnd' | 'digestEnabled'>
>;

export function usersRepository(db: Db) {
  return {
    async profile(userId: UserId): Promise<Profile | undefined> {
      const [row] = await db
        .select({
          displayName: users.displayName,
          timeZone: users.timeZone,
          locale: users.locale,
          quietStart: users.quietStart,
          quietEnd: users.quietEnd,
          digestEnabled: users.digestEnabled,
        })
        .from(users)
        .where(eq(users.id, userId));
      return row;
    },

    /** Whether this User is the Owner: the earliest User (created_at, then id). */
    async isOwner(userId: UserId): Promise<boolean> {
      const [first] = await db
        .select({ id: users.id })
        .from(users)
        .orderBy(asc(users.createdAt), asc(users.id))
        .limit(1);
      return first?.id === userId;
    },

    /** Applies a settings patch to the User's own row only. */
    async updateSettings(userId: UserId, patch: SettingsPatch): Promise<void> {
      await db.update(users).set(patch).where(eq(users.id, userId));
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
