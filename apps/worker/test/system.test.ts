import { JOBS } from '@tet/shared';
import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '../src/db/client';
import { alerts, jobState, users } from '../src/db/schema';
import { createRepositories } from '../src/repositories';
import { mintUserId } from '../src/security/mintUserId';
import { SESSION_COOKIE, createSession } from '../src/security/sessions';
import { STEPS } from '../src/services/scheduler/steps';
import { client } from './http';

/**
 * Ajustes → Estado del sistema (spec FR-72): `GET /api/system/status` shows the
 * scheduled jobs to the Owner, the earliest User, and to no one else.
 */
const db = createDb(env.DB);
const repos = createRepositories(db);
const OWNER = mintUserId('user-0-owner');
const OTHER = mintUserId('user-1-other');
let ownerCookie = '';
let otherCookie = '';

beforeAll(async () => {
  await db.insert(users).values([
    { id: OTHER, displayName: 'Other', createdAt: 5 },
    { id: OWNER, displayName: 'Owner', createdAt: 5 - 1 },
  ]);
  ownerCookie = `${SESSION_COOKIE}=${await createSession(db, OWNER, undefined, Date.now())}`;
  otherCookie = `${SESSION_COOKIE}=${await createSession(db, OTHER, undefined, Date.now())}`;
});

describe('jobs', () => {
  it('names every scheduled step, in the same order', () => {
    expect(JOBS.map((j) => j.job)).toEqual(STEPS.map((s) => s.name));
  });
});

describe('users.isOwner', () => {
  it('is true only for the earliest User', async () => {
    expect(await repos.users.isOwner(OWNER)).toBe(true);
    expect(await repos.users.isOwner(OTHER)).toBe(false);
    expect(await repos.users.isOwner(mintUserId('nobody'))).toBe(false);
  });
});

describe('GET /api/me', () => {
  it('tells the Owner, and only the Owner, that they are', async () => {
    const owner = await client().call('/me', { cookie: ownerCookie });
    expect(await owner.json()).toMatchObject({ displayName: 'Owner', isOwner: true });
    const other = await client().call('/me', { cookie: otherCookie });
    expect(await other.json()).toMatchObject({ displayName: 'Other', isOwner: false });
  });
});

describe('GET /api/system/status', () => {
  it('answers 401 without a session', async () => {
    expect((await client().call('/system/status', { cookie: '' })).status).toBe(401);
  });

  it('answers 403 to a User who is not the Owner, with no job data', async () => {
    const res = await client().call('/system/status', { cookie: otherCookie });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });

  it('shows the Owner every job in order, failures and own pending alerts', async () => {
    await db.insert(jobState).values([
      { job: 'detectAired', lastSuccessAt: 1_000, consecutiveFailures: 0 },
      {
        job: 'catalogRefresh',
        lastSuccessAt: 500,
        consecutiveFailures: 4,
        lastError: 'TypeError: boom',
      },
      { job: 'some-test-job', consecutiveFailures: 9, lastError: 'not a scheduled job' },
    ]);
    await db.insert(alerts).values([
      { userId: OWNER, kind: 'new_episode', deliverAfter: 0 },
      { userId: OWNER, kind: 'system', deliverAfter: 0 },
      { userId: OWNER, kind: 'new_episode', deliverAfter: 0, status: 'sent' },
      { userId: OTHER, kind: 'new_episode', deliverAfter: 0 },
    ]);

    const res = await client().call('/system/status', { cookie: ownerCookie });
    expect(res.status).toBe(200);
    const body = await res.json<Record<string, unknown>>();
    expect(body).toEqual({
      jobs: JOBS.map(({ job }) =>
        job === 'detectAired'
          ? { job, lastSuccessAt: 1_000, consecutiveFailures: 0, lastError: null }
          : job === 'catalogRefresh'
            ? { job, lastSuccessAt: 500, consecutiveFailures: 4, lastError: 'TypeError: boom' }
            : { job, lastSuccessAt: null, consecutiveFailures: 0, lastError: null },
      ),
      pendingAlerts: 2,
      botConfigured: true,
      healthcheckConfigured: false,
    });
    await db.delete(alerts).where(eq(alerts.userId, OWNER));
  });
});
