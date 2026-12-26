#!/usr/bin/env node
/**
 * Registers the bot's webhook with Telegram (docs/architecture.md §9):
 *
 *   TELEGRAM_BOT_TOKEN=… TELEGRAM_WEBHOOK_SECRET=… \
 *     node scripts/telegram-webhook.mjs https://<worker-host>
 *
 * Or, to see where the bot's webhook points and Telegram's last delivery
 * error (needs only the token):
 *
 *   TELEGRAM_BOT_TOKEN=… node scripts/telegram-webhook.mjs --info
 *
 * Use the same two values stored with `wrangler secret put`. The token and
 * the secret are read from the environment, never from arguments, so they
 * stay out of `ps` listings. Setting the webhook drops pending updates;
 * --info changes nothing.
 */
const [base] = process.argv.slice(2);
const token = process.env.TELEGRAM_BOT_TOKEN;
const secret = process.env.TELEGRAM_WEBHOOK_SECRET;

if (base === '--info') {
  if (!token) {
    console.error('Usage: TELEGRAM_BOT_TOKEN=… node scripts/telegram-webhook.mjs --info');
    process.exit(2);
  }
  let res;
  let body;
  try {
    res = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`);
    body = await res.json();
  } catch {
    // No error detail: it could quote the request URL, which holds the token.
    console.error('getWebhookInfo failed: Telegram could not be reached or answered no JSON.');
    process.exit(1);
  }
  if (!body.ok) {
    console.error(`getWebhookInfo failed: ${body.description ?? res.status}`);
    process.exit(1);
  }
  // Only these fields: none of them carries the token or the webhook secret.
  const info = body.result ?? {};
  const when = (s) => (s ? new Date(s * 1000).toISOString() : 'never');
  console.log(`Webhook URL: ${info.url || '(none: the bot receives nothing)'}`);
  console.log(`Pending updates: ${info.pending_update_count ?? 0}`);
  // Telegram keeps the last error after later deliveries succeed: check its date.
  console.log(
    `Last delivery error: ${info.last_error_message ?? 'none'} (${when(info.last_error_date)})`,
  );
  process.exit(0);
}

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
