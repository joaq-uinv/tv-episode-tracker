import { describe, expect, it } from 'vitest';
import { describeForLog } from '../src/security/redact';

/** Console logs, which staging's Workers Logs keep (architecture §8). */
describe('describeForLog', () => {
  it('keeps the stack frames but not the parameters or secrets in the header', () => {
    const error = new Error(
      'Failed query: select * from telegram_links where chat_id = ?\nparams: 424242,my-webhook-secret-value',
    );
    const text = describeForLog(error, ['my-webhook-secret-value']);
    expect(text.split('\n')[0]).toBe(
      'Error: Failed query: select * from telegram_links where chat_id = ?',
    );
    expect(text).not.toContain('params');
    expect(text).not.toContain('424242');
    expect(text).not.toContain('my-webhook-secret-value');
    expect(text).toMatch(/\n\s+at /);
  });

  it('describes a thrown non-Error without frames', () => {
    expect(describeForLog('plain text')).toBe('plain text');
  });
});
