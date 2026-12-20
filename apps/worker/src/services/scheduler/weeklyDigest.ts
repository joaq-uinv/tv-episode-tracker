import { deliverAfter, digestDueAt, digestWeekWindow } from '@tet/shared';
import { alertQueueRepository, type NewDigest } from '../../repositories/alertQueue';
import type { Step } from './dispatcher';

/** Users read per query. */
const PAGE = 50;

/** One page of Users, then one D1 batch creating their Digests. */
const UNIT = { fetches: 0, queries: 2 };

/**
 * Weekly Digests (spec FR-35; architecture §8): from Monday 09:00 in each
 * User's time zone, for a day, one pending `digest` alert for each User who
 * wants it and has a Linked Chat, to be delivered now or when their Quiet
 * Hours end. Its Episodes are read when it is sent. A User has one Digest a
 * week: none is made if one was made since this week's Digest instant. Users
 * are walked in id order; the cursor is the last User handled. Outside
 * Sunday 19:00 – Tuesday 21:00 UTC no zone is in its window, and nothing is read.
 */
export const weeklyDigest: Step = {
  name: 'weeklyDigest',
  everyMs: 0,
  unitCost: UNIT,
  async run(ctx, cursor) {
    if (!digestWeekWindow(ctx.now)) return { cursor: null };
    const queue = alertQueueRepository(ctx.d1);
    let after = cursor ?? '';
    // The dispatcher starts a step only when the budget covers one unit.
    for (let first = true; ; first = false) {
      if (!first && !ctx.budget.has(UNIT)) return { cursor: after };
      const users = await queue.digestUsers(after, PAGE);
      if (users.length === 0) return { cursor: null };
      const digests: NewDigest[] = [];
      for (const u of users) {
        const dueAt = digestDueAt(ctx.now, u.timeZone);
        if (dueAt === null) continue;
        digests.push({ userId: u.userId, dueAt, deliverAfter: deliverAfter(ctx.now, u) });
      }
      await queue.createDigests(digests, ctx.now);
      after = users.at(-1)!.userId;
      ctx.progress(after);
    }
  },
};
