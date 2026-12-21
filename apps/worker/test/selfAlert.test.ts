import { and, eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import { alerts, jobState, telegramLinks, users } from '../src/db/schema';
import worker from '../src/index';
import { pingHealthcheck, tickHealth } from '../src/providers/healthchecks';
import { SELF_ALERT_EVERY_MS } from '../src/repositories/jobState';
import { deliverAlerts } from '../src/services/scheduler/deliverAlerts';
import { runTick, type Step } from '../src/services/scheduler/dispatcher';
import { fakeTelegram } from './telegram';

/**
 * The Owner's "system problem" alert (spec FR-71) and the Healthchecks.io
 * ping (FR-70). The Owner is the first User; tests here use their own job
 * names, and read only the Owner's `system` alerts.
 */
const db = createDb(env.DB);
const MIN = 60_000;
const HOUR = 60 * MIN;
// 15:00 UTC: 12:00 in Buenos Aires, outside the Owner's Quiet Hours.
const T = Date.UTC(2027, 2, 1, 15);
const OWNER = 'user-0-owner';
const OWNER_CHAT = 4_242_000_001;

let seq = 0;
const unique = (name: string) => `${name}-${++seq}`;

beforeAll(async () => {
  // The earliest User is the Owner.
  await db.insert(users).values({ id: OWNER, displayName: 'Owner', createdAt: 0 });
  await db.insert(telegramLinks).values({ userId: OWNER, chatId: OWNER_CHAT });
  await db.insert(users).values({ id: 'user-1-other', displayName: 'Other', createdAt: 1 });
  await db.insert(telegramLinks).values({ userId: 'user-1-other', chatId: OWNER_CHAT + 1 });
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Each test starts with no system alert pending and no job failing.
  await db.delete(alerts).where(eq(alerts.kind, 'system'));
  await db.update(jobState).set({ consecutiveFailures: 0 });
});

function failing(name: string): Step {
  return {
    name,
    everyMs: 0,
    unitCost: { queries: 1 },
    run() {
      throw new Error('TVmaze down at https://hc-ping.com/abc-secret');
    },
  };
}

function tick(steps: Step[], now: number) {
  return runTick(env.DB, steps, {
    now,
    clock: () => now,
    limits: { fetches: 40, queries: 40 },
    lockKey: unique('lock'),
    env,
  });
}

const systemAlerts = (userId = OWNER) =>
  db
    .select()
    .from(alerts)
    .where(and(eq(alerts.userId, userId), eq(alerts.kind, 'system')))
    .orderBy(alerts.id);

describe('system alert (FR-71)', () => {
  it('queues one for the Owner on the third failure in a row, at most once an hour', async () => {
    const step = failing(unique('job'));
    expect((await tick([step], T)).alerting).toEqual([]);
    expect((await tick([step], T + 5 * MIN)).alerting).toEqual([]);
    expect(await systemAlerts()).toEqual([]);
    expect((await tick([step], T + 10 * MIN)).alerting).toEqual([step.name]);
    const [first, ...none] = await systemAlerts();
    expect(none).toEqual([]);
    expect(first).toMatchObject({ status: 'pending', deliverAfter: T + 10 * MIN });
    expect(await systemAlerts('user-1-other')).toEqual([]);
    // Still failing: no second one while it is pending, nor within the hour once sent.
    await tick([step], T + 15 * MIN);
    expect(await systemAlerts()).toHaveLength(1);
    await db
      .update(alerts)
      .set({ status: 'sent', sentAt: T + 16 * MIN })
      .where(eq(alerts.id, first!.id));
    await tick([step], T + 20 * MIN);
    expect(await systemAlerts()).toHaveLength(1);
    // An hour after the first: a new one.
    expect((await tick([step], T + 10 * MIN + SELF_ALERT_EVERY_MS)).alerting).toEqual([step.name]);
    expect(await systemAlerts()).toHaveLength(2);
    // A run without an error clears it.
    const ok: Step = { ...step, run: () => Promise.resolve({ cursor: null }) };
    expect((await tick([ok], T + 2 * HOUR)).alerting).toEqual([]);
  });

  it('still reports a failing step that the budget skipped', async () => {
    const step = failing(unique('job'));
    for (let i = 0; i < 3; i++) await tick([step], T + i * 5 * MIN);
    // A step before it spends what it would need.
    const spender: Step = {
      name: unique('spender'),
      everyMs: 0,
      unitCost: { queries: 1 },
      async run({ db: stepDb }) {
        for (let i = 0; i < 5; i++) await stepDb.select().from(jobState).limit(1);
        return { cursor: null };
      },
    };
    const skipped = await runTick(env.DB, [spender, { ...step, unitCost: { queries: 33 } }], {
      now: T + 15 * MIN,
      clock: () => T + 15 * MIN,
      limits: { fetches: 40, queries: 40 },
      lockKey: unique('lock'),
      env,
    });
    expect(skipped.skipped).toEqual([step.name]);
    expect(skipped.alerting).toEqual([step.name]);
  });

  it('queues no second one while one is pending, even an hour later', async () => {
    const step = failing(unique('job'));
    for (let i = 0; i < 3; i++) await tick([step], T + i * 5 * MIN);
    await tick([step], T + 2 * HOUR);
    expect(await systemAlerts()).toHaveLength(1);
  });

  it('queues none for an Owner with no Linked Chat', async () => {
    await db.delete(telegramLinks).where(eq(telegramLinks.userId, OWNER));
    try {
      const step = failing(unique('job'));
      for (let i = 0; i < 3; i++) await tick([step], T + i * 5 * MIN);
      expect(await systemAlerts()).toEqual([]);
    } finally {
      await db.insert(telegramLinks).values({ userId: OWNER, chatId: OWNER_CHAT });
    }
  });

  it('sends the failing jobs with their last error, after Quiet Hours', async () => {
    const tg = fakeTelegram();
    const step = failing('catalogRefresh');
    // 03:00 in Buenos Aires: inside the Owner's Quiet Hours (00:00–08:00).
    const night = Date.UTC(2027, 2, 2, 6);
    for (let i = 0; i < 3; i++) await tick([step], night + i * 5 * MIN);
    await tick([deliverAlerts], night + 15 * MIN);
    expect(tg.calls.filter((c) => c.method === 'sendMessage')).toEqual([]);
    const [held] = await systemAlerts();
    // Held to 08:00 in Buenos Aires (11:00 UTC), with no try counted.
    expect(held).toMatchObject({ status: 'pending', deliverAfter: Date.UTC(2027, 2, 2, 11) });
    expect(held!.attempts).toBe(0);
    await tick([deliverAlerts], Date.UTC(2027, 2, 2, 11));
    const [sent] = tg.calls.filter((c) => c.method === 'sendMessage');
    expect(sent?.body.chat_id).toBe(OWNER_CHAT);
    const text = String(sent?.body.text);
    expect(text).toContain('⚠️ Problema del sistema');
    expect(text).toContain('• Actualización del catálogo: falló 3 veces seguidas.');
    expect(text).toContain('Error: TVmaze down at https://hc-ping.com/<redacted>');
    expect(text).not.toContain('abc-secret');
    expect((await systemAlerts())[0]).toMatchObject({ status: 'sent' });
  });

  it('sends nothing when the job recovered before the alert went out', async () => {
    const tg = fakeTelegram();
    const step = failing(unique('job'));
    // A later day than the other delivery test: deliverAlerts' clock only moves on.
    const day = T + 3 * 24 * HOUR;
    for (let i = 0; i < 3; i++) await tick([step], day + i * 5 * MIN);
    await db.update(jobState).set({ consecutiveFailures: 0 }).where(eq(jobState.job, step.name));
    await tick([deliverAlerts], day + 15 * MIN);
    expect(tg.calls.filter((c) => c.method === 'sendMessage')).toEqual([]);
    expect((await systemAlerts())[0]).toMatchObject({ status: 'sent', externalMessageId: null });
  });

  it('is not closed by unlinking Telegram', async () => {
    const step = failing(unique('job'));
    for (let i = 0; i < 3; i++) await tick([step], T + i * 5 * MIN);
    const c = await import('../src/repositories/telegram');
    const { mintUserId } = await import('../src/security/mintUserId');
    await c.telegramRepository(db).unlink(mintUserId(OWNER), T + 20 * MIN);
    await db.insert(telegramLinks).values({ userId: OWNER, chatId: OWNER_CHAT });
    expect((await systemAlerts())[0]).toMatchObject({ status: 'pending' });
  });
});

describe('Healthchecks ping (FR-70)', () => {
  function recorder(answer: () => Promise<Response> = () => Promise.resolve(new Response('OK'))) {
    const urls: string[] = [];
    const fetcher = ((input: RequestInfo | URL) => {
      urls.push(input instanceof Request ? input.url : input.toString());
      return answer();
    }) as typeof fetch;
    return { urls, fetcher };
  }

  it('pings the URL, or its /fail endpoint, and nothing without an https URL', async () => {
    const r = recorder();
    await pingHealthcheck('https://hc-ping.com/abc/', false, r.fetcher);
    await pingHealthcheck('https://hc-ping.com/abc', true, r.fetcher);
    await pingHealthcheck(undefined, false, r.fetcher);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await pingHealthcheck('http://hc-ping.com/abc', false, r.fetcher);
    await pingHealthcheck('https://hc-ping.com/abc?x=1', false, r.fetcher);
    await pingHealthcheck('https://hc-ping.com/abc?', true, r.fetcher);
    await pingHealthcheck('https://hc-ping.com/abc#', true, r.fetcher);
    await pingHealthcheck('https://user:pass@hc-ping.com/abc', true, r.fetcher);
    await pingHealthcheck('not a url', false, r.fetcher);
    expect(r.urls).toEqual(['https://hc-ping.com/abc', 'https://hc-ping.com/abc/fail']);
  });

  it('reports a tick: nothing when locked out, a failure when a step is alerting', () => {
    const base = { locked: false, lostLock: false, alerting: [] as string[] };
    expect(tickHealth(base)).toBe('ok');
    expect(tickHealth({ ...base, alerting: ['catalogRefresh'] })).toBe('fail');
    expect(tickHealth({ ...base, locked: true })).toBe('none');
    expect(tickHealth({ ...base, lostLock: true })).toBe('none');
  });

  it('never fails the tick, and logs no ping URL', async () => {
    const logged: unknown[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => void logged.push(args));
    const down = recorder(() => Promise.reject(new TypeError('network down hc-ping.com/abc')));
    await pingHealthcheck('https://hc-ping.com/abc', false, down.fetcher);
    const refused = recorder(() => Promise.resolve(new Response('no', { status: 404 })));
    await pingHealthcheck('https://hc-ping.com/abc', false, refused.fetcher);
    expect(logged).toHaveLength(2);
    expect(JSON.stringify(logged)).not.toContain('abc');
  });

  it('is pinged by the scheduled handler after a tick', async () => {
    const pinged: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      pinged.push(String(input instanceof Request ? input.url : input));
      return Promise.resolve(new Response('OK'));
    });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const controller: ScheduledController = {
      cron: '*/5 * * * *',
      scheduledTime: T + 3 * HOUR,
      noRetry() {},
    };
    // Nothing pending: deliverAlerts sends nothing; the tick runs and pings once.
    await worker.scheduled(controller, { ...env, HEALTHCHECK_URL: 'https://hc-ping.com/check-id' });
    expect(pinged.filter((u) => u.startsWith('https://hc-ping.com/'))).toEqual([
      'https://hc-ping.com/check-id',
    ]);
  });

  it('pings /fail when the tick itself fails', async () => {
    const pinged: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      pinged.push(String(input instanceof Request ? input.url : input));
      return Promise.resolve(new Response('OK'));
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenDb = {
      prepare() {
        throw new Error('D1 down');
      },
    } as unknown as D1Database;
    const controller: ScheduledController = {
      cron: '*/5 * * * *',
      scheduledTime: T + 4 * HOUR,
      noRetry() {},
    };
    await expect(
      worker.scheduled(controller, {
        ...env,
        DB: brokenDb,
        HEALTHCHECK_URL: 'https://hc-ping.com/check-id',
      }),
    ).rejects.toThrow('dispatcher tick failed');
    expect(pinged).toEqual(['https://hc-ping.com/check-id/fail']);
  });
});
