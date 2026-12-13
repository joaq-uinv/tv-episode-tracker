import { afterEach, describe, expect, it, vi } from 'vitest';
import { CatalogUnavailableError } from '../src/providers/catalog';
import { tvmazeProvider } from '../src/providers/tvmaze';
import { fakeTvmaze, tvEpisode, tvShow } from './tvmaze';

const NOW = Date.parse('2026-12-01T00:00:00Z');

afterEach(() => vi.restoreAllMocks());

describe('TVmaze provider', () => {
  it('maps search hits to summaries, network or web channel', async () => {
    fakeTvmaze({
      shows: new Map([
        [1, { show: tvShow(1, 'El Faro'), episodes: [] }],
        [
          2,
          {
            show: tvShow(2, 'Ciudad Norte', {
              network: null,
              webChannel: { id: 3, name: 'Streamflix', country: null },
              image: null,
            }),
            episodes: [],
          },
        ],
      ]),
      search: new Map([['faro', [1, 2]]]),
    });
    expect(await tvmazeProvider().search('faro')).toEqual([
      {
        tvmazeId: 1,
        name: 'El Faro',
        premiered: '2025-03-01',
        network: 'Canal Sur',
        posterUrl: 'https://static.tvmaze.com/uploads/images/medium_portrait/1/1.jpg',
      },
      {
        tvmazeId: 2,
        name: 'Ciudad Norte',
        premiered: '2025-03-01',
        network: 'Streamflix',
        posterUrl: null,
      },
    ]);
  });

  it('maps a Show with Episodes, numbering Specials as season 0', async () => {
    const fake = fakeTvmaze({
      shows: new Map([
        [
          7,
          {
            show: tvShow(7, 'El Faro'),
            episodes: [
              tvEpisode(70, 1, 1, -10, NOW),
              tvEpisode(71, 1, null, -9, NOW),
              tvEpisode(72, 1, 2, -3, NOW, { airtime: '' }),
              tvEpisode(73, 2, null, null, NOW, { type: 'insignificant_special' }),
            ],
          },
        ],
      ]),
    });
    const result = await tvmazeProvider().show(7);
    expect(fake.calls).toEqual(['/shows/7', '/shows/7/episodes?specials=1']);
    expect(result?.show).toMatchObject({
      tvmazeId: 7,
      tvdbId: 400007,
      imdbId: 'tt7',
      status: 'Running',
      networkCountry: 'AR',
      networkTimeZone: 'America/Argentina/Buenos_Aires',
      updatedAt: 1_765_000_000_000,
    });
    expect(result?.episodes.map((e) => [e.tvmazeId, e.season, e.number, e.isSpecial])).toEqual([
      [70, 1, 1, false],
      [71, 0, 1, true],
      [72, 1, 2, false],
      [73, 0, 2, true],
    ]);
    expect(result?.episodes[2]?.airtime).toBeNull();
  });

  it('answers undefined for an unknown Show', async () => {
    fakeTvmaze();
    expect(await tvmazeProvider().show(404)).toBeUndefined();
  });

  it('reads the updates map in epoch ms', async () => {
    fakeTvmaze({ updates: { '1': 1_765_000_000, x: 3, '2': 'no' } });
    expect(await tvmazeProvider().updatedShows('day')).toEqual(new Map([[1, 1_765_000_000_000]]));
  });

  it('reports rate limits and outages as CatalogUnavailableError', async () => {
    const fake = fakeTvmaze();
    fake.status = 429;
    await expect(tvmazeProvider().search('x')).rejects.toBeInstanceOf(CatalogUnavailableError);
    fake.status = 502;
    await expect(tvmazeProvider().show(1)).rejects.toBeInstanceOf(CatalogUnavailableError);
  });

  it('drops images that are not https', async () => {
    fakeTvmaze({
      shows: new Map([
        [
          9,
          {
            show: tvShow(9, 'X', { image: { medium: 'http://x/y.jpg', original: 'javascript:1' } }),
            episodes: [],
          },
        ],
      ]),
      search: new Map([['x', [9]]]),
    });
    expect((await tvmazeProvider().search('x'))[0]?.posterUrl).toBeNull();
  });
});
