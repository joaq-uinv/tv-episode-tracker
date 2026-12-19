/**
 * The per-tick budget of the scheduled dispatcher (architecture §8).
 *
 * The Workers Free plan allows 50 external subrequests (`fetch`) and 50 D1
 * queries per invocation (a `batch()` counts as one query). Going over either
 * fails the whole invocation, so every external call and every query of a
 * tick goes through a metered wrapper that counts it, and refuses it with
 * `BudgetExhaustedError` before it is sent once the tick's limit is reached.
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
const RESOURCES: Resource[] = ['fetches', 'queries'];

export class BudgetExhaustedError extends Error {
  constructor(resource: Resource) {
    super(`tick budget exhausted: no ${resource} left`);
    this.name = 'BudgetExhaustedError';
  }
}

export class Budget {
  readonly used: Required<Cost> = { fetches: 0, queries: 0 };
  private readonly reserved: Required<Cost> = { fetches: 0, queries: 0 };

  constructor(private readonly limits: Required<Cost>) {}

  /** Whether `cost` can still be spent, leaving any reservation untouched. */
  has(cost: Cost): boolean {
    return RESOURCES.every(
      (r) => this.used[r] + this.reserved[r] + (cost[r] ?? 0) <= this.limits[r],
    );
  }

  /** Records `n` units of `resource`; throws, spending nothing, past the limit. */
  spend(resource: Resource, n = 1): void {
    if (!this.has({ [resource]: n })) throw new BudgetExhaustedError(resource);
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

/** `fetch`, counted against the budget. */
export function meteredFetch(budget: Budget, base: typeof fetch = fetch): typeof fetch {
  // async: a refused call rejects like a failed one, instead of throwing.
  return async (input, init) => {
    budget.spend('fetches');
    return base(input, init);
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
          // Not used by the app; refusing it keeps every query metered.
          return () => {
            throw new Error('withSession is not available on a metered D1 binding');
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
