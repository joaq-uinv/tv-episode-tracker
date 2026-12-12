import { and, eq, gt } from 'drizzle-orm';
import type { Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Db } from '../db/client';
import { sessions } from '../db/schema';
import type { UserId } from '../repositories/userId';
import { randomToken, sha256Hex } from './crypto';
import { mintUserId } from './mintUserId';

/**
 * Server-side sessions (spec FR-3). The cookie holds a random token; the
 * database keeps only its SHA-256, so a database leak does not leak sessions.
 * Sessions idle-expire after 30 days; activity extends them, at most once a
 * day to keep D1 writes low.
 */
export const SESSION_COOKIE = '__Host-tet_session';
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EXTEND_AFTER_MS = 24 * 60 * 60 * 1000;

export interface ResolvedSession {
  userId: UserId;
  idHash: string;
}

export async function createSession(
  db: Db,
  userId: UserId,
  userAgent: string | undefined,
  now: number,
): Promise<string> {
  const token = randomToken();
  await db.insert(sessions).values(await sessionRow(token, userId, userAgent, now));
  return token;
}

/** The row for a new session, for callers that insert it inside a batch. */
export async function sessionRow(
  token: string,
  userId: string,
  userAgent: string | undefined,
  now: number,
) {
  return {
    idHash: await sha256Hex(token),
    userId,
    expiresAt: now + SESSION_TTL_MS,
    userAgent: userAgent?.slice(0, 256) ?? null,
  };
}

/**
 * Resolves the session cookie to the User it belongs to, extending the
 * session if it was last extended more than a day ago. Returns undefined for
 * a missing, unknown or expired session.
 */
export async function resolveSession(
  c: Context,
  db: Db,
  now: number,
): Promise<ResolvedSession | undefined> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return undefined;
  const idHash = await sha256Hex(token);
  const [row] = await db
    .select({ userId: sessions.userId, expiresAt: sessions.expiresAt })
    .from(sessions)
    .where(and(eq(sessions.idHash, idHash), gt(sessions.expiresAt, now)));
  if (!row) return undefined;
  if (row.expiresAt - now < SESSION_TTL_MS - EXTEND_AFTER_MS) {
    await db
      .update(sessions)
      .set({ expiresAt: now + SESSION_TTL_MS })
      .where(eq(sessions.idHash, idHash));
    setSessionCookie(c, token);
  }
  return { userId: mintUserId(row.userId), idHash };
}

/** Deletes the session named by the cookie, if any, and clears the cookie. */
export async function endSession(c: Context, db: Db): Promise<void> {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await db.delete(sessions).where(eq(sessions.idHash, await sha256Hex(token)));
  clearSessionCookie(c);
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_TTL_MS / 1000,
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
}
