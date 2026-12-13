import { describe, expect, it } from 'vitest';
import type { UpcomingEpisode } from '../api/types';
import {
  airDateLabel,
  dateLabel,
  dayLabel,
  episodeCode,
  episodeLabel,
  groupUpcoming,
  initials,
  relativePast,
  timeOfDay,
} from './format';

const BA = 'America/Argentina/Buenos_Aires';
// Thursday 10 Dec 2026, 12:00 in Buenos Aires (UTC-3).
const NOW = Date.parse('2026-12-10T15:00:00Z');

describe('episode labels', () => {
  it('pads season and number, and names Specials', () => {
    expect(episodeCode({ season: 3, number: 5, isSpecial: false })).toBe('S03E05');
    expect(episodeCode({ season: 12, number: 105, isSpecial: false })).toBe('S12E105');
    expect(episodeCode({ season: 0, number: 2, isSpecial: true })).toBe('Especial 2');
    expect(episodeLabel({ season: 3, number: 5, isSpecial: false, name: 'El regreso' })).toBe(
      'S03E05 · El regreso',
    );
    expect(episodeLabel({ season: 3, number: 5, isSpecial: false, name: null })).toBe('S03E05');
  });
});

describe('times in the User’s zone', () => {
  it('shows 24 h local time', () => {
    expect(timeOfDay(Date.parse('2026-12-11T01:00:00Z'), BA)).toBe('22:00');
  });

  it('labels air dates by precision', () => {
    const at = Date.parse('2026-11-13T01:00:00Z');
    expect(airDateLabel({ airedAt: at, airPrecision: 'exact' }, BA)).toBe('12/11/2026 22:00');
    expect(airDateLabel({ airedAt: at, airPrecision: 'date' }, BA)).toBe('12/11/2026');
    expect(airDateLabel({ airedAt: null, airPrecision: 'none' }, BA)).toBe('Sin fecha');
  });

  it('shows other dates (e.g. passkeys) on the local calendar', () => {
    expect(dateLabel(Date.parse('2026-12-10T08:00:00Z'), BA)).toBe('10/12/2026'); // 05:00 local
    expect(dateLabel(Date.parse('2026-12-10T02:00:00Z'), BA)).toBe('09/12/2026'); // 23:00 local
  });

  it('shows a date-only Episode on the Catalog date, whatever the network zone', () => {
    // 2026-11-13 23:59:59 in each network's zone (architecture §6).
    const endOfDay = {
      'Pacific/Honolulu': '2026-11-14T09:59:59Z',
      'America/New_York': '2026-11-14T04:59:59Z',
      UTC: '2026-11-13T23:59:59Z',
      'Asia/Tokyo': '2026-11-13T14:59:59Z',
      'Pacific/Auckland': '2026-11-13T10:59:59Z', // UTC+13 in November
    };
    for (const instant of Object.values(endOfDay)) {
      const airedAt = Date.parse(instant);
      expect(airDateLabel({ airedAt, airPrecision: 'date' }, BA)).toBe('13/11/2026');
      expect(airDateLabel({ airedAt, airPrecision: 'date' }, 'Asia/Tokyo')).toBe('13/11/2026');
    }
  });

  it('labels days relative to today, by the local calendar', () => {
    expect(dayLabel(Date.parse('2026-12-11T02:30:00Z'), NOW, BA)).toBe('Hoy'); // 23:30 local
    expect(dayLabel(Date.parse('2026-12-11T03:30:00Z'), NOW, BA)).toBe('Mañana'); // 00:30 local
    expect(dayLabel(Date.parse('2026-12-13T01:00:00Z'), NOW, BA)).toBe('Sábado 12/12');
  });

  it('describes past times relatively', () => {
    expect(relativePast(NOW - 30_000, NOW)).toBe('recién');
    expect(relativePast(NOW - 5 * 60_000, NOW)).toBe('hace 5 min');
    expect(relativePast(NOW - 2 * 3_600_000, NOW)).toBe('hace 2 h');
    expect(relativePast(NOW - 30 * 3_600_000, NOW)).toBe('ayer');
    expect(relativePast(NOW - 5 * 86_400_000, NOW)).toBe('hace 5 días');
    expect(relativePast(NOW - 400 * 86_400_000, NOW)).toBe('hace 1 año');
  });
});

describe('groupUpcoming', () => {
  let id = 0;
  const ep = (
    showId: number,
    season: number,
    number: number,
    airedAt: number,
    airPrecision: 'exact' | 'date' = 'exact',
  ): UpcomingEpisode => ({
    id: ++id,
    showId,
    showName: `Show ${showId}`,
    posterUrl: null,
    season,
    number,
    name: null,
    airedAt,
    airPrecision,
    isSpecial: false,
  });

  it('files a date-only Episode under its Catalog date, in day order', () => {
    const days = groupUpcoming(
      [
        ep(1, 1, 1, Date.parse('2026-12-12T03:30:00Z')), // Sat 00:30 local
        ep(2, 1, 1, Date.parse('2026-12-12T04:59:59Z'), 'date'), // Fri 11/12 in New York
      ],
      NOW,
      BA,
    );
    expect(days.map((d) => [d.label, d.rows.map((r) => r.showId)])).toEqual([
      ['Mañana', [2]],
      ['Sábado 12/12', [1]],
    ]);
  });

  it('lists timed rows before date-only ones within a day', () => {
    const days = groupUpcoming(
      [
        ep(4, 1, 1, Date.parse('2026-12-11T14:59:59Z'), 'date'), // 11/12 in Tokyo
        ep(5, 1, 1, Date.parse('2026-12-12T01:00:00Z')), // Fri 22:00 local
      ],
      NOW,
      BA,
    );
    expect(days).toHaveLength(1);
    expect(days[0]!.rows.map((r) => r.showId)).toEqual([5, 4]);
  });

  it('groups by local day and collapses a Release Batch into one row', () => {
    const tonight = Date.parse('2026-12-11T01:00:00Z'); // Thu 22:00 local
    const drop = Date.parse('2026-12-12T08:00:00Z'); // Sat 05:00 local
    const days = groupUpcoming(
      [
        ep(1, 2, 8, tonight),
        ep(2, 2, 1, drop),
        ep(2, 2, 2, drop),
        ep(2, 2, 3, drop),
        ep(3, 1, 1, Date.parse('2026-12-13T02:59:59Z'), 'date'),
      ],
      NOW,
      BA,
    );
    expect(days.map((d) => d.label)).toEqual(['Hoy', 'Sábado 12/12']);
    expect(days[0]!.rows).toEqual([
      expect.objectContaining({ showId: 1, code: 'S02E08', time: '22:00' }),
    ]);
    expect(days[1]!.rows).toEqual([
      expect.objectContaining({ showId: 2, code: 'T2 · 3 capítulos', time: '05:00' }),
      expect.objectContaining({ showId: 3, code: 'S01E01', time: 'fecha sin hora' }),
    ]);
    expect(days[1]!.rows[0]!.episodeIds).toHaveLength(3);
  });
});

describe('placeholders', () => {
  it('takes up to two initials', () => {
    expect(initials('El Faro')).toBe('EF');
    expect(initials('Ciudad Norte del Sur')).toBe('CN');
    expect(initials('ñandú')).toBe('Ñ');
    expect(initials('— 24 —')).toBe('2');
  });
});
