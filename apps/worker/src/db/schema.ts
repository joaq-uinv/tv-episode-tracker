import { sql } from 'drizzle-orm';
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { SHOW_STATUSES } from '@tet/shared';

/** SQL `"col" in ('a', 'b', …)` for a CHECK constraint mirroring a TypeScript enum. */
function oneOf(column: { name: string }, values: readonly string[]) {
  return sql.raw(`"${column.name}" in (${values.map((v) => `'${v}'`).join(', ')})`);
}

// Catalog rows (shows, episodes) that a User tracks or has marked are never
// deleted: the foreign keys pointing at them use NO ACTION, so such a delete
// fails loudly. A Catalog refresh updates rows in place (architecture §4).
//
// Timestamps are stored as epoch milliseconds (UTC). Conversion to a User's
// time zone happens at the edges. See docs/architecture.md §4.
const now = sql`(cast(unixepoch('subsecond') * 1000 as integer))`;

// ---------------------------------------------------------------------------
// User-owned tables: every row carries user_id (architecture §5).
// ---------------------------------------------------------------------------

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  displayName: text('display_name').notNull(),
  timeZone: text('time_zone').notNull().default('America/Argentina/Buenos_Aires'),
  locale: text('locale').notNull().default('es-AR'),
  quietStart: text('quiet_start').notNull().default('00:00'),
  quietEnd: text('quiet_end').notNull().default('08:00'),
  digestEnabled: integer('digest_enabled', { mode: 'boolean' }).notNull().default(true),
  channels: text('channels', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'["telegram"]'`),
  createdAt: integer('created_at').notNull().default(now),
});

export const passkeys = sqliteTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull(),
    publicKey: text('public_key').notNull(),
    signCount: integer('sign_count').notNull().default(0),
    transports: text('transports', { mode: 'json' }).$type<string[]>(),
    nickname: text('nickname'),
    createdAt: integer('created_at').notNull().default(now),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [
    uniqueIndex('passkeys_credential_id_unique').on(t.credentialId),
    index('passkeys_user_idx').on(t.userId),
  ],
);

export const recoveryCodes = sqliteTable(
  'recovery_codes',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    usedAt: integer('used_at'),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.codeHash] }),
    // Sign-in with a recovery code looks the code up before the User is known.
    index('recovery_codes_code_hash_idx').on(t.codeHash),
  ],
);

export const sessions = sqliteTable(
  'sessions',
  {
    idHash: text('id_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
    userAgent: text('user_agent'),
  },
  (t) => [index('sessions_user_idx').on(t.userId), index('sessions_expires_idx').on(t.expiresAt)],
);

export const CHALLENGE_PURPOSES = ['register', 'login'] as const;

/**
 * WebAuthn challenges between an options call and its verify call. Each is
 * consumed (deleted) by the verify call, so a signed response can be used
 * once, and expires after 5 minutes. user_id has no foreign key: a bootstrap
 * registration names a User that does not exist until it is verified.
 */
export const webauthnChallenges = sqliteTable(
  'webauthn_challenges',
  {
    idHash: text('id_hash').primaryKey(),
    challenge: text('challenge').notNull(),
    purpose: text('purpose', { enum: CHALLENGE_PURPOSES }).notNull(),
    userId: text('user_id'),
    displayName: text('display_name'),
    bootstrap: integer('bootstrap', { mode: 'boolean' }).notNull().default(false),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [
    index('webauthn_challenges_expires_idx').on(t.expiresAt),
    check('webauthn_challenges_purpose_check', oneOf(t.purpose, CHALLENGE_PURPOSES)),
  ],
);

/**
 * A User's Linked Chat (CONTEXT.md): at most one per User, and a chat
 * belongs to one User. Only private chats are linked.
 */
export const telegramLinks = sqliteTable('telegram_links', {
  userId: text('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  chatId: integer('chat_id').notNull().unique(),
  linkedAt: integer('linked_at').notNull().default(now),
});

/**
 * One-time codes shown in Ajustes and sent to the bot as `/link <code>`
 * (spec FR-42). Only a SHA-256 of the code is stored; valid 10 minutes,
 * used once. A new code replaces the User's earlier unused ones.
 */
export const telegramLinkCodes = sqliteTable(
  'telegram_link_codes',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    /** The chat that used the code: the link is written for that chat only. */
    usedByChat: integer('used_by_chat'),
  },
  (t) => [
    index('telegram_link_codes_user_idx').on(t.userId),
    index('telegram_link_codes_expires_idx').on(t.expiresAt),
  ],
);

export const TRAKT_ACCOUNT_STATUSES = ['active', 'needs_relink'] as const;

/**
 * A User's linked Trakt account (spec FR-60, ADR 0007): at most one per User.
 * Tokens are stored encrypted (AES-GCM, security/tokenCrypto.ts). The
 * refresh token is single-use, so every refresh replaces both. The Trakt
 * user is identified by its `uuid` (a username, and so the slug, can
 * change); the slug is kept for display. The sync columns (cursors, reconcile
 * pass) arrive with the steps that use them.
 */
export const traktAccounts = sqliteTable(
  'trakt_accounts',
  {
    userId: text('user_id')
      .primaryKey()
      .references(() => users.id, { onDelete: 'cascade' }),
    traktUserUuid: text('trakt_user_uuid').notNull(),
    traktUserSlug: text('trakt_user_slug').notNull(),
    status: text('status', { enum: TRAKT_ACCOUNT_STATUSES }).notNull().default('active'),
    /** The callback URL of the sign-in, sent again on every refresh. */
    redirectUri: text('redirect_uri').notNull(),
    /** Null until an import is first confirmed: push, pull and reconcile wait for it. */
    syncStartedAt: integer('sync_started_at'),
    accessTokenEnc: text('access_token_enc').notNull(),
    refreshTokenEnc: text('refresh_token_enc').notNull(),
    /** When the access token expires (epoch ms). */
    expiresAt: integer('expires_at').notNull(),
    linkedAt: integer('linked_at').notNull().default(now),
  },
  (t) => [check('trakt_accounts_status_check', oneOf(t.status, TRAKT_ACCOUNT_STATUSES))],
);

/**
 * A Trakt sign-in in progress (PKCE, ADR 0007): the OAuth `state` is stored
 * as its SHA-256 and the verifier encrypted, with a 10-minute expiry.
 * Deleted when used, so a callback is accepted once; a new sign-in replaces
 * the User's earlier ones. Purged a day past expiry (housekeeping step).
 */
export const traktOauthStates = sqliteTable(
  'trakt_oauth_states',
  {
    stateHash: text('state_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    codeVerifierEnc: text('code_verifier_enc').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [
    index('trakt_oauth_states_user_idx').on(t.userId),
    index('trakt_oauth_states_expires_idx').on(t.expiresAt),
  ],
);

// ---------------------------------------------------------------------------
// Shared Catalog tables: reference data, no user_id.
// ---------------------------------------------------------------------------

export const shows = sqliteTable('shows', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  tvmazeId: integer('tvmaze_id').notNull().unique(),
  tvdbId: integer('tvdb_id'),
  imdbId: text('imdb_id'),
  traktId: integer('trakt_id'),
  name: text('name').notNull(),
  status: text('status'),
  networkCountry: text('network_country'),
  networkTimeZone: text('network_time_zone'),
  posterUrl: text('poster_url'),
  backgroundUrl: text('background_url'),
  catalogUpdatedAt: integer('catalog_updated_at'),
  refreshedAt: integer('refreshed_at'),
});

export const AIR_PRECISIONS = ['exact', 'date', 'none'] as const;

export const episodes = sqliteTable(
  'episodes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    showId: integer('show_id')
      .notNull()
      .references(() => shows.id, { onDelete: 'cascade' }),
    tvmazeId: integer('tvmaze_id').notNull().unique(),
    season: integer('season').notNull(),
    number: integer('number').notNull(),
    name: text('name'),
    airDate: text('air_date'),
    airstamp: text('airstamp'),
    airPrecision: text('air_precision', { enum: AIR_PRECISIONS }).notNull(),
    airedAt: integer('aired_at'),
    runtime: integer('runtime'),
    isSpecial: integer('is_special', { mode: 'boolean' }).notNull().default(false),
    /** When this Episode was first stored (null: stored before this column existed). */
    listedAt: integer('listed_at'),
  },
  (t) => [
    index('episodes_show_idx').on(t.showId, t.season, t.number),
    index('episodes_aired_at_idx').on(t.airedAt),
    check('episodes_air_precision_check', oneOf(t.airPrecision, AIR_PRECISIONS)),
  ],
);

/**
 * Changes of an Episode's effective air instant seen by a Catalog refresh
 * (architecture §4, §8), for Postponement Notices.
 */
export const episodeAirHistory = sqliteTable(
  'episode_air_history',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    episodeId: integer('episode_id')
      .notNull()
      .references(() => episodes.id, { onDelete: 'cascade' }),
    previousAiredAt: integer('previous_aired_at'),
    newAiredAt: integer('new_aired_at'),
    detectedAt: integer('detected_at').notNull(),
  },
  (t) => [
    index('episode_air_history_episode_idx').on(t.episodeId),
    index('episode_air_history_detected_idx').on(t.detectedAt),
  ],
);

// ---------------------------------------------------------------------------
// Tracking (user-owned).
// ---------------------------------------------------------------------------

export const trackedShows = sqliteTable(
  'tracked_shows',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    showId: integer('show_id')
      .notNull()
      .references(() => shows.id),
    status: text('status', { enum: SHOW_STATUSES }).notNull(),
    addedAt: integer('added_at').notNull().default(now),
    statusChangedAt: integer('status_changed_at').notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.showId] }),
    index('tracked_shows_show_idx').on(t.showId),
    check('tracked_shows_status_check', oneOf(t.status, SHOW_STATUSES)),
  ],
);

export const WATCH_SOURCES = ['app', 'telegram', 'trakt', 'import'] as const;

export const watchStates = sqliteTable(
  'watch_states',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    episodeId: integer('episode_id')
      .notNull()
      .references(() => episodes.id),
    watched: integer('watched', { mode: 'boolean' }).notNull(),
    firstWatchedAt: integer('first_watched_at'),
    changedAt: integer('changed_at').notNull(),
    source: text('source', { enum: WATCH_SOURCES }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.episodeId] }),
    index('watch_states_episode_idx').on(t.episodeId),
    check('watch_states_source_check', oneOf(t.source, WATCH_SOURCES)),
  ],
);

/** Dedupes client operations by op id (architecture §7). Purged after 30 days. */
export const appliedOps = sqliteTable(
  'applied_ops',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    opId: text('op_id').notNull(),
    appliedAt: integer('applied_at').notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.opId] }),
    index('applied_ops_applied_idx').on(t.appliedAt),
  ],
);

// ---------------------------------------------------------------------------
// Alerts (user-owned; architecture §4, §7, §8).
// ---------------------------------------------------------------------------

export const ALERT_KINDS = ['new_episode', 'postponement', 'digest', 'system'] as const;
export const ALERT_STATUSES = ['pending', 'sent', 'failed'] as const;

/**
 * One message to a User: a New Episode Alert covers one Release Batch.
 * Created `pending` with `deliver_after` (Quiet Hours resolved), then sent
 * and marked `sent` with the Telegram message id (at-least-once, §7).
 */
export const alerts = sqliteTable(
  'alerts',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ALERT_KINDS }).notNull(),
    channel: text('channel').notNull().default('telegram'),
    deliverAfter: integer('deliver_after').notNull(),
    status: text('status', { enum: ALERT_STATUSES }).notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    createdAt: integer('created_at').notNull().default(now),
    sentAt: integer('sent_at'),
    externalMessageId: integer('external_message_id'),
  },
  (t) => [
    index('alerts_due_idx').on(t.status, t.deliverAfter),
    // A User's alerts of one kind by age: the weekly Digest's "one a week" check.
    index('alerts_user_kind_idx').on(t.userId, t.kind, t.createdAt),
    check('alerts_kind_check', oneOf(t.kind, ALERT_KINDS)),
    check('alerts_status_check', oneOf(t.status, ALERT_STATUSES)),
  ],
);

/** The Episodes an Alert covers; a New Episode Alert names each Episode once per User. */
export const alertEpisodes = sqliteTable(
  'alert_episodes',
  {
    alertId: integer('alert_id')
      .notNull()
      .references(() => alerts.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    episodeId: integer('episode_id')
      .notNull()
      .references(() => episodes.id),
    kind: text('kind', { enum: ALERT_KINDS }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.alertId, t.episodeId] }),
    uniqueIndex('alert_episodes_new_episode_unique')
      .on(t.userId, t.episodeId, t.kind)
      .where(sql`kind = 'new_episode'`),
    index('alert_episodes_episode_idx').on(t.episodeId),
    check('alert_episodes_kind_check', oneOf(t.kind, ALERT_KINDS)),
  ],
);

// ---------------------------------------------------------------------------
// Operational.
// ---------------------------------------------------------------------------

/** Fixed-window request counters for auth routes (architecture §5.7). */
export const rateLimits = sqliteTable(
  'rate_limits',
  {
    key: text('key').primaryKey(),
    windowStart: integer('window_start').notNull(),
    count: integer('count').notNull(),
  },
  (t) => [index('rate_limits_window_idx').on(t.windowStart)],
);

/** Telegram webhook dedupe by update_id (spec FR-53). Purged after 7 days (housekeeping step). */
export const telegramUpdates = sqliteTable(
  'telegram_updates',
  {
    updateId: integer('update_id').primaryKey(),
    processedAt: integer('processed_at').notNull().default(now),
  },
  (t) => [index('telegram_updates_processed_idx').on(t.processedAt)],
);

/**
 * The dispatcher's rows (architecture §8): one per step, plus the lock row
 * (`dispatcher`, whose cursor holds the lease).
 */
export const jobState = sqliteTable('job_state', {
  job: text('job').primaryKey(),
  cursor: text('cursor'),
  /** Start (tick time) of the last completed pass. */
  lastSuccessAt: integer('last_success_at'),
  /** Start (tick time) of the pass in progress; null when none is. */
  passStartedAt: integer('pass_started_at'),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  lastError: text('last_error'),
  lastSelfAlertAt: integer('last_self_alert_at'),
});
