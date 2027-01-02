import { inArray, sql } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import {
  appliedOps,
  jobState,
  rateLimits,
  sessions,
  telegramLinkCodes,
  telegramUpdates,
  traktOauthStates,
  users,
  webauthnChallenges,
} from '../src/db/schema';
import { PURGE_LIMIT, RETENTION } from '../src/repositories/housekeeping';
import { runTick, type TickOptions } from '../src/services/scheduler/dispatcher';
import { housekeeping, MAX_PURGES_PER_PASS } from '../src/services/scheduler/housekeeping';
import { STEPS } from '../src/services/scheduler/steps';

const db = createDb(env.DB);
const DAY = 24 * 60 * 60 * 1000;

// Each test runs at its own day, far apart, so their rows and job_state do not mix.
let day = 0;
function nextNow() {
  day += 1000;
  return Date.UTC(2027, 0, 1) + day * DAY;
}

function tick(now: number, opts: Partial<TickOptions> = {}) {
  return runTick(env.DB, [housekeeping], {
    now,
    clock: () => now,
    limits: { fetches: 40, queries: 40 },
    lockKey: `lock-${crypto.randomUUID()}`,
    ...opts,
  });
}

async function seedUser() {
  const id = `user-${crypto.randomUUID()}`;
  await db.insert(users).values({ id, displayName: 'U' });
  return id;
}

