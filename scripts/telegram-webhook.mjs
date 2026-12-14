#!/usr/bin/env node
/**
 * Registers the bot's webhook with Telegram (docs/architecture.md §9):
 *
 *   TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… \
 *     node scripts/telegram-webhook.mjs https://<worker-host>
 *
 * Use the same two values stored with `wrangler secret put`. The token and
 * the secret are read from the environment, never from arguments, so they
 * stay out of `ps` listings. Pending updates are dropped.
 */
const [base] = process.argv.slice(2);
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;

if (!base || !/^https:\/\/[^/]+\/?$/.test(base) || !token || !secret || secret.length < 32) {
  console.error(
    'Usage: TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… (≥32 chars, [A-Za-z0-9_-]) node scripts/telegram-webhook.mjs https://<worker-host>',
  );
  process.exit(2);
}
if (!/^[A-Za-z0-9_-]{32,256}$/.test(secret)) {
  console.error('TELEGRAM_WEBHOOK_SECRET may only use A-Z, a-z, 0-9, _ and - (Telegram rule).');
  process.exit(2);
}

const url = `${base.replace(/\/$/, '')}/api/telegram/webhook`;
const res = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url,
    secret_token: secret,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: true,
  }),
});
const body = await res.json();
if (!body.ok) {
  console.error(`setWebhook failed: ${body.description ?? res.status}`);
  process.exit(1);
}
console.log(`Webhook set to ${url}`);
