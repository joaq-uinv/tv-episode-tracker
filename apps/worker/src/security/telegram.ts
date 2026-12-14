import { and, eq, gt, isNull } from 'drizzle-orm';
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
 * User's previous Linked Chat. A chat already linked to another User is
 * refused (a Linked Chat belongs to exactly one User).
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
  const current = await linkedUser(db, chatId);
  const [row] = await db
    .update(telegramLinkCodes)
    .set({ usedAt: now })
    .where(
      and(
        eq(telegramLinkCodes.codeHash, codeHash),
        isNull(telegramLinkCodes.usedAt),
        gt(telegramLinkCodes.expiresAt, now),
      ),
    )
    .returning({ userId: telegramLinkCodes.userId });
  if (!row) return 'invalid';
  if (current !== undefined && current !== row.userId) return 'chat_taken';
  await db
    .insert(telegramLinks)
    .values({ userId: row.userId, chatId, linkedAt: now })
    .onConflictDoUpdate({ target: telegramLinks.userId, set: { chatId, linkedAt: now } });
  return 'linked';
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
