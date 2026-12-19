import { describe, expect, it } from 'vitest';
import { deliverAfter } from './quietHours';

const BA = 'America/Argentina/Buenos_Aires'; // UTC-3, no DST
const at = (iso: string) => Date.parse(iso);
const quiet = (quietStart: string, quietEnd: string, timeZone = BA) => ({
  timeZone,
  quietStart,
  quietEnd,
});

describe('deliverAfter (spec FR-32)', () => {
  it.each([
    // [now (UTC), start, end, expected (UTC)]
    ['2027-03-10T05:00:00Z', '00:00', '08:00', '2027-03-10T11:00:00Z'], // 02:00 local, inside
    ['2027-03-10T03:00:00Z', '00:00', '08:00', '2027-03-10T11:00:00Z'], // 00:00 local, start counts
    ['2027-03-10T11:00:00Z', '00:00', '08:00', '2027-03-10T11:00:00Z'], // 08:00 local, end does not
    ['2027-03-10T15:00:00Z', '00:00', '08:00', '2027-03-10T15:00:00Z'], // 12:00 local, outside
    ['2027-03-10T02:30:00Z', '22:00', '07:00', '2027-03-10T10:00:00Z'], // 23:30 local → tomorrow 07:00
    ['2027-03-10T08:00:00Z', '22:00', '07:00', '2027-03-10T10:00:00Z'], // 05:00 local → today 07:00
    ['2027-03-10T20:00:00Z', '22:00', '07:00', '2027-03-10T20:00:00Z'], // 17:00 local, outside
    ['2027-03-31T02:30:00Z', '22:00', '07:00', '2027-03-31T10:00:00Z'], // across a month end
    ['2027-03-10T05:00:00Z', '08:00', '08:00', '2027-03-10T05:00:00Z'], // equal: no Quiet Hours
  ])('at %s with %s–%s → %s', (now, start, end, expected) => {
    expect(deliverAfter(at(now), quiet(start, end))).toBe(at(expected));
  });

  it('keeps the seconds of now out of the end time', () => {
    expect(deliverAfter(at('2027-03-10T05:17:42.500Z'), quiet('00:00', '08:00'))).toBe(
      at('2027-03-10T11:00:00Z'),
    );
  });

  it('follows DST in the User’s zone', () => {
    // Madrid moves to UTC+2 on 2027-03-28 at 02:00 local (01:00 UTC).
    const madrid = (s: string, e: string) => quiet(s, e, 'Europe/Madrid');
    // 00:30 local (UTC+1) → 08:00 local, which is UTC+2 by then: 06:00 UTC.
    expect(deliverAfter(at('2027-03-27T23:30:00Z'), madrid('00:00', '08:00'))).toBe(
      at('2027-03-28T06:00:00Z'),
    );
  });

  it('treats an unknown zone as UTC and a malformed time as no Quiet Hours', () => {
    expect(deliverAfter(at('2027-03-10T05:00:00Z'), quiet('00:00', '08:00', 'Mars/Base'))).toBe(
      at('2027-03-10T08:00:00Z'),
    );
    expect(deliverAfter(at('2027-03-10T05:00:00Z'), quiet('0:00', '08:00'))).toBe(
      at('2027-03-10T05:00:00Z'),
    );
  });
});
