import { telegramClient, TelegramError } from '../../providers/telegram';
import { alertQueueRepository, type AlertEpisode } from '../../repositories/alertQueue';
import { telegramConfigured } from '../../security/telegram';
import { newEpisodeAlert } from '../bot/alerts';
import { budgetCut, type Step } from './dispatcher';

/** Due alerts read per query. */
const PAGE = 20;
/**
 * Messages sent per tick. Telegram allows about 30 a second overall and
 * about one a second per chat (architecture §11): a burst this size, as when
 * Quiet Hours end, stays well clear of the overall limit.
 */
export const MAX_SENDS_PER_TICK = 20;
/** Consecutive Telegram failures (other than a refusal) that mean Telegram is down. */
const MAX_RETRIES_IN_A_ROW = 2;
/** A failed send is retried after 5 minutes, doubling up to an hour; never dropped (FR-33). */
const RETRY_BASE_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

/** One alert: its message, then the query recording the outcome. */
const SEND_COST = { fetches: 1, queries: 1 };
/** A page: the due alerts and their Episodes. */
const PAGE_COST = { fetches: 0, queries: 2 };

/**
 * Sends due alerts (spec FR-30–FR-33, architecture §7, §8), oldest first:
 * each alert is one message, then it is marked `sent` with the message id.
 * A crash between the two resends it once (at-least-once). An Episode
 * Watched, or a Show no longer Watching, since the alert was created is
 * left out; an alert left with nothing is marked sent without a message.
 *
 * Telegram refusing a message (a 4xx other than 429: the User blocked the
 * bot, the chat is gone) or a User with no Linked Chat marks the alert
 * `failed`. Any other failure leaves it pending with a backoff and goes on
 * with the next alert; two in a row mean Telegram is down, and a rate limit
 * or a budget cut stops the run at once. The cursor is the last alert id
 * handled, with the tick time (an alert retried later may be handled again in
 * a later tick, and progress must move the cursor); a handled alert is no
 * longer due, so each page starts afresh.
 */
export const deliverAlerts: Step = {
  name: 'deliverAlerts',
  everyMs: 0,
  unitCost: { fetches: SEND_COST.fetches, queries: PAGE_COST.queries + SEND_COST.queries },
  async run(ctx, cursor) {
    // Without the bot nothing can be sent: alerts wait.
    if (!telegramConfigured(ctx.env)) return { cursor: null };
    const telegram = telegramClient(ctx.env.TELEGRAM_BOT_TOKEN!, ctx.fetch);
    const secret = ctx.env.TELEGRAM_WEBHOOK_SECRET!;
    const queue = alertQueueRepository(ctx.d1);
    let sends = 0;
    let retriesInARow = 0;
    let last = cursor;
    const next = { fetches: SEND_COST.fetches, queries: PAGE_COST.queries + SEND_COST.queries };
    for (;;) {
      if (!ctx.budget.has(next)) return { cursor: last };
      const due = await queue.due(ctx.now, PAGE);
      if (due.length === 0) return { cursor: null };
      const byAlert = new Map<number, AlertEpisode[]>();
      for (const ep of await queue.episodes(due.map((a) => a.id))) {
        byAlert.set(ep.alertId, [...(byAlert.get(ep.alertId) ?? []), ep]);
      }
      for (const alert of due) {
        if (sends >= MAX_SENDS_PER_TICK || !ctx.budget.has(SEND_COST)) return { cursor: last };
        const episodes = byAlert.get(alert.id) ?? [];
        if (episodes.length === 0) {
          await queue.finish(alert.id, 'sent', ctx.now, null);
        } else if (alert.chatId === null) {
          console.warn(JSON.stringify({ deliverAlerts: 'no linked chat', alertId: alert.id }));
          await queue.finish(alert.id, 'failed', ctx.now, null);
        } else {
          const message = await newEpisodeAlert(
            episodes,
            alert.chatId,
            secret,
            alert.timeZone,
            ctx.now,
          );
          sends++;
          let messageId: number | null;
          try {
            messageId = await telegram.sendMessage(alert.chatId, message.text, message.keyboard);
            retriesInARow = 0;
          } catch (error) {
            if (budgetCut(error, ctx.budget) || !(error instanceof Error)) throw error;
            if (refused(error)) {
              retriesInARow = 0;
              console.warn(
                JSON.stringify({
                  deliverAlerts: 'refused',
                  alertId: alert.id,
                  error: error.message,
                }),
              );
              await queue.finish(alert.id, 'failed', ctx.now, null);
              last = `${ctx.now}:${alert.id}`;
              ctx.progress(last);
              continue;
            }
            if (rateLimited(error) || ++retriesInARow >= MAX_RETRIES_IN_A_ROW) throw error;
            console.warn(
              JSON.stringify({
                deliverAlerts: 'retry later',
                alertId: alert.id,
                error: error.message,
              }),
            );
            await queue.retryLater(alert.id, ctx.now + backoff(alert.attempts));
            last = `${ctx.now}:${alert.id}`;
            ctx.progress(last);
            continue;
          }
          await queue.finish(alert.id, 'sent', ctx.now, messageId);
        }
        last = `${ctx.now}:${alert.id}`;
        ctx.progress(last);
      }
    }
  },
};

/** Telegram will refuse this message every time: a 4xx other than 429. */
const refused = (error: Error) =>
  error instanceof TelegramError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 429;

const rateLimited = (error: Error) => error instanceof TelegramError && error.status === 429;

const backoff = (attempts: number) => Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);
