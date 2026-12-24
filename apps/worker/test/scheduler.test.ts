import { describeError } from '../src/security/redact';
import { eq, inArray, sql } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import { jobState } from '../src/db/schema';
import { telegramClient } from '../src/providers/telegram';
import { tvmazeProvider } from '../src/providers/tvmaze';
import {
  Budget,
  BudgetExhaustedError,
  meteredD1,
  meteredFetch,
} from '../src/services/scheduler/budget';
import {
  LOCK_LEASE_MS,
  runTick,
  SLOW_UNIT_MS,
  TICK_DEADLINE_MS,
  type Step,
  type TickOptions,
} from '../src/services/scheduler/dispatcher';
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
    clock: () => now,
    limits: { fetches: 40, queries: 40 },
    lockKey: unique('lock'),
    ...opts,
  });
}

async function lockRow(lockKey: string) {
  return (await db.select().from(jobState).where(eq(jobState.job, lockKey)))[0];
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
    async run({ db: stepDb, budget, progress }, cursor) {
      opts.log?.push(name);
      let i = cursor === null ? 0 : Number(cursor);
      while (i < units && budget.has({ queries: 1 })) {
        if (i === opts.failOn) throw new Error(`unit ${i} broke`);
        await stepDb.select().from(jobState).limit(1);
        i++;
        if (i < units) progress(String(i));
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
    // A pass is dated by its start: a's pass began at t0, b's at t0 + 5 min.
    expect(s[a]).toMatchObject({ cursor: null, passStartedAt: null, lastSuccessAt: t0 });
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
      lastSuccessAt: t0, // the pass that finally completed started at t0
      passStartedAt: null,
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

describe('dispatcher, after review', () => {
  const t0 = Date.UTC(2026, 11, 19, 12);

  it('refuses duplicate step names and a step named like the lock', async () => {
    const lockKey = unique('lock');
    await expect(tick([walker('x', 1), walker('x', 1)], t0, { lockKey })).rejects.toThrow(
      /duplicate/,
    );
    await expect(tick([walker(lockKey, 1)], t0, { lockKey })).rejects.toThrow(/lock key/);
  });

  it('resumes a failing step from its last finished unit, not from the start of the run', async () => {
    const name = unique('poison');
    const seen: string[] = [];
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { queries: 1 },
      run({ progress }, cursor) {
        seen.push(cursor ?? 'start');
        let i = cursor === null ? 0 : Number(cursor);
        for (; i < 10; i++) {
          if (i === 4) throw new Error('unit 4 broke');
          progress(String(i + 1));
        }
        return Promise.resolve({ cursor: null });
      },
    };
    await tick([step], t0);
    expect((await states([name]))[name]).toMatchObject({ cursor: '4', consecutiveFailures: 1 });
    await tick([step], t0 + 5 * MIN);
    expect(seen).toEqual(['start', '4']);
  });

  it('treats running out of budget mid-unit as progress, not as a failure', async () => {
    const name = unique('hungry');
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { queries: 1 },
      async run({ db: stepDb, progress }, cursor) {
        let i = cursor === null ? 0 : Number(cursor);
        for (;;) {
          await stepDb.select().from(jobState).limit(1); // ignores budget.has: a careless step
          progress(String(++i));
        }
      },
    };
    const lockKey = unique('lock');
    const r = await tick([step], t0, { limits: { fetches: 0, queries: 10 }, lockKey });
    expect(r.ran).toEqual([name]);
    expect(r.failed).toEqual([]);
    const row = (await states([name]))[name];
    expect(row?.consecutiveFailures).toBe(0);
    // 10 queries: lock and load, 6 for the step, its save and the release.
    expect(row?.cursor).toBe('6');
    expect((await lockRow(lockKey))?.cursor).toBeNull();
  });

  it('releases the lock after a step throws', async () => {
    const lockKey = unique('lock');
    const step: Step = {
      name: unique('thrower'),
      everyMs: 0,
      unitCost: {},
      run: () => Promise.reject(new Error('boom')),
    };
    await tick([step], t0, { lockKey });
    expect((await lockRow(lockKey))?.cursor).toBeNull();
  });

  it('holds the lock for exactly the lease while running, and an equal-time lease is expired', async () => {
    const lockKey = unique('lock');
    let seen: string | null | undefined;
    const step: Step = {
      name: unique('peek'),
      everyMs: 0,
      unitCost: {},
      async run() {
        seen = (await lockRow(lockKey))?.cursor;
        return { cursor: null };
      },
    };
    await tick([step], t0, { lockKey });
    expect(seen).toBe(String(t0 + LOCK_LEASE_MS));

    await env.DB.prepare('update job_state set cursor = ? where job = ?')
      .bind(String(t0 + 10 * MIN), lockKey)
      .run();
    const r = await tick([walker(unique('w'), 1)], t0 + 10 * MIN, { lockKey });
    expect(r.locked).toBe(false);
  });

  it('stops, without overwriting state, when its lease was taken over mid-tick', async () => {
    const lockKey = unique('lock');
    const [a, b] = [unique('a'), unique('b')];
    const log: string[] = [];
    const stolen: Step = {
      name: a,
      everyMs: 0,
      unitCost: {},
      async run() {
        // Another tick took over the expired lease meanwhile.
        await env.DB.prepare('update job_state set cursor = ? where job = ?')
          .bind('999', lockKey)
          .run();
        return { cursor: null };
      },
    };
    const r = await tick([stolen, walker(b, 1, { log })], t0, { lockKey });
    expect(r.lostLock).toBe(true);
    expect(r.ran).toEqual([]); // its outcome was not recorded
    expect(log).toEqual([]);
    expect(await states([a, b])).toEqual({});
    expect((await lockRow(lockKey))?.cursor).toBe('999'); // the other tick's lease is untouched
  });

  it('starts no unit after the deadline, but still records and releases', async () => {
    let wall = t0;
    const lockKey = unique('lock');
    const [a, b] = [unique('slow'), unique('late')];
    const slow: Step = {
      name: a,
      everyMs: 0,
      unitCost: {},
      run() {
        wall += TICK_DEADLINE_MS + 1; // a long wait on I/O
        return Promise.resolve({ cursor: null });
      },
    };
    const r = await tick([slow, walker(b, 1)], t0, { clock: () => wall, lockKey });
    expect(r.ran).toEqual([a]);
    expect(r.skipped).toEqual([b]);
    expect((await states([a]))[a]?.lastSuccessAt).toBe(t0);
    expect((await lockRow(lockKey))?.cursor).toBeNull();
  });

  it('gives steps a metered fetch with a timeout, and their last completed pass', async () => {
    const name = unique('caller');
    const signals: (AbortSignal | null | undefined)[] = [];
    const seen: (number | null)[] = [];
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { fetches: 1 },
      async run(ctx) {
        seen.push(ctx.lastSuccessAt);
        await telegramClient('123:abc', ctx.fetch).sendMessage(1, 'hola');
        return { cursor: null };
      },
    };
    const fake: typeof fetch = (_input, init) => {
      signals.push(init?.signal);
      return Promise.resolve(Response.json({ ok: true, result: {} }));
    };
    const r1 = await tick([step], t0, { fetch: fake });
    const r2 = await tick([step], t0 + 5 * MIN, { fetch: fake });
    expect(r1.used.fetches).toBe(1);
    expect(r2.used.fetches).toBe(1);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(seen).toEqual([null, t0]);
  });

  it('stores errors without query parameters, secrets or ping ids', () => {
    const cause = new Error('UNIQUE constraint failed: alerts.id');
    const drizzle = new Error(
      'Failed query: insert into sessions values (?, ?)\nparams: s3cr3t-session-token,42',
      { cause },
    );
    const text = describeError(drizzle, ['my-webhook-secret-value']);
    expect(text.startsWith('Error: UNIQUE constraint failed')).toBe(true);
    expect(text).toContain('Failed query: insert into sessions');
    expect(text).not.toContain('s3cr3t-session-token');
    expect(
      describeError(
        new Error(
          'GET https://hc-ping.com/1f2e3d4c-aaaa?api_key=xyz failed: my-webhook-secret-value',
        ),
        ['my-webhook-secret-value'],
      ),
    ).toBe('Error: GET https://hc-ping.com/<redacted> failed: <redacted>');
    expect(describeError(new Error('x', { cause: null }))).toBe('Error: x');
  });
});

