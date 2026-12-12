import { sql } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import type { Db } from '../db/client';
import { rateLimits } from '../db/schema';

/**
 * Fixed-window rate limit kept in D1 (architecture §5.7). One row per bucket
 * and client; the increment and the window reset happen in one upsert, so
 * concurrent requests cannot both read a stale count.
 */
export interface RateLimitRule {
  /** Bucket name, e.g. "passkey". */
  bucket: string;
  limit: number;
  windowMs: number;
}

export async function hit(db: Db, key: string, rule: RateLimitRule, now: number): Promise<number> {
  const expired = sql`${rateLimits.windowStart} <= ${now - rule.windowMs}`;
  const [row] = await db
    .insert(rateLimits)
    .values({ key, windowStart: now, count: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        count: sql`case when ${expired} then 1 else ${rateLimits.count} + 1 end`,
        windowStart: sql`case when ${expired} then ${now} else ${rateLimits.windowStart} end`,
      },
    })
    .returning({ count: rateLimits.count });
  return row!.count;
}

/**
 * The client a request is counted against: its IP as Cloudflare saw it. An
 * IPv6 address counts as its /64, since one client usually holds a whole /64.
 */
export function clientKey(c: Context): string {
  const ip = c.req.header('CF-Connecting-IP') ?? 'unknown';
  if (!ip.includes(':')) return ip;
  return expandIpv6(ip).slice(0, 4).join(':') + '::/64';
}

function expandIpv6(ip: string): string[] {
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array<string>(Math.max(missing, 0)).fill('0'), ...right].map((part) =>
    part.toLowerCase().replace(/^0+(?=.)/, ''),
  );
}

export function rateLimit(rule: RateLimitRule): MiddlewareHandler<{ Variables: { db: Db } }> {
  return async (c, next) => {
    const count = await hit(c.var.db, `${rule.bucket}:${clientKey(c)}`, rule, Date.now());
    if (count > rule.limit) {
      c.header('Retry-After', String(Math.ceil(rule.windowMs / 1000)));
      return c.json({ error: 'rate_limited' }, 429);
    }
    await next();
  };
}
