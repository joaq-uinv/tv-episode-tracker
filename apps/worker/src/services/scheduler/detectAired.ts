import { deliverAfter } from '@tet/shared';
import { alertQueueRepository, type BatchKey, type NewAlert } from '../../repositories/alertQueue';
import type { Step } from './dispatcher';

/**
 * Release Batches read per query. Rows read grow with the Batches' Episodes
 * times the Users tracking each Show: small for this single-Owner app.
 */
const PAGE = 50;
/**
 * The first pass has no previous one to start from: it looks back this far,
 * the alert latency the spec allows (NFR-2), rather than at all of history.
 */
export const FIRST_WINDOW_MS = 15 * 60_000;

/** One page of Release Batches, then one D1 batch creating their alerts. */
const UNIT = { fetches: 0, queries: 2 };

const encode = (k: BatchKey) => `${k.showId}:${k.airedAt}`;
/** A cursor that does not read as a Batch restarts the pass: redoing it creates nothing twice. */
function decode(cursor: string | null): BatchKey | null {
  const m = cursor === null ? null : /^(\d+):(-?\d+)$/.exec(cursor);
  return m ? { showId: Number(m[1]), airedAt: Number(m[2]) } : null;
}

/**
 * New Episode Alerts (spec FR-30–FR-32, FR-37; architecture §8): for the
 * Episodes that Aired in `(lastSuccessAt, passStartedAt]`, one pending alert
 * per User and Release Batch, to be delivered now or when the User's Quiet
 * Hours end. Batches are walked in (Show id, instant) order; the cursor is
 * the last Batch handled. A redone page creates nothing twice: an Episode is
 * alerted once per User.
 */
export const detectAired: Step = {
  name: 'detectAired',
  everyMs: 0,
  unitCost: UNIT,
  async run(ctx, cursor) {
    const queue = alertQueueRepository(ctx.d1);
    const hi = ctx.passStartedAt;
    const lo = ctx.lastSuccessAt ?? hi - FIRST_WINDOW_MS;
    let after = decode(cursor);
    // The dispatcher starts a step only when the budget covers one unit.
    for (let first = true; ; first = false) {
      if (!first && !ctx.budget.has(UNIT)) return { cursor: encode(after!) };
      const rows = await queue.airedBatches(lo, hi, after, PAGE);
      if (rows.length === 0) return { cursor: null };
      const alerts = new Map<string, NewAlert>();
      for (const row of rows) {
        if (row.userId === null) continue;
        const key = `${row.userId}:${encode(row)}`;
        let alert = alerts.get(key);
        if (!alert) {
          alert = {
            userId: row.userId,
            deliverAfter: deliverAfter(ctx.now, {
              timeZone: row.timeZone ?? 'UTC',
              quietStart: row.quietStart ?? '00:00',
              quietEnd: row.quietEnd ?? '00:00',
            }),
            episodeIds: [],
          };
          alerts.set(key, alert);
        }
        alert.episodeIds.push(row.episodeId);
      }
      await queue.createAlerts('new_episode', [...alerts.values()], ctx.now);
      const last = rows.at(-1)!;
      after = { showId: last.showId, airedAt: last.airedAt };
      ctx.progress(encode(after));
    }
  },
};
