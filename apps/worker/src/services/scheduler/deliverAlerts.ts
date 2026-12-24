import { describeError, envSecrets } from '../../security/redact';
import { deliverAfter } from '@tet/shared';
import { telegramClient, TelegramError, type InlineKeyboard } from '../../providers/telegram';
import { alertQueueRepository, type AlertEpisode } from '../../repositories/alertQueue';
import { telegramConfigured } from '../../security/telegram';
import { jobStateRepository } from '../../repositories/jobState';
import {
  DIGEST_LINES_MAX,
  newEpisodeAlert,
  postponementNotice,
  systemProblem,
  weeklyDigest,
} from '../bot/alerts';
import { budgetCut, type Step } from './dispatcher';

/** A Weekly Digest lists the next 7 days (FR-35). */
const DIGEST_DAYS_MS = 7 * 24 * 60 * 60_000;
/** Due alerts read per query. */
const PAGE = 20;
/** Messages sent per tick: Telegram allows about 30 a second overall (architecture §11). */
export const MAX_SENDS_PER_TICK = 20;
/**
 * Messages sent to one chat per tick. Telegram asks for about one a second
 * per chat; a short burst, as when Quiet Hours end, is tolerated, and the
 * rest follow on the next ticks, 5 minutes apart.
 */
export const MAX_SENDS_PER_CHAT = 5;
/** Consecutive sends to retry that mean Telegram, or our messages, are broken. */
const MAX_RETRIES_IN_A_ROW = 2;
/** A failed send is retried after 5 minutes, doubling up to an hour; never dropped (FR-33). */
const RETRY_BASE_MS = 5 * 60_000;
const RETRY_MAX_MS = 60 * 60_000;

/**
 * One alert: its message, then the queries taking out moved Episodes (or
 * reading a Digest's Episodes) and recording the outcome.
 */
const SEND_COST = { fetches: 1, queries: 2 };
/** A page: the due alerts and their Episodes. */
const PAGE_COST = { fetches: 0, queries: 2 };
const NEXT_PAGE = { fetches: SEND_COST.fetches, queries: PAGE_COST.queries + SEND_COST.queries };

/**
 * Sends due New Episode Alerts, Postponement Notices and Weekly Digests
 * (spec FR-30–FR-35, architecture §7, §8), oldest first:
 * each alert is one message to its own User's Linked Chat, then it is marked
 * `sent` with the message id. A crash between the two resends it once
 * (at-least-once). An Episode Watched, or a Show no longer Watching, since
 * the alert was created is left out; an alert left with nothing is marked
 * sent without a message. An Episode a refresh moved back to the future, or
 * to no date, is taken out of the alert, to be alerted when it Airs. A User
 * with no Linked Chat has no pending alert: every insert checks for one, and
 * unlinking closes the pending ones unsent (`telegram.unlink`); an alert
 * already being sent then may still go out, and stays closed. A
 * Postponement Notice leaves out Episodes that have Aired since; one left
 * with nothing is marked sent without a message. A Weekly Digest reads its
 * Episodes when it is sent (a late one still lists the next 7 days); with
 * none, or turned off since, it is marked sent without a message.
 *
 * Outcomes of a send:
 * - Telegram refuses this chat (403, or a 400 saying the chat is gone): the
 *   alert is `failed`, for good (a User who blocked the bot misses what
 *   Aired meanwhile), and the run goes on.
 * - A rate limit (429): the run stops cleanly; the rest wait for the next tick.
 * - A refusal that would repeat for every alert (401 for a bad token, 404,
 *   any other 4xx but 400): the alert is retried after a backoff, behind the
 *   others, and the run fails there, every tick until it is fixed; nothing
 *   is lost, and the failures count towards the self-alert.
 * - Anything else (a 5xx, a network error, a 400 not about the chat, a
 *   message that cannot be built): the alert is retried after a backoff
 *   (Quiet Hours applied again), never given up, and the run goes on; two
 *   such sends in a row mean Telegram, or our messages, are broken, and the
 *   run fails there. One alert that keeps failing alone shows only in the
 *   logs; one that fails for everyone fails every tick.
 * - A budget cut stops the run at once.
 * "Never given up" and "nothing is lost" hold for every alert, with one
 * replacement: a Weekly Digest still pending when next week's is made is
 * closed unsent by `createDigests`, and the newer Digest takes its place
 * (FR-35); that is not a lost Alert (FR-33).
 * The cursor is the tick time and the last alert id handled: an alert
 * retried later may be handled again in a later tick, and progress must move
 * the cursor. It is never read back: a handled alert is no longer due, so
 * each page starts afresh.
 */
