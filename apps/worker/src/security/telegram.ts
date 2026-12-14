import { eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { telegramLinkCodes, telegramLinks } from '../db/schema';
import type { UserId } from '../repositories/userId';
import { randomBytes, secretsEqual, sha256Hex, toBase64Url } from './crypto';
import { mintUserId } from './mintUserId';

/**
 * Telegram trust boundary (architecture §5.4, §9): the webhook secret, the
 * Linked Chat lookup (the only way a chat becomes a UserId), one-time link
 * codes, and signed callback data.
 */

/** True when the webhook request carries the secret given to setWebhook. */
export async function webhookSecretValid(header: string | undefined, secret: string) {
  return header !== undefined && (await secretsEqual(header, secret));
}

/** The User a chat is linked to, or undefined for any other chat. */
export async function linkedUser(db: Db, chatId: number): Promise<UserId | undefined> {
  const [row] = await db
    .select({ userId: telegramLinks.userId })
    .from(telegramLinks)
    .where(eq(telegramLinks.chatId, chatId));
  return row ? mintUserId(row.userId) : undefined;
}

// --- Link codes (spec FR-42) -----------------------------------------------

export const LINK_CODE_TTL_MS = 10 * 60 * 1000;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** 8 Crockford base32 characters: 40 random bits. */
export function generateLinkCode(): string {
  return [...randomBytes(8)].map((b) => ALPHABET[b & 31]).join('');
}

/** Case, spaces and dashes do not matter; O, I and L read as 0, 1 and 1. */
export function normalizeLinkCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

export const hashLinkCode = (code: string) => sha256Hex(normalizeLinkCode(code));

export type LinkResult = 'linked' | 'invalid' | 'chat_taken';

/**
 * Uses a link code once and links the chat to its User, replacing that
 * User's previous Linked Chat. Using the code and writing the link are one
 * D1 batch (a transaction), so a failure leaves the code unused. A chat
 * linked to another User is refused without using the code (a Linked Chat
 * belongs to exactly one User). A redelivered /link, after the link was
 * made, answers 'linked' again.
 */
export async function redeemLinkCode(
  db: Db,
  input: string,
  chatId: number,
  now: number,
): Promise<LinkResult> {
  const normalized = normalizeLinkCode(input);
  if (!/^[0-9A-HJKMNP-TV-Z]{8}$/.test(normalized)) return 'invalid';
  const codeHash = await sha256Hex(normalized);
  const [code] = await db
    .select()
    .from(telegramLinkCodes)
    .where(eq(telegramLinkCodes.codeHash, codeHash));
  if (!code) return 'invalid';
  const current = await linkedUser(db, chatId);
  if (code.usedAt !== null) return current === code.userId ? 'linked' : 'invalid';
  if (code.expiresAt <= now) return 'invalid';
  if (current !== undefined && current !== code.userId) return 'chat_taken';
  const [used] = await db.$client.batch<{ user_id: string }>([
    db.$client
      .prepare(
        `update telegram_link_codes set used_at = ?1, used_by_chat = ?3
         where code_hash = ?2 and used_at is null and expires_at > ?1 returning user_id`,
      )
      .bind(now, codeHash, chatId),
    db.$client
      .prepare(
        `insert into telegram_links (user_id, chat_id, linked_at)
         select user_id, ?3, ?1 from telegram_link_codes
         where code_hash = ?2 and used_at = ?1 and used_by_chat = ?3
         on conflict (user_id) do update set chat_id = excluded.chat_id, linked_at = excluded.linked_at`,
      )
      .bind(now, codeHash, chatId),
  ]);
  return used && used.results.length > 0 ? 'linked' : 'invalid';
}

// --- Callback data (architecture §5.4) ---------------------------------------

/** Button actions. Each signs `chat:action:id`, so a forwarded button fails elsewhere. */
export const CALLBACK_ACTIONS = ['w', 'u'] as const;
export type CallbackAction = (typeof CALLBACK_ACTIONS)[number];

const keys = new Map<string, Promise<CryptoKey>>();
function callbackKey(secret: string) {
  let key = keys.get(secret);
  if (!key) {
    // A key of its own, derived from the webhook secret, so the secret
    // itself never signs anything a chat can see.
    key = crypto.subtle
      .importKey(
        'raw',
        new TextEncoder().encode(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      )
      .then((k) => crypto.subtle.sign('HMAC', k, new TextEncoder().encode('tet-callback-v1')))
      .then((raw) =>
        crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
      );
    keys.set(secret, key);
  }
  return key;
}

async function mac(secret: string, chatId: number, action: string, id: number) {
  const sig = await crypto.subtle.sign(
    'HMAC',
    await callbackKey(secret),
    new TextEncoder().encode(`${chatId}:${action}:${id}`),
  );
  return toBase64Url(new Uint8Array(sig)).slice(0, 8);
}

/** `v1:<action>:<id>:<hmac8>`, at most 64 bytes as Telegram requires. */
export async function signCallback(
  secret: string,
  chatId: number,
  action: CallbackAction,
  id: number,
): Promise<string> {
  return `v1:${action}:${id}:${await mac(secret, chatId, action, id)}`;
}

/** The action and id of a button pressed in `chatId`, or undefined if forged or foreign. */
export async function verifyCallback(
  secret: string,
  chatId: number,
  data: string,
): Promise<{ action: CallbackAction; id: number } | undefined> {
  const match = /^v1:([a-z]):(\d{1,15}):([A-Za-z0-9_-]{8})$/.exec(data);
  if (!match) return undefined;
  const [, action, idText, sig] = match;
  if (!(CALLBACK_ACTIONS as readonly string[]).includes(action!)) return undefined;
  const id = Number(idText);
  if (!Number.isSafeInteger(id) || id <= 0) return undefined;
  const expected = await mac(secret, chatId, action!, id);
  if (!(await secretsEqual(expected, sig!))) return undefined;
  return { action: action as CallbackAction, id };
}
