import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { syncIssues, traktImports, traktImportShows } from '../db/schema';
import type { UserId } from './userId';

export type TraktImport = typeof traktImports.$inferSelect;
export type StagedShow = typeof traktImportShows.$inferSelect;
export type StagedEpisode = StagedShow['watched'][number];

/**
 * The step's place in an import, stored as JSON in `trakt_imports.cursor`:
 * a page of the listing, the check after its last page (with that page's
 * item count), then the staged Shows.
 */
export type ImportCursor =
  { p: 'list'; page: number } | { p: 'verify'; itemCount: number | null } | { p: 'shows' };

export interface StagedInput {
  traktShowId: number;
  title: string;
  year: number | null;
  externalIds: StagedShow['externalIds'];
  watched: StagedEpisode[];
}

export interface ImportPreview {
  matched: {
    showId: number;
    name: string;
    posterUrl: string | null;
    /** Watched on Trakt and found in the Catalog. */
    episodes: number;
    /** Of those, how many have no Watch State in the app yet (what confirming adds). */
    newEpisodes: number;
    tracked: boolean;
  }[];
  notMatched: { title: string; year: number | null }[];
  /** Episodes watched on Trakt that the Catalog lacks (Specials included). */
  episodesNotMatched: number;
  /** App marks Trakt lacks, queued to send on a first confirm (0 on a Re-import). */
  toSend: number;
}

export interface SyncIssue {
  kind: (typeof syncIssues.$inferSelect)['kind'];
  title: string;
  year: number | null;
  episodes: string[];
}

/** A staged Show is handled once matched (or not) and its history read. */
const HANDLED = sql`(${traktImportShows.match} <> 'pending' and ${traktImportShows.historyPage} is null)`;

/**
 * SQL for the Episodes a confirm would add (or lower the first watched date
 * of): each matched staged Show's Trakt Episodes joined with the Catalog by
 * season and number, regular seasons only (Trakt's Specials are numbered
 * differently from the Catalog's, CONTEXT.md "Special"). ?1 is the UserId.
 */
const IMPORTED_EPISODES = `
  select e.id as episode_id, min(j.value ->> 'w') as first_watched_at
  from trakt_import_shows s
  join json_each(s.watched) j
  join episodes e on e.show_id = s.show_id and e.season = (j.value ->> 's')
    and e.number = (j.value ->> 'n') and e.is_special = 0
  where s.user_id = ?1 and s.match = 'matched' and (j.value ->> 's') > 0
  group by e.id`;

/**
 * SQL for the app's Watched, regular Episodes that the staged Trakt set
 * lacks: what a first confirm queues for Trakt, unless the Episode already
 * has an outbox item. ?1 is the UserId.
 */
const APP_MARKS_TRAKT_LACKS = `
  select ws.episode_id, coalesce(ws.first_watched_at, ws.changed_at) as watched_at
  from watch_states ws
  join episodes e on e.id = ws.episode_id
  where ws.user_id = ?1 and ws.watched = 1 and e.is_special = 0
    and not exists (select 1 from trakt_import_shows s join json_each(s.watched) j
      where s.user_id = ?1 and s.match = 'matched' and s.show_id = e.show_id
        and (j.value ->> 's') = e.season and (j.value ->> 'n') = e.number)
    and not exists (select 1 from trakt_outbox o
      where o.user_id = ?1 and o.episode_id = ws.episode_id)`;

/** Matched staged Episodes with no Catalog Episode, per staged Show. ?1 is the UserId. */
const UNMATCHED_EPISODES = `
  select s.trakt_show_id, s.title, s.year,
    json_group_array((j.value ->> 's') || 'x' || (j.value ->> 'n')) as episodes
  from trakt_import_shows s
  join json_each(s.watched) j
  where s.user_id = ?1 and s.match = 'matched'
    and ((j.value ->> 's') = 0 or not exists (select 1 from episodes e
      where e.show_id = s.show_id and e.season = (j.value ->> 's')
        and e.number = (j.value ->> 'n') and e.is_special = 0))
  group by s.trakt_show_id`;

