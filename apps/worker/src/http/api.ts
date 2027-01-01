import { createApp, withDb } from './app';
import { auth } from './auth';
import { me } from './me';
import { system } from './system';
import { telegram } from './telegram';
import { tracking } from './tracking';
import { trakt } from './trakt';
import { CatalogUnavailableError } from '../providers/catalog';
import { describeForLog, envSecrets } from '../security/redact';
import { apiSecurityHeaders, sameOrigin } from '../security/webHardening';

/**
 * The HTTP API (architecture §6). Loaded by the fetch handler on first use
 * only (src/index.ts), so a cold scheduled tick never evaluates the routes'
 * libraries (Zod, WebAuthn), in case start-up CPU counts against the tick's
 * 10 ms (to confirm in staging: architecture §8).
 */
/** Public routes that authenticate without a browser Origin: the webhook has its own secret. */
const ORIGIN_EXEMPT = ['/api/telegram/webhook'];

export const app = createApp().basePath('/api');

app.use('*', apiSecurityHeaders);
app.use('*', sameOrigin(ORIGIN_EXEMPT));
app.use('*', withDb);

app.get('/health', (c) => c.json({ status: 'ok' }));
app.route('/auth', auth);
app.route('/me', me);
app.route('/system', system);
app.route('/telegram', telegram);
app.route('/trakt', trakt);
app.route('/', tracking);

app.notFound((c) => c.json({ error: 'not_found' }, 404));

app.onError((error, c) => {
  if (error instanceof CatalogUnavailableError) {
    c.header('Retry-After', String(error.retryAfterSeconds));
    return c.json({ error: 'catalog_unavailable' }, 503);
  }
  // Redacted: Drizzle's message carries the query's parameters.
  console.error(describeForLog(error, envSecrets(c.env)));
  return c.json({ error: 'internal' }, 500);
});
