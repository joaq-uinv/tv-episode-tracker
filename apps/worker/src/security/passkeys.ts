import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { and, eq, lte } from 'drizzle-orm';
import type { Db } from '../db/client';
import { passkeys, users, webauthnChallenges } from '../db/schema';
import type { UserId } from '../repositories/userId';
import { randomToken, secretsEqual, sha256Hex, toBase64Url } from './crypto';
import { mintUserId } from './mintUserId';
import { generateRecoveryCodes, hashRecoveryCode } from './recoveryCodes';
import { sessionRow } from './sessions';

/**
 * Passkey (WebAuthn) registration and sign-in (spec FR-1, FR-2).
 *
 * Every options call stores a challenge that the matching verify call
 * consumes, so each signed response is accepted once. The relying party is
 * the API's own origin: the PWA is served from the same hostname (ADR 0005).
 */
const RP_NAME = 'Episodios';
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** A bootstrap token shorter than this is treated as unset. */
const MIN_BOOTSTRAP_TOKEN_LENGTH = 32;

export interface RelyingParty {
  id: string;
  origin: string;
}

/** The relying party: the configured app origin, else the request's own origin. */
export function relyingPartyFor(requestUrl: string, appOrigin?: string): RelyingParty {
  const url = new URL(appOrigin || requestUrl);
  return { id: url.hostname, origin: url.origin };
}

export interface Started<T> {
  challengeId: string;
  options: T;
}

async function storeChallenge(
  db: Db,
  values: Omit<typeof webauthnChallenges.$inferInsert, 'idHash' | 'expiresAt'>,
  now: number,
): Promise<string> {
  const challengeId = randomToken();
  // Challenges that were never verified would otherwise pile up until the
  // daily housekeeping job; the expiry index keeps this delete cheap.
  await db.delete(webauthnChallenges).where(lte(webauthnChallenges.expiresAt, now));
  await db.insert(webauthnChallenges).values({
    ...values,
    idHash: await sha256Hex(challengeId),
    expiresAt: now + CHALLENGE_TTL_MS,
  });
  return challengeId;
}

/** Deletes the challenge and returns it if it was still valid for `purpose`. */
async function consumeChallenge(
  db: Db,
  challengeId: string,
  purpose: 'register' | 'login',
  now: number,
) {
  const [row] = await db
    .delete(webauthnChallenges)
    .where(eq(webauthnChallenges.idHash, await sha256Hex(challengeId)))
    .returning();
  if (!row || row.purpose !== purpose || row.expiresAt <= now) return undefined;
  return row;
}

/** True once the first User exists; from then on the bootstrap token is dead. */
export async function isBootstrapped(db: Db): Promise<boolean> {
  const [row] = await db.select({ id: users.id }).from(users).limit(1);
  return row !== undefined;
}

/**
 * Checks a bootstrap token against the deploy-time secret. It only opens the
 * door while no User exists (spec FR-1: the very first passkey).
 */
export async function bootstrapAllowed(
  db: Db,
  configured: string | undefined,
  presented: string,
): Promise<boolean> {
  // A secret stored from a pipe (`… | wrangler secret put`) can carry a
  // trailing newline; the client already trims what the Owner types.
  const expected = configured?.trim();
  if (!expected || expected.length < MIN_BOOTSTRAP_TOKEN_LENGTH) return false;
  if (!(await secretsEqual(expected, presented.trim()))) return false;
  return !(await isBootstrapped(db));
}

export type RegistrationSubject =
  | { kind: 'session'; userId: UserId; displayName: string }
  | { kind: 'bootstrap'; displayName: string };

export async function startRegistration(
  db: Db,
  rp: RelyingParty,
  subject: RegistrationSubject,
  exclude: { id: string; transports: string[] | null }[],
  now: number,
): Promise<Started<PublicKeyCredentialCreationOptionsJSON>> {
  const userId = subject.kind === 'session' ? subject.userId : crypto.randomUUID();
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.id,
    userName: subject.displayName,
    userDisplayName: subject.displayName,
    userID: new Uint8Array(new TextEncoder().encode(userId)),
    attestationType: 'none',
    excludeCredentials: exclude.map((c) =>
      c.transports ? { id: c.id, transports: c.transports } : { id: c.id },
    ),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  const challengeId = await storeChallenge(
    db,
    {
      challenge: options.challenge,
      purpose: 'register',
      userId,
      displayName: subject.displayName,
      bootstrap: subject.kind === 'bootstrap',
    },
    now,
  );
  return { challengeId, options };
}

export type RegistrationResult =
  | { ok: true; kind: 'added' }
  | { ok: true; kind: 'bootstrap'; userId: UserId; sessionToken: string; recoveryCodes: string[] }
  | {
      ok: false;
      error: 'invalid_challenge' | 'verification_failed' | 'already_bootstrapped' | 'duplicate';
    };

/**
 * Verifies a registration. For the bootstrap registration, creating the
 * User, the passkey, the recovery codes and the session is one D1 batch (a
 * transaction): the User is inserted only if no User exists yet, and the
 * passkey's foreign key then fails the whole batch, so two racing bootstrap
 * attempts cannot both create an Owner.
 */
