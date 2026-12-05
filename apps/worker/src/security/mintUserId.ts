import type { UserId } from '../repositories/userId';

/**
 * The only place a UserId is created. ESLint restricts importing this module
 * to src/security/** and tests, so routes and services cannot turn a
 * client-supplied value into a UserId.
 */
export function mintUserId(verifiedId: string): UserId {
  return verifiedId as UserId;
}
