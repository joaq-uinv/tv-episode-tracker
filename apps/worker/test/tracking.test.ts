import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client';
import { episodes, watchStates } from '../src/db/schema';
import { signedInUser } from './fixtures';
import { client } from './http';
import { fakeTvmaze, tvEpisode, tvShow, type FakeTvmaze } from './tvmaze';

const db = createDb(env.DB);
let showSeq = 100_000;

interface Detail {
  id: number;
  tracked: { status: string } | null;
  seasons: { season: number; episodes: { id: number; number: number; watched: boolean }[] }[];
  specials: { id: number }[];
}

/**
 * A TVmaze Show (unique ids per call): S1E1–E3 aired 30, 20, 10 days ago,
 * a Special 15 days ago, S1E4 in 3 days, S2E1 with no date.
 */
function seedCatalog(fake: FakeTvmaze, name = 'El Faro') {
  const tvId = ++showSeq;
  const now = Date.now();
  const base = tvId * 10;
  fake.shows.set(tvId, {
    show: tvShow(tvId, name),
    episodes: [
      tvEpisode(base + 1, 1, 1, -30, now),
      tvEpisode(base + 2, 1, 2, -20, now),
      tvEpisode(base + 3, 1, 3, -10, now),
      tvEpisode(base + 4, 1, null, -15, now),
      tvEpisode(base + 5, 1, 4, 3, now),
      tvEpisode(base + 6, 2, 1, null, now),
    ],
  });
  fake.search.set(name.toLowerCase(), [tvId]);
  return tvId;
}

let fake: FakeTvmaze;
beforeEach(() => {
  fake = fakeTvmaze();
});
afterEach(() => vi.restoreAllMocks());

async function setup(name = 'El Faro') {
  const tvId = seedCatalog(fake, name);
  const { userId, cookie } = await signedInUser();
  const c = client();
  c.cookie = cookie;
  const search = await c.call(`/catalog/search?q=${encodeURIComponent(name)}`);
  const { results } = await search.json<{ results: { id: number; name: string }[] }>();
  const showId = results[0]!.id;
  return { c, userId, showId, tvId };
}

async function track(c: ReturnType<typeof client>, showId: number, status = 'watching') {
  return c.call(`/shows/${showId}`, { method: 'PUT', body: { status } });
}

async function detail(c: ReturnType<typeof client>, showId: number) {
  return (await c.call(`/shows/${showId}`)).json<Detail>();
}

function op(episodeId: number, watched: boolean, changedAt = Date.now()) {
  return { opId: crypto.randomUUID(), episodeId, watched, changedAt };
}

describe('catalog search', () => {
  it('needs a session', async () => {
    expect((await client().call('/catalog/search?q=faro')).status).toBe(401);
  });

  it('returns results with local ids, without loading Episodes', async () => {
    const { c, showId } = await setup('Marea Alta');
    expect(showId).toBeGreaterThan(0);
    expect(fake.calls.filter((u) => u.includes('/episodes'))).toEqual([]);
    const again = await c.call('/catalog/search?q=marea%20alta');
    expect((await again.json<{ results: { id: number }[] }>()).results[0]!.id).toBe(showId);
  });

  it('rejects too short queries', async () => {
    const { c } = await setup('Corto');
    expect((await c.call('/catalog/search?q=a')).status).toBe(400);
  });

  it('answers 503 when TVmaze is down', async () => {
    const { c } = await setup('Caída');
    fake.status = 503;
    const res = await c.call('/catalog/search?q=otra%20cosa');
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('30');
  });
});

