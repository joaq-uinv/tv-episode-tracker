import type { Db } from '../db/client';
import { trackedShowsRepository } from './trackedShows';
import { watchStatesRepository } from './watchStates';

export type { UserId } from './userId';

export function createRepositories(db: Db) {
  return {
    trackedShows: trackedShowsRepository(db),
    watchStates: watchStatesRepository(db),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;
