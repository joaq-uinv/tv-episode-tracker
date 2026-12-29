import { systemStatusRepository } from '../repositories/systemStatus';
import { telegramConfigured } from '../security/telegram';
import { createApp, requireUser } from './app';

export const system = createApp();

/**
 * Ajustes → Estado del sistema (spec FR-72; design §3.5), for the Owner
 * only: job errors are about the whole instance. Another User gets 403 and
 * the PWA hides the group. Trakt's last sync and outbox arrive in Phase 2.
 */
system.get('/status', requireUser, async (c) => {
  const { repos, userId, db } = c.var;
  if (!(await repos.users.isOwner(userId))) return c.json({ error: 'forbidden' }, 403);
  const [jobs, pendingAlerts] = await Promise.all([
    systemStatusRepository(db).jobs(),
    repos.alerts.pendingCount(userId),
  ]);
  return c.json({
    jobs,
    pendingAlerts,
    botConfigured: telegramConfigured(c.env),
    healthcheckConfigured: Boolean(c.env.HEALTHCHECK_URL),
  });
});
