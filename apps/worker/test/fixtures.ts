import { env } from 'cloudflare:workers';
import { createDb, type Db } from '../src/db/client';
import {
  episodes,
  passkeys,
  recoveryCodes,
  shows,
  syncIssues,
  telegramLinkCodes,
  telegramLinks,
  traktAccounts,
  traktImports,
  traktImportShows,
  traktOauthStates,
  traktOutbox,
  users,
} from '../src/db/schema';
import { createRepositories, type Repositories, type UserId } from '../src/repositories';
import { mintUserId } from '../src/security/mintUserId';
import { createSession, SESSION_COOKIE } from '../src/security/sessions';

let tvmazeCounter = 0;
function nextTvmazeId(): number {
  tvmazeCounter += 10;
  return tvmazeCounter;
}

export interface TwoUsers {
  db: Db;
  repos: Repositories;
  /** The acting User in isolation tests. */
  a: UserId;
  /** The User whose data A must never reach. */
  b: UserId;
  showId: number;
  episodeIds: [number, number];
  /** Ids of B's two passkeys. */
  bPasskeyIds: [string, string];
  /** The hash of B's Trakt sign-in in progress; B's Trakt user uuid is `trakt-uuid-B`. */
  bTraktStateHash: string;
  /** The Trakt id of the Show staged in B's ready import. */
  bTraktShowId: number;
}

/**
 * Seeds Users A and B, one Show with two Episodes, and B's private state:
 * B tracks the Show as Watching, has Episode 1 Watched, two passkeys and
 * one unused recovery code, a linked Trakt account (its state hash is
 * `bTraktStateHash`), a Trakt sign-in in progress, a ready Trakt import
 * with the Show staged as matched (Episode 2 watched on Trakt), an outbox
 * item and a sync issue.
 */
export async function seedTwoUsers(): Promise<TwoUsers> {
  const db = createDb(env.DB);
  const repos = createRepositories(db);
  // Storage is shared across the tests of a file, so every seed uses fresh ids.
  const a = mintUserId(`user-a-${crypto.randomUUID()}`);
  const b = mintUserId(`user-b-${crypto.randomUUID()}`);
  const tvmazeBase = nextTvmazeId();
  await db.insert(users).values([
    { id: a, displayName: 'A' },
    { id: b, displayName: 'B' },
  ]);
  const [show] = await db
    .insert(shows)
    .values({ tvmazeId: tvmazeBase, name: 'El Faro', refreshedAt: 1 })
    .returning({ id: shows.id });
  const showId = show!.id;
  const eps = await db
    .insert(episodes)
    .values([
      {
        showId,
        tvmazeId: tvmazeBase + 1,
        season: 1,
        number: 1,
        airPrecision: 'exact',
        airedAt: 1_000,
      },
      {
        showId,
        tvmazeId: tvmazeBase + 2,
        season: 1,
        number: 2,
        airPrecision: 'exact',
        airedAt: 2_000,
      },
    ])
    .returning({ id: episodes.id });
  const episodeIds: [number, number] = [eps[0]!.id, eps[1]!.id];

  await repos.trackedShows.upsert(b, showId, 'watching', 10_000);
  await repos.watchStates.apply(b, {
    episodeId: episodeIds[0],
    watched: true,
    changedAt: 10_000,
    source: 'app',
  });
  const bPasskeyIds: [string, string] = [crypto.randomUUID(), crypto.randomUUID()];
  await db.insert(passkeys).values(
    bPasskeyIds.map((id) => ({
      id,
      userId: b,
      credentialId: `cred-${id}`,
      publicKey: 'AA',
      nickname: 'B',
    })),
  );
  await db.insert(recoveryCodes).values({ userId: b, codeHash: `hash-${b}` });
  await db.insert(telegramLinks).values({ userId: b, chatId: 5_000_000_000 + nextTvmazeId() });
  await db.insert(telegramLinkCodes).values({ codeHash: `tg-${b}`, userId: b, expiresAt: 9e15 });
  await db.insert(traktAccounts).values({
    userId: b,
    traktUserUuid: 'trakt-uuid-B',
    traktUserSlug: 'b-slug',
    redirectUri: 'https://example.com/api/trakt/oauth/callback',
    accessTokenEnc: `access-${b}`,
    refreshTokenEnc: `refresh-${b}`,
    expiresAt: 1_000,
  });
  const bTraktStateHash = `trakt-state-${b}`;
  await db
    .insert(traktOauthStates)
    .values({ stateHash: bTraktStateHash, userId: b, codeVerifierEnc: 'v', expiresAt: 9e15 });
  const bTraktShowId = 700_000 + tvmazeBase;
  await db.insert(traktImports).values({
    userId: b,
    kind: 'import',
    status: 'ready',
    startedAt: 5_000,
    showsTotal: 1,
    showsDone: 1,
  });
  await db.insert(traktImportShows).values({
    userId: b,
    traktShowId: bTraktShowId,
    showId,
    title: 'El Faro',
    year: 2025,
    externalIds: { tvdb: null, imdb: null, tmdb: null },
    watched: [{ s: 1, n: 2, w: 3_000 }],
    match: 'matched',
  });
  await db
    .insert(traktOutbox)
    .values({ userId: b, episodeId: episodeIds[0], action: 'add', changedAt: 10_000 });
  await db.insert(syncIssues).values({
    userId: b,
    kind: 'show_not_matched',
    externalRef: JSON.stringify({ trakt: bTraktShowId + 1 }),
    details: { title: 'Otra', year: null },
    createdAt: 1,
  });
  return { db, repos, a, b, showId, episodeIds, bPasskeyIds, bTraktStateHash, bTraktShowId };
}

/** A fresh User with a session cookie, for HTTP tests. */
export async function signedInUser(name = 'U'): Promise<{ userId: UserId; cookie: string }> {
  const db = createDb(env.DB);
  const userId = mintUserId(`user-${crypto.randomUUID()}`);
  await db.insert(users).values({ id: userId, displayName: name });
  const token = await createSession(db, userId, undefined, Date.now());
  return { userId, cookie: `${SESSION_COOKIE}=${token}` };
}
