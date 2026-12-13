import { showStatusSchema } from '@tet/shared';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { createApp, readJson, requireUser } from './app';

/** Catalog search, Tracked Shows, Backlog, Upcoming and Watch States (architecture §6). */
export const tracking = createApp();

/** A path or query id (always a string on the wire). */
const id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** A JSON body id: a real number, never coerced from true, "7" or [7]. */
const bodyId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const SEARCH_CACHE_SECONDS = 3600;

tracking.get('/catalog/search', requireUser, async (c) => {
  const q = z.string().trim().min(2).max(100).safeParse(c.req.query('q'));
  if (!q.success) return c.json({ error: 'bad_request' }, 400);
  const normalized = q.data.toLowerCase().replace(/\s+/g, ' ');
  // Results are Catalog data, the same for every User, so one cache entry
  // per query serves all. (The Cache API is a no-op on *.workers.dev.)
  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default;
  const key = new Request(
    `https://cache.invalid/catalog/search?q=${encodeURIComponent(normalized)}`,
  );
  const hit = await cache?.match(key);
  if (hit) return c.json(await hit.json<unknown>());
  const results = await c.var.tracking.search(normalized);
  const body = { results };
  await cache?.put(
    key,
    new Response(JSON.stringify(body), {
      headers: { 'Cache-Control': `max-age=${SEARCH_CACHE_SECONDS}` },
    }),
  );
  return c.json(body);
});

tracking.get('/shows', requireUser, async (c) => {
  const status = showStatusSchema.optional().safeParse(c.req.query('status'));
  if (!status.success) return c.json({ error: 'bad_request' }, 400);
  return c.json({ shows: await c.var.tracking.list(c.var.userId, status.data, Date.now()) });
});

tracking.put('/shows/:showId', requireUser, bodyLimit({ maxSize: 1024 }), async (c) => {
  const showId = id.safeParse(c.req.param('showId'));
  const body = await readJson(c.req, z.object({ status: showStatusSchema }));
  if (!showId.success || !body) return c.json({ error: 'bad_request' }, 400);
  const result = await c.var.tracking.track(c.var.userId, showId.data, body.status, Date.now());
  if (result === 'not_found') return c.json({ error: 'not_found' }, 404);
  return c.json({ showId: showId.data, status: body.status });
});

tracking.delete('/shows/:showId', requireUser, async (c) => {
  const showId = id.safeParse(c.req.param('showId'));
  if (!showId.success) return c.json({ error: 'bad_request' }, 400);
  // Idempotent (NFR-4): untracking a Show that is not tracked also answers 204.
  await c.var.tracking.untrack(c.var.userId, showId.data);
  return c.body(null, 204);
});

tracking.get('/shows/:showId', requireUser, async (c) => {
  const showId = id.safeParse(c.req.param('showId'));
  if (!showId.success) return c.json({ error: 'bad_request' }, 400);
  const detail = await c.var.tracking.detail(c.var.userId, showId.data, Date.now());
  return detail ? c.json(detail) : c.json({ error: 'not_found' }, 404);
});

tracking.get('/backlog', requireUser, async (c) => {
  const showIdParam = c.req.query('showId');
  if (showIdParam === undefined) {
    return c.json({ shows: await c.var.tracking.backlog(c.var.userId, Date.now()) });
  }
  // One Show's Backlog beyond the first page: ?showId=…&offset=…
  const showId = id.safeParse(showIdParam);
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .default(0)
    .safeParse(c.req.query('offset'));
  if (!showId.success || !offset.success) return c.json({ error: 'bad_request' }, 400);
  return c.json(
    await c.var.tracking.backlogPage(c.var.userId, showId.data, offset.data, Date.now()),
  );
});

tracking.get('/upcoming', requireUser, async (c) => {
  const days = z.coerce.number().int().min(1).max(30).default(14).safeParse(c.req.query('days'));
  if (!days.success) return c.json({ error: 'bad_request' }, 400);
  return c.json({
    episodes: await c.var.tracking.upcoming(c.var.userId, Date.now(), days.data),
  });
});

/** Most ops one request may carry: a full "up to here" on a long Show. */
export const MAX_OPS = 1000;

tracking.post('/watch-states', requireUser, bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
  const body = await readJson(
    c.req,
    z.object({
      ops: z
        .array(
          z.object({
            opId: z.string().min(1).max(64),
            episodeId: bodyId,
            watched: z.boolean(),
            changedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          }),
        )
        .min(1)
        .max(MAX_OPS),
    }),
  );
  if (!body) return c.json({ error: 'bad_request' }, 400);
  const results = await c.var.tracking.applyWatchOps(c.var.userId, body.ops, 'app', Date.now());
  return c.json({ results });
});
