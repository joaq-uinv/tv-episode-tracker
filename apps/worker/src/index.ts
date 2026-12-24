import type { Env } from './env';
import { createApp, withDb } from './http/app';
import { auth } from './http/auth';
import { me } from './http/me';
import { system } from './http/system';
import { telegram } from './http/telegram';
import { tracking } from './http/tracking';
import { CatalogUnavailableError } from './providers/catalog';
import { pingHealthcheck, tickHealth } from './providers/healthchecks';
import { describeForLog, envSecrets } from './security/redact';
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
app.route('/system', system);
app.route('/telegram', telegram);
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

/** The Worker's env without the D1 binding, for scheduled steps. */
function withoutDb(env: Env): Omit<Env, 'DB'> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'DB'));
}

export default {
  fetch: app.fetch,
  // The dispatcher (architecture §8), on the every-5-minutes Cron Trigger.
  async scheduled(controller, env) {
    const stepEnv = withoutDb(env);
    let result;
    try {
      result = await runTick(env.DB, STEPS, {
        now: controller.scheduledTime,
        limits: DEFAULT_LIMITS,
        lockKey: 'dispatcher',
        env: stepEnv,
      });
    } catch (error) {
      // Logged redacted: Drizzle's message carries the query's parameters.
      console.error('dispatcher: tick failed', describeForLog(error, envSecrets(stepEnv)));
      await pingHealthcheck(env.HEALTHCHECK_URL, true);
      // No cause on purpose: the runtime would log the unredacted original.
      // eslint-disable-next-line preserve-caught-error
      throw new Error('dispatcher tick failed');
    }
    // One line per tick, for tuning the budget from the Workers logs.
    console.log(JSON.stringify({ tick: controller.scheduledTime, ...result }));
    const health = tickHealth(result);
    if (health !== 'none') await pingHealthcheck(env.HEALTHCHECK_URL, health === 'fail');
  },
} satisfies ExportedHandler<Env>;
