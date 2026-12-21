import { createDb, type Db } from '../../db/client';
import type { Env } from '../../env';
import { createRepositories, type Repositories } from '../../repositories';
import { jobStateRepository, SELF_ALERT_AFTER } from '../../repositories/jobState';
import {
  Budget,
  BudgetExhaustedError,
  FETCH_TIMEOUT_MS,
  meteredD1,
  meteredFetch,
  type Cost,
} from './budget';

/**
 * The scheduled dispatcher (architecture §8): one Cron Trigger every 5
 * minutes runs the steps in priority order, each doing small units of work
 * from a cursor, until the tick's budget is spent. Unfinished work resumes on
 * the next tick.
 */

export interface StepContext {
  /**
   * Repositories over the metered D1 binding: every query counts. Steps
   * reach D1 only through repositories (architecture §2), built on `db` or
   * `d1` below, never on `env.DB`.
   */
  repos: Repositories;
  /** Drizzle over the metered D1 binding, for building other repositories. */
  db: Db;
  /** The metered D1 binding itself, for repositories that take a `D1Database`. */
  d1: D1Database;
  /**
   * `fetch` that counts against the budget and times out before the tick's
   * deadline. Steps never call the global `fetch`; clients that call an API
   * (TVmaze, Telegram) are built with this one.
   */
  fetch: typeof fetch;
  budget: Budget;
  /**
   * The Worker's secrets and variables, without the D1 binding. Steps never
   * import `env` from `cloudflare:workers`: that would bypass the meter.
   */
  env: StepEnv;
  /** The tick's scheduled time. */
  now: number;
  /**
   * When this pass started (the tick time of its first run). A pass can span
   * several ticks: time windows use this, not `now`, as their upper bound.
   */
  passStartedAt: number;
  /**
   * When the last completed pass started (null: never). A step that scans a
   * time window uses `(lastSuccessAt, passStartedAt]`: consecutive passes
   * then cover time without gaps, however many ticks each one takes.
   */
  lastSuccessAt: number | null;
  /**
   * Records the cursor after each finished unit; it must differ from the
   * cursor the run started from. If the step then throws or runs out of
   * budget, the next tick resumes from here instead of redoing the whole run.
   */
  progress: (cursor: string) => void;
}

export type StepEnv = Omit<Env, 'DB'>;

export interface Step {
  /** Row key in `job_state`; unique, and never the dispatcher's lock key. */
  name: string;
  /**
   * Minimum time between the starts of two passes; 0 = every tick. A pass in
   * progress runs on every tick regardless, and a failing step is retried on
   * every tick. A pass that took longer than this is due again on the tick
   * after it completes.
   */
  everyMs: number;
  /**
   * The most one unit of work can cost, including any once-per-pass prelude
   * (e.g. a list fetched before the first unit). The step is not started
   * unless the budget left covers it; a unit that then exceeds it before any
   * `progress` call counts as a failure.
   */
  unitCost: Cost;
  /**
   * Does units of work while `budget.has(unitCost)`, starting at `cursor`
   * (null: a new pass), calling `progress` after each one. Returns the
   * cursor to resume from, or null when the pass is complete. A unit must be
   * safe to redo: after a crash it runs again. Returning null without doing
   * the work completes the pass all the same.
   */
  run(ctx: StepContext, cursor: string | null): Promise<{ cursor: string | null }>;
}

export interface TickOptions {
  /** The tick's scheduled time, handed to steps. */
  now: number;
  limits: Required<Cost>;
  /** `job_state` row that holds the dispatcher's lock. */
  lockKey: string;
  /** Wall clock for the lock lease and the deadline (default `Date.now`). */
  clock?: () => number;
  fetch?: typeof fetch;
  /** Handed to steps; its string values are redacted from stored errors. */
  env?: StepEnv;
}

export interface TickResult {
  /** Another tick held the lock: nothing ran. */
  locked: boolean;
  /** This tick's lease expired while it ran: it stopped. */
  lostLock: boolean;
  /** Ran without an error (a pass may be unfinished). */
  ran: string[];
  failed: string[];
  /** Due, but the budget or the deadline did not allow one unit of work. */
  skipped: string[];
  /**
   * Steps that have now failed SELF_ALERT_AFTER times or more in a row (run
   * this tick and failed again, or skipped while failing): the Owner is told
   * (FR-71) and Healthchecks gets a failure.
   */
  alerting: string[];
  used: Required<Cost>;
}

/**
 * Free plan: 50 external subrequests and 50 D1 queries per invocation. The
 * margin covers the dispatcher's own bookkeeping going wrong, not steps.
 */
