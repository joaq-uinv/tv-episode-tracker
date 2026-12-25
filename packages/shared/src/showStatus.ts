/** A User's relationship to a Tracked Show (see CONTEXT.md, "Show Status"). */
export const SHOW_STATUSES = ['watching', 'plan_to_watch', 'paused', 'dropped'] as const;

export type ShowStatus = (typeof SHOW_STATUSES)[number];

/**
 * Whether `value` is a Show Status. No Zod here: the scheduler imports this
 * package, and evaluating Zod on a cold tick costs CPU (architecture §8);
 * the API builds its schema from SHOW_STATUSES.
 */
export function isShowStatus(value: unknown): value is ShowStatus {
  return (SHOW_STATUSES as readonly unknown[]).includes(value);
}

/** Only Watching shows produce New Episode Alerts and count towards the Backlog. */
export function isAlertable(status: ShowStatus): boolean {
  return status === 'watching';
}
