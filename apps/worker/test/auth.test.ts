import { eq } from 'drizzle-orm';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { createDb } from '../src/db/client';
import { passkeys, sessions, users, webauthnChallenges } from '../src/db/schema';
import { sha256Hex } from '../src/security/crypto';
import { bootstrapAllowed } from '../src/security/passkeys';
import { SESSION_TTL_MS } from '../src/security/sessions';
import worker from '../src/index';
import { client, ORIGIN } from './http';
import { SoftPasskey } from './softAuthenticator';

const TOKEN = env.BOOTSTRAP_TOKEN!;
const db = createDb(env.DB);

interface Started<T> {
  challengeId: string;
  options: T;
}

type Client = ReturnType<typeof client>;

async function registerOptions(c: Client, body: object = {}) {
  const res = await c.call('/auth/passkey/register/options', { body });
  return { res, started: await res.json<Started<PublicKeyCredentialCreationOptionsJSON>>() };
}

async function signIn(c: Client, key: SoftPasskey, origin = ORIGIN) {
  const opts = await c.call('/auth/passkey/login/options', { body: {} });
  const started = await opts.json<Started<PublicKeyCredentialRequestOptionsJSON>>();
  const response = await key.assert(started.options, origin);
  return c.call('/auth/passkey/login/verify', {
    body: { challengeId: started.challengeId, response },
  });
}

// Tests in this file share one database and run in order: the first one
// creates the Owner with the bootstrap token, the rest build on that.
const owner = { key: new SoftPasskey(), codes: [] as string[] };

describe('bootstrap: the very first passkey', () => {
  it('needs the bootstrap token', async () => {
    const c = client();
    expect((await registerOptions(c)).res.status).toBe(401);
    expect((await registerOptions(c, { bootstrapToken: `${TOKEN}x` })).res.status).toBe(401);
  });

  it('ignores whitespace around the configured token, as `wrangler secret put` from a pipe can store a newline', async () => {
    expect(await bootstrapAllowed(db, `${TOKEN}\n`, TOKEN)).toBe(true);
    expect(await bootstrapAllowed(db, ` ${TOKEN}\r\n`, ` ${TOKEN} `)).toBe(true);
    expect(await bootstrapAllowed(db, ' '.repeat(40), '')).toBe(false);
    // The minimum length applies after trimming: padding cannot meet it.
    const short = TOKEN.slice(0, 31);
    expect(await bootstrapAllowed(db, `${short}${' '.repeat(10)}`, short)).toBe(false);
  });

  it('creates the Owner once, with a session and 10 recovery codes, even when raced', async () => {
    const first = client();
    const second = client();
    const a = await registerOptions(first, { bootstrapToken: TOKEN, displayName: 'Joaquín' });
    const b = await registerOptions(second, { bootstrapToken: TOKEN, displayName: 'Intruso' });
    expect(a.res.status).toBe(200);
    expect(b.res.status).toBe(200);
    expect(a.started.options.authenticatorSelection).toMatchObject({
      residentKey: 'required',
      userVerification: 'required',
    });

    const verifyA = await first.call('/auth/passkey/register/verify', {
      body: {
        challengeId: a.started.challengeId,
        response: await owner.key.register(a.started.options, ORIGIN),
      },
    });
    expect(verifyA.status).toBe(200);
    const bodyA = await verifyA.json<{ recoveryCodes: string[] }>();
    expect(bodyA.recoveryCodes).toHaveLength(10);
    expect(new Set(bodyA.recoveryCodes).size).toBe(10);
    owner.codes = bodyA.recoveryCodes;
    expect(first.cookie).toMatch(/^__Host-tet_session=/);
    expect(verifyA.headers.get('Set-Cookie')).toMatch(/HttpOnly/);
    expect(verifyA.headers.get('Set-Cookie')).toMatch(/Secure/);
    expect(verifyA.headers.get('Set-Cookie')).toMatch(/SameSite=Lax/);

    const verifyB = await second.call('/auth/passkey/register/verify', {
      body: {
        challengeId: b.started.challengeId,
        response: await new SoftPasskey().register(b.started.options, ORIGIN),
      },
    });
    expect(verifyB.status).toBe(409);
    expect(second.cookie).toBeUndefined();
    expect(await db.select().from(users)).toHaveLength(1);

    const me = await first.call('/me');
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ displayName: 'Joaquín', recoveryCodesLeft: 10 });
  });

  it('stores only hashes of recovery codes', async () => {
    const rows = await env.DB.prepare('select code_hash from recovery_codes').all<{
      code_hash: string;
    }>();
    const hashes = rows.results.map((r) => r.code_hash);
    expect(hashes).not.toContain(owner.codes[0]);
    expect(hashes).toContain(await sha256Hex(owner.codes[0]!.replace(/-/g, '')));
  });

  it('says the account is already set up once the Owner exists, whatever the token', async () => {
    for (const bootstrapToken of [TOKEN, `${TOKEN}x`]) {
      const res = await client().call('/auth/passkey/register/options', {
        body: { bootstrapToken },
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: 'already_bootstrapped' });
    }
    expect(await db.select().from(users)).toHaveLength(1);
    // Without a token and without a session it is still a plain 401.
    expect((await registerOptions(client())).res.status).toBe(401);
  });
});

