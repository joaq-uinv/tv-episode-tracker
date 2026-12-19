import { housekeepingRepository, PURGE_LIMIT } from '../../repositories/housekeeping';
import type { Step } from './dispatcher';

const DAY_MS = 24 * 60 * 60 * 1000;
const UNIT = { queries: 1 };

/**
 * Daily purge of expired sessions, WebAuthn challenges, link codes, stale
 * rate-limit counters, Telegram update ids and applied op ids (architecture
 * §8). Each unit is one bounded purge of every table; the pass goes on while
 * any table still had a full batch to delete. Deleting is safe to redo.
 */
export const housekeeping: Step = {
  name: 'housekeeping',
  everyMs: DAY_MS,
  unitCost: UNIT,
  async run(ctx, cursor) {
    const repo = housekeepingRepository(ctx.d1);
    // The cursor only marks a pass in progress; each purge starts over.
    let units = cursor === null ? 0 : Number(cursor);
    while (ctx.budget.has(UNIT)) {
      const deleted = await repo.purge(ctx.now);
      units++;
      if (Object.values(deleted).every((n) => n < PURGE_LIMIT)) return { cursor: null };
      ctx.progress(String(units));
    }
    return { cursor: String(units) };
  },
};
