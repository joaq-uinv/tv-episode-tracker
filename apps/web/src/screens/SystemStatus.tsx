import { jobLabel } from '@tet/shared';
import { useState } from 'react';
import { useMe, useSystemStatus } from '../api/hooks';
import type { JobStatus } from '../api/types';
import { LoadError, Loading } from '../components/States';
import { relativePast } from '../lib/format';

const yesNo = (on: boolean) => (on ? 'Configurado' : 'Sin configurar');

/**
 * Ajustes → Estado del sistema (design §3.5, spec FR-72), shown to the
 * Owner only (`/me`'s isOwner): when each scheduled job's last complete pass
 * started, which ones keep
 * failing and why, and the instance's own wiring. Trakt's last sync and the
 * outbox join it in Phase 2.
 */
export function SystemStatus() {
  const me = useMe();
  const isOwner = me.data?.isOwner === true;
  const status = useSystemStatus(isOwner);
  const [now] = useState(() => Date.now());
  if (!isOwner || status.data === null) return null;
  return (
    <section className="group" aria-labelledby="sistema">
      <h2 id="sistema" className="section-title">
        Estado del sistema
      </h2>
      {status.isPending ? (
        <Loading />
      ) : status.isError ? (
        <LoadError error={status.error} retry={() => void status.refetch()} />
      ) : (
        <div className="stack">
          <dl className="facts">
            {status.data.jobs.map((j) => (
              <JobFact key={j.job} job={j} now={now} />
            ))}
          </dl>
          <dl className="facts">
            <dt>Avisos en cola</dt>
            <dd>{status.data.pendingAlerts}</dd>
            <dt>Bot de Telegram</dt>
            <dd>{yesNo(status.data.botConfigured)}</dd>
            <dt>Healthchecks</dt>
            <dd>{yesNo(status.data.healthcheckConfigured)}</dd>
          </dl>
        </div>
      )}
    </section>
  );
}

function JobFact({ job, now }: { job: JobStatus; now: number }) {
  const last = job.lastSuccessAt === null ? 'nunca' : relativePast(job.lastSuccessAt, now);
  return (
    <>
      <dt>{jobLabel(job.job)}</dt>
      <dd>
        <span>{`Última pasada completa: ${last}`}</span>
        {job.consecutiveFailures > 0 && (
          <>
            <br />
            <span className="error">
              {job.consecutiveFailures === 1
                ? 'Falló la última vez'
                : `Falló ${job.consecutiveFailures} veces seguidas`}
            </span>
            {job.lastError && (
              <>
                <br />
                <span className="muted">{job.lastError}</span>
              </>
            )}
          </>
        )}
      </dd>
    </>
  );
}