describe('passkey sign-in', () => {
  it('signs in with a registered passkey', async () => {
    const c = client();
    const res = await signIn(c, owner.key);
    expect(res.status).toBe(200);
    expect((await c.call('/me')).status).toBe(200);
  });

  it('accepts each challenge once', async () => {
    const c = client();
    const opts = await c.call('/auth/passkey/login/options', { body: {} });
    const started = await opts.json<Started<PublicKeyCredentialRequestOptionsJSON>>();
    const response = await owner.key.assert(started.options, ORIGIN);
    const body = { challengeId: started.challengeId, response };
    expect((await c.call('/auth/passkey/login/verify', { body })).status).toBe(200);
    expect((await c.call('/auth/passkey/login/verify', { body, cookie: '' })).status).toBe(401);
  });

  it('rejects an assertion signed for another challenge', async () => {
    const c = client();
    const one = await (
      await c.call('/auth/passkey/login/options', { body: {} })
    ).json<Started<PublicKeyCredentialRequestOptionsJSON>>();
    const two = await (
      await c.call('/auth/passkey/login/options', { body: {} })
    ).json<Started<PublicKeyCredentialRequestOptionsJSON>>();
    const response = await owner.key.assert(one.options, ORIGIN);
    const res = await c.call('/auth/passkey/login/verify', {
      body: { challengeId: two.challengeId, response },
    });
    expect(res.status).toBe(401);
    expect(c.cookie).toBeUndefined();
  });

  it('rejects an assertion made for another origin', async () => {
    const res = await signIn(client(), owner.key, 'https://evil.example');
    expect(res.status).toBe(401);
  });

  it('rejects an unknown passkey', async () => {
    // A key pair the server has never seen.
    const stranger = new SoftPasskey();
    await stranger.register(
      {
        rp: { id: 'example.com', name: 'x' },
        user: { id: 'eA', name: 'x', displayName: 'x' },
        challenge: 'AA',
        pubKeyCredParams: [],
      },
      ORIGIN,
    );
    expect((await signIn(client(), stranger)).status).toBe(401);
  });

  it('rejects a passkey sign-in without user verification', async () => {
    const c = client();
    await signIn(c, owner.key);
    const { started } = await registerOptions(c);
    const weak = new SoftPasskey({ userVerified: false });
    const res = await c.call('/auth/passkey/register/verify', {
      body: {
        challengeId: started.challengeId,
        response: await weak.register(started.options, ORIGIN),
      },
    });
    expect(res.status).toBe(400);
  });

  it('rejects a malformed body', async () => {
    const c = client();
    const res = await c.call('/auth/passkey/login/verify', {
      body: { challengeId: 'x', response: { id: 'not base64url!' } },
    });
    expect(res.status).toBe(400);
  });
});

