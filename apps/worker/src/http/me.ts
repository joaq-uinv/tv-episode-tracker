import { createApp, requireUser } from './app';

export const me = createApp();

me.get('/', requireUser, async (c) => {
  const { repos, userId } = c.var;
  const profile = await repos.users.profile(userId);
  if (!profile) return c.json({ error: 'unauthorized' }, 401);
  return c.json({ ...profile, recoveryCodesLeft: await repos.users.unusedRecoveryCodes(userId) });
});
