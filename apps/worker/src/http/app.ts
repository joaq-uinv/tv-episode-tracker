import { Hono, type MiddlewareHandler } from 'hono';
import { z } from 'zod';
import { createDb, type Db } from '../db/client';
import type { Env } from '../env';
import type { CatalogProvider } from '../providers/catalog';
import { tvmazeProvider } from '../providers/tvmaze';
import { createRepositories, type Repositories, type UserId } from '../repositories';
import { trackingService, type TrackingService } from '../services/tracking';
import { clearSessionCookie, resolveSession } from '../security/sessions';

export interface AppEnv {
  Bindings: Env;
  Variables: {
    db: Db;
    repos: Repositories;
    catalog: CatalogProvider;
    tracking: TrackingService;
    /** Set only by `requireUser`, from a verified session. */
    userId: UserId;
  };
}

export const createApp = () => new Hono<AppEnv>();

/** Opens the database and wires the services for the request. */
export const withDb: MiddlewareHandler<AppEnv> = async (c, next) => {
  const db = createDb(c.env.DB);
  c.set('db', db);
  const repos = createRepositories(db);
  const catalog = tvmazeProvider();
  c.set('repos', repos);
  c.set('catalog', catalog);
  c.set('tracking', trackingService(db, repos, catalog));
  await next();
};

/** Rejects the request with 401 unless it carries a valid session cookie. */
export const requireUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await resolveSession(c, c.var.db, Date.now());
  if (!session) {
    clearSessionCookie(c);
    return c.json({ error: 'unauthorized' }, 401);
  }
  c.set('userId', session.userId);
  await next();
};

/** Parses a JSON body with a Zod schema; undefined means "answer 400". */
export async function readJson<T extends z.ZodType>(
  req: { json: () => Promise<unknown> },
  schema: T,
): Promise<z.infer<T> | undefined> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return undefined;
  }
  const parsed = schema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}
