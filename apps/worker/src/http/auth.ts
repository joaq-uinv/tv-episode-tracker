import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  bootstrapAllowed,
  finishLogin,
  finishRegistration,
  isBootstrapped,
  relyingPartyFor,
  startLogin,
  startRegistration,
} from '../security/passkeys';
import { rateLimit } from '../security/rateLimit';
import { redeemRecoveryCode } from '../security/recoveryCodes';
import { createSession, endSession, resolveSession, setSessionCookie } from '../security/sessions';
import { createApp, readJson, requireUser } from './app';

const b64url = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[A-Za-z0-9_-]*$/);

// Shapes of @simplewebauthn's JSON types, with size bounds so a hostile body
// cannot make verification expensive. The library validates the contents.
const credentialBase = {
  id: b64url(1024),
  rawId: b64url(1024),
  type: z.literal('public-key'),
  clientExtensionResults: z.record(z.string(), z.unknown()),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
};
const transports = z.array(z.string().max(32)).max(10).optional();

const registrationResponse = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: b64url(4096),
    attestationObject: b64url(16384),
    transports,
    authenticatorData: b64url(16384).optional(),
    publicKey: b64url(4096).optional(),
    publicKeyAlgorithm: z.number().int().optional(),
  }),
});

const authenticationResponse = z.object({
  ...credentialBase,
  response: z.object({
    clientDataJSON: b64url(4096),
    authenticatorData: b64url(4096),
    signature: b64url(2048),
    userHandle: b64url(1024).optional(),
  }),
});

const challengeId = z.string().min(1).max(128);

const PASSKEY_RULE = { bucket: 'passkey', limit: 30, windowMs: 10 * 60 * 1000 };
const RECOVERY_RULE = { bucket: 'recovery', limit: 5, windowMs: 15 * 60 * 1000 };

export const auth = createApp();

auth.use('/passkey/*', bodyLimit({ maxSize: 32 * 1024 }));
auth.use('/recovery', bodyLimit({ maxSize: 1024 }));
auth.use('/passkey/*', rateLimit(PASSKEY_RULE));
auth.use('/recovery', rateLimit(RECOVERY_RULE));

const bad = { error: 'bad_request' } as const;

auth.post('/passkey/register/options', async (c) => {
  const body = await readJson(
    c.req,
    z.object({
      bootstrapToken: z.string().max(256).optional(),
      displayName: z.string().trim().min(1).max(64).optional(),
    }),
  );
  if (!body) return c.json(bad, 400);
  const { db, repos } = c.var;
  const rp = relyingPartyFor(c.req.url, c.env.APP_ORIGIN);
  const now = Date.now();

  // A signed-in User adds another passkey to their own account.
  const session = await resolveSession(c, db, now);
  if (session) {
    const profile = await repos.users.profile(session.userId);
    if (!profile) return c.json({ error: 'unauthorized' }, 401);
    const started = await startRegistration(
      db,
      rp,
      { kind: 'session', userId: session.userId, displayName: profile.displayName },
      await repos.passkeys.credentialIds(session.userId),
      now,
    );
    return c.json(started);
  }

  // Otherwise only the very first passkey, with the bootstrap token. Once the
  // Owner exists, a token gets a clear 409 instead of a 401 that reads like a
  // wrong token; that the app is already set up is no secret, and the token
  // is not checked, so the answer says nothing about it.
  if (body.bootstrapToken && (await isBootstrapped(db))) {
    return c.json({ error: 'already_bootstrapped' }, 409);
  }
  if (
    body.bootstrapToken &&
    (await bootstrapAllowed(db, c.env.BOOTSTRAP_TOKEN, body.bootstrapToken))
  ) {
    const started = await startRegistration(
      db,
      rp,
      { kind: 'bootstrap', displayName: body.displayName ?? 'Owner' },
      [],
      now,
    );
    return c.json(started);
  }
  return c.json({ error: 'unauthorized' }, 401);
});

auth.post('/passkey/register/verify', async (c) => {
  const body = await readJson(
    c.req,
    z.object({
      challengeId,
      response: registrationResponse,
      nickname: z.string().trim().min(1).max(64).optional(),
    }),
  );
  if (!body) return c.json(bad, 400);
  const { db } = c.var;
  const now = Date.now();
  const session = await resolveSession(c, db, now);
  const result = await finishRegistration(
    db,
    relyingPartyFor(c.req.url, c.env.APP_ORIGIN),
    {
      challengeId: body.challengeId,
      response: body.response as RegistrationResponseJSON,
      nickname: body.nickname,
      sessionUserId: session?.userId,
      userAgent: c.req.header('User-Agent'),
    },
    now,
  );
  if (!result.ok) {
    const status =
      result.error === 'already_bootstrapped' || result.error === 'duplicate' ? 409 : 400;
    return c.json({ error: result.error }, status);
  }
  if (result.kind === 'added') return c.json({ registered: true });
  setSessionCookie(c, result.sessionToken);
  // Shown once (spec FR-2); only their hashes are stored.
  return c.json({ registered: true, recoveryCodes: result.recoveryCodes });
});

auth.post('/passkey/login/options', async (c) => {
  return c.json(
    await startLogin(c.var.db, relyingPartyFor(c.req.url, c.env.APP_ORIGIN), Date.now()),
  );
});

auth.post('/passkey/login/verify', async (c) => {
  const body = await readJson(c.req, z.object({ challengeId, response: authenticationResponse }));
  if (!body) return c.json(bad, 400);
  const { db } = c.var;
  const now = Date.now();
  const userId = await finishLogin(
    db,
    relyingPartyFor(c.req.url, c.env.APP_ORIGIN),
    { challengeId: body.challengeId, response: body.response as AuthenticationResponseJSON },
    now,
  );
  if (!userId) return c.json({ error: 'unauthorized' }, 401);
  setSessionCookie(c, await createSession(db, userId, c.req.header('User-Agent'), now));
  return c.json({ signedIn: true });
});

auth.post('/recovery', async (c) => {
  const body = await readJson(c.req, z.object({ code: z.string().max(64) }));
  if (!body) return c.json(bad, 400);
  const { db, repos } = c.var;
  const now = Date.now();
  const userId = await redeemRecoveryCode(db, body.code, now);
  if (!userId) return c.json({ error: 'unauthorized' }, 401);
  setSessionCookie(c, await createSession(db, userId, c.req.header('User-Agent'), now));
  return c.json({
    signedIn: true,
    recoveryCodesLeft: await repos.users.unusedRecoveryCodes(userId),
  });
});

auth.post('/logout', async (c) => {
  await endSession(c, c.var.db);
  return c.body(null, 204);
});

auth.get('/passkeys', requireUser, async (c) => {
  return c.json({ passkeys: await c.var.repos.passkeys.list(c.var.userId) });
});

auth.delete('/passkeys/:id', requireUser, async (c) => {
  const removed = await c.var.repos.passkeys.remove(c.var.userId, c.req.param('id'));
  if (!removed) return c.json({ error: 'not_found' }, 404);
  return c.body(null, 204);
});
