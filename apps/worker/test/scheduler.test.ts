import { eq, inArray } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { jobState } from '../src/db/schema';
import {
  Budget,
  BudgetExhaustedError,
  meteredD1,
  meteredFetch,
} from '../src/services/scheduler/budget';
import { runTick, type Step, type TickOptions } from '../src/services/scheduler/dispatcher';
import worker from '../src/index';

const MIN = 60_000;
const db = createDb(env.DB);

// Tests in this file share one database: every test uses its own job names
// and its own dispatcher lock, so they do not see each other's rows.
let seq = 0;
const unique = (name: string) => `${name}-${++seq}-${crypto.randomUUID().slice(0, 8)}`;

function tick(steps: Step[], now: number, opts: Partial<TickOptions> = {}) {
  return runTick(env.DB, steps, {
    now,
    limits: { fetches: 40, queries: 40 },
    lockKey: unique('lock'),
    ...opts,
  });
}

async function states(names: string[]) {
  const rows = await db.select().from(jobState).where(inArray(jobState.job, names));
  return Object.fromEntries(rows.map((r) => [r.job, r]));
}

/** A step that records its calls and walks a list of units, one query each. */
function walker(
  name: string,
  units: number,
  opts: { everyMs?: number; log?: string[]; failOn?: number } = {},
): Step {
  return {
    name,
    everyMs: opts.everyMs ?? 0,
    unitCost: { queries: 1 },
    async run({ db: stepDb, budget }, cursor) {
      opts.log?.push(name);
      let i = cursor === null ? 0 : Number(cursor);
      while (i < units && budget.has({ queries: 1 })) {
        if (i === opts.failOn) throw new Error(`unit ${i} broke`);
        await stepDb.select().from(jobState).limit(1);
        i++;
      }
      return { cursor: i < units ? String(i) : null };
    },
  };
}

describe('budget', () => {
  it('counts spending and refuses work it cannot afford', () => {
    const b = new Budget({ fetches: 2, queries: 3 });
    expect(b.has({ fetches: 2, queries: 3 })).toBe(true);
    b.spend('fetches');
    b.spend('queries', 2);
    expect(b.has({ fetches: 1, queries: 1 })).toBe(true);
    expect(b.has({ fetches: 2 })).toBe(false);
    expect(b.used).toEqual({ fetches: 1, queries: 2 });
  });

  it('throws instead of going past a limit', () => {
    const b = new Budget({ fetches: 1, queries: 1 });
    b.spend('fetches');
    expect(() => b.spend('fetches')).toThrow(BudgetExhaustedError);
    expect(b.used.fetches).toBe(1);
  });

  it('meters D1: each statement run is one query, a batch is one query', async () => {
    const b = new Budget({ fetches: 0, queries: 10 });
    const d1 = meteredD1(env.DB, b);
    await d1.prepare('select 1').first();
    await d1.prepare('select ?').bind(2).all();
    await d1.prepare('select 3').raw();
    expect(b.used.queries).toBe(3);
    await d1.batch([d1.prepare('select 1'), d1.prepare('select ?').bind(2)]);
    expect(b.used.queries).toBe(4);
    await createDb(d1).select().from(jobState).limit(1);
    expect(b.used.queries).toBe(5);
  });

  it('meters fetch and refuses a call over the limit before sending it', async () => {
    const b = new Budget({ fetches: 1, queries: 0 });
    const sent: string[] = [];
    const f = meteredFetch(b, (input) => {
      sent.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return Promise.resolve(new Response('ok'));
    });
    await f('https://example.com/a');
    await expect(f('https://example.com/b')).rejects.toThrow(BudgetExhaustedError);
    expect(sent).toEqual(['https://example.com/a']);
  });
});

