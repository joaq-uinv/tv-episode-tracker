import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import { telegramClient } from '../providers/telegram';
import { catalogRepository } from '../repositories/catalog';
import { handleUpdate, type Update } from '../services/bot';
import {
  generateLinkCode,
  hashLinkCode,
  LINK_CODE_TTL_MS,
  webhookSecretValid,
} from '../security/telegram';
import { createApp, readJson, requireUser } from './app';
import { eq } from 'drizzle-orm';
import { telegramUpdates } from '../db/schema';

/** Telegram: the webhook (public, secret-guarded) and linking from Ajustes (spec FR-42). */
export const telegram = createApp();

/** setWebhook accepts 1–256 characters of A-Z, a-z, 0-9, _ and -; we ask for at least 32. */
const MIN_SECRET_LENGTH = 32;
const configured = (env: { TELEGRAM_BOT_TOKEN?: string; TELEGRAM_WEBHOOK_SECRET?: string }) =>
  Boolean(env.TELEGRAM_BOT_TOKEN) &&
  (env.TELEGRAM_WEBHOOK_SECRET?.length ?? 0) >= MIN_SECRET_LENGTH;

const chat = z.object({ id: z.number().int().safe(), type: z.string() });
const updateSchema = z.object({
  update_id: z.number().int().nonnegative().safe(),
  message: z
    .object({ message_id: z.number().int(), chat, text: z.string().max(4096).optional() })
    .optional(),
  callback_query: z
    .object({
      id: z.string().min(1).max(64),
      data: z.string().max(64).optional(),
      message: z.object({ message_id: z.number().int(), chat }).optional(),
    })
    .optional(),
});

/**
 * Telegram updates (architecture §6, §7, §9). The secret header comes first;
 * then the update_id is recorded, and a repeat delivery does nothing (FR-53).
 * If handling fails, the record is removed and Telegram gets a 500, so it
 * redelivers; watch changes carry the callback id as op id, so a redelivery
 * cannot apply one twice.
 */
telegram.post('/webhook', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
  if (!configured(c.env)) return c.json({ error: 'not_found' }, 404);
  const secret = c.env.TELEGRAM_WEBHOOK_SECRET!;
  if (!(await webhookSecretValid(c.req.header('X-Telegram-Bot-Api-Secret-Token'), secret))) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  const update = await readJson(c.req, updateSchema);
  // Valid secret but an update we cannot read: acknowledge, or Telegram retries forever.
  if (!update) return c.body(null, 200);

  const db = c.var.db;
  const fresh = await db
    .insert(telegramUpdates)
    .values({ updateId: update.update_id })
    .onConflictDoNothing()
    .returning({ updateId: telegramUpdates.updateId });
  if (fresh.length === 0) return c.body(null, 200);

  const now = Date.now();
  try {
    await handleUpdate(update as Update, {
      db,
      telegram: telegramClient(c.env.TELEGRAM_BOT_TOKEN!),
      catalog: catalogRepository(db),
      tracking: c.var.tracking,
      secret,
      now,
    });
  } catch (error) {
    await db.delete(telegramUpdates).where(eq(telegramUpdates.updateId, update.update_id));
    throw error;
  }
  return c.body(null, 200);
});

/** Link status for Ajustes. */
telegram.get('/link', requireUser, async (c) => {
  const link = await c.var.repos.telegram.link(c.var.userId);
  return c.json({
    available: configured(c.env),
    linked: Boolean(link),
    linkedAt: link?.linkedAt ?? null,
  });
});

/** The bot's username from getMe, kept for the isolate's life; null if Telegram fails. */
const usernames = new Map<string, string>();
async function botUsername(token: string): Promise<string | null> {
  const known = usernames.get(token);
  if (known) return known;
  try {
    const name = await telegramClient(token).username();
    usernames.set(token, name);
    return name;
  } catch {
    return null;
  }
}

/** A one-time code (10 minutes) for `/link <code>` or the t.me deep link. */
telegram.post('/link-code', requireUser, async (c) => {
  if (!configured(c.env)) return c.json({ error: 'telegram_not_configured' }, 503);
  const code = generateLinkCode();
  const now = Date.now();
  const expiresAt = now + LINK_CODE_TTL_MS;
  await c.var.repos.telegram.replaceLinkCode(
    c.var.userId,
    await hashLinkCode(code),
    expiresAt,
    now,
  );
  const bot = await botUsername(c.env.TELEGRAM_BOT_TOKEN!);
  const validBot = bot && /^\w{5,32}$/.test(bot) ? bot : null;
  return c.json({
    code,
    expiresAt,
    botUsername: validBot,
    deepLink: validBot ? `https://t.me/${validBot}?start=${code}` : null,
  });
});

/** Unlinks the User's chat; idempotent (always 204). */
telegram.delete('/link', requireUser, async (c) => {
  await c.var.repos.telegram.unlink(c.var.userId);
  return c.body(null, 204);
});
