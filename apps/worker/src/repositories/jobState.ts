import { inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { jobState } from '../db/schema';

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
    ): Promise<boolean> {
      const res = await db.run(sql`
        insert into job_state
          (job, cursor, pass_started_at, consecutive_failures, last_error, last_success_at)
        select ${job}, ${s.cursor}, ${s.passStartedAt}, ${s.consecutiveFailures}, ${s.lastError},
          ${s.lastSuccessAt}
        where exists (select 1 from job_state where job = ${lockKey} and cursor = ${lease})
        on conflict (job) do update set
          cursor = excluded.cursor,
          pass_started_at = excluded.pass_started_at,
          consecutive_failures = excluded.consecutive_failures,
          last_error = excluded.last_error,
          last_success_at = coalesce(excluded.last_success_at, job_state.last_success_at)`);
      return res.meta.changes === 1;
    },
  };
}
