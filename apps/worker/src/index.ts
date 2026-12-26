import type { Env } from './env';
import { pingHealthcheck, tickHealth } from './providers/healthchecks';
import { describeForLog, envSecrets } from './security/redact';
import { DEFAULT_LIMITS, runTick } from './services/scheduler/dispatcher';
import { STEPS } from './services/scheduler/steps';

/** The Worker's env without the D1 binding, for scheduled steps. */
function withoutDb(env: Env): Omit<Env, 'DB'> {
  return Object.fromEntries(Object.entries(env).filter(([key]) => key !== 'DB'));
}

export default {
  // The HTTP API, imported on the first request only: a cold scheduled tick
  // then skips evaluating it (architecture §8).
  async fetch(request, env, ctx) {
    const { app } = await import('./http/api');
    return app.fetch(request, env, ctx);
  },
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
