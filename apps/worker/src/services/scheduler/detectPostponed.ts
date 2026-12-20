import { deliverAfter } from '@tet/shared';
import { alertQueueRepository, type NewAlert } from '../../repositories/alertQueue';
import { FIRST_WINDOW_MS } from './detectAired';
import type { Step } from './dispatcher';

/** Shows read per query; each brings its postponed Episodes times the Users alerted. */
const PAGE = 20;

/** One page of Shows, then one D1 batch creating their notices. */
const UNIT = { fetches: 0, queries: 2 };

/** A cursor that is not a Show id restarts the pass: redoing it creates nothing twice. */
const decode = (cursor: string | null) =>
  cursor !== null && /^\d+$/.test(cursor) ? Number(cursor) : 0;

/**
 * Postponement Notices (spec FR-34; architecture §8): for the Episodes a
 * Catalog refresh moved at least an hour later in
 * `[lastSuccessAt, passStartedAt)` (changes are stamped with the tick time,
 * as for `detectAired`), and that have not Aired yet, one pending notice per
 * User and Show, for each User who was sent a New Episode Alert or an
 * earlier notice for them, to be delivered now or when the User's Quiet
 * Hours end. Each later postponement is told again; a redone unit creates
 * nothing twice. The Episode is alerted again when it Airs. Shows are
 * walked in id order; the cursor is the last Show handled.
 */
export const detectPostponed: Step = {
  name: 'detectPostponed',
  everyMs: 0,
  unitCost: UNIT,
  async run(ctx, cursor) {
    const queue = alertQueueRepository(ctx.d1);
    const hi = ctx.passStartedAt;
    const lo = ctx.lastSuccessAt ?? hi - FIRST_WINDOW_MS;
    let after = decode(cursor);
    // The dispatcher starts a step only when the budget covers one unit.
    for (let first = true; ; first = false) {
      if (!first && !ctx.budget.has(UNIT)) return { cursor: String(after) };
      const rows = await queue.postponed(lo, hi, after, PAGE);
      if (rows.length === 0) return { cursor: null };
      const notices = new Map<string, NewAlert>();
      for (const row of rows) {
        if (row.userId === null) continue;
        const key = `${row.userId}:${row.showId}`;
        let notice = notices.get(key);
        if (!notice) {
          notice = {
            userId: row.userId,
            deliverAfter: deliverAfter(ctx.now, {
              timeZone: row.timeZone ?? 'UTC',
              quietStart: row.quietStart ?? '00:00',
              quietEnd: row.quietEnd ?? '00:00',
            }),
            episodeIds: [],
          };
          notices.set(key, notice);
        }
        notice.episodeIds.push(row.episodeId);
      }
      await queue.createAlerts('postponement', [...notices.values()], ctx.now);
      after = rows.at(-1)!.showId;
      ctx.progress(String(after));
    }
  },
};