describe('dispatcher', () => {
  it('runs due steps in priority order and records each one', async () => {
    const log: string[] = [];
    const [a, b] = [unique('a'), unique('b')];
    const now = Date.UTC(2026, 11, 19, 12);
    const result = await tick([walker(a, 2, { log }), walker(b, 1, { log })], now);
    expect(result.ran).toEqual([a, b]);
    expect(log).toEqual([a, b]);
    const s = await states([a, b]);
    expect(s[a]).toMatchObject({ cursor: null, lastSuccessAt: now, consecutiveFailures: 0 });
    expect(s[b]).toMatchObject({ cursor: null, lastSuccessAt: now, consecutiveFailures: 0 });
  });

  it('stops when the budget is spent and resumes from the cursor on the next tick', async () => {
    const [a, b] = [unique('a'), unique('b')];
    const lockKey = unique('lock');
    const t0 = Date.UTC(2026, 11, 19, 12);
    const steps = [walker(a, 25), walker(b, 1)];
    const limits = { fetches: 40, queries: 20 };

    const first = await tick(steps, t0, { limits, lockKey });
    expect(first.used.queries).toBeLessThanOrEqual(20);
    let s = await states([a, b]);
    expect(s[a]?.cursor).not.toBeNull();
    expect(s[a]?.lastSuccessAt).toBeNull(); // not a complete pass yet
    expect(s[b]).toBeUndefined(); // no budget left for it
    expect(first.skipped).toContain(b);

    await tick(steps, t0 + 5 * MIN, { limits, lockKey });
    s = await states([a, b]);
    expect(s[a]).toMatchObject({ cursor: null, lastSuccessAt: t0 + 5 * MIN });
    expect(s[b]).toMatchObject({ cursor: null, lastSuccessAt: t0 + 5 * MIN });
  });

  it('runs a step again only once its interval has passed, unless it has work left', async () => {
    const log: string[] = [];
    const a = unique('hourly');
    const t0 = Date.UTC(2026, 11, 19, 12);
    const step = walker(a, 1, { everyMs: 60 * MIN, log });
    await tick([step], t0);
    await tick([step], t0 + 5 * MIN);
    await tick([step], t0 + 59 * MIN);
    expect(log).toEqual([a]);
    await tick([step], t0 + 60 * MIN);
    expect(log).toEqual([a, a]);
  });

  it('records a failing step, keeps its cursor, still runs the others, and clears it on success', async () => {
    const [bad, good] = [unique('bad'), unique('good')];
    const t0 = Date.UTC(2026, 11, 19, 12);
    let failOn: number | undefined = 1;
    const flaky: Step = {
      ...walker(bad, 3),
      run: (ctx, cursor) => walker(bad, 3, failOn === undefined ? {} : { failOn }).run(ctx, cursor),
    };
    for (let i = 0; i < 3; i++) {
      const r = await tick([flaky, walker(good, 1)], t0 + i * 5 * MIN);
      expect(r.failed).toEqual([bad]);
      expect(r.ran).toContain(good);
    }
    let s = await states([bad, good]);
    expect(s[bad]).toMatchObject({ consecutiveFailures: 3, lastSuccessAt: null });
    expect(s[bad]?.lastError).toContain('unit 1 broke');
    expect(s[good]?.consecutiveFailures).toBe(0);

    failOn = undefined;
    await tick([flaky, walker(good, 1)], t0 + 20 * MIN);
    s = await states([bad]);
    expect(s[bad]).toMatchObject({
      consecutiveFailures: 0,
      lastError: null,
      lastSuccessAt: t0 + 20 * MIN,
    });
  });

  it('keeps secrets and long text out of last_error', async () => {
    const name = unique('leaky');
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: {},
      run() {
        throw new Error(
          `POST https://api.telegram.org/bot123456:AAH-secret_Token/sendMessage failed ${'x'.repeat(2000)}`,
        );
      },
    };
    await tick([step], Date.UTC(2026, 11, 19, 12));
    const error = (await states([name]))[name]?.lastError ?? '';
    expect(error).not.toContain('AAH-secret_Token');
    expect(error).toContain('bot<redacted>');
    expect(error.length).toBeLessThanOrEqual(500);
  });

  it('fails a step that spends past the budget, without passing the limit', async () => {
    const name = unique('greedy');
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { queries: 1 },
      async run({ db: stepDb }) {
        for (;;) await stepDb.select().from(jobState).limit(1);
      },
    };
    const r = await tick([step], Date.UTC(2026, 11, 19, 12), {
      limits: { fetches: 0, queries: 10 },
    });
    expect(r.failed).toEqual([name]);
    expect(r.used.queries).toBeLessThanOrEqual(10);
    expect((await states([name]))[name]?.lastError).toContain('budget');
  });

  it('lets only one tick run at a time, and takes over a lock left by a dead tick', async () => {
    const log: string[] = [];
    const lockKey = unique('lock');
    const a = unique('a');
    const t0 = Date.UTC(2026, 11, 19, 12);
    let release: () => void = () => {};
    const slow: Step = {
      name: a,
      everyMs: 0,
      unitCost: {},
      async run() {
        log.push('slow');
        await new Promise<void>((r) => (release = r));
        return { cursor: null };
      },
    };
    const first = tick([slow], t0, { lockKey });
    await expect.poll(() => log.length).toBe(1);
    const second = await tick([walker(unique('b'), 1, { log })], t0 + MIN, { lockKey });
    expect(second.locked).toBe(true);
    expect(log).toEqual(['slow']);
    release();
    await first;

    // A lock that was never released expires after its lease.
    await env.DB.prepare(
      `insert into job_state (job, cursor) values (?, ?)
       on conflict (job) do update set cursor = excluded.cursor`,
    )
      .bind(lockKey, String(t0 + MIN))
      .run();
    const third = await tick([walker(unique('c'), 1, { log })], t0 + 10 * MIN, { lockKey });
    expect(third.locked).toBe(false);
    expect(log).toHaveLength(2);
    expect(
      (await db.select().from(jobState).where(eq(jobState.job, lockKey)))[0]?.cursor,
    ).toBeNull();
  });
});

describe('scheduled handler', () => {
  it('runs a tick on the cron trigger, taking and releasing the dispatcher lock', async () => {
    expect(await db.select().from(jobState).where(eq(jobState.job, 'dispatcher'))).toHaveLength(0);
    const controller: ScheduledController = {
      cron: '*/5 * * * *',
      scheduledTime: Date.UTC(2026, 11, 19, 12),
      noRetry() {},
    };
    await worker.scheduled(controller, env);
    const lock = await db.select().from(jobState).where(eq(jobState.job, 'dispatcher'));
    expect(lock).toHaveLength(1);
    expect(lock[0]?.cursor).toBeNull();
  });
});
