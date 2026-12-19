import type { Env } from './env';
import { createApp, withDb } from './http/app';
import { auth } from './http/auth';
import { me } from './http/me';
import { telegram } from './http/telegram';
import { tracking } from './http/tracking';
import { CatalogUnavailableError } from './providers/catalog';
import { DEFAULT_LIMITS, runTick } from './services/scheduler/dispatcher';
import { STEPS } from './services/scheduler/steps';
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

/** The Worker's env without the D1 binding, for scheduled steps. */
function withoutDb(env: Env): Omit<Env, 'DB'> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'DB'));
}

export default {
  fetch: app.fetch,
  // The dispatcher (architecture §8), on the every-5-minutes Cron Trigger.
  async scheduled(controller, env) {
    const result = await runTick(env.DB, STEPS, {
      now: controller.scheduledTime,
      limits: DEFAULT_LIMITS,
      lockKey: 'dispatcher',
      env: withoutDb(env),
    });
    // One line per tick, for tuning the budget from the Workers logs.
    console.log(JSON.stringify({ tick: controller.scheduledTime, ...result }));
  },
} satisfies ExportedHandler<Env>;
