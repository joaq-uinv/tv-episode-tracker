/**
 * The scheduler's jobs in priority order (architecture §8), with their
 * Spanish names for the Owner's "system problem" message (FR-71) and
 * Ajustes → Estado del sistema (FR-72). The worker checks this list against
 * its steps.
 */
export const JOBS = [
  { job: 'deliverAlerts', label: 'Envío de avisos' },
  { job: 'detectAired', label: 'Detección de estrenos' },
  { job: 'detectPostponed', label: 'Detección de postergaciones' },
  { job: 'catalogRefresh', label: 'Actualización del catálogo' },
  { job: 'traktImport', label: 'Importación de Trakt' },
  { job: 'weeklyDigest', label: 'Resumen semanal' },
  { job: 'housekeeping', label: 'Limpieza' },
] as const;

/** A job's Spanish name, or its own name for one not in JOBS. */
export function jobLabel(job: string): string {
  return JOBS.find((j) => j.job === job)?.label ?? job;
}
