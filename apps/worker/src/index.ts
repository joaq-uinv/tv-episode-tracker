import { Hono } from 'hono';
import type { Env } from './env';

const app = new Hono<{ Bindings: Env }>().basePath('/api');

app.get('/health', (c) => c.json({ status: 'ok' }));

app.notFound((c) => c.json({ error: 'not_found' }, 404));

export default {
  fetch: app.fetch,
  // The scheduled dispatcher (architecture §8) arrives in Phase 1e.
  async scheduled() {},
} satisfies ExportedHandler<Env>;
