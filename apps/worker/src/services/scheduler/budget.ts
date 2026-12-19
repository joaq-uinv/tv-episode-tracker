/**
 * The per-tick budget of the scheduled dispatcher (architecture §8).
 *
 * The Workers Free plan allows 50 external subrequests (`fetch`) and 50 D1
 * queries per invocation (a `batch()` counts as one query). Going over either
 * fails the whole invocation, so every external call and every query of a
 * tick goes through a metered wrapper that counts it, and refuses it with
 * `BudgetExhaustedError` before it is sent once the tick's limit is reached.
 *
 * A tick also has a wall-clock deadline: no unit of work starts after it,
 * and every metered `fetch` times out by then (the clock does advance while
 * a Worker waits on I/O), so a hung upstream cannot hold the dispatcher's
 * lock past its lease.
 *
 * CPU time is not part of the budget: a Worker cannot measure its own CPU
 * (the clock does not move while it computes). Steps keep their units of
 * work small, and the per-tick CPU is measured in staging (plan, Phase 1e).
 */
export interface Cost {
  fetches?: number;
  queries?: number;
}

export type Resource = keyof Cost;
type Limit = Resource | 'time';
const RESOURCES: Resource[] = ['fetches', 'queries'];

export class BudgetExhaustedError extends Error {
  constructor(
    readonly resource: Limit,
    options?: ErrorOptions,
  ) {
    super(`tick budget exhausted: no ${resource} left`, options);
    this.name = 'BudgetExhaustedError';
  }
}

export class Budget {
  readonly used: Required<Cost> = { fetches: 0, queries: 0 };
  private readonly reserved: Required<Cost> = { fetches: 0, queries: 0 };

  private readonly clock: () => number;
  private readonly deadline: number;
  /** Abort reasons of metered fetches whose timeout fired at the deadline. */
  private readonly deadlineReasons = new WeakSet<object>();

  constructor(
    private readonly limits: Required<Cost>,
    time: { clock?: () => number; deadline?: number } = {},
  ) {
    this.clock = time.clock ?? Date.now;
    this.deadline = time.deadline ?? Number.POSITIVE_INFINITY;
  }

  /** Whether `error` is the abort reason of a metered fetch cut by the deadline. */
  isDeadlineCut(error: unknown): boolean {
    return typeof error === 'object' && error !== null && this.deadlineReasons.has(error);
  }

  /** Called by `meteredFetch` only. */
  noteDeadlineAbort(reason: unknown): void {
    if (typeof reason === 'object' && reason !== null) this.deadlineReasons.add(reason);
  }

  /** Milliseconds left before the deadline (0 once it has passed). */
  remainingMs(): number {
    return Math.max(0, this.deadline - this.clock());
  }

  /**
   * Whether `cost` can still be spent, leaving any reservation untouched,
   * and the deadline has not passed: steps call this before each unit.
   */
  has(cost: Cost): boolean {
    if (this.remainingMs() === 0) return false;
    return this.fits(cost);
  }

  private fits(cost: Cost): boolean {
    return RESOURCES.every(
      (r) => this.used[r] + this.reserved[r] + (cost[r] ?? 0) <= this.limits[r],
    );
  }

  /**
   * Records `n` units of `resource`; throws, spending nothing, past the
   * limit. The deadline does not apply: a unit already started may finish,
   * and the dispatcher's own bookkeeping always runs.
   */
  spend(resource: Resource, n = 1): void {
    if (!this.fits({ [resource]: n })) throw new BudgetExhaustedError(resource);
    this.used[resource] += n;
  }

  /**
   * Keeps `cost` out of reach while `fn` runs (e.g. the query that records a
   * step's outcome), then makes it spendable again.
   */
  async withReserve<T>(cost: Cost, fn: () => Promise<T>): Promise<T> {
    for (const r of RESOURCES) this.reserved[r] += cost[r] ?? 0;
    try {
      return await fn();
    } finally {
      for (const r of RESOURCES) this.reserved[r] -= cost[r] ?? 0;
    }
  }
}

/** The longest a single metered `fetch` may take. */
export const FETCH_TIMEOUT_MS = 25_000;

/**
 * `fetch`, counted against the budget, aborted after `FETCH_TIMEOUT_MS` or at
 * the tick's deadline, whichever comes first.
 */
export function meteredFetch(
  budget: Budget,
  base: typeof fetch = (...args) => fetch(...args),
): typeof fetch {
  // async: a refused call rejects like a failed one, instead of throwing.
  return async (input, init) => {
    budget.spend('fetches');
    const byDeadline = budget.remainingMs() < FETCH_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(
      Math.max(1, Math.min(FETCH_TIMEOUT_MS, budget.remainingMs())),
    );
    const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const signal = own ? AbortSignal.any([own, timeout]) : timeout;
    // The same signal also cancels the read of the body, after this returns,
    // rejecting with the signal's reason: the budget remembers that reason
    // object, so the dispatcher can tell that cut from any other timeout.
    if (byDeadline) {
      timeout.addEventListener('abort', () => {
        if (!own?.aborted) budget.noteDeadlineAbort(timeout.reason);
      });
    }
    try {
      return await base(input, { ...init, signal });
    } catch (error) {
      // Cut off by the tick's deadline, not by a slow upstream: out of
      // budget, so the step resumes next tick without counting a failure.
      if (byDeadline && timeout.aborted && !own?.aborted) {
        throw new BudgetExhaustedError('time', { cause: error });
      }
      throw error;
    }
  };
}

const RUNS = new Set<PropertyKey>(['first', 'all', 'run', 'raw']);

/** A D1 binding whose queries are counted against the budget. */
export function meteredD1(d1: D1Database, budget: Budget): D1Database {
  const unwrapped = new WeakMap<object, D1PreparedStatement>();

  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(statement, {
      get(target, prop) {
        if (prop === 'bind') {
          return (...values: unknown[]) => wrap(target.bind(...values));
        }
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        const method = value as (...args: unknown[]) => unknown;
        if (RUNS.has(prop)) {
          return (...args: unknown[]) => {
            budget.spend('queries');
            return method.apply(target, args);
          };
        }
        return method.bind(target);
      },
    });
    unwrapped.set(proxy, statement);
    return proxy;
  };

  return new Proxy(d1, {
    get(target, prop) {
      switch (prop) {
        case 'prepare':
          return (query: string) => wrap(target.prepare(query));
        case 'batch':
          return (statements: D1PreparedStatement[]) => {
            budget.spend('queries');
            return target.batch(statements.map((s) => unwrapped.get(s) ?? s));
          };
        case 'exec':
          return (query: string) => {
            budget.spend('queries');
            return target.exec(query);
          };
        case 'withSession':
        case 'dump':
          // Not used by the app; refusing them keeps every query metered.
          return () => {
            throw new Error(`${String(prop)} is not available on a metered D1 binding`);
          };
        default: {
          const value: unknown = Reflect.get(target, prop, target);
          return typeof value === 'function'
            ? (value as (...args: unknown[]) => unknown).bind(target)
            : value;
        }
      }
    },
  });
}