export const DEFAULT_LIMITS: Required<Cost> = { fetches: 40, queries: 40 };

/**
 * Dispatcher queries outside any step's work, as the first step of a tick
 * sees them: lock, load, the step's save, release. Later steps get less.
 */
const BOOKKEEPING_QUERIES = 4;

/** No unit of work starts later than this after the tick took the lock. */
export const TICK_DEADLINE_MS = 3 * 60_000;
/**
 * A step that started with at least this much time left (the tick's
 * deadline less one fetch timeout: the first step to work in the tick, or
 * one after less than a fetch timeout of earlier work) and was cut by the
 * deadline before any progress has a unit too slow for any tick: a failure.
 * A unit must finish well within this.
 */
export const SLOW_UNIT_MS = TICK_DEADLINE_MS - FETCH_TIMEOUT_MS;
/**
 * Longer than the deadline plus one fetch timeout: a live tick always
 * finishes inside its lease. A tick that dies keeps the lock this long.
 */
export const LOCK_LEASE_MS = 4 * 60_000;

const ONE_QUERY: Cost = { queries: 1 };
const MAX_ERROR_LENGTH = 500;

type StepRecord = Parameters<ReturnType<typeof jobStateRepository>['saveStep']>[3];

class LockLostError extends Error {
  constructor() {
    super('dispatcher lease expired during the tick');
    this.name = 'LockLostError';
  }
}

export async function runTick(
  d1: D1Database,
  steps: Step[],
  opts: TickOptions,
): Promise<TickResult> {
  checkSteps(steps, opts.lockKey, opts.limits);
  const clock = opts.clock ?? Date.now;
  const startedAt = clock();
  const budget = new Budget(opts.limits, { clock, deadline: startedAt + TICK_DEADLINE_MS });
  const metered = meteredD1(d1, budget);
  const db = createDb(metered);
  const repos = createRepositories(db);
  const jobs = jobStateRepository(db);
  const result: TickResult = {
    locked: false,
    lostLock: false,
    ran: [],
    failed: [],
    skipped: [],
    alerting: [],
    used: budget.used,
  };
  const stepEnv: StepEnv = opts.env ?? {};
  const secrets = Object.values(stepEnv).filter((v): v is string => typeof v === 'string');

  const lease = String(startedAt + LOCK_LEASE_MS);
  if (!(await jobs.acquireLock(opts.lockKey, lease, startedAt))) {
    result.locked = true;
    return result;
  }
  try {
    // Reserved for releasing the lock, which must run whatever the steps spent.
    await budget.withReserve(ONE_QUERY, async () => {
      const rows = await jobs.load(steps.map((s) => s.name));
      const state = new Map(rows.map((r) => [r.job, r]));
      const fetcher = meteredFetch(budget, opts.fetch);

      for (const step of steps) {
        const row = state.get(step.name);
        const cursor = row?.cursor ?? null;
        const lastSuccessAt = row?.lastSuccessAt ?? null;
        const failures = row?.consecutiveFailures ?? 0;
        const inProgress = row?.passStartedAt ?? null;
        const passStartedAt = inProgress ?? opts.now;
        const due =
          inProgress !== null ||
          failures > 0 ||
          lastSuccessAt === null ||
          opts.now - lastSuccessAt >= step.everyMs;
        if (!due) continue;
        // One unit of work, plus the query that records the outcome.
        if (!budget.has({ ...step.unitCost, queries: (step.unitCost.queries ?? 0) + 1 })) {
          result.skipped.push(step.name);
          // Not run, so not recovered: still reported as failing.
          if (failures >= SELF_ALERT_AFTER) result.alerting.push(step.name);
          continue;
        }

        let checkpoint = cursor;
        const startedWithMs = budget.remainingMs();
        const ctx: StepContext = {
          repos,
          db,
          d1: metered,
          fetch: fetcher,
          budget,
          env: stepEnv,
          now: opts.now,
          passStartedAt,
          lastSuccessAt,
          progress: (c) => void (checkpoint = c),
        };
        const outcome = await budget.withReserve(ONE_QUERY, async () => {
          try {
            return { ok: true as const, cursor: (await step.run(ctx, cursor)).cursor };
          } catch (error) {
            return { ok: false as const, error };
          }
        });

        let bucket: string[];
        let record: StepRecord;
        const cut = outcome.ok ? null : budgetCut(outcome.error, budget);
        if (outcome.ok) {
          bucket = result.ran;
          const complete = outcome.cursor === null;
          record = {
            cursor: outcome.cursor,
            passStartedAt: complete ? null : passStartedAt,
            consecutiveFailures: 0,
            lastError: null,
            lastSuccessAt: complete ? passStartedAt : null,
          };
        } else if (
          cut &&
          (checkpoint !== cursor || (cut === 'time' && startedWithMs < SLOW_UNIT_MS))
        ) {
          // Ran out of budget mid-unit: not a failure, resume next tick. A cut
          // before any progress is a failure (below) unless it was the
          // deadline on a step that started late: the unit exceeded what the
          // tick had left for it, so it may never fit.
          bucket = result.ran;
          record = {
            cursor: checkpoint,
            passStartedAt,
            consecutiveFailures: failures,
            lastError: row?.lastError ?? null,
            lastSuccessAt: null,
          };
        } else {
          // Resume from the last finished unit: the failed one is retried.
          bucket = result.failed;
          record = {
            cursor: checkpoint,
            passStartedAt,
            consecutiveFailures: failures + 1,
            lastError: cut
              ? describeError(
                  new Error('a unit of work exceeded the budget the tick had left for it', {
                    cause: outcome.error,
                  }),
                  secrets,
                )
              : describeError(outcome.error, secrets),
            lastSuccessAt: null,
          };
        }
        const saved = await jobs.saveStep(opts.lockKey, lease, step.name, record, opts.now);
        if (!saved) throw new LockLostError();
        bucket.push(step.name);
        if (record.consecutiveFailures >= SELF_ALERT_AFTER) result.alerting.push(step.name);
      }
    });
  } catch (error) {
    if (!(error instanceof LockLostError)) throw error;
    result.lostLock = true;
  } finally {
    try {
      await jobs.releaseLock(opts.lockKey, lease);
    } catch (error) {
      // Never hide the tick's own outcome; the lease expires anyway.
      console.error('dispatcher: could not release the lock', describeError(error, secrets));
    }
  }
  return result;
}

