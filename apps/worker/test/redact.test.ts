import { describe, expect, it } from 'vitest';
import { BudgetExhaustedError } from '../src/services/scheduler/budget';
import { describeForLog } from '../src/security/redact';

/** Console logs, which staging's Workers Logs keep (architecture §8). */
describe('describeForLog', () => {
  const SECRET = 'my-webhook-secret-value';

  it('keeps the stack frames but not the parameters or secrets in the header', () => {
    const error = new Error(
      `Failed query: select * from telegram_links where chat_id = ?\nparams: 424242,${SECRET}`,
    );
    const text = describeForLog(error, [SECRET]);
    expect(text.split('\n')[0]).toBe(
      'Error: Failed query: select * from telegram_links where chat_id = ?',
    );
    expect(text).not.toContain('params');
    expect(text).not.toContain('424242');
    expect(text).not.toContain(SECRET);
    expect(text).toMatch(/\n\s+at .+:\d+:\d+\)?$/m);
  });

  it('never takes a message line that looks like a frame for one', () => {
    // A bound parameter shaped exactly like a frame (a display name with a
    // newline, say), on the last line of the message.
    const error = new Error(
      `Failed query: update users set display_name = ?\nparams: x\n    at leak (424242-${SECRET}.ts:1:1)`,
    );
    const text = describeForLog(error, []);
    expect(text).not.toContain('424242');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('at leak');
    expect(text).toMatch(/\n\s+at .+:\d+:\d+\)?$/m);
  });

  it('puts the root cause’s frames first', () => {
    function makeRootCause() {
      return new TypeError('boom');
    }
    const outer = new Error('TVmaze sent invalid JSON', { cause: makeRootCause() });
    const text = describeForLog(outer, []);
    expect(text.split('\n')[0]).toBe('TypeError: boom <- Error: TVmaze sent invalid JSON');
    const frames = text.split('\n').slice(1);
    expect(frames[0]).toContain('makeRootCause');
    // The outer error's own frames follow, after the root cause's.
    expect(frames.slice(1).some((f) => !f.includes('makeRootCause'))).toBe(true);
    expect(frames.length).toBeLessThanOrEqual(12);
  });

  it('finds the frames of a subclass that names itself after construction', () => {
    const text = describeForLog(new BudgetExhaustedError('time'), []);
    expect(text.split('\n')[0]).toBe('BudgetExhaustedError: tick budget exhausted: no time left');
    expect(text.split('\n').length).toBeGreaterThan(1);
  });

  it('redacts tokens and secrets in the frames themselves', () => {
    const error = new Error('fetch failed');
    error.stack = `Error: fetch failed\n    at send (https://api.telegram.org/bot123456:ABCdef_ghi/${SECRET}.js:1:1)`;
    const text = describeForLog(error, [SECRET]);
    expect(text).toContain('    at send (https://api.telegram.org/bot<redacted>');
    expect(text).not.toContain('ABCdef_ghi');
    expect(text).not.toContain(SECRET);
  });

  it('describes a thrown non-Error without frames', () => {
    expect(describeForLog('plain text')).toBe('plain text');
  });
});