describe('dispatcher, after review run 2', () => {
  const t0 = Date.UTC(2026, 11, 19, 12);

  it('dates a pass by its start, so time windows of consecutive passes leave no gap', async () => {
    const name = unique('window');
    const windows: [number | null, number][] = [];
    // Two units per pass, one unit per tick: every pass spans two ticks.
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { queries: 1 },
      async run({ db: stepDb, lastSuccessAt, passStartedAt }, cursor) {
        windows.push([lastSuccessAt, passStartedAt]);
        await stepDb.select().from(jobState).limit(1);
        return { cursor: cursor === null ? '1' : null };
      },
    };
    for (let i = 0; i < 4; i++) await tick([step], t0 + i * 5 * MIN);
    expect(windows).toEqual([
      [null, t0],
      [null, t0],
      [t0, t0 + 10 * MIN],
      [t0, t0 + 10 * MIN],
    ]);
  });

  it('keeps the last completed pass when a later pass fails', async () => {
    const name = unique('later-fail');
    let fail = false;
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: {},
      run: () => (fail ? Promise.reject(new Error('down')) : Promise.resolve({ cursor: null })),
    };
    await tick([step], t0);
    fail = true;
    await tick([step], t0 + 5 * MIN);
    expect((await states([name]))[name]).toMatchObject({
      lastSuccessAt: t0,
      consecutiveFailures: 1,
      passStartedAt: t0 + 5 * MIN,
    });
  });

  it('treats a budget refusal wrapped by the TVmaze client as progress, not a failure', async () => {
    const name = unique('catalog');
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { fetches: 1 },
      async run(ctx) {
        const catalog = tvmazeProvider(ctx.fetch);
        await catalog.search('uno');
        ctx.progress('1');
        await catalog.search('dos'); // refused: the tick allows one fetch
        return { cursor: null };
      },
    };
    const fake: typeof fetch = () => Promise.resolve(Response.json([]));
    const r = await tick([step], t0, { fetch: fake, limits: { fetches: 1, queries: 40 } });
    expect(r).toMatchObject({ ran: [name], failed: [] });
    expect((await states([name]))[name]).toMatchObject({ cursor: '1', consecutiveFailures: 0 });
  });

  it('aborts a fetch at the deadline as out of budget, and a caller abort as an error', async () => {
    // Never answers; rejects with the signal's reason once it is aborted.
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason as Error);
        signal?.addEventListener('abort', () => reject(signal.reason as Error));
      });
    const late = new Budget({ fetches: 2, queries: 0 }, { deadline: Date.now() + 30 });
    await expect(meteredFetch(late, hang)('https://example.com')).rejects.toThrow(
      BudgetExhaustedError,
    );

    const own = new AbortController();
    own.abort(new Error('caller gave up'));
    const early = new Budget({ fetches: 2, queries: 0 });
    const call = meteredFetch(early, hang)('https://example.com', { signal: own.signal });
    await expect(call).rejects.toThrow('caller gave up');
  });

  it('keeps the parameters of a real failed query out of last_error', async () => {
    const name = unique('bad-insert');
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { queries: 1 },
      async run({ db: stepDb }) {
        await stepDb.run(
          sql`insert into job_state (job, consecutive_failures) values (${'s3cret-param-value'}, null)`,
        );
        return { cursor: null };
      },
    };
    await tick([step], t0);
    const error = (await states([name]))[name]?.lastError ?? '';
    expect(error).toContain('NOT NULL');
    expect(error).not.toContain('s3cret-param-value');
  });

  it('gives steps the env without the D1 binding, and redacts its values from errors', async () => {
    const name = unique('env');
    let seen: unknown;
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: {},
      run(ctx) {
        seen = ctx.env;
        throw new Error(`webhook secret is ${ctx.env.TELEGRAM_WEBHOOK_SECRET}`);
      },
    };
    await tick([step], t0, { env: { TELEGRAM_WEBHOOK_SECRET: 'abcdefgh-0123-secret' } });
    expect(seen).toEqual({ TELEGRAM_WEBHOOK_SECRET: 'abcdefgh-0123-secret' });
    expect((await states([name]))[name]?.lastError).toBe('Error: webhook secret is <redacted>');
  });
});

