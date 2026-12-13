import { SHOW_STATUSES, type ShowStatus } from '@tet/shared';

/** Show Status labels (design §3.3). */
export const STATUS_LABEL: Record<ShowStatus, string> = {
  watching: 'Viendo',
  plan_to_watch: 'Quiero ver',
  paused: 'Pausada',
  dropped: 'Abandonada',
};

/** Plural labels for the "Mis series" segmented control. */
export const STATUS_TAB_LABEL: Record<ShowStatus, string> = {
  watching: 'Viendo',
  plan_to_watch: 'Quiero ver',
  paused: 'Pausadas',
  dropped: 'Abandonadas',
};

export { SHOW_STATUSES };
