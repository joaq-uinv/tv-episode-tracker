import { gte, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { jobState } from '../db/schema';

/** A step's failures in a row that make the Owner a `system` alert (spec FR-71). */
export const SELF_ALERT_AFTER = 3;
/** At most one `system` alert an hour per job (spec FR-71). */
export const SELF_ALERT_EVERY_MS = 60 * 60_000;

/**
 * The dispatcher's `job_state` rows (architecture §8): one per step, plus the
 * lock row. Operational data: no owner, no UserId.
 */
export function jobStateRepository(db: Db) {
  return {
    async load(jobs: string[]) {
      if (jobs.length === 0) return [];
      return db.select().from(jobState).where(inArray(jobState.job, jobs));
    },

    /**
     * Takes the lock row unless another tick holds an unexpired lease
     * (a lease equal to `now` has expired).
     */
    async acquireLock(lockKey: string, lease: string, now: number): Promise<boolean> {
      const res = await db.run(sql`
        insert into job_state (job, cursor) values (${lockKey}, ${lease})
        on conflict (job) do update set cursor = excluded.cursor
        where job_state.cursor is null or cast(job_state.cursor as integer) <= ${now}`);
      return res.meta.changes === 1;
    },

    /** Releases the lock only if it still holds this lease. */
    async releaseLock(lockKey: string, lease: string): Promise<void> {
      await db.run(
        sql`update job_state set cursor = null where job = ${lockKey} and cursor = ${lease}`,
      );
    },

    /**
     * Records a step's outcome, only while the lock still holds this lease:
     * a tick that outlived its lease must not overwrite a newer tick's
     * progress. `lastSuccessAt` null keeps the stored value. Returns false if
     * the lease is gone.
     *
     * From the step's SELF_ALERT_AFTER-th failure in a row, the same D1 batch
     * (one query) also queues a `system` alert for the Owner (spec FR-71),
     * at most once an hour per job (`last_self_alert_at`), and none while
     * one is pending: that one lists every failing job when it is sent. An
     * Owner with no Linked Chat gets none (Healthchecks still reports it).
     */
    async saveStep(
      lockKey: string,
      lease: string,
      job: string,
      s: {
        cursor: string | null;
        passStartedAt: number | null;
        consecutiveFailures: number;
        lastError: string | null;
        lastSuccessAt: number | null;
      },
      now: number,
    ): Promise<boolean> {
      const saveSql = `
        insert into job_state
          (job, cursor, pass_started_at, consecutive_failures, last_error, last_success_at)
        select ?1, ?2, ?3, ?4, ?5, ?6
        where exists (select 1 from job_state where job = ?7 and cursor = ?8)
        on conflict (job) do update set
          cursor = excluded.cursor,
          pass_started_at = excluded.pass_started_at,
          consecutive_failures = excluded.consecutive_failures,
          last_error = excluded.last_error,
          last_success_at = coalesce(excluded.last_success_at, job_state.last_success_at)`;
      const d1 = db.$client;
      const save = d1
        .prepare(saveSql)
        .bind(
          job,
          s.cursor,
          s.passStartedAt,
          s.consecutiveFailures,
          s.lastError,
          s.lastSuccessAt,
          lockKey,
          lease,
        );
      if (s.consecutiveFailures < SELF_ALERT_AFTER) {
        return (await save.run()).meta.changes === 1;
      }
      // ?1 job, ?2 now, ?3 the latest earlier alert time still due, ?4 lock key, ?5 lease.
      const due = `(last_self_alert_at is null or last_self_alert_at <= ?3)`;
      const locked = `exists (select 1 from job_state where job = ?4 and cursor = ?5)`;
      const args = [job, now, now - SELF_ALERT_EVERY_MS, lockKey, lease];
      const [saved] = await d1.batch([
        save,
        d1
          .prepare(
            `insert into alerts (user_id, kind, deliver_after, created_at)
             select o.id, 'system', ?2, ?2
             from users o
             where o.id = (select id from users order by created_at, id limit 1)
               and ${locked}
               and exists (select 1 from telegram_links l where l.user_id = o.id)
               and exists (select 1 from job_state where job = ?1 and ${due})
               and not exists (select 1 from alerts a
                 where a.user_id = o.id and a.kind = 'system' and a.status = 'pending')`,
          )
          .bind(...args),
        d1
          .prepare(
            `update job_state set last_self_alert_at = ?2
             where job = ?1 and ${due} and ${locked}`,
          )
          .bind(...args),
      ]);
      return saved!.meta.changes === 1;
    },

    /**
     * The jobs failing SELF_ALERT_AFTER times or more in a row, for the
     * `system` alert's text (operational data, no User's).
     */
    async failing(): Promise<{ job: string; failures: number; lastError: string | null }[]> {
      return db
        .select({
          job: jobState.job,
          failures: jobState.consecutiveFailures,
          lastError: jobState.lastError,
        })
        .from(jobState)
        .where(gte(jobState.consecutiveFailures, SELF_ALERT_AFTER))
        .orderBy(jobState.job);
    },
  };
}
