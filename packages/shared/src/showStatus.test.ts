import { describe, expect, it } from 'vitest';
import { isAlertable, showStatusSchema } from './showStatus';

describe('showStatus', () => {
  it('accepts the four Show Statuses and rejects anything else', () => {
    for (const status of ['watching', 'plan_to_watch', 'paused', 'dropped']) {
      expect(showStatusSchema.parse(status)).toBe(status);
    }
    expect(showStatusSchema.safeParse('following').success).toBe(false);
  });

  it('treats only Watching as alertable', () => {
    expect(isAlertable('watching')).toBe(true);
    expect(isAlertable('plan_to_watch')).toBe(false);
    expect(isAlertable('paused')).toBe(false);
    expect(isAlertable('dropped')).toBe(false);
  });
});
