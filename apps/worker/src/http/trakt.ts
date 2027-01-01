import type { Context } from 'hono';
import { traktClient } from '../providers/trakt';
import { hit } from '../security/rateLimit';
import { describeForLog, envSecrets } from '../security/redact';
import { resolveSession } from '../security/sessions';
import { tokenKeyUsable } from '../security/tokenCrypto';
import { traktLinkService } from '../services/traktLink';
import { createApp, requireUser, type AppEnv } from './app';

/** Linking Trakt from Ajustes (spec FR-60, FR-7; ADR 0007). */
export const trakt = createApp();

/** True when the Client ID and a usable encryption key are set. */
const configured = (env: AppEnv['Bindings']) =>
  Boolean(env.TRAKT_CLIENT_ID?.trim()) && tokenKeyUsable(env.TOKEN_ENCRYPTION_KEY);

const service = (c: Context<AppEnv>) =>
  traktLinkService({
    repos: c.var.repos,
    client: traktClient(c.env.TRAKT_CLIENT_ID!.trim()),
    key: c.env.TOKEN_ENCRYPTION_KEY!,
  });

/**
 * The callback URL registered in the Trakt app: on the canonical origin
 * (APP_ORIGIN) when set, else the request's own. The same value is sent at
 * authorize, at the code exchange and on every refresh.
 */
const redirectUri = (c: Context<AppEnv>) =>
  `${new URL(c.env.APP_ORIGIN || c.req.url).origin}/api/trakt/oauth/callback`;

/** Sign-ins started per User per 15 minutes; each voids the previous one. */
const START_RULE = { bucket: 'trakt-start', limit: 10, windowMs: 15 * 60 * 1000 };

/** Link status for Ajustes. */
trakt.get('/link', requireUser, async (c) => {
  const account = await c.var.repos.trakt.account(c.var.userId);
  return c.json({
    available: configured(c.env),
    linked: Boolean(account),
    status: account?.status ?? null,
    username: account?.traktUserSlug ?? null,
    linkedAt: account?.linkedAt ?? null,
  });
});

/**
 * Starts a sign-in (or a reconnect) and answers Trakt's authorize URL; the
 * PWA navigates to it. A POST, so the Origin check (architecture §5.7)
 * covers it. Refused while an account is linked and active.
 */
trakt.post('/oauth/start', requireUser, async (c) => {
  if (!configured(c.env)) return c.json({ error: 'trakt_not_configured' }, 503);
  const now = Date.now();
  const account = await c.var.repos.trakt.account(c.var.userId);
  if (account?.status === 'active') return c.json({ error: 'already_linked' }, 409);
  if ((await hit(c.var.db, `trakt-start:${c.var.userId}`, START_RULE, now)) > START_RULE.limit) {
    return c.json({ error: 'rate_limited' }, 429);
  }
  const url = await service(c).start(c.var.userId, redirectUri(c), now);
  return c.json({ url });
});

/**
 * Trakt's redirect back (a top-level navigation, so the Lax session cookie
 * is sent). The state must belong to the signed-in User: a callback opened
 * in another User's browser, or with no session, links nothing. Always
 * answers a redirect to Ajustes with the outcome in `?trakt=`.
 */
trakt.get('/oauth/callback', async (c) => {
  const back = (result: string) => c.redirect(`/ajustes?trakt=${result}`, 302);
  if (!configured(c.env)) return back('error');
  const param = (name: string) => {
    const value = c.req.query(name);
    return value && value.length <= 512 ? value : undefined;
  };
  try {
    const session = await resolveSession(c, c.var.db, Date.now());
    if (!session) return back('session');
    const result = await service(c).finish(
      session.userId,
      { state: param('state'), code: param('code'), error: param('error') },
      redirectUri(c),
      Date.now(),
    );
    return back(result);
  } catch (error) {
    // E.g. D1 failed: still back to Ajustes, not a raw JSON page (redacted log).
    console.error(describeForLog(error, envSecrets(c.env)));
    return back('error');
  }
});

/**
 * Unlinks Trakt: deletes the account first, then revokes its token at Trakt
 * (best effort). Idempotent; `revoked` says whether Trakt confirmed.
 */
trakt.delete('/link', requireUser, async (c) => {
  if (!tokenKeyUsable(c.env.TOKEN_ENCRYPTION_KEY) || !c.env.TRAKT_CLIENT_ID?.trim()) {
    // Without the secrets nothing can be revoked, but the link still goes.
    await c.var.repos.trakt.unlink(c.var.userId);
    return c.json({ revoked: false });
  }
  const revoked = await service(c).unlink(c.var.userId);
  return c.json({ revoked });
});

/**
 * The import (spec FR-61): progress while it runs, the preview once ready,
 * and the unresolved "Sin coincidencia" list. `status` is `none` when the
 * User never had one.
 */
trakt.get('/import', requireUser, async (c) => {
  const repo = c.var.repos.traktImport;
  const [imp, issues] = await Promise.all([repo.get(c.var.userId), repo.issues(c.var.userId)]);
  const listing =
    imp?.status === 'running' && (imp.cursor === null || !imp.cursor.includes('"shows"'));
  return c.json({
    status: imp?.status ?? 'none',
    kind: imp?.kind ?? null,
    listing,
    showsTotal: imp?.showsTotal ?? 0,
    showsDone: imp?.showsDone ?? 0,
    startedAt: imp?.startedAt ?? null,
    preview: imp?.status === 'ready' ? await repo.preview(c.var.userId) : null,
    issues,
  });
});

/** Confirms a ready import; `409 not_ready` when there is none to confirm. */
trakt.post('/import/confirm', requireUser, async (c) => {
  const confirmed = await c.var.repos.traktImport.confirm(c.var.userId, Date.now());
  return confirmed ? c.json({ ok: true }) : c.json({ error: 'not_ready' }, 409);
});

/** Cancels a running or ready import; idempotent. */
trakt.delete('/import', requireUser, async (c) => {
  await c.var.repos.traktImport.cancel(c.var.userId);
  return c.json({ ok: true });
});

/**
 * Re-import (spec FR-66): starts a new import, which the `traktImport` step
 * runs. Needs an active link; refused while an import is running or ready.
 */
trakt.post('/reimport', requireUser, async (c) => {
  const account = await c.var.repos.trakt.account(c.var.userId);
  if (account?.status !== 'active') return c.json({ error: 'not_linked' }, 409);
  const kind = account.syncStartedAt === null ? 'import' : 'reimport';
  const started = await c.var.repos.traktImport.start(c.var.userId, kind, Date.now(), true);
  return started ? c.json({ ok: true }) : c.json({ error: 'import_in_progress' }, 409);
});