/**
 * Which budget limit cut `error` short, if any, looking through its causes
 * (Drizzle and the API clients wrap errors): a refusal by the budget, or a
 * metered request (or the read of its body) aborted at the tick's deadline.
 */
export function budgetCut(error: unknown, budget: Budget): BudgetExhaustedError['resource'] | null {
  let e: unknown = error;
  for (let depth = 0; typeof e === 'object' && e !== null && depth < 10; depth++) {
    if (e instanceof BudgetExhaustedError) return e.resource;
    // A metered fetch's deadline signal also cancels the read of its body,
    // after the fetch returned: that read rejects with the signal's own
    // reason object. That workerd does so is unverified: see the plan.
    if (budget.isDeadlineCut(e)) return 'time';
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}

function checkSteps(steps: Step[], lockKey: string, limits: Required<Cost>) {
  const names = new Set<string>();
  for (const { name, unitCost } of steps) {
    if (name === lockKey) throw new Error(`step name "${name}" is the dispatcher's lock key`);
    if (names.has(name)) throw new Error(`duplicate step name "${name}"`);
    if (
      (unitCost.fetches ?? 0) > limits.fetches ||
      (unitCost.queries ?? 0) + BOOKKEEPING_QUERIES > limits.queries
    ) {
      throw new Error(`step "${name}" has a unit of work no tick can afford`);
    }
    names.add(name);
  }
}

/**
 * An error message to store in `job_state`, best effort: root cause first
 * (Drizzle wraps a failed query around it), without Drizzle's bound
 * parameters, without the given secrets, bot tokens, bearer tokens, URL query
 * values or Healthchecks ping ids, at most 500 characters.
 */
export function describeError(error: unknown, secrets: string[] = []): string {
  const chain: string[] = [];
  for (let e: unknown = error; e !== undefined && e !== null && chain.length < 10;) {
    const text =
      e instanceof Error
        ? `${e.name}: ${e.message}`
        : typeof e === 'string'
          ? e
          : 'non-Error thrown';
    chain.unshift(text.replace(/\n?params:[\s\S]*$/, ''));
    e = e instanceof Error ? e.cause : undefined;
  }
  let text = chain.join(' <- ');
  for (const secret of secrets) {
    if (secret.length >= 8) text = text.split(secret).join('<redacted>');
  }
  return text
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/([?&][\w.-]+=)[^&\s#]+/g, '$1<redacted>')
    .replace(/(hc-ping\.com\/)\S+/g, '$1<redacted>')
    .slice(0, MAX_ERROR_LENGTH);
}
