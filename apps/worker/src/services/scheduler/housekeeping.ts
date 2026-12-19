import { housekeepingRepository, PURGE_LIMIT } from '../../repositories/housekeeping';
import type { Step } from './dispatcher';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNIT = { queries: 1 };

/**
 * Purges per daily pass. With `PURGE_LIMIT` rows per table, a pass deletes at
 * most 6 × 200 × 5 = 6,000 rows, far inside the free tier's daily writes; a
 * larger backlog is worked off over the following days.
 */
export const MAX_PURGES_PER_PASS = 5;

/**
 * Daily purge of expired sessions, WebAuthn challenges, link codes, stale
 * rate-limit counters, Telegram update ids and applied op ids (architecture
 * §8). Each unit is one bounded purge of every table; the pass goes on while
 * any table still had a full batch to delete, up to `MAX_PURGES_PER_PASS`.
 * Deleting is safe to redo.
 */
export const housekeeping: Step = {
  name: 'housekeeping',
  everyMs: DAY_MS,
  unitCost: UNIT,
  async run(ctx, cursor) {
    const repo = housekeepingRepository(ctx.d1);
    // The cursor counts the purges done in this pass.
    let purges = cursor === null ? 0 : Number(cursor);
    while (ctx.budget.has(UNIT)) {
      const deleted = await repo.purge(ctx.now);
      purges++;
      const more = Object.values(deleted).some((n) => n >= PURGE_LIMIT);
      if (!more || purges >= MAX_PURGES_PER_PASS) return { cursor: null };
      ctx.progress(String(purges));
    }
    return { cursor: String(purges) };
  },
};
