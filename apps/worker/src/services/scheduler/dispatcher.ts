import { inArray } from 'drizzle-orm';
import { createDb, type Db } from '../../db/client';
import { jobState } from '../../db/schema';
import { Budget, meteredD1, meteredFetch, type Cost } from './budget';

/**
 * The scheduled dispatcher (architecture §8): one Cron Trigger every 5
 * minutes runs the steps in priority order, each doing small units of work
 * from a cursor, until the tick's budget is spent. Unfinished work resumes on
 * the next tick.
 */

export interface StepContext {
  /** Drizzle over the metered D1 binding: every query counts. */
  db: Db;
  /** `fetch` that counts against the budget; steps never call the global one. */
  fetch: typeof fetch;
  budget: Budget;
  now: number;
}

export interface Step {
  /** Row key in `job_state`. */
  name: string;
  /**
   * Minimum time between the starts of two complete passes; 0 = every tick.
   * A step with a cursor (an unfinished pass) runs on every tick regardless.
   */
  everyMs: number;
  /** The cost of the smallest unit of work; the step is not started without it. */
  unitCost: Cost;
  /**
   * Does units of work while `budget.has(unitCost)`, starting at `cursor`
   * (null: a new pass). Returns the cursor to resume from, or null when the
   * pass is complete.
   */
  run(ctx: StepContext, cursor: string | null): Promise<{ cursor: string | null }>;
}

export interface TickOptions {
  now: number;
  limits: Required<Cost>;
  /** `job_state` row that holds the dispatcher's lock. */
  lockKey: string;
  fetch?: typeof fetch;
}

export interface TickResult {
  /** Another tick held the lock: nothing ran. */
  locked: boolean;
  ran: string[];
  failed: string[];
  /** Due, but the budget could not cover one unit of work. */
  skipped: string[];
  used: Required<Cost>;
}

/**
 * Free plan: 50 external subrequests and 50 D1 queries per invocation. The
 * margin covers the dispatcher's own bookkeeping going wrong, not steps.
 */
export const DEFAULT_LIMITS: Required<Cost> = { fetches: 40, queries: 40 };

/** Longer than any tick should take; a tick that dies keeps the lock this long. */
export const LOCK_LEASE_MS = 4 * 60_000;

const ONE_QUERY: Cost = { queries: 1 };
const MAX_ERROR_LENGTH = 500;

export async function runTick(
  d1: D1Database,
  steps: Step[],
  opts: TickOptions,
): Promise<TickResult> {
  const budget = new Budget(opts.limits);
  const metered = meteredD1(d1, budget);
  const db = createDb(metered);
  const result: TickResult = { locked: false, ran: [], failed: [], skipped: [], used: budget.used };

  const lease = String(opts.now + LOCK_LEASE_MS);
  if (!(await acquireLock(metered, opts.lockKey, lease, opts.now))) {
    result.locked = true;
    return result;
  }
  try {
    // Reserved for releasing the lock, which must run whatever the steps spent.
    await budget.withReserve(ONE_QUERY, async () => {
      const names = steps.map((s) => s.name);
      const rows = names.length
        ? await db.select().from(jobState).where(inArray(jobState.job, names))
        : [];
      const state = new Map(rows.map((r) => [r.job, r]));
      const ctx: StepContext = {
        db,
        fetch: meteredFetch(budget, opts.fetch),
        budget,
        now: opts.now,
      };

      for (const step of steps) {
        const row = state.get(step.name);
        const cursor = row?.cursor ?? null;
        const due =
          !row ||
          cursor !== null ||
          row.lastSuccessAt === null ||
          opts.now - row.lastSuccessAt >= step.everyMs;
        if (!due) continue;
        // One unit of work, plus the query that records the outcome.
        if (!budget.has({ ...step.unitCost, queries: (step.unitCost.queries ?? 0) + 1 })) {
          result.skipped.push(step.name);
          continue;
        }

        const outcome = await budget.withReserve(ONE_QUERY, async () => {
          try {
            return { ok: true as const, cursor: (await step.run(ctx, cursor)).cursor };
          } catch (error) {
            return { ok: false as const, error };
          }
        });

        if (outcome.ok) {
          result.ran.push(step.name);
          await saveState(db, step.name, {
            cursor: outcome.cursor,
            consecutiveFailures: 0,
            lastError: null,
            ...(outcome.cursor === null ? { lastSuccessAt: opts.now } : {}),
          });
        } else {
          result.failed.push(step.name);
          // The cursor stays where it was: the failed unit is retried next tick.
          await saveState(db, step.name, {
            cursor,
            consecutiveFailures: (row?.consecutiveFailures ?? 0) + 1,
            lastError: describeError(outcome.error),
          });
        }
      }
    });
  } finally {
    await releaseLock(metered, opts.lockKey, lease);
  }
  return result;
}

async function saveState(
  db: Db,
  job: string,
  set: {
    cursor: string | null;
    consecutiveFailures: number;
    lastError: string | null;
    lastSuccessAt?: number;
  },
) {
  await db
    .insert(jobState)
    .values({ job, ...set })
    .onConflictDoUpdate({ target: jobState.job, set });
}

/**
 * Takes the lock unless another tick holds an unexpired lease: overlapping
 * ticks would otherwise duplicate external effects (architecture §7).
 */
async function acquireLock(d1: D1Database, key: string, lease: string, now: number) {
  const res = await d1
    .prepare(
      `insert into job_state (job, cursor) values (?1, ?2)
       on conflict (job) do update set cursor = excluded.cursor
       where job_state.cursor is null or cast(job_state.cursor as integer) <= ?3`,
    )
    .bind(key, lease, now)
    .run();
  return res.meta.changes === 1;
}

/** Releases the lock only if it is still this tick's lease. */
async function releaseLock(d1: D1Database, key: string, lease: string) {
  await d1
    .prepare('update job_state set cursor = null where job = ?1 and cursor = ?2')
    .bind(key, lease)
    .run();
}

/**
 * An error message safe to store: the root cause first (Drizzle wraps a
 * failed query around it), no bot token, bounded length.
 */
export function describeError(error: unknown): string {
  const chain: string[] = [];
  for (let e: unknown = error; e !== undefined && chain.length < 4;) {
    chain.unshift(
      e instanceof Error
        ? `${e.name}: ${e.message}`
        : typeof e === 'string'
          ? e
          : 'non-Error thrown',
    );
    e = e instanceof Error ? e.cause : undefined;
  }
  return chain
    .join(' <- ')
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .slice(0, MAX_ERROR_LENGTH);
}