/** Failed units in a row after which a staged Show is settled (recordShowFailure). */
export const MAX_SHOW_ATTEMPTS = 3;
/** A Show settled by MAX_SHOW_ATTEMPTS has been failing at least this long. */
export const MIN_FAILING_MS = 60 * 60 * 1000;
/**
 * When every Show left unhandled has been failing this long (the last one
 * left, or several that all keep failing), they are settled without that
 * evidence.
 */
export const SETTLE_AFTER_MS = 24 * 60 * 60 * 1000;
/** A gap this long in the import's units starts every failing Show's run again (`failing_since`). */
export const FAILURE_GAP_MS = 60 * 60 * 1000;
/** Other Shows' units that succeed before a failed Show is tried again. */
export const RETRY_AFTER_UNITS = 2;

/** SQL: the User's (?1) import that started at `startedAt` is still `running`. */
const running = (startedAt: number) =>
  `exists (select 1 from trakt_imports where user_id = ?1 and status = 'running'
    and started_at = ${Math.trunc(startedAt)})`;

/** The User's import is `ready`: every statement of a confirm checks it. */
const READY = `exists (select 1 from trakt_imports where user_id = ?1 and status = 'ready')`;

/**
 * A User's Trakt import (spec FR-61, ADR 0007): the import row, its staged
 * Shows, the preview, confirm and cancel, and the "Sin coincidencia" list.
 * Every method is scoped by `userId`.
 */
