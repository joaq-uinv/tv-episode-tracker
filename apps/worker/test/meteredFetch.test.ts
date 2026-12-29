import { describe, expect, inject, it } from 'vitest';
import { Budget, BudgetExhaustedError, meteredFetch } from '../src/services/scheduler/budget';
import { budgetCut } from '../src/services/scheduler/dispatcher';

/**
 * `meteredFetch` with workerd's own `fetch` (architecture §8): a response
 * body still arriving when the tick's deadline passes is out of budget, not
 * a failure. The server (test/slowServer.ts) never finishes its body.
 */
const url = () => `http://127.0.0.1:${inject('slowServerPort')}/`;
const LIMITS = { fetches: 40, queries: 40 };

/** A budget whose deadline is `ms` away: the fetch's timeout is the deadline. */
const budgetFor = (ms: number) => new Budget(LIMITS, { deadline: Date.now() + ms });

async function readError(res: Response): Promise<unknown> {
  try {
    await res.text();
  } catch (error) {
    return error;
  }
  throw new Error('the body read did not fail');
}

describe('meteredFetch with workerd', () => {
  it('records that workerd rejects a cut body read with a new error, not the reason', async () => {
    const signal = AbortSignal.timeout(1_000);
    const res = await fetch(url(), { signal });
    const error = await readError(res);
    expect(error).toMatchObject({ name: 'TimeoutError' });
    // If this ever holds, the pass-through stream in meteredFetch is moot.
    expect(error).not.toBe(signal.reason);
  });

  it('turns a body read cut at the deadline into a time refusal', async () => {
    const res = await meteredFetch(budgetFor(1_000))(url());
    const error = await readError(res);
    expect(error).toBeInstanceOf(BudgetExhaustedError);
    expect(budgetCut(error)).toBe('time');
  });

  it('leaves a cut by the caller’s own signal a failure', async () => {
    const own = new AbortController();
    const res = await meteredFetch(budgetFor(5_000))(url(), { signal: own.signal });
    setTimeout(() => own.abort(new Error('caller gave up')), 200);
    const error = await readError(res);
    expect(error).not.toBeInstanceOf(BudgetExhaustedError);
    expect(budgetCut(error)).toBeNull();
  });

  it('passes a body through whole when nothing cuts it', async () => {
    const res = await meteredFetch(budgetFor(5_000))(`${url()}whole`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await res.text()).toBe('a whole body');
  });
});
