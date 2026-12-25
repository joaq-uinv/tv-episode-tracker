import { describe, expect, it } from 'vitest';
import { isAlertable, isShowStatus } from './showStatus';

describe('showStatus', () => {
  it('accepts the four Show Statuses and rejects anything else', () => {
    for (const status of ['watching', 'plan_to_watch', 'paused', 'dropped']) {
      expect(isShowStatus(status)).toBe(true);
    }
    for (const other of ['following', '', undefined, null, 1])
      expect(isShowStatus(other)).toBe(false);
  });

  it('treats only Watching as alertable', () => {
    expect(isAlertable('watching')).toBe(true);
    expect(isAlertable('plan_to_watch')).toBe(false);
    expect(isAlertable('paused')).toBe(false);
    expect(isAlertable('dropped')).toBe(false);
  });
});