describe('tracking a Show', () => {
  it('loads the Show on first add and is idempotent', async () => {
    const { c, showId } = await setup('Río Negro');
    expect((await track(c, showId)).status).toBe(200);
    expect(fake.calls.filter((u) => u.includes('/episodes'))).toHaveLength(1);
    expect((await track(c, showId)).status).toBe(200);
    expect(fake.calls.filter((u) => u.includes('/episodes'))).toHaveLength(1);

    const d = await detail(c, showId);
    expect(d.tracked).toEqual(expect.objectContaining({ status: 'watching' }));
    expect(d.seasons.map((s) => [s.season, s.episodes.map((e) => e.number)])).toEqual([
      [1, [1, 2, 3, 4]],
      [2, [1]],
    ]);
    expect(d.specials).toHaveLength(1);
  });

  it('does not mark a Show loaded when TVmaze sends no Episode list', async () => {
    const { c, showId, tvId } = await setup('Sin Lista');
    fake.shows.get(tvId)!.episodes = { error: 'oops' } as unknown as unknown[];
    expect((await track(c, showId)).status).toBe(503);
    fake.shows.get(tvId)!.episodes = [tvEpisode(tvId * 10 + 9, 1, 1, -1, Date.now())];
    expect((await track(c, showId)).status).toBe(200);
    expect((await detail(c, showId)).seasons[0]!.episodes).toHaveLength(1);
  });

  it('answers 404 for an unknown Show', async () => {
    const { c } = await setup('Nada');
    expect((await track(c, 99_999_999)).status).toBe(404);
    expect((await c.call('/shows/99999999')).status).toBe(404);
  });

  it('validates status and id', async () => {
    const { c, showId } = await setup('Validar');
    expect((await track(c, showId, 'binge')).status).toBe(400);
    expect(
      (await c.call('/shows/abc', { method: 'PUT', body: { status: 'watching' } })).status,
    ).toBe(400);
  });

  it('lists Tracked Shows by status with progress and Next Episode', async () => {
    const { c, showId } = await setup('Lista');
    await track(c, showId);
    const d = await detail(c, showId);
    const [e1] = d.seasons[0]!.episodes;
    await c.call('/watch-states', { body: { ops: [op(e1!.id, true)] } });

    const all = await (await c.call('/shows')).json<{ shows: Record<string, unknown>[] }>();
    expect(all.shows).toEqual([
      expect.objectContaining({
        showId,
        status: 'watching',
        aired: 3,
        unwatched: 2,
        watchedAired: 1,
        nextEpisodeId: d.seasons[0]!.episodes[1]!.id,
        completed: false,
      }),
    ]);
    const paused = await (await c.call('/shows?status=paused')).json<{ shows: unknown[] }>();
    expect(paused.shows).toEqual([]);
    expect((await c.call('/shows?status=nope')).status).toBe(400);
  });

  it('marks a Watching show Completed once everything Aired is Watched and nothing is due', async () => {
    const { c, showId } = await setup('Completa');
    await track(c, showId);
    const d = await detail(c, showId);
    const [e1, e2, e3, e4] = d.seasons[0]!.episodes;
    const completed = async () => {
      const { shows } = await (await c.call('/shows')).json<{ shows: { completed: boolean }[] }>();
      return shows[0]!.completed;
    };
    expect(await completed()).toBe(false);
    await c.call('/watch-states', {
      body: { ops: [op(e1!.id, true), op(e2!.id, true), op(e3!.id, true)] },
    });
    // S1E4 airs in 3 days: still due, so not Completed.
    expect(await completed()).toBe(false);
    // With no date, S1E4 (like S2E1) is not due: Completed.
    await db.update(episodes).set({ airedAt: null }).where(eq(episodes.id, e4!.id));
    expect(await completed()).toBe(true);
    // Paused shows stay under their own status.
    await track(c, showId, 'paused');
    expect(await completed()).toBe(false);
    await track(c, showId);
    // Once S1E4 Airs, unwatched, the show leaves "Finalizadas".
    await db
      .update(episodes)
      .set({ airedAt: Date.now() - 1000 })
      .where(eq(episodes.id, e4!.id));
    expect(await completed()).toBe(false);
    await c.call('/watch-states', { body: { ops: [op(e4!.id, true)] } });
    expect(await completed()).toBe(true);
  });

  it('untracking forgets the Watch States (FR-12)', async () => {
    const { c, showId, userId } = await setup('Olvido');
    await track(c, showId);
    const d = await detail(c, showId);
    await c.call('/watch-states', { body: { ops: [op(d.seasons[0]!.episodes[0]!.id, true)] } });
    expect((await c.call(`/shows/${showId}`, { method: 'DELETE' })).status).toBe(204);
    expect(await db.select().from(watchStates).where(eq(watchStates.userId, userId))).toEqual([]);
    // A retried DELETE is harmless (NFR-4).
    expect((await c.call(`/shows/${showId}`, { method: 'DELETE' })).status).toBe(204);
    // Catalog rows stay.
    expect(await db.select().from(episodes).where(eq(episodes.showId, showId))).toHaveLength(6);
  });
});