describe('housekeeping step', () => {
  it('is registered, last in priority order', () => {
    expect(STEPS.at(-1)).toBe(housekeeping);
  });

  it('keeps each kind of row as long as architecture §8 says', () => {
    expect(RETENTION).toEqual({
      sessions: 0,
      webauthnChallenges: 0,
      telegramLinkCodes: DAY,
      rateLimits: DAY,
      telegramUpdates: 7 * DAY,
      appliedOps: 30 * DAY,
      traktOauthStates: DAY,
      traktImportShows: 30 * DAY,
      traktImports: 30 * DAY,
    });
  });

  it('deletes each kind of row once past its retention, and keeps newer ones', async () => {
    const now = nextNow();
    const userId = await seedUser();
    // For each table: one row exactly at the cutoff (deleted), one 1 ms newer (kept).
    const cut = (t: keyof typeof RETENTION) => now - RETENTION[t];
    const tag = crypto.randomUUID();
    await db.insert(sessions).values([
      { idHash: `old-${tag}`, userId, expiresAt: cut('sessions') },
      { idHash: `new-${tag}`, userId, expiresAt: cut('sessions') + 1 },
    ]);
    await db.insert(webauthnChallenges).values([
      {
        idHash: `old-${tag}`,
        challenge: 'c',
        purpose: 'login',
        expiresAt: cut('webauthnChallenges'),
      },
      {
        idHash: `new-${tag}`,
        challenge: 'c',
        purpose: 'login',
        expiresAt: cut('webauthnChallenges') + 1,
      },
    ]);
    await db.insert(telegramLinkCodes).values([
      { codeHash: `old-${tag}`, userId, expiresAt: cut('telegramLinkCodes'), usedAt: 1 },
      { codeHash: `new-${tag}`, userId, expiresAt: cut('telegramLinkCodes') + 1, usedAt: 1 },
    ]);
    await db.insert(rateLimits).values([
      { key: `old-${tag}`, windowStart: cut('rateLimits'), count: 1 },
      { key: `new-${tag}`, windowStart: cut('rateLimits') + 1, count: 1 },
    ]);
    const updateId = Math.floor(Math.random() * 1e9);
    await db.insert(telegramUpdates).values([
      { updateId, processedAt: cut('telegramUpdates') },
      { updateId: updateId + 1, processedAt: cut('telegramUpdates') + 1 },
    ]);
    await db.insert(appliedOps).values([
      { userId, opId: `old-${tag}`, appliedAt: cut('appliedOps') },
      { userId, opId: `new-${tag}`, appliedAt: cut('appliedOps') + 1 },
    ]);
    await db.insert(traktOauthStates).values([
      { stateHash: `old-${tag}`, userId, codeVerifierEnc: 'v', expiresAt: cut('traktOauthStates') },
      {
        stateHash: `new-${tag}`,
        userId,
        codeVerifierEnc: 'v',
        expiresAt: cut('traktOauthStates') + 1,
      },
    ]);

    const r = await tick(now);
    expect(r).toMatchObject({ ran: ['housekeeping'], failed: [] });

    const keys = [`old-${tag}`, `new-${tag}`];
    const left = {
      sessions: await db
        .select({ k: sessions.idHash })
        .from(sessions)
        .where(inArray(sessions.idHash, keys)),
      challenges: await db
        .select({ k: webauthnChallenges.idHash })
        .from(webauthnChallenges)
        .where(inArray(webauthnChallenges.idHash, keys)),
      codes: await db
        .select({ k: telegramLinkCodes.codeHash })
        .from(telegramLinkCodes)
        .where(inArray(telegramLinkCodes.codeHash, keys)),
      limits: await db
        .select({ k: rateLimits.key })
        .from(rateLimits)
        .where(inArray(rateLimits.key, keys)),
      ops: await db
        .select({ k: appliedOps.opId })
        .from(appliedOps)
        .where(inArray(appliedOps.opId, keys)),
      oauthStates: await db
        .select({ k: traktOauthStates.stateHash })
        .from(traktOauthStates)
        .where(inArray(traktOauthStates.stateHash, keys)),
      updates: await db
        .select({ k: telegramUpdates.updateId })
        .from(telegramUpdates)
        .where(inArray(telegramUpdates.updateId, [updateId, updateId + 1])),
    };
    const kept = [{ k: `new-${tag}` }];
    expect(left).toEqual({
      sessions: kept,
      challenges: kept,
      codes: kept,
      limits: kept,
      ops: kept,
      oauthStates: kept,
      updates: [{ k: updateId + 1 }],
    });
  });

  it('purges in bounded batches and resumes on the next tick when the budget runs out', async () => {
    const now = nextNow();
    const tag = crypto.randomUUID();
    const rows = 2 * PURGE_LIMIT + 1;
    await db.run(sql`
      with recursive n(i) as (select 1 union all select i + 1 from n where i < ${rows})
      insert into rate_limits (key, window_start, count)
      select ${tag} || '-' || i, ${now - RETENTION.rateLimits - 1}, 1 from n`);
    // Counts every rate_limits row past retention, earlier tests' rows included.
    const cutoff = now - RETENTION.rateLimits;
    const left = async () =>
      (
        await db
          .select({ n: sql<number>`count(*)` })
          .from(rateLimits)
          .where(sql`${rateLimits.windowStart} <= ${cutoff}`)
      )[0]?.n ?? 0;
    const before = await left();
    expect(before).toBeGreaterThanOrEqual(rows);

    // Lock, load, the release reserve and the save leave room for one purge.
    const tight = { fetches: 0, queries: 5 };
    expect(await tick(now, { limits: tight })).toMatchObject({ ran: ['housekeeping'], failed: [] });
    expect(await left()).toBe(before - PURGE_LIMIT);
    const [state] = await db
      .select()
      .from(jobState)
      .where(inArray(jobState.job, ['housekeeping']));
    expect(state).toMatchObject({ cursor: '1', passStartedAt: now });

    // The pass in progress runs on the next tick although a day has not passed.
    await tick(now + 5 * 60_000);
    expect(await left()).toBe(0);
    const [done] = await db
      .select()
      .from(jobState)
      .where(inArray(jobState.job, ['housekeeping']));
    expect(done).toMatchObject({ cursor: null, passStartedAt: null, lastSuccessAt: now });
  });

  it('stops a pass after MAX_PURGES_PER_PASS purges and goes on with the next one', async () => {
    const now = nextNow();
    const first = Math.floor(Math.random() * 1e9);
    const rows = (MAX_PURGES_PER_PASS + 1) * PURGE_LIMIT;
    // A full batch in telegram_updates alone keeps the pass going.
    await db.run(sql`
      with recursive n(i) as (select 0 union all select i + 1 from n where i < ${rows - 1})
      insert into telegram_updates (update_id, processed_at)
      select ${first} + i, ${now - RETENTION.telegramUpdates} from n`);
    const left = async () =>
      (
        await db
          .select({ n: sql<number>`count(*)` })
          .from(telegramUpdates)
          .where(
            sql`${telegramUpdates.updateId} >= ${first} and ${telegramUpdates.updateId} < ${first + rows}`,
          )
      )[0]?.n ?? 0;

    const warned: unknown[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((line: unknown) => {
      warned.push(line);
    });
    try {
      await tick(now);
    } finally {
      spy.mockRestore();
    }
    expect(await left()).toBe(PURGE_LIMIT);
    expect(String(warned[0])).toContain('backlog left');
    const [state] = await db
      .select()
      .from(jobState)
      .where(inArray(jobState.job, ['housekeeping']));
    expect(state).toMatchObject({ cursor: null, lastSuccessAt: now });
    expect((await tick(now + 5 * 60_000)).ran).toEqual([]);
    await tick(now + DAY);
    expect(await left()).toBe(0);
  });

  it('runs once a day', async () => {
    const now = nextNow();
    expect((await tick(now)).ran).toEqual(['housekeeping']);
    expect((await tick(now + DAY - 1)).ran).toEqual([]);
    expect((await tick(now + DAY)).ran).toEqual(['housekeeping']);
  });
});