export function traktImportRepository(db: Db) {
  const d1 = db.$client;

  return {
    async get(userId: UserId): Promise<TraktImport | undefined> {
      const [row] = await db.select().from(traktImports).where(eq(traktImports.userId, userId));
      return row;
    },

    /**
     * Starts an import. Without `replace` (a first link, or an account
     * linked before imports existed) it does nothing if the User already has
     * an import row of any status. With it (Re-import) it replaces a
     * finished one (`confirmed`, `cancelled`, `failed`), never one `running`
     * or `ready`. Answers whether it started one.
     */
    async start(
      userId: UserId,
      kind: TraktImport['kind'],
      now: number,
      replace = false,
    ): Promise<boolean> {
      const [, inserted] = await d1.batch([
        // Leftovers of an earlier import (none normally: confirm and cancel delete them).
        d1
          .prepare(
            `delete from trakt_import_shows where user_id = ?1 and not exists
               (select 1 from trakt_imports where user_id = ?1 and status in ('running', 'ready'))`,
          )
          .bind(userId),
        // Only for a linked account: an unlink meanwhile starts nothing.
        d1
          .prepare(
            `insert into trakt_imports (user_id, kind, status, started_at)
             select ?1, ?2, 'running', ?3 where exists
               (select 1 from trakt_accounts where user_id = ?1)
             on conflict (user_id) do ${
               replace
                 ? `update set kind = excluded.kind, status = 'running', cursor = null,
                      pass_activities_at = null, pass_item_count = null, shows_total = 0,
                      shows_done = 0, started_at = excluded.started_at, ready_at = null, units_ok = 0,
                      last_unit_at = null
                    where trakt_imports.status not in ('running', 'ready')`
                 : 'nothing'
             }
             returning user_id`,
          )
          .bind(userId, kind, now),
      ]);
      const rows = inserted!.results;
      return rows.length > 0;
    },

    /**
     * Stores one page of Trakt's watched Shows and the next cursor, as one
     * query-per-statement batch with the Shows sent as one JSON parameter
     * (D1 binds at most 100 parameters per query). The first page also
     * clears what an earlier listing staged and records the read guard
     * (episode activity and item count). Like every write of the step, it
     * applies only while the import that `startedAt` names is `running`: a
     * cancel, a new import or an unlink meanwhile makes it a no-op.
     */
    async saveListPage(
      userId: UserId,
      startedAt: number,
      input: {
        first: { activityAt: string | null; itemCount: number | null } | null;
        shows: StagedInput[];
        next: ImportCursor;
      },
    ): Promise<void> {
      const guard = running(startedAt);
      const statements = [];
      if (input.first) {
        statements.push(
          d1.prepare(`delete from trakt_import_shows where user_id = ?1 and ${guard}`).bind(userId),
        );
      }
      if (input.shows.length > 0) {
        statements.push(
          d1
            .prepare(
              `insert into trakt_import_shows
                 (user_id, trakt_show_id, title, year, external_ids, watched, match)
               select ?1, j.value ->> 'id', j.value ->> 'title', j.value ->> 'year',
                 json(j.value -> 'ids'), json(j.value -> 'watched'), 'pending'
               from json_each(?2) j where ${guard}
               on conflict (user_id, trakt_show_id) do update set
                 title = excluded.title, year = excluded.year,
                 external_ids = excluded.external_ids, watched = excluded.watched`,
            )
            .bind(
              userId,
              JSON.stringify(
                input.shows.map((s) => ({
                  id: s.traktShowId,
                  title: s.title,
                  year: s.year,
                  ids: s.externalIds,
                  watched: s.watched,
                })),
              ),
            ),
        );
      }
      statements.push(
        d1
          .prepare(
            `update trakt_imports set cursor = ?2,
               pass_activities_at = case when ?3 then ?4 else pass_activities_at end,
               pass_item_count = case when ?3 then ?5 else pass_item_count end
             where user_id = ?1 and status = 'running' and started_at = ?6`,
          )
          .bind(
            userId,
            JSON.stringify(input.next),
            input.first ? 1 : 0,
            input.first?.activityAt ?? null,
            input.first?.itemCount ?? null,
            startedAt,
          ),
      );
      await d1.batch(statements);
    },

    /** The listing is complete and checked: on to the Shows, counting them. */
    async finishListing(userId: UserId, startedAt: number): Promise<void> {
      await d1
        .prepare(
          `update trakt_imports set cursor = ?2, shows_done = 0,
             shows_total = (select count(*) from trakt_import_shows where user_id = ?1)
           where user_id = ?1 and status = 'running' and started_at = ?3`,
        )
        .bind(userId, JSON.stringify({ p: 'shows' } satisfies ImportCursor), startedAt)
        .run();
    },

    /** Trakt changed during the listing: read it again from page 1. */
    async restartListing(userId: UserId, startedAt: number): Promise<void> {
      await d1.batch([
        d1
          .prepare(`delete from trakt_import_shows where user_id = ?1 and ${running(startedAt)}`)
          .bind(userId),
        d1
          .prepare(
            `update trakt_imports set cursor = null, pass_activities_at = null,
               pass_item_count = null
             where user_id = ?1 and status = 'running' and started_at = ?2`,
          )
          .bind(userId, startedAt),
      ]);
    },

    /**
     * The next staged Show not yet handled. A Show that failed waits until
     * RETRY_AFTER_UNITS other units have succeeded, then goes first; when
     * every Show left has failed (an outage), they take turns by when each
     * last failed, so no failing Show blocks the others. Otherwise by
     * Trakt id.
     */
    async nextShow(userId: UserId): Promise<StagedShow | undefined> {
      const unitsOk = sql`(select ${traktImports.unitsOk} from ${traktImports} where ${traktImports.userId} = ${userId})`;
      const [row] = await db
        .select()
        .from(traktImportShows)
        .where(and(eq(traktImportShows.userId, userId), sql`not ${HANDLED}`))
        .orderBy(
          sql`coalesce(${traktImportShows.failedAtUnits} + ${RETRY_AFTER_UNITS}, ${unitsOk})`,
          sql`${traktImportShows.lastFailedAt} is null`,
          traktImportShows.lastFailedAt,
          traktImportShows.traktShowId,
        )
        .limit(1);
      return row;
    },

    /**
     * Records a Show's match: `showId` (the Catalog Show, its Trakt id
     * stored on it) or null for no match. A matched Show then has its
     * history read from page 1.
     */
    async saveMatch(
      userId: UserId,
      startedAt: number,
      traktShowId: number,
      showId: number | null,
      now: number,
    ): Promise<void> {
      const guard = running(startedAt);
      const update = d1
        .prepare(
          `update trakt_import_shows set match = ?3, show_id = ?4, history_page = ?5, attempts = 0,
             failed_at_units = null, failing_since = null, last_failed_at = null
           where user_id = ?1 and trakt_show_id = ?2 and ${guard}`,
        )
        .bind(
          userId,
          traktShowId,
          showId === null ? 'not_matched' : 'matched',
          showId,
          showId === null ? null : 1,
        );
      const statements = [
        restartRunsAfterGap(userId, startedAt, now),
        update,
        countDone(userId, startedAt, now, true),
      ];
      if (showId !== null) {
        // Shared Catalog data: the Show's Trakt id, for pull and reconcile later;
        // only for a Show staged in this User's own running import.
        statements.unshift(
          d1
            .prepare(
              `update shows set trakt_id = ?2 where id = ?3 and ${guard}
                 and exists (select 1 from trakt_import_shows
                   where user_id = ?1 and trakt_show_id = ?2)`,
            )
            .bind(userId, traktShowId, showId),
        );
      }
      await d1.batch(statements);
    },

    /**
     * Records a failed unit (match or history page) of a staged Show. A
     * failure counts against the Show only if another Show's unit succeeded
     * since its previous one: during an outage (TVmaze or Trakt down, every
     * Show failing) nothing is counted. On a third counted failure, once it
     * has been failing for MIN_FAILING_MS, the Show is settled, so one Show
     * the Catalog or Trakt keeps failing for cannot stall the import: a
     * pending match becomes not matched; a history read stops, keeping the
     * watched list's dates. When every Show left unhandled has been failing
     * for SETTLE_AFTER_MS (no other Show can succeed meanwhile: the last one
     * left, or several that all keep failing, as in an outage that long), it
     * is settled without that evidence. An outage shorter than a day settles
     * nothing else: only a Show with two counted failures and another Show's
     * success after the second, whose first failure in the outage (an hour
     * or more into its run) is its third counted one. A gap of over FAILURE_GAP_MS in the
     * import's units (`last_unit_at`: say, days with the link broken)
     * starts every failing Show's run again. A failed Show waits its turn
     * (`nextShow`). Answers whether it settled the Show.
     */
    async recordShowFailure(
      userId: UserId,
      startedAt: number,
      traktShowId: number,
      now: number,
    ): Promise<boolean> {
      const guard = running(startedAt);
      const unitsOk = `(select units_ok from trakt_imports where user_id = ?1)`;
      const unhandled = `(match = 'pending' or history_page is not null)`;
      const [, settled] = await d1.batch([
        restartRunsAfterGap(userId, startedAt, now),
        // Settling reads the row as it was before this failure.
        d1
          .prepare(
            `update trakt_import_shows set attempts = 0,
               match = case when match = 'pending' then 'not_matched' else match end,
               show_id = case when match = 'pending' then null else show_id end,
               history_page = null, failed_at_units = null, failing_since = null,
               last_failed_at = null
             where user_id = ?1 and trakt_show_id = ?2 and ${unhandled} and ${guard}
               and ((attempts + 1 >= ?3
                   and (failed_at_units is null or failed_at_units < ${unitsOk})
                   and coalesce(failing_since, ?6) <= ?5)
                 or (coalesce(failing_since, ?6) <= ?4 and not exists (
                   select 1 from trakt_import_shows o where o.user_id = ?1
                     and o.trakt_show_id <> ?2
                     and (o.match = 'pending' or o.history_page is not null)
                     and (o.failing_since is null or o.failing_since > ?4))))
             returning trakt_show_id`,
          )
          .bind(
            userId,
            traktShowId,
            MAX_SHOW_ATTEMPTS,
            now - SETTLE_AFTER_MS,
            now - MIN_FAILING_MS,
            now,
          ),
        d1
          .prepare(
            `update trakt_import_shows set
               attempts = case when failed_at_units is null or failed_at_units < ${unitsOk}
                 then attempts + 1 else attempts end,
               failed_at_units = ${unitsOk},
               failing_since = coalesce(failing_since, ?3),
               last_failed_at = ?3
             where user_id = ?1 and trakt_show_id = ?2 and ${unhandled} and ${guard}`,
          )
          .bind(userId, traktShowId, now),
        countDone(userId, startedAt, now),
      ]);
      return (settled?.results.length ?? 0) > 0;
    },

    /** Stores a Show's watched Episodes after a history page, and the next page (null: done). */
    async saveHistory(
      userId: UserId,
      startedAt: number,
      traktShowId: number,
      watched: StagedEpisode[],
      nextPage: number | null,
      now: number,
    ): Promise<void> {
      await d1.batch([
        restartRunsAfterGap(userId, startedAt, now),
        d1
          .prepare(
            `update trakt_import_shows set watched = json(?3), history_page = ?4, attempts = 0,
             failed_at_units = null, failing_since = null, last_failed_at = null
             where user_id = ?1 and trakt_show_id = ?2 and ${running(startedAt)}`,
          )
          .bind(userId, traktShowId, JSON.stringify(watched), nextPage),
        countDone(userId, startedAt, now, true),
      ]);
    },

    /** Every Show handled: the preview is ready. Only from the Shows phase. */
    async markReady(userId: UserId, startedAt: number, now: number): Promise<void> {
      await d1
        .prepare(
          `update trakt_imports set status = 'ready', ready_at = ?2, cursor = null,
             shows_done = shows_total
           where user_id = ?1 and status = 'running' and started_at = ?3 and cursor = ?4`,
        )
        .bind(userId, now, startedAt, JSON.stringify({ p: 'shows' } satisfies ImportCursor))
        .run();
    },

    /** The preview of a `ready` import (spec FR-61); nothing is changed by it. */
    async preview(userId: UserId): Promise<ImportPreview> {
      const [matched, notMatched, unmatchedEpisodes, toSend] = await d1.batch([
        d1
          .prepare(
            `select sh.id as showId, sh.name as name, sh.poster_url as posterUrl,
               count(i.episode_id) as episodes,
               count(case when i.episode_id is not null and ws.episode_id is null then 1 end)
                 as newEpisodes,
               exists (select 1 from tracked_shows t
                 where t.user_id = ?1 and t.show_id = sh.id) as tracked
             from trakt_import_shows s
             join shows sh on sh.id = s.show_id
             left join episodes e on e.show_id = s.show_id
             left join (${IMPORTED_EPISODES}) i on i.episode_id = e.id
             left join watch_states ws on ws.user_id = ?1 and ws.episode_id = i.episode_id
             where s.user_id = ?1 and s.match = 'matched'
             group by sh.id
             order by sh.name collate nocase`,
          )
          .bind(userId),
        d1
          .prepare(
            `select title, year from trakt_import_shows
             where user_id = ?1 and match = 'not_matched' order by title collate nocase`,
          )
          .bind(userId),
        d1
          .prepare(
            `select coalesce(sum(json_array_length(episodes)), 0) as n from (${UNMATCHED_EPISODES})`,
          )
          .bind(userId),
        d1
          .prepare(
            `select count(*) as n from (${APP_MARKS_TRAKT_LACKS})
             where exists (select 1 from trakt_accounts
               where user_id = ?1 and sync_started_at is null)`,
          )
          .bind(userId),
      ]);
      return {
        matched: (matched!.results as ImportPreview['matched']).map((m) => ({
          ...m,
          tracked: Boolean(m.tracked),
        })),
        notMatched: notMatched!.results as ImportPreview['notMatched'],
        episodesNotMatched: Number((unmatchedEpisodes!.results[0] as { n: number }).n),
        toSend: Number((toSend!.results[0] as { n: number }).n),
      };
    },

    /**
     * Confirms a `ready` import (spec FR-61, ADR 0007), as one D1 batch in
     * which every statement checks the import is still `ready`, so a second
     * confirm does nothing:
     * - adds matched Shows not tracked yet, as Watching;
     * - adds Watch States (Watched, source `import`) for Episodes with none,
     *   and lowers an existing one's first watched date to Trakt's earlier
     *   one; never changes an existing Show Status or watched state;
     * - on the first confirm only (`sync_started_at` null), queues outbox
     *   `add`s for the app's marks that Trakt lacks, and starts sync: pull
     *   from the import's start, the confirm counted as the last reconcile;
     * - records what had no match in `sync_issues`, resolving earlier rows
     *   this import no longer reports;
     * - deletes the staged rows and marks the import `confirmed`.
     * Answers whether it confirmed.
     */
    async confirm(userId: UserId, now: number): Promise<boolean> {
      const results = await d1.batch([
        d1
          .prepare(
            `insert into tracked_shows (user_id, show_id, status, added_at, status_changed_at)
             select distinct ?1, show_id, 'watching', ?2, ?2 from trakt_import_shows
             where user_id = ?1 and match = 'matched' and show_id is not null and ${READY}
             on conflict do nothing`,
          )
          .bind(userId, now),
        // Before the import's own marks exist (they are in the Trakt set anyway).
        d1
          .prepare(
            `insert into trakt_outbox
               (user_id, episode_id, action, changed_at, watched_at, status, attempts, next_attempt_at)
             select ?1, episode_id, 'add', ?2, watched_at, 'pending', 0, ?2
             from (${APP_MARKS_TRAKT_LACKS})
             where ${READY} and exists (select 1 from trakt_accounts
               where user_id = ?1 and sync_started_at is null)`,
          )
          .bind(userId, now),
        d1
          .prepare(
            `insert into watch_states
               (user_id, episode_id, watched, first_watched_at, changed_at, source)
             select ?1, episode_id, 1, first_watched_at, ?2, 'import'
             from (${IMPORTED_EPISODES}) where ${READY}
             on conflict (user_id, episode_id) do update set first_watched_at =
               case
                 when excluded.first_watched_at is null then watch_states.first_watched_at
                 when watch_states.first_watched_at is null then excluded.first_watched_at
                 else min(watch_states.first_watched_at, excluded.first_watched_at)
               end`,
          )
          .bind(userId, now),
        d1
          .prepare(
            `update sync_issues set resolved_at = ?2
             where user_id = ?1 and resolved_at is null and ${READY}`,
          )
          .bind(userId, now),
        d1
          .prepare(
            `insert into sync_issues (user_id, kind, external_ref, details, created_at)
             select ?1, 'show_not_matched', json_object('trakt', trakt_show_id),
               json_object('title', title, 'year', year), ?2
             from trakt_import_shows
             where user_id = ?1 and match = 'not_matched' and ${READY}
             on conflict (user_id, kind, external_ref) do update set
               details = excluded.details, resolved_at = null`,
          )
          .bind(userId, now),
        d1
          .prepare(
            `insert into sync_issues (user_id, kind, external_ref, details, created_at)
             select ?1, 'episode_not_matched', json_object('trakt', trakt_show_id),
               json_object('title', title, 'year', year, 'episodes', json(episodes)), ?2
             from (${UNMATCHED_EPISODES}) where ${READY}
             on conflict (user_id, kind, external_ref) do update set
               details = excluded.details, resolved_at = null`,
          )
          .bind(userId, now),
        // SET reads the row as it was, so each case sees sync_started_at before this update.
        d1
          .prepare(
            `update trakt_accounts set
               sync_started_at = coalesce(sync_started_at, ?2),
               history_cursor = case when sync_started_at is null
                 then (select started_at from trakt_imports where user_id = ?1)
                 else history_cursor end,
               last_reconcile_at = case when sync_started_at is null
                 then ?2 else last_reconcile_at end
             where user_id = ?1 and ${READY}`,
          )
          .bind(userId, now),
        d1.prepare(`delete from trakt_import_shows where user_id = ?1 and ${READY}`).bind(userId),
        d1
          .prepare(
            `update trakt_imports set status = 'confirmed', cursor = null
             where user_id = ?1 and status = 'ready'`,
          )
          .bind(userId),
      ]);
      return (results.at(-1)?.meta.changes ?? 0) > 0;
    },

    /** Cancels a `running` or `ready` import; nothing it read is kept. */
    async cancel(userId: UserId): Promise<boolean> {
      const [, rows] = await db.batch([
        db.delete(traktImportShows).where(
          and(
            eq(traktImportShows.userId, userId),
            sql`exists (select 1 from trakt_imports where user_id = ${userId}
                and status in ('running', 'ready'))`,
          ),
        ),
        db
          .update(traktImports)
          .set({ status: 'cancelled', cursor: null })
          .where(
            and(
              eq(traktImports.userId, userId),
              sql`${traktImports.status} in ('running', 'ready')`,
            ),
          )
          .returning({ userId: traktImports.userId }),
      ]);
      return rows.length > 0;
    },

    /** Unresolved "Sin coincidencia" rows, Shows first. */
    async issues(userId: UserId): Promise<SyncIssue[]> {
      const rows = await db
        .select({ kind: syncIssues.kind, details: syncIssues.details })
        .from(syncIssues)
        .where(and(eq(syncIssues.userId, userId), sql`${syncIssues.resolvedAt} is null`))
        .orderBy(
          sql`${syncIssues.kind} desc`,
          sql`${syncIssues.details} ->> 'title' collate nocase`,
        );
      return rows.map((r) => ({
        kind: r.kind,
        title: r.details.title,
        year: r.details.year ?? null,
        episodes: r.details.episodes ?? [],
      }));
    },
  };

  /** Recounts the handled Shows, for the progress shown in Ajustes; counts a succeeded unit. */
  /**
   * After a gap of over FAILURE_GAP_MS with no Show unit run (or none since
   * `last_unit_at` exists), every failing Show's run starts again. Runs in
   * every unit's batch, before `countDone` moves `last_unit_at`, whether the
   * unit succeeds or fails.
   */
  function restartRunsAfterGap(userId: UserId, startedAt: number, now: number) {
    return d1
      .prepare(
        `update trakt_import_shows set failing_since = ?2
         where user_id = ?1 and failing_since is not null and ${running(startedAt)}
           and coalesce((select last_unit_at from trakt_imports where user_id = ?1), 0) < ?2 - ?3`,
      )
      .bind(userId, now, FAILURE_GAP_MS);
  }

  function countDone(userId: UserId, startedAt: number, now: number, succeeded = false) {
    return d1
      .prepare(
        `update trakt_imports set shows_done = (select count(*) from trakt_import_shows
           where user_id = ?1 and match <> 'pending' and history_page is null),
           last_unit_at = ?3${succeeded ? ', units_ok = units_ok + 1' : ''}
         where user_id = ?1 and status = 'running' and started_at = ?2`,
      )
      .bind(userId, startedAt, now);
  }
}

export type TraktImportRepository = ReturnType<typeof traktImportRepository>;