describe('Backlog and Upcoming', () => {
  it('Backlog lists Aired Unwatched non-Specials of Watching shows, most recent first', async () => {
    const { c, showId: older } = await setup('Antigua');
    const tvId = seedCatalog(fake, 'Reciente');
    // Make "Reciente" air its S1E3 yesterday, after Antigua's latest.
    fake.shows.get(tvId)!.episodes[2] = tvEpisode(tvId * 10 + 3, 1, 3, -1, Date.now());
    const search = await c.call('/catalog/search?q=reciente');
    const recent = (await search.json<{ results: { id: number }[] }>()).results[0]!.id;
    await track(c, older);
    await track(c, recent);

    const res = await (
      await c.call('/backlog')
    ).json<{
      shows: {
        showId: number;
        pending: number;
        episodes: { number: number; isSpecial: boolean }[];
      }[];
    }>();
    expect(res.shows.map((s) => s.showId)).toEqual([recent, older]);
    expect(res.shows[1]).toMatchObject({ pending: 3 });
    expect(res.shows[1]!.episodes.map((e) => e.number)).toEqual([1, 2, 3]);
    expect(res.shows.flatMap((s) => s.episodes).some((e) => e.isSpecial)).toBe(false);

    await track(c, recent, 'paused');
    const after = await (await c.call('/backlog')).json<{ shows: { showId: number }[] }>();
    expect(after.shows.map((s) => s.showId)).toEqual([older]);
  });

  it('orders Shows by their latest pending Episode even past the first page, and pages the rest', async () => {
    const now = Date.now();
    const longId = ++showSeq;
    // 120 pending Episodes, one a day, the latest yesterday.
    fake.shows.set(longId, {
      show: tvShow(longId, 'Diaria'),
      episodes: Array.from({ length: 120 }, (_, i) =>
        tvEpisode(longId * 1000 + i, 1 + Math.floor(i / 60), (i % 60) + 1, -120 + i, now),
      ),
    });
    fake.search.set('diaria', [longId]);
    // Antigua's latest pending Episode aired 10 days ago.
    const { c, showId: older } = await setup('Antigua Dos');
    const daily = (
      await (await c.call('/catalog/search?q=diaria')).json<{ results: { id: number }[] }>()
    ).results[0]!.id;
    await track(c, older);
    await track(c, daily);

    const res = await (
      await c.call('/backlog')
    ).json<{
      shows: { showId: number; pending: number; episodes: unknown[] }[];
    }>();
    expect(res.shows.map((s) => s.showId)).toEqual([daily, older]);
    expect(res.shows[0]).toMatchObject({ pending: 120 });
    expect(res.shows[0]!.episodes).toHaveLength(50);

    const firstPage = res.shows[0]!.episodes as { id: number }[];
    // Mark 10 of the first page Watched before asking for the next page:
    // the next page still starts right after the last Episode seen.
    await c.call('/watch-states', {
      body: { ops: firstPage.slice(0, 10).map((e) => op(e.id, true)) },
    });
    const page = await (
      await c.call(`/backlog?showId=${daily}&after=${firstPage.at(-1)!.id}`)
    ).json<{ pending: number; episodes: { number: number; season: number }[] }>();
    expect(page.pending).toBe(110);
    expect(page.episodes).toHaveLength(70);
    expect(page.episodes[0]).toMatchObject({ season: 1, number: 51 });
    const past = await (
      await c.call(`/backlog?showId=${daily}&after=${longId * 1000 + 119}`)
    ).json<{ pending: number | null; episodes: unknown[] }>();
    expect(past).toMatchObject({ pending: null, episodes: [] });
    expect((await c.call('/backlog?showId=abc')).status).toBe(400);
  });

  it('Upcoming lists Episodes of Watching shows in the window', async () => {
    const { c, showId } = await setup('Próxima');
    await track(c, showId);
    const res = await (
      await c.call('/upcoming')
    ).json<{
      episodes: { showId: number; number: number }[];
    }>();
    expect(res.episodes).toEqual([expect.objectContaining({ showId, number: 4 })]);
    const short = await (await c.call('/upcoming?days=2')).json<{ episodes: unknown[] }>();
    expect(short.episodes).toEqual([]);
    expect((await c.call('/upcoming?days=99')).status).toBe(400);
  });
});

