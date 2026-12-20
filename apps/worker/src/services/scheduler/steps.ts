import { catalogRefresh } from './catalogRefresh';
import { deliverAlerts } from './deliverAlerts';
import { detectAired } from './detectAired';
import { detectPostponed } from './detectPostponed';
import type { Step } from './dispatcher';
import { housekeeping } from './housekeeping';

/**
 * The dispatcher's steps, in priority order (architecture §8). Each Phase 1e
 * pull request adds its step here, in the table's order.
 */
export const STEPS: Step[] = [
  deliverAlerts,
  detectAired,
  detectPostponed,
  catalogRefresh,
  housekeeping,
];
