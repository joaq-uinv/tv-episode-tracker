import type { Env } from './env';
import { createApp, withDb } from './http/app';
import { auth } from './http/auth';
import { me } from './http/me';
import { telegram } from './http/telegram';
import { tracking } from './http/tracking';
import { CatalogUnavailableError } from './providers/catalog';
import { apiSecurityHeaders, sameOrigin } from './security/webHardening';

/** Public routes that authenticate without a browser Origin: the webhook has its own secret. */
const ORIGIN_EXEMPT = ['/api/telegram/webhook'];

const app = createApp().basePath('/api');

app.use('*', apiSecurityHeaders);
app.use('*', sameOrigin(ORIGIN_EXEMPT));
app.use('*', withDb);

app.get('/health', (c) => c.json({ status: 'ok' }));
app.route('/auth', auth);
app.route('/me', me);
app.route('/telegram', telegram);
app.route('/', tracking);

app.notFound((c) => c.json({ error: 'not_found' }, 404));

app.onError((error, c) => {
  if (error instanceof CatalogUnavailableError) {
    c.header('Retry-After', String(error.retryAfterSeconds));
    return c.json({ error: 'catalog_unavailable' }, 503);
  }
  console.error(error);
  return c.json({ error: 'internal' }, 500);
});

export default {
  fetch: app.fetch,
  // The scheduled dispatcher (architecture §8) arrives in Phase 1e.
  async scheduled() {},
} satisfies ExportedHandler<Env>;
