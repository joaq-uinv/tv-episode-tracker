import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Repositories, UserId } from '../repositories';
import { createApp, readJson, requireUser } from './app';

export const me = createApp();

/**
 * The profile as the PWA reads it; `isOwner` shows Ajustes → Estado del
 * sistema (FR-72). Undefined when the User no longer exists.
 */
async function meBody(repos: Repositories, userId: UserId) {
  const profile = await repos.users.profile(userId);
  if (!profile) return undefined;
  const [recoveryCodesLeft, isOwner] = await Promise.all([
    repos.users.unusedRecoveryCodes(userId),
    repos.users.isOwner(userId),
  ]);
  return { ...profile, recoveryCodesLeft, isOwner };
}

me.get('/', requireUser, async (c) => {
  const body = await meBody(c.var.repos, c.var.userId);
  return body ? c.json(body) : c.json({ error: 'unauthorized' }, 401);
});

/** "HH:MM", 24 h. */
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/**
 * An IANA zone the runtime knows, stored in its canonical spelling
 * ("utc" → "UTC"), so later comparisons and the PWA's zone list match.
 */
const timeZone = z
  .string()
  .min(1)
  .max(64)
  .transform((tz, ctx) => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'unknown time zone' });
      return z.NEVER;
    }
  });

const settingsSchema = z
  .strictObject({
    displayName: z.string().trim().min(1).max(64),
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
  const body = await meBody(repos, userId);
  return body ? c.json(body) : c.json({ error: 'unauthorized' }, 401);
});
