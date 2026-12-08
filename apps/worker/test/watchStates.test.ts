import { describe, expect, it } from 'vitest';
import { seedTwoUsers } from './fixtures';

describe('watchStates.apply (last write wins)', () => {
  it('applies a newer change and keeps the first Watched time', async () => {
    const { repos, b, episodeIds } = await seedTwoUsers();
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[0],
      watched: false,
      changedAt: 11_000,
      source: 'telegram',
    });
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[0],
      watched: true,
      changedAt: 12_000,
      source: 'app',
    });
    expect(await repos.watchStates.get(b, episodeIds[0])).toMatchObject({
      watched: true,
      changedAt: 12_000,
      firstWatchedAt: 10_000,
      source: 'app',
    });
  });

  it('ignores a change that is older than the stored one', async () => {
    const { repos, b, episodeIds } = await seedTwoUsers();
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[0],
      watched: false,
      changedAt: 9_000,
      source: 'trakt',
    });
    expect(await repos.watchStates.get(b, episodeIds[0])).toMatchObject({
      watched: true,
      changedAt: 10_000,
    });
  });

  it('is idempotent when the same change is replayed', async () => {
    const { repos, b, episodeIds } = await seedTwoUsers();
    const change = {
      episodeId: episodeIds[1],
      watched: true,
      changedAt: 15_000,
      source: 'app',
    } as const;
    await repos.watchStates.apply(b, change);
    const first = await repos.watchStates.get(b, episodeIds[1]);
    await repos.watchStates.apply(b, change);
    expect(await repos.watchStates.get(b, episodeIds[1])).toEqual(first);
  });

  it('records no first Watched time for an Episode only ever marked Unwatched', async () => {
    const { repos, b, episodeIds } = await seedTwoUsers();
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[1],
      watched: false,
      changedAt: 15_000,
      source: 'app',
    });
    expect(await repos.watchStates.get(b, episodeIds[1])).toMatchObject({
      watched: false,
      firstWatchedAt: null,
    });
  });
});

describe('watchStates.apply (first Watched time)', () => {
  it('keeps an earlier Watched time from a change that loses on changedAt', async () => {
    const { repos, b, episodeIds } = await seedTwoUsers();
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[1],
      watched: false,
      changedAt: 20_000,
      source: 'app',
    });
    // An older Trakt play arrives late: it must not flip the state back to
    // Watched, but it proves the Episode was first watched at 5_000.
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[1],
      watched: true,
      changedAt: 5_000,
      source: 'trakt',
    });
    expect(await repos.watchStates.get(b, episodeIds[1])).toMatchObject({
      watched: false,
      changedAt: 20_000,
      source: 'app',
      firstWatchedAt: 5_000,
    });
  });

  it('treats an equal changedAt as already applied', async () => {
    const { repos, b, episodeIds } = await seedTwoUsers();
    await repos.watchStates.apply(b, {
      episodeId: episodeIds[0],
      watched: false,
      changedAt: 10_000,
      source: 'telegram',
    });
    expect(await repos.watchStates.get(b, episodeIds[0])).toMatchObject({
      watched: true,
      source: 'app',
    });
  });
});

describe('schema constraints', () => {
  it('rejects a Watch State with an unknown source', async () => {
    const { b, episodeIds } = await seedTwoUsers();
    const { env } = await import('cloudflare:workers');
    await expect(
      env.DB.prepare(
        'insert into watch_states (user_id, episode_id, watched, changed_at, source) values (?, ?, 1, 1, ?)',
      )
        .bind(b, episodeIds[1], 'scrobbler')
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });
});
