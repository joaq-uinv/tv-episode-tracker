import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { recoveryCodes } from '../db/schema';
import type { UserId } from '../repositories/userId';
import { randomBytes, sha256Hex } from './crypto';
import { mintUserId } from './mintUserId';

/**
 * Recovery codes (spec FR-2): 10 single-use codes, shown once. Each has 60
 * random bits (12 Crockford base32 characters, shown as XXXX-XXXX-XXXX), so a
 * fast hash (SHA-256) is enough: they cannot be guessed offline.
 */
export const RECOVERY_CODE_COUNT = 10;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function generateRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    // 256 is a multiple of 32, so masking keeps every character equally likely.
    const chars = [...randomBytes(12)].map((b) => ALPHABET[b & 31]).join('');
    return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
  });
}

/**
 * Canonical form of a typed code: case, spaces and dashes do not matter, and
 * the letters Crockford base32 leaves out are read as the digits they resemble.
 */
export function normalizeRecoveryCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

export function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(normalizeRecoveryCode(code));
}

/**
 * Uses a recovery code once. Marking it used and reading its owner is a single
 * statement, so two concurrent sign-ins with the same code cannot both pass.
 */
export async function redeemRecoveryCode(
  db: Db,
  input: string,
  now: number,
): Promise<UserId | undefined> {
  const normalized = normalizeRecoveryCode(input);
  if (!/^[0-9A-HJKMNP-TV-Z]{12}$/.test(normalized)) return undefined;
  const codeHash = await sha256Hex(normalized);
  const [row] = await db
    .update(recoveryCodes)
    .set({ usedAt: now })
    .where(and(eq(recoveryCodes.codeHash, codeHash), isNull(recoveryCodes.usedAt)))
    .returning({ userId: recoveryCodes.userId });
  return row ? mintUserId(row.userId) : undefined;
}