describe('managing passkeys', () => {
  it('lets a signed-in Owner add a passkey even when the request carries a bootstrap token', async () => {
    const c = client();
    await signIn(c, owner.key);
    const { res, started } = await registerOptions(c, { bootstrapToken: TOKEN });
    expect(res.status).toBe(200);
    expect(started.options.excludeCredentials?.map((e) => e.id)).toContain(owner.key.id);
  });

  it('adds a second passkey while signed in, lists and revokes it', async () => {
    const c = client();
    await signIn(c, owner.key);
    const { started } = await registerOptions(c);
    expect(started.options.excludeCredentials?.map((e) => e.id)).toContain(owner.key.id);
    const laptop = new SoftPasskey();
    const verify = await c.call('/auth/passkey/register/verify', {
      body: {
        challengeId: started.challengeId,
        response: await laptop.register(started.options, ORIGIN),
        nickname: 'MacBook',
      },
    });
    expect(verify.status).toBe(200);
    expect(await verify.json()).toEqual({ registered: true });

    expect((await signIn(client(), laptop)).status).toBe(200);

    const list = await (
      await c.call('/auth/passkeys')
    ).json<{ passkeys: { id: string; nickname: string | null }[] }>();
    expect(list.passkeys).toHaveLength(2);
    expect(JSON.stringify(list)).not.toMatch(/publicKey|public_key|credential/);
    const mac = list.passkeys.find((p) => p.nickname === 'MacBook')!;
    const first = list.passkeys.find((p) => p.nickname !== 'MacBook')!;

    expect((await c.call(`/auth/passkeys/${mac.id}`, { method: 'DELETE' })).status).toBe(204);
    expect((await signIn(client(), laptop)).status).toBe(401);
    expect(await db.select().from(passkeys).where(eq(passkeys.id, first.id))).toHaveLength(1);
    expect((await c.call(`/auth/passkeys/${mac.id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('does not let a registration challenge be finished by another session', async () => {
    const owners = client();
    await signIn(owners, owner.key);
    const { started } = await registerOptions(owners);
    const anonymous = client();
    const res = await anonymous.call('/auth/passkey/register/verify', {
      body: {
        challengeId: started.challengeId,
        response: await new SoftPasskey().register(started.options, ORIGIN),
      },
    });
    expect(res.status).toBe(400);
  });

  it('needs a session to list or revoke passkeys', async () => {
    const c = client();
    expect((await c.call('/auth/passkeys')).status).toBe(401);
    expect((await c.call('/auth/passkeys/x', { method: 'DELETE' })).status).toBe(401);
  });
});

describe('recovery codes', () => {
  it('signs in once per code, in any case and spacing', async () => {
    const code = owner.codes[1]!;
    const c = client();
    const res = await c.call('/auth/recovery', {
      body: { code: ` ${code.toLowerCase().replace(/-/g, ' ')} ` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: true, recoveryCodesLeft: 9 });
    expect((await c.call('/me')).status).toBe(200);
    const again = await client().call('/auth/recovery', { body: { code } });
    expect(again.status).toBe(401);
  });

  it('rejects an unknown code', async () => {
    const res = await client().call('/auth/recovery', { body: { code: '0000-0000-0000' } });
    expect(res.status).toBe(401);
  });

  it('is rate limited per client', async () => {
    const c = client();
    for (let i = 0; i < 5; i++) {
      expect((await c.call('/auth/recovery', { body: { code: 'nope' } })).status).toBe(401);
    }
    const limited = await c.call('/auth/recovery', { body: { code: owner.codes[2]! } });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('900');
    // Another client is unaffected.
    expect((await client().call('/auth/recovery', { body: { code: 'nope' } })).status).toBe(401);
  });

  it('counts an IPv6 client by its /64', async () => {
    for (let i = 0; i < 5; i++) {
      await client(`2001:db8:1:2::${i + 1}`).call('/auth/recovery', { body: { code: 'nope' } });
    }
    const res = await client('2001:0db8:0001:0002:ffff::9').call('/auth/recovery', {
      body: { code: 'nope' },
    });
    expect(res.status).toBe(429);
  });
});

describe('sessions', () => {
  it('logout ends the session', async () => {
    const c = client();
    await signIn(c, owner.key);
    const cookie = c.cookie;
    expect((await c.call('/auth/logout', { body: {} })).status).toBe(204);
    expect(c.cookie).toBeUndefined();
    expect((await c.call('/me', { cookie })).status).toBe(401);
  });

  it('expires an idle session and extends an active one', async () => {
    const c = client();
    await signIn(c, owner.key);
    const token = c.cookie!.split('=')[1]!;
    const idHash = await sha256Hex(token);

    // Last extended two days ago: the next request extends it again.
    await db
      .update(sessions)
      .set({ expiresAt: Date.now() + SESSION_TTL_MS - 2 * 86_400_000 })
      .where(eq(sessions.idHash, idHash));
    const before = Date.now();
    const res = await c.call('/me');
    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toMatch(/Max-Age=2592000/);
    const [row] = await db.select().from(sessions).where(eq(sessions.idHash, idHash));
    expect(row!.expiresAt).toBeGreaterThanOrEqual(before + SESSION_TTL_MS);

    await db
      .update(sessions)
      .set({ expiresAt: Date.now() - 1 })
      .where(eq(sessions.idHash, idHash));
    expect((await c.call('/me')).status).toBe(401);
  });

  it('does not rewrite a session used again within a day', async () => {
    const c = client();
    await signIn(c, owner.key);
    const res = await c.call('/me');
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });
});

describe('web hardening', () => {
  it('refuses state-changing requests without our Origin', async () => {
    const c = client();
    for (const origin of [null, 'https://evil.example', 'http://example.com']) {
      const res = await c.call('/auth/passkey/login/options', { body: {}, origin });
      expect(res.status).toBe(403);
    }
    expect((await c.call('/health', { origin: null })).status).toBe(200);
  });

  it('sets a deny-all CSP and no-store on API responses', async () => {
    const res = await client().call('/health');
    expect(res.headers.get('Content-Security-Policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('rate limits passkey routes per client', async () => {
    const c = client();
    for (let i = 0; i < 30; i++) {
      expect((await c.call('/auth/passkey/login/options', { body: {} })).status).toBe(200);
    }
    expect((await c.call('/auth/passkey/login/options', { body: {} })).status).toBe(429);
  });

  it('binds passkeys and Origin checks to APP_ORIGIN when it is set', async () => {
    const call = (origin: string) =>
      worker.fetch(
        new Request('https://tet.example.workers.dev/api/auth/passkey/login/options', {
          method: 'POST',
          headers: { Origin: origin, 'CF-Connecting-IP': '10.250.0.1' },
          body: '{}',
        }),
        { ...env, APP_ORIGIN: 'https://episodios.example.com' },
        {} as ExecutionContext,
      );
    expect((await call('https://tet.example.workers.dev')).status).toBe(403);
    const ok = await call('https://episodios.example.com');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ options: { rpId: 'episodios.example.com' } });
  });

  it('purges expired challenges when a new one is stored', async () => {
    await db.insert(webauthnChallenges).values({
      idHash: 'stale',
      challenge: 'x',
      purpose: 'login',
      expiresAt: Date.now() - 1,
    });
    await client().call('/auth/passkey/login/options', { body: {} });
    expect(
      await db.select().from(webauthnChallenges).where(eq(webauthnChallenges.idHash, 'stale')),
    ).toEqual([]);
  });
});
