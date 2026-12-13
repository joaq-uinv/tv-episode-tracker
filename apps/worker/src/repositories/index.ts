import type { Db } from '../db/client';
import { passkeysRepository } from './passkeys';
import { trackedShowsRepository } from './trackedShows';
import { usersRepository } from './users';
import { watchStatesRepository } from './watchStates';

export type { UserId } from './userId';

export function createRepositories(db: Db) {
  return {
    passkeys: passkeysRepository(db),
    trackedShows: trackedShowsRepository(db),
    users: usersRepository(db),
    watchStates: watchStatesRepository(db),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;
