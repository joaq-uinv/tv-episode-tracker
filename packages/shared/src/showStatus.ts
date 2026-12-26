/** A User's relationship to a Tracked Show (see CONTEXT.md, "Show Status"). */
export const SHOW_STATUSES = ['watching', 'plan_to_watch', 'paused', 'dropped'] as const;

// No Zod in this package: the scheduler imports it, and a cold tick would
// evaluate Zod (architecture §8). The API builds its schema from SHOW_STATUSES.
export type ShowStatus = (typeof SHOW_STATUSES)[number];

/** Only Watching shows produce New Episode Alerts and count towards the Backlog. */
export function isAlertable(status: ShowStatus): boolean {
  return status === 'watching';
}
