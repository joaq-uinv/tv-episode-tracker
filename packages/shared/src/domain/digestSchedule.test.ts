import { describe, expect, it } from 'vitest';
import { digestDueAt, digestWeekWindow } from './digestSchedule';

const BA = 'America/Argentina/Buenos_Aires'; // UTC−3, no DST
// Monday 2028-01-03.
const mondayUtc = (h: number, m = 0) => Date.UTC(2028, 0, 3, h, m);

describe('digestDueAt (FR-35)', () => {
  it('is Monday 09:00 in the User’s zone, for the day that follows', () => {
    const due = mondayUtc(12); // 09:00 in Buenos Aires
    expect(digestDueAt(due - 60_000, BA)).toBeNull();
    expect(digestDueAt(due, BA)).toBe(due);
    expect(digestDueAt(due + 23 * 3_600_000, BA)).toBe(due); // Tuesday 08:00 local
    expect(digestDueAt(due + 24 * 3_600_000, BA)).toBeNull();
  });

  it('is null on other days', () => {
    for (let d = 1; d <= 6; d++) {
      expect(digestDueAt(Date.UTC(2028, 0, 3 + d, 15), BA)).toBeNull();
    }
  });

  it('follows the zone, across the UTC date line and DST', () => {
    // Pacific/Kiritimati is UTC+14: Monday 09:00 is Sunday 19:00 UTC.
    expect(digestDueAt(Date.UTC(2028, 0, 2, 19), 'Pacific/Kiritimati')).toBe(
      Date.UTC(2028, 0, 2, 19),
    );
    // Madrid in summer is UTC+2: Monday 2028-07-03 09:00 is 07:00 UTC.
    expect(digestDueAt(Date.UTC(2028, 6, 3, 7, 30), 'Europe/Madrid')).toBe(Date.UTC(2028, 6, 3, 7));
  });

  it('treats an unknown zone as UTC', () => {
    expect(digestDueAt(mondayUtc(9), 'Not/AZone')).toBe(mondayUtc(9));
  });
});

describe('digestWeekWindow', () => {
  it('covers Sunday 19:00 UTC to Tuesday 21:00 UTC', () => {
    expect(digestWeekWindow(Date.UTC(2028, 0, 2, 18, 59))).toBe(false);
    expect(digestWeekWindow(Date.UTC(2028, 0, 2, 19))).toBe(true);
    expect(digestWeekWindow(mondayUtc(12))).toBe(true);
    expect(digestWeekWindow(Date.UTC(2028, 0, 4, 20, 59))).toBe(true);
    expect(digestWeekWindow(Date.UTC(2028, 0, 4, 21))).toBe(false);
    expect(digestWeekWindow(Date.UTC(2028, 0, 6, 12))).toBe(false);
  });

  it('holds every zone’s Digest window', () => {
    for (const zone of ['Pacific/Kiritimati', 'Etc/GMT+12', BA, 'Asia/Tokyo', 'UTC']) {
      for (let h = -48; h < 72; h++) {
        const now = mondayUtc(0) + h * 3_600_000;
        if (digestDueAt(now, zone) !== null) expect(digestWeekWindow(now)).toBe(true);
      }
    }
  });
});
