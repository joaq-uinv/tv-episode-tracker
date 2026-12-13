import type { Env } from './env';
import { createApp, withDb } from './http/app';
import { auth } from './http/auth';
import { me } from './http/me';
import { apiSecurityHeaders, sameOrigin } from './security/webHardening';

/** Public routes that authenticate without a browser Origin (none yet; Telegram in 1d). */
const ORIGIN_EXEMPT = ['/api/telegram/webhook'];

const app = createApp().basePath('/api');

app.use('*', apiSecurityHeaders);
app.use('*', sameOrigin(ORIGIN_EXEMPT));
app.use('*', withDb);

app.get('/health', (c) => c.json({ status: 'ok' }));
app.route('/auth', auth);
app.route('/me', me);

app.notFound((c) => c.json({ error: 'not_found' }, 404));

export default {
  fetch: app.fetch,
  // The scheduled dispatcher (architecture §8) arrives in Phase 1e.
  async scheduled() {},
} satisfies ExportedHandler<Env>;