describe('dispatcher, after review run 3', () => {
  const t0 = Date.UTC(2026, 11, 19, 18);

  it('keeps the pass start across ticks cut short by the budget', async () => {
    const name = unique('cut-pass');
    const seen: number[] = [];
    // Three units of one query; a tick of 5 queries leaves room for one.
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { queries: 1 },
      async run({ db: stepDb, passStartedAt, progress }, cursor) {
        seen.push(passStartedAt);
        let i = cursor === null ? 0 : Number(cursor);
        while (i < 3) {
          await stepDb.select().from(jobState).limit(1); // ignores budget.has
          progress(String(++i));
        }
        return { cursor: null };
      },
    };
    const limits = { fetches: 0, queries: 5 };
    expect(await tick([step], t0, { limits })).toMatchObject({ ran: [name], failed: [] });
    expect((await states([name]))[name]).toMatchObject({ cursor: '1', passStartedAt: t0 });
    await tick([step], t0 + 5 * MIN, { limits });
    await tick([step], t0 + 10 * MIN, { limits });
    expect(seen).toEqual([t0, t0, t0]);
    expect((await states([name]))[name]).toMatchObject({
      cursor: null,
      passStartedAt: null,
      lastSuccessAt: t0,
      consecutiveFailures: 0,
    });
  });

  it('records a unit refused by a limit before any progress as a failure', async () => {
    const name = unique('too-big');
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { fetches: 1 }, // understated: the unit makes two calls
      async run(ctx) {
        await ctx.fetch('https://example.com/a');
        await ctx.fetch('https://example.com/b');
        ctx.progress('1');
        return { cursor: null };
      },
    };
    const fake: typeof fetch = () => Promise.resolve(new Response('ok'));
    const r = await tick([step], t0, { fetch: fake, limits: { fetches: 1, queries: 40 } });
    expect(r).toMatchObject({ ran: [], failed: [name] });
    const row = (await states([name]))[name];
    expect(row).toMatchObject({ cursor: null, consecutiveFailures: 1, passStartedAt: t0 });
    expect(row?.lastError).toContain('exceeded the budget the tick had left');
  });

  it('refuses a step whose unit of work no tick can afford', async () => {
    const step = (unitCost: Step['unitCost']): Step => ({
      name: unique('huge'),
      everyMs: 0,
      unitCost,
      run: () => Promise.resolve({ cursor: null }),
    });
    await expect(tick([step({ fetches: 41 })], t0)).rejects.toThrow('no tick can afford');
    await expect(tick([step({ queries: 37 })], t0)).rejects.toThrow('no tick can afford');
    expect(await tick([step({ fetches: 40, queries: 36 })], t0)).toMatchObject({ failed: [] });
  });

  it('treats a response body cut off at the deadline as out of budget', async () => {
    const name = unique('slow-body');
    let clockNow = t0;
    // The headers arrive; the body read outlasts the tick's deadline, and
    // fails as workerd's does: with a new TimeoutError, not the signal's
    // reason (test/meteredFetch.test.ts).
    const fake: typeof fetch = (_input, init) =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            pull(controller) {
              const signal = init!.signal!;
              return new Promise<void>((resolve) => {
                signal.addEventListener('abort', () => {
                  clockNow = t0 + TICK_DEADLINE_MS;
                  controller.error(
                    new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
                  );
                  resolve();
                });
              });
            },
          }),
        ),
      );
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { fetches: 1 },
      async run(ctx) {
        ctx.progress('1'); // a unit already done: the cut is not a slow unit
        clockNow = t0 + TICK_DEADLINE_MS - 20; // 20 ms left: the fetch's timeout is the deadline
        await tvmazeProvider(ctx.fetch).search('uno');
        return { cursor: null };
      },
    };
    const r = await tick([step], t0, { fetch: fake, clock: () => clockNow });
    expect(r).toMatchObject({ ran: [name], failed: [] });
    expect((await states([name]))[name]).toMatchObject({
      consecutiveFailures: 0,
      passStartedAt: t0,
    });
  });

  it('counts the interval from the start of a pass that spans several ticks', async () => {
    const name = unique('hourly');
    const log: string[] = [];
    const step: Step = {
      name,
      everyMs: 60 * MIN,
      unitCost: { queries: 1 },
      async run({ db: stepDb }, cursor) {
        log.push(cursor ?? 'start');
        await stepDb.select().from(jobState).limit(1);
        return { cursor: cursor === null ? '1' : null };
      },
    };
    for (let i = 0; i <= 13; i++) await tick([step], t0 + i * 5 * MIN);
    // Pass 1 starts at t0 and ends at t0+5; pass 2 is due at t0+60.
    expect(log).toEqual(['start', '1', 'start', '1']);
    expect((await states([name]))[name]?.lastSuccessAt).toBe(t0 + 60 * MIN);
  });
});

