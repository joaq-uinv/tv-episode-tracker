import { describe, expect, it } from 'vitest';
import { airedAt, zonedTimeToUtc } from './airedAt';

describe('airedAt', () => {
  it('uses the exact airstamp when the network gives a time', () => {
    expect(
      airedAt(
        { airstamp: '2026-12-10T03:00:00+00:00', airdate: '2026-12-09', airtime: '22:00' },
        'America/New_York',
      ),
    ).toEqual({ airedAt: Date.parse('2026-12-10T03:00:00Z'), precision: 'exact' });
  });

  it('uses the end of the local day when only the date is known', () => {
    // Buenos Aires is UTC-3 all year: 23:59:59 local is 02:59:59Z next day.
    expect(
      airedAt(
        { airstamp: null, airdate: '2026-12-09', airtime: '' },
        'America/Argentina/Buenos_Aires',
      ),
    ).toEqual({ airedAt: Date.parse('2026-12-10T02:59:59Z'), precision: 'date' });
  });

  it('treats an airstamp without an air time as date-only', () => {
    // An airstamp without an air time is not trusted as exact.
    expect(
      airedAt(
        { airstamp: '2026-12-09T12:00:00+00:00', airdate: '2026-12-09', airtime: '' },
        'Europe/London',
      ),
    ).toEqual({ airedAt: Date.parse('2026-12-09T23:59:59Z'), precision: 'date' });
  });

  it('has never Aired without a date', () => {
    expect(airedAt({ airstamp: null, airdate: null, airtime: null }, 'UTC')).toEqual({
      airedAt: null,
      precision: 'none',
    });
    expect(airedAt({ airstamp: null, airdate: '', airtime: '' }, 'UTC').precision).toBe('none');
  });

  it('follows DST in the network zone', () => {
    // New York: EDT (UTC-4) in July, EST (UTC-5) in January.
    expect(zonedTimeToUtc(2026, 7, 1, 23, 59, 59, 'America/New_York')).toBe(
      Date.parse('2026-07-02T03:59:59Z'),
    );
    expect(zonedTimeToUtc(2026, 1, 15, 23, 59, 59, 'America/New_York')).toBe(
      Date.parse('2026-01-16T04:59:59Z'),
    );
    // The day DST starts (8 March 2026) and ends (1 November 2026).
    expect(zonedTimeToUtc(2026, 3, 8, 23, 59, 59, 'America/New_York')).toBe(
      Date.parse('2026-03-09T03:59:59Z'),
    );
    expect(zonedTimeToUtc(2026, 11, 1, 23, 59, 59, 'America/New_York')).toBe(
      Date.parse('2026-11-02T04:59:59Z'),
    );
  });

  it('falls back to UTC for a missing or unknown zone', () => {
    expect(airedAt({ airstamp: null, airdate: '2026-12-09', airtime: null }, null).airedAt).toBe(
      Date.parse('2026-12-09T23:59:59Z'),
    );
    expect(zonedTimeToUtc(2026, 12, 9, 23, 59, 59, 'Mars/Olympus')).toBe(
      Date.parse('2026-12-09T23:59:59Z'),
    );
  });

  it('resolves a repeated hour to its later occurrence (end of day is never early)', () => {
    // Santiago leaves DST at 24:00 on 4 April 2026: 23:00–23:59 happens twice,
    // first at UTC-3, then at UTC-4.
    expect(zonedTimeToUtc(2026, 4, 4, 23, 59, 59, 'America/Santiago')).toBe(
      Date.parse('2026-04-05T03:59:59Z'),
    );
  });

  it('resolves a skipped wall time to just after the jump', () => {
    // New York skips 02:00–03:00 on 8 March 2026; 02:30 does not exist.
    expect(zonedTimeToUtc(2026, 3, 8, 2, 30, 0, 'America/New_York')).toBe(
      Date.parse('2026-03-08T07:30:00Z'),
    );
  });
});
