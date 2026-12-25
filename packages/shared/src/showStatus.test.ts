import { describe, expect, it } from 'vitest';
import { isAlertable, SHOW_STATUSES } from './showStatus';

describe('showStatus', () => {
  it('lists the four Show Statuses', () => {
    expect(SHOW_STATUSES).toEqual(['watching', 'plan_to_watch', 'paused', 'dropped']);
  });

  it('treats only Watching as alertable', () => {
    expect(isAlertable('watching')).toBe(true);
    expect(isAlertable('plan_to_watch')).toBe(false);
    expect(isAlertable('paused')).toBe(false);
    expect(isAlertable('dropped')).toBe(false);
  });
});
