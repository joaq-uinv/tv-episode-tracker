/** A User's relationship to a Tracked Show (see CONTEXT.md, "Show Status"). */
export const SHOW_STATUSES = ['watching', 'plan_to_watch', 'paused', 'dropped'] as const;

// No Zod in this package: it keeps the client's bundle small and the
// scheduler's imports light. The API builds its schema from SHOW_STATUSES.
export type ShowStatus = (typeof SHOW_STATUSES)[number];

/** Only Watching shows produce New Episode Alerts and count towards the Backlog. */
export function isAlertable(status: ShowStatus): boolean {
  return status === 'watching';
}
