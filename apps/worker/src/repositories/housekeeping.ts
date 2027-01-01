/**
 * Purges of expired operational rows for the `housekeeping` step
 * (architecture §8), and the cancel of Trakt imports whose preview was left
 * unanswered for 30 days. The one repository that touches user-owned tables
 * without a `UserId` (architecture §5): it only deletes rows past their
 * retention, across all Users, and returns counts, never rows.
 */

/** At most this many rows per table per purge, so one query stays small. */
export const PURGE_LIMIT = 200;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Retention after which each kind of row is deleted, measured back from the
 * purge time. Link codes stay a day past their expiry, so a redelivered
 * `/link` for a used code still answers "linked" meanwhile.
 */
export const RETENTION = {
  sessions: 0,
  webauthnChallenges: 0,
  telegramLinkCodes: DAY_MS,
  rateLimits: DAY_MS,
  telegramUpdates: 7 * DAY_MS,
  appliedOps: 30 * DAY_MS,
  traktOauthStates: DAY_MS,
  /** Staged rows of an import left `ready` (or `failed`) this long; the import is then cancelled. */
  traktImportShows: 30 * DAY_MS,
  traktImports: 30 * DAY_MS,
} as const;

export type PurgeTable = keyof typeof RETENTION;

// Each statement deletes at most PURGE_LIMIT rows whose time column is at or
// before ?1 (the purge time minus that table's retention).
const STATEMENTS: Record<PurgeTable, string> = {
  sessions:
    'delete from sessions where rowid in (select rowid from sessions where expires_at <= ?1 limit ?2)',
  webauthnChallenges:
    'delete from webauthn_challenges where rowid in (select rowid from webauthn_challenges where expires_at <= ?1 limit ?2)',
  telegramLinkCodes:
    'delete from telegram_link_codes where rowid in (select rowid from telegram_link_codes where expires_at <= ?1 limit ?2)',
  rateLimits:
    'delete from rate_limits where rowid in (select rowid from rate_limits where window_start <= ?1 limit ?2)',
  telegramUpdates:
    'delete from telegram_updates where rowid in (select rowid from telegram_updates where processed_at <= ?1 limit ?2)',
  appliedOps:
    'delete from applied_ops where rowid in (select rowid from applied_ops where applied_at <= ?1 limit ?2)',
  traktOauthStates:
    'delete from trakt_oauth_states where rowid in (select rowid from trakt_oauth_states where expires_at <= ?1 limit ?2)',
  traktImportShows: `delete from trakt_import_shows where rowid in (select s.rowid from trakt_import_shows s
    join trakt_imports i on i.user_id = s.user_id
    where i.status in ('ready', 'failed') and i.ready_at <= ?1 limit ?2)`,
  // After the statement above in the same batch: an import whose staged rows are all gone.
  traktImports: `update trakt_imports set status = 'cancelled', cursor = null where rowid in (
    select rowid from trakt_imports where status in ('ready', 'failed') and ready_at <= ?1
      and not exists (select 1 from trakt_import_shows s where s.user_id = trakt_imports.user_id)
    limit ?2)`,
};

const TABLES = Object.keys(STATEMENTS) as PurgeTable[];

export function housekeepingRepository(d1: D1Database) {
  return {
    /**
     * One purge of every table, as one D1 batch (one query, one
     * transaction). Returns the rows deleted per table; a count equal to
     * `PURGE_LIMIT` means that table may have more.
     */
    async purge(now: number): Promise<Record<PurgeTable, number>> {
      const results = await d1.batch(
        TABLES.map((table) =>
          d1.prepare(STATEMENTS[table]).bind(now - RETENTION[table], PURGE_LIMIT),
        ),
      );
      return Object.fromEntries(
        TABLES.map((table, i) => [table, results[i]?.meta.changes ?? 0]),
      ) as Record<PurgeTable, number>;
    },
  };
}
