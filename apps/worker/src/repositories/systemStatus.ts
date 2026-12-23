import { JOBS } from '@tet/shared';
import { inArray } from 'drizzle-orm';
import type { Db } from '../db/client';
import { jobState } from '../db/schema';

export interface JobStatus {
  job: string;
  /** When the last completed pass started; null: never. */
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  /** Stored redacted (architecture §8); null when the last run had none. */
  lastError: string | null;
}

/**
 * Ajustes → Estado del sistema (spec FR-72), read-only: each scheduled job's
 * `job_state` row, in priority order. Operational data, no User's; the
 * route shows it to the Owner only.
 */
export function systemStatusRepository(db: Db) {
  return {
    async jobs(): Promise<JobStatus[]> {
      const names = JOBS.map((j) => j.job);
      const rows = await db
        .select({
          job: jobState.job,
          lastSuccessAt: jobState.lastSuccessAt,
          consecutiveFailures: jobState.consecutiveFailures,
          lastError: jobState.lastError,
        })
        .from(jobState)
        .where(inArray(jobState.job, names));
      const byJob = new Map(rows.map((r) => [r.job, r]));
      return names.map(
        (job) =>
          byJob.get(job) ?? { job, lastSuccessAt: null, consecutiveFailures: 0, lastError: null },
      );
    },
  };
}