describe('dispatcher, after review run 4', () => {
  const t0 = Date.UTC(2026, 11, 20, 12);

  /** A step that ends its run with `error` before any progress. */
  const cutShort = (name: string, error: () => Error): Step => ({
    name,
    everyMs: 0,
    unitCost: {},
    run: () => Promise.reject(error()),
  });

  it('records a deadline cut before any progress as a failure only for a step that started early', async () => {
    let clockNow = t0;
    const early = unique('slow-unit');
    const r1 = await tick([cutShort(early, () => new BudgetExhaustedError('time'))], t0, {
      clock: () => clockNow,
    });
    expect(r1).toMatchObject({ ran: [], failed: [early] });

    // A step before it used two of the three minutes: 60 s left is less than SLOW_UNIT_MS.
    const late = unique('late-start');
    const eater: Step = {
      name: unique('eater'),
      everyMs: 0,
      unitCost: {},
      run: () => {
        clockNow = t0 + 2 * MIN;
        return Promise.resolve({ cursor: null });
      },
    };
    clockNow = t0;
    const r2 = await tick([eater, cutShort(late, () => new BudgetExhaustedError('time'))], t0, {
      clock: () => clockNow,
    });
    expect(r2).toMatchObject({ ran: [eater.name, late], failed: [] });
    expect((await states([late]))[late]).toMatchObject({ consecutiveFailures: 0 });
  });

  it('draws the slow-unit line at exactly SLOW_UNIT_MS left', async () => {
    const withLeft = async (leftMs: number) => {
      let clockNow = t0;
      const name = unique('boundary');
      const eater: Step = {
        name: unique('eater'),
        everyMs: 0,
        unitCost: {},
        run: () => {
          clockNow = t0 + TICK_DEADLINE_MS - leftMs;
          return Promise.resolve({ cursor: null });
        },
      };
      const step = cutShort(name, () => new BudgetExhaustedError('time'));
      const r = await tick([eater, step], t0, { clock: () => clockNow });
      return r.failed.includes(name);
    };
    expect(await withLeft(SLOW_UNIT_MS)).toBe(true);
    expect(await withLeft(SLOW_UNIT_MS - 1)).toBe(false);
  });

  it('counts a timeout with time left, or a step’s own abort after the deadline, as a failure', async () => {
    // After a finished unit, so only the timeout's own classification decides.
    const hung = unique('hung');
    const step1: Step = {
      name: hung,
      everyMs: 0,
      unitCost: {},
      run: ({ progress }) => {
        progress('1');
        return Promise.reject(new DOMException('slow upstream', 'TimeoutError'));
      },
    };
    const r1 = await tick([step1], t0);
    expect(r1).toMatchObject({ ran: [], failed: [hung] });

    let clockNow = t0;
    const aborted = unique('aborted-body');
    const step: Step = {
      name: aborted,
      everyMs: 0,
      unitCost: {},
      run: ({ progress }) => {
        progress('1');
        clockNow = t0 + TICK_DEADLINE_MS;
        return Promise.reject(new DOMException('body read cancelled', 'AbortError'));
      },
    };
    // Not the metered fetch's timeout: an abort of the step's own.
    const r2 = await tick([step], t0, { clock: () => clockNow });
    expect(r2).toMatchObject({ ran: [], failed: [aborted] });

    // Nor a timeout of the step's own, though it has the same name.
    clockNow = t0;
    const ownTimeout = unique('own-timeout');
    const step3: Step = {
      name: ownTimeout,
      everyMs: 0,
      unitCost: {},
      run: ({ progress }) => {
        progress('1');
        clockNow = t0 + TICK_DEADLINE_MS;
        return Promise.reject(new DOMException('my own timer', 'TimeoutError'));
      },
    };
    const r3 = await tick([step3], t0, { clock: () => clockNow });
    expect(r3).toMatchObject({ ran: [], failed: [ownTimeout] });
  });

  it('counts a step’s own timeout as a failure even after a metered fetch’s deadline timer fired', async () => {
    let clockNow = t0;
    const name = unique('timer-fired');
    const fake: typeof fetch = () => Promise.resolve(new Response('ok'));
    const step: Step = {
      name,
      everyMs: 0,
      unitCost: { fetches: 1 },
      async run(ctx) {
        ctx.progress('1');
        // A fetch in the deadline window that finishes at once…
        clockNow = t0 + TICK_DEADLINE_MS - 20;
        await (await ctx.fetch('https://example.com')).text();
        // …whose timer still fires at the deadline.
        await new Promise((resolve) => setTimeout(resolve, 60));
        clockNow = t0 + TICK_DEADLINE_MS;
        throw new DOMException('my own timer', 'TimeoutError');
      },
    };
    const r = await tick([step], t0, { fetch: fake, clock: () => clockNow });
    expect(r).toMatchObject({ ran: [], failed: [name] });
  });
});

describe('scheduled handler, failing tick', () => {
  it('logs the error redacted and rethrows one without the original', async () => {
    const secret = 'webhook-secret-0123456789';
    const brokenDb = {
      prepare() {
        throw new Error(`D1 down while binding ${secret}`);
      },
    } as unknown as D1Database;
    const logged: unknown[][] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      logged.push(args);
    });
    try {
      const controller: ScheduledController = {
        cron: '*/5 * * * *',
        scheduledTime: t1,
        noRetry() {},
      };
      const call = worker.scheduled(controller, {
        ...env,
        DB: brokenDb,
        TELEGRAM_WEBHOOK_SECRET: secret,
      });
      const error = await call.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe('dispatcher tick failed');
      expect((error as Error).cause).toBeUndefined();
      const text = JSON.stringify(logged);
      expect(text).toContain('D1 down while binding <redacted>');
      expect(text).not.toContain(secret);
    } finally {
      spy.mockRestore();
    }
  });
});

const t1 = Date.UTC(2026, 11, 20, 18);