describe('POST /watch-states', () => {
  it('applies ops, dedupes by opId and keeps last write', async () => {
    const { c, showId, userId } = await setup('Marcas');
    await track(c, showId);
    const [e1, e2] = (await detail(c, showId)).seasons[0]!.episodes;
    const t = Date.now() - 60_000;
    const first = op(e1!.id, true, t);
    const res = await c.call('/watch-states', {
      body: { ops: [first, op(e2!.id, true, t), first] },
    });
    expect(await res.json()).toEqual({
      results: [
        { opId: first.opId, result: 'applied' },
        expect.objectContaining({ result: 'applied' }),
        { opId: first.opId, result: 'duplicate' },
      ],
    });
    // A retry of the whole request changes nothing.
    const retry = await c.call('/watch-states', { body: { ops: [first] } });
    expect(await retry.json()).toEqual({ results: [{ opId: first.opId, result: 'duplicate' }] });

    // An older change loses; a newer one wins.
    await c.call('/watch-states', { body: { ops: [op(e1!.id, false, t - 1)] } });
    await c.call('/watch-states', { body: { ops: [op(e2!.id, false, t + 1)] } });
    const d = await detail(c, showId);
    expect(d.seasons[0]!.episodes.slice(0, 2).map((e) => e.watched)).toEqual([true, false]);
    const [row] = await db.select().from(watchStates).where(eq(watchStates.episodeId, e2!.id));
    expect(row).toMatchObject({ userId, watched: false, firstWatchedAt: t, source: 'app' });
  });

  it('applies the last of two changes to one Episode in a batch', async () => {
    const { c, showId } = await setup('Doble');
    await track(c, showId);
    const [e1] = (await detail(c, showId)).seasons[0]!.episodes;
    const t = Date.now() - 1000;
    await c.call('/watch-states', {
      body: { ops: [op(e1!.id, true, t), op(e1!.id, false, t + 1)] },
    });
    expect((await detail(c, showId)).seasons[0]!.episodes[0]!.watched).toBe(false);
  });

  it('refuses Episodes of Shows the User does not track', async () => {
    const { c, showId } = await setup('Ajena');
    await track(c, showId);
    const [e1] = (await detail(c, showId)).seasons[0]!.episodes;
    await c.call(`/shows/${showId}`, { method: 'DELETE' });
    const o = op(e1!.id, true);
    const res = await c.call('/watch-states', { body: { ops: [o] } });
    expect(await res.json()).toEqual({ results: [{ opId: o.opId, result: 'not_tracked' }] });
    // Not recorded as applied: once tracked again, the same op applies.
    await track(c, showId);
    const again = await c.call('/watch-states', { body: { ops: [o] } });
    expect(await again.json()).toEqual({ results: [{ opId: o.opId, result: 'applied' }] });
  });

  it('clamps a changedAt from a clock in the future', async () => {
    const { c, showId } = await setup('Reloj');
    await track(c, showId);
    const [e1] = (await detail(c, showId)).seasons[0]!.episodes;
    await c.call('/watch-states', {
      body: { ops: [op(e1!.id, true, Date.now() + 365 * 86_400_000)] },
    });
    const [row] = await db.select().from(watchStates).where(eq(watchStates.episodeId, e1!.id));
    expect(row!.changedAt).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    // So a normal later change still wins.
    await c.call('/watch-states', { body: { ops: [op(e1!.id, false, Date.now() + 6 * 60_000)] } });
    expect((await detail(c, showId)).seasons[0]!.episodes[0]!.watched).toBe(false);
  });

  it('validates the body', async () => {
    const { c } = await setup('Cuerpo');
    for (const body of [
      { ops: [{ opId: 'x', episodeId: '7', watched: true, changedAt: 1 }] },
      { ops: [{ opId: 'x', episodeId: true, watched: true, changedAt: 1 }] },
      {},
      { ops: [] },
      { ops: [{ opId: 'x', episodeId: -1, watched: true, changedAt: 1 }] },
    ]) {
      expect((await c.call('/watch-states', { body })).status).toBe(400);
    }
  });

  it('handles a whole long Show in one request', async () => {
    const tvId = ++showSeq;
    const now = Date.now();
    fake.shows.set(tvId, {
      show: tvShow(tvId, 'Larga'),
      episodes: Array.from({ length: 800 }, (_, i) =>
        tvEpisode(tvId * 1000 + i, Math.floor(i / 25) + 1, (i % 25) + 1, -1000 + i, now),
      ),
    });
    fake.search.set('larga', [tvId]);
    const { cookie } = await signedInUser();
    const c = client();
    c.cookie = cookie;
    const { results } = await (
      await c.call('/catalog/search?q=larga')
    ).json<{ results: { id: number }[] }>();
    await track(c, results[0]!.id);
    const d = await detail(c, results[0]!.id);
    const ids = d.seasons.flatMap((s) => s.episodes.map((e) => e.id));
    expect(ids).toHaveLength(800);
    const res = await c.call('/watch-states', { body: { ops: ids.map((id) => op(id, true)) } });
    expect(res.status).toBe(200);
    const list = await (await c.call('/shows')).json<{ shows: { unwatched: number }[] }>();
    expect(list.shows[0]!.unwatched).toBe(0);
  });
});
