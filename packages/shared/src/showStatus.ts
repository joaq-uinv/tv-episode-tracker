import { z } from 'zod';

/** A User's relationship to a Tracked Show (see CONTEXT.md, "Show Status"). */
export const SHOW_STATUSES = ['watching', 'plan_to_watch', 'paused', 'dropped'] as const;

export const showStatusSchema = z.enum(SHOW_STATUSES);

export type ShowStatus = z.infer<typeof showStatusSchema>;

/** Only Watching shows produce New Episode Alerts and count towards the Backlog. */
export function isAlertable(status: ShowStatus): boolean {
  return status === 'watching';
}