export const deliverAlerts: Step = {
  name: 'deliverAlerts',
  everyMs: 0,
  unitCost: NEXT_PAGE,
  async run(ctx, cursor) {
    // Without the bot nothing can be sent: alerts wait.
    if (!telegramConfigured(ctx.env)) return { cursor: null };
    const telegram = telegramClient(ctx.env.TELEGRAM_BOT_TOKEN!, ctx.fetch);
    const secret = ctx.env.TELEGRAM_WEBHOOK_SECRET!;
    const queue = alertQueueRepository(ctx.d1);
    const perChat = new Map<number, number>();
    let sends = 0;
    let retriesInARow = 0;
    let last = cursor;
    const handled = (id: number) => {
      last = `${ctx.now}:${id}`;
      ctx.progress(last);
    };
    for (;;) {
      if (!ctx.budget.has(NEXT_PAGE)) return { cursor: last };
      // Chats at their cap this tick are left out, so later alerts are reached.
      const full = [...perChat].filter(([, n]) => n >= MAX_SENDS_PER_CHAT).map(([c]) => c);
      const due = await queue.due(ctx.now, PAGE, full);
      if (due.length === 0) return { cursor: null };
      const byAlert = new Map<number, AlertEpisode[]>();
      for (const ep of await queue.episodes(due.map((a) => a.id))) {
        byAlert.set(ep.alertId, [...(byAlert.get(ep.alertId) ?? []), ep]);
      }
      for (const alert of due) {
        if (sends >= MAX_SENDS_PER_TICK || !ctx.budget.has(SEND_COST)) return { cursor: last };
        if ((perChat.get(alert.chatId) ?? 0) >= MAX_SENDS_PER_CHAT) continue;
        const all = byAlert.get(alert.id) ?? [];
        let build: () => Promise<{ text: string; keyboard?: InlineKeyboard }>;
        if (alert.kind === 'system') {
          // Made without the Owner's settings: Quiet Hours are applied here.
          const at = deliverAfter(ctx.now, alert);
          if (at > ctx.now) {
            await queue.hold(alert.id, at);
            handled(alert.id);
            continue;
          }
          const failing = await jobStateRepository(ctx.db).failing();
          // Recovered meanwhile: nothing to tell.
          if (failing.length === 0) {
            await queue.finish(alert.id, 'sent', ctx.now, null);
            handled(alert.id);
            continue;
          }
          build = () => Promise.resolve(systemProblem(failing));
        } else if (alert.kind === 'digest') {
          const episodes = alert.digestEnabled
            ? await queue.digestEpisodes(
                alert.userId,
                ctx.now,
                ctx.now + DIGEST_DAYS_MS,
                DIGEST_LINES_MAX,
              )
            : [];
          // Turned off since, or nothing airs this week: no message.
          if (episodes.length === 0) {
            await queue.finish(alert.id, 'sent', ctx.now, null);
            handled(alert.id);
            continue;
          }
          build = () =>
            Promise.resolve(weeklyDigest(episodes, episodes[0]!.total, alert.timeZone, ctx.now));
        } else if (alert.kind === 'postponement') {
          // Aired meanwhile (held by Quiet Hours): nothing left to tell.
          const later = all.filter((e) => e.airedAt === null || e.airedAt > ctx.now);
          if (later.length === 0) {
            await queue.finish(alert.id, 'sent', ctx.now, null);
            handled(alert.id);
            continue;
          }
          build = () => Promise.resolve(postponementNotice(later, alert.timeZone, ctx.now));
        } else {
          const isAired = (e: AlertEpisode): e is AlertEpisode & { airedAt: number } =>
            e.airedAt !== null && e.airedAt <= ctx.now;
          const aired = all.filter(isAired);
          const moved = all.filter((e) => !isAired(e)).map((e) => e.id);
          // Moved back to the future (or to no date) since: alerted again when they Air.
          if (moved.length > 0) await queue.release(alert.id, moved);
          if (aired.length === 0) {
            await queue.finish(alert.id, 'sent', ctx.now, null);
            handled(alert.id);
            continue;
          }
          build = () =>
            newEpisodeAlert(alert.id, aired, alert.chatId, secret, alert.timeZone, ctx.now);
        }
        sends++;
        perChat.set(alert.chatId, (perChat.get(alert.chatId) ?? 0) + 1);
        let messageId: number | null;
        try {
          const message = await build();
          messageId = await telegram.sendMessage(alert.chatId, message.text, message.keyboard);
          retriesInARow = 0;
        } catch (error) {
          if (budgetCut(error)) throw error;
          const outcome = classify(error);
          const why = describeError(error, envSecrets(ctx.env));
          if (outcome === 'refused') {
            retriesInARow = 0;
            console.warn(JSON.stringify({ deliverAlerts: 'refused', alertId: alert.id, why }));
            await queue.finish(alert.id, 'failed', ctx.now, null);
            handled(alert.id);
            continue;
          }
          if (outcome === 'rate_limited') {
            console.warn(JSON.stringify({ deliverAlerts: 'rate limited', alertId: alert.id }));
            return { cursor: last };
          }
          if (outcome === 'retry' && ++retriesInARow >= MAX_RETRIES_IN_A_ROW) throw error;
          console.warn(JSON.stringify({ deliverAlerts: 'retry later', alertId: alert.id, why }));
          const retryAt = ctx.now + Math.min(RETRY_BASE_MS * 2 ** alert.attempts, RETRY_MAX_MS);
          await queue.retryLater(alert.id, deliverAfter(retryAt, alert));
          handled(alert.id);
          // Moved behind the other alerts with a backoff, so it cannot block them; the run
          // still fails, towards the self-alert.
          if (outcome === 'broken') throw error;
          continue;
        }
        await queue.finish(alert.id, 'sent', ctx.now, messageId);
        handled(alert.id);
      }
    }
  },
};

/** Telegram's descriptions for a chat that will refuse every message. */
const CHAT_GONE =
  /chat not found|user is deactivated|bot was blocked|bot was kicked|peer_id_invalid/i;

/**
 * What a failed send means: `refused` for this chat only, `rate_limited`,
 * `broken` (a refusal that would repeat for every alert: a bad token), or
 * `retry` (a 5xx, a network error, a timeout, a 400 about this message, an
 * error building it).
 */
function classify(error: unknown): 'refused' | 'rate_limited' | 'broken' | 'retry' {
  if (!(error instanceof TelegramError)) return 'retry';
  if (error.status === 429) return 'rate_limited';
  if (error.status === 403 || (error.status === 400 && CHAT_GONE.test(error.description))) {
    return 'refused';
  }
  return error.status > 400 && error.status < 500 ? 'broken' : 'retry';
}
