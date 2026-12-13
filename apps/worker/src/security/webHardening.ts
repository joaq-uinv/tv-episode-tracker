import type { MiddlewareHandler } from 'hono';

/**
 * Same-origin check for state-changing requests (architecture §5.7), on top
 * of the SameSite=Lax cookie: a POST/PUT/PATCH/DELETE must carry an Origin
 * header equal to the app's origin (APP_ORIGIN, else the request's own). Browsers send Origin on every such
 * fetch, so a missing one means a non-browser client or a stripped header,
 * and is refused too. Public machine-to-machine routes (the Telegram webhook)
 * are listed in `exempt` and authenticate otherwise.
 */
export function sameOrigin(
  exempt: readonly string[] = [],
): MiddlewareHandler<{ Bindings: { APP_ORIGIN?: string } }> {
  return async (c, next) => {
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    if (exempt.includes(c.req.path)) return next();
    const origin = c.req.header('Origin');
    const expected = new URL(c.env.APP_ORIGIN || c.req.url).origin;
    if (origin !== expected) return c.json({ error: 'bad_origin' }, 403);
    return next();
  };
}

/**
 * Headers for every API response. API responses are JSON, never rendered, so
 * their CSP allows nothing. The PWA's own CSP is set for static assets in
 * apps/web/public/_headers.
 */
export const apiSecurityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('Strict-Transport-Security', 'max-age=31536000');
  if (!c.res.headers.has('Cache-Control')) c.header('Cache-Control', 'no-store');
};
