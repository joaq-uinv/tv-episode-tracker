import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { createApp, readJson, requireUser } from './app';

export const me = createApp();

me.get('/', requireUser, async (c) => {
  const { repos, userId } = c.var;
  const profile = await repos.users.profile(userId);
  if (!profile) return c.json({ error: 'unauthorized' }, 401);
  return c.json({ ...profile, recoveryCodesLeft: await repos.users.unusedRecoveryCodes(userId) });
});

/** "HH:MM", 24 h. */
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** An IANA zone the runtime knows (the same Intl data formats every time). */
const timeZone = z
  .string()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  });

const settingsSchema = z
  .strictObject({
    displayName: z.string().trim().min(1).max(60),
    timeZone,
    quietStart: clock,
    quietEnd: clock,
    digestEnabled: z.boolean(),
  })
  .partial()
  .refine((patch) => Object.keys(patch).length > 0);

/**
 * Ajustes (design §3.5): name, time zone, Quiet Hours (FR-32) and the
 * Weekly Digest toggle (FR-35). Equal start and end means no Quiet Hours.
 * Answers the updated profile.
 */
me.patch('/settings', requireUser, bodyLimit({ maxSize: 1024 }), async (c) => {
  const patch = await readJson(c.req, settingsSchema);
  if (!patch) return c.json({ error: 'bad_request' }, 400);
  const { repos, userId } = c.var;
  await repos.users.updateSettings(
    userId,
    Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
  );
  const profile = await repos.users.profile(userId);
  if (!profile) return c.json({ error: 'unauthorized' }, 401);
  return c.json({ ...profile, recoveryCodesLeft: await repos.users.unusedRecoveryCodes(userId) });
});
