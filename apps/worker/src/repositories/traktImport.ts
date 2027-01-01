import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { shows, syncIssues, traktImports, traktImportShows } from '../db/schema';
import type { UserId } from './userId';

export type TraktImport = typeof traktImports.$inferSelect;
export type StagedShow = typeof traktImportShows.$inferSelect;
export type StagedEpisode = StagedShow['watched'][number];

/** The step's place in an import, stored as JSON in `trakt_imports.cursor`. */
export type ImportCursor = { p: 'list'; page: number } | { p: 'shows' };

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
      const values = {
        userId,
        kind,
        status: 'running' as const,
        cursor: null,
        passActivitiesAt: null,
        passItemCount: null,
        showsTotal: 0,
        showsDone: 0,
        startedAt: now,
        readyAt: null,
      };
      const insert = db.insert(traktImports).values(values);
      const [, rows] = await db.batch([
        // Leftovers of an earlier import (none normally: confirm and cancel delete them).
        db.delete(traktImportShows).where(
          and(
            eq(traktImportShows.userId, userId),
            sql`not exists (select 1 from trakt_imports where user_id = ${userId}
                and status in ('running', 'ready'))`,
          ),
        ),
        replace
          ? insert
              .onConflictDoUpdate({
                target: traktImports.userId,
                set: values,
                setWhere: sql`${traktImports.status} not in ('running', 'ready')`,
              })
              .returning({ userId: traktImports.userId })
          : insert.onConflictDoNothing().returning({ userId: traktImports.userId }),
      ]);
      return rows.length > 0;
    },

    /**
     * Stores one page of Trakt's watched Shows and the next cursor. The
     * first page also clears what an earlier listing staged and records the
     * read guard (episode activity and item count).
     */
    async saveListPage(
      userId: UserId,
      input: {
        first: { activityAt: string | null; itemCount: number | null } | null;
        shows: StagedInput[];
        next: ImportCursor;
      },
    ): Promise<void> {
      const running = and(eq(traktImports.userId, userId), eq(traktImports.status, 'running'));
      const statements = [];
      if (input.first) {
        statements.push(db.delete(traktImportShows).where(eq(traktImportShows.userId, userId)));
      }
      if (input.shows.length > 0) {
        statements.push(
          db
            .insert(traktImportShows)
            .values(input.shows.map((s) => ({ userId, ...s, match: 'pending' as const })))
            // A Show seen again (it moved between pages) keeps one row.
            .onConflictDoUpdate({
              target: [traktImportShows.userId, traktImportShows.traktShowId],
              set: {
                title: sql`excluded.title`,
                year: sql`excluded.year`,
                externalIds: sql`excluded.external_ids`,
                watched: sql`excluded.watched`,
              },
            }),
        );
      }
      statements.push(
        db
          .update(traktImports)
          .set({
            cursor: JSON.stringify(input.next),
            ...(input.first
              ? { passActivitiesAt: input.first.activityAt, passItemCount: input.first.itemCount }
              : {}),
          })
          .where(running),
      );
      await db.batch(statements as [(typeof statements)[number], ...typeof statements]);
    },

    /** The listing is complete: on to the Shows, counting them. */
    async finishListing(userId: UserId): Promise<void> {
      await db
        .update(traktImports)
        .set({
          cursor: JSON.stringify({ p: 'shows' } satisfies ImportCursor),
          showsTotal: sql`(select count(*) from trakt_import_shows where user_id = ${userId})`,
          showsDone: 0,
        })
        .where(and(eq(traktImports.userId, userId), eq(traktImports.status, 'running')));
    },

    /** Trakt changed during the listing: read it again from page 1. */
    async restartListing(userId: UserId): Promise<void> {
      await db.batch([
        db.delete(traktImportShows).where(eq(traktImportShows.userId, userId)),
        db
          .update(traktImports)
          .set({ cursor: null, passActivitiesAt: null, passItemCount: null })
          .where(and(eq(traktImports.userId, userId), eq(traktImports.status, 'running'))),
      ]);
    },

    /** The next staged Show not yet handled, by Trakt id. */
    async nextShow(userId: UserId): Promise<StagedShow | undefined> {
      const [row] = await db
        .select()
        .from(traktImportShows)
        .where(and(eq(traktImportShows.userId, userId), sql`not ${HANDLED}`))
        .orderBy(traktImportShows.traktShowId)
        .limit(1);
      return row;
    },

    /**
     * Records a Show's match: `showId` (the Catalog Show, its Trakt id
     * stored on it) or null for no match. A matched Show then has its
     * history read from page 1.
     */
    async saveMatch(userId: UserId, traktShowId: number, showId: number | null): Promise<void> {
      const staged = and(
        eq(traktImportShows.userId, userId),
        eq(traktImportShows.traktShowId, traktShowId),
      );
      const update = db
        .update(traktImportShows)
        .set(
          showId === null
            ? { match: 'not_matched' as const, showId: null, historyPage: null }
            : { match: 'matched' as const, showId, historyPage: 1 },
        )
        .where(staged);
      if (showId === null) {
        await db.batch([update, countDone(userId)]);
      } else {
        await db.batch([
          // Shared Catalog data: the Show's Trakt id, for pull and reconcile later.
          db
            .update(shows)
            .set({ traktId: traktShowId })
            .where(
              and(
                eq(shows.id, showId),
                sql`exists (select 1 from trakt_import_shows where user_id = ${userId}
                  and trakt_show_id = ${traktShowId})`,
              ),
            ),
          update,
          countDone(userId),
        ]);
      }
    },

    /** Stores a Show's watched Episodes after a history page, and the next page (null: done). */
    async saveHistory(
      userId: UserId,
      traktShowId: number,
      watched: StagedEpisode[],
      nextPage: number | null,
    ): Promise<void> {
      await db.batch([
        db
          .update(traktImportShows)
          .set({ watched, historyPage: nextPage })
          .where(
            and(eq(traktImportShows.userId, userId), eq(traktImportShows.traktShowId, traktShowId)),
          ),
        countDone(userId),
      ]);
    },

    /** Every Show handled: the preview is ready. */
    async markReady(userId: UserId, now: number): Promise<void> {
      await db
        .update(traktImports)
        .set({
          status: 'ready',
          readyAt: now,
          cursor: null,
          showsDone: sql`${traktImports.showsTotal}`,
        })
        .where(and(eq(traktImports.userId, userId), eq(traktImports.status, 'running')));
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

  /** Recounts the handled Shows, for the progress shown in Ajustes. */
  function countDone(userId: UserId) {
    return db
      .update(traktImports)
      .set({
        showsDone: sql`(select count(*) from trakt_import_shows
          where user_id = ${userId} and match <> 'pending' and history_page is null)`,
      })
      .where(and(eq(traktImports.userId, userId), eq(traktImports.status, 'running')));
  }
}

export type TraktImportRepository = ReturnType<typeof traktImportRepository>;