export async function finishRegistration(
  db: Db,
  rp: RelyingParty,
  input: {
    challengeId: string;
    response: RegistrationResponseJSON;
    nickname: string | undefined;
    sessionUserId: UserId | undefined;
    userAgent: string | undefined;
  },
  now: number,
): Promise<RegistrationResult> {
  const challenge = await consumeChallenge(db, input.challengeId, 'register', now);
  if (!challenge?.userId) return { ok: false, error: 'invalid_challenge' };
  // A non-bootstrap challenge belongs to the session that asked for it.
  if (!challenge.bootstrap && challenge.userId !== input.sessionUserId) {
    return { ok: false, error: 'invalid_challenge' };
  }

  let verified;
  try {
    verified = await verifyRegistrationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
    });
  } catch {
    return { ok: false, error: 'verification_failed' };
  }
  if (!verified.verified) return { ok: false, error: 'verification_failed' };

  const { credential } = verified.registrationInfo;
  const passkey = {
    id: crypto.randomUUID(),
    userId: challenge.userId,
    credentialId: credential.id,
    publicKey: toBase64Url(credential.publicKey),
    signCount: credential.counter,
    transports: credential.transports ?? null,
    nickname: input.nickname ?? null,
    createdAt: now,
  };

  if (!challenge.bootstrap) {
    try {
      await db.insert(passkeys).values(passkey);
    } catch (error) {
      if (String(error).includes('UNIQUE')) return { ok: false, error: 'duplicate' };
      throw error;
    }
    return { ok: true, kind: 'added' };
  }

  const userId = challenge.userId;
  const codes = generateRecoveryCodes();
  const codeRows = await Promise.all(
    codes.map(async (code) => ({ userId, codeHash: await hashRecoveryCode(code) })),
  );
  const sessionToken = randomToken();
  const session = await sessionRow(sessionToken, userId, input.userAgent, now);
  const d1 = db.$client;
  try {
    await d1.batch([
      d1
        .prepare(
          `insert into users (id, display_name, created_at)
           select ?1, ?2, ?3 where not exists (select 1 from users)`,
        )
        .bind(userId, challenge.displayName ?? 'Owner', now),
      d1
        .prepare(
          `insert into passkeys (id, user_id, credential_id, public_key, sign_count, transports, nickname, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          passkey.id,
          passkey.userId,
          passkey.credentialId,
          passkey.publicKey,
          passkey.signCount,
          passkey.transports ? JSON.stringify(passkey.transports) : null,
          passkey.nickname,
          passkey.createdAt,
        ),
      ...codeRows.map((row) =>
        d1
          .prepare('insert into recovery_codes (user_id, code_hash) values (?, ?)')
          .bind(row.userId, row.codeHash),
      ),
      d1
        .prepare(
          'insert into sessions (id_hash, user_id, expires_at, user_agent) values (?, ?, ?, ?)',
        )
        .bind(session.idHash, session.userId, session.expiresAt, session.userAgent),
    ]);
  } catch (error) {
    if (await isBootstrapped(db)) return { ok: false, error: 'already_bootstrapped' };
    throw error;
  }
  return {
    ok: true,
    kind: 'bootstrap',
    userId: mintUserId(userId),
    sessionToken,
    recoveryCodes: codes,
  };
}

export async function startLogin(
  db: Db,
  rp: RelyingParty,
  now: number,
): Promise<Started<PublicKeyCredentialRequestOptionsJSON>> {
  // No allowCredentials: passkeys are discoverable, and listing credentials
  // before sign-in would reveal which ones exist.
  const options = await generateAuthenticationOptions({
    rpID: rp.id,
    userVerification: 'required',
  });
  const challengeId = await storeChallenge(
    db,
    { challenge: options.challenge, purpose: 'login' },
    now,
  );
  return { challengeId, options };
}

/** Verifies a sign-in assertion; returns the signed-in User, or undefined. */
export async function finishLogin(
  db: Db,
  rp: RelyingParty,
  input: { challengeId: string; response: AuthenticationResponseJSON },
  now: number,
): Promise<UserId | undefined> {
  const challenge = await consumeChallenge(db, input.challengeId, 'login', now);
  if (!challenge) return undefined;
  const [stored] = await db
    .select()
    .from(passkeys)
    .where(eq(passkeys.credentialId, input.response.id));
  if (!stored) return undefined;

  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response: input.response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.id,
      requireUserVerification: true,
      credential: {
        id: stored.credentialId,
        publicKey: fromBase64Url(stored.publicKey),
        counter: stored.signCount,
        ...(stored.transports ? { transports: stored.transports } : {}),
      },
    });
  } catch {
    return undefined;
  }
  if (!verified.verified) return undefined;

  await db
    .update(passkeys)
    .set({ signCount: verified.authenticationInfo.newCounter, lastUsedAt: now })
    .where(and(eq(passkeys.id, stored.id), eq(passkeys.userId, stored.userId)));
  return mintUserId(stored.userId);
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}
