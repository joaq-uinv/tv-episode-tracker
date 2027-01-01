import type { Db } from '../db/client';
import { alertsRepository } from './alerts';
import { passkeysRepository } from './passkeys';
import { telegramRepository } from './telegram';
import { trackedShowsRepository } from './trackedShows';
import { traktRepository } from './trakt';
import { traktImportRepository } from './traktImport';
import { usersRepository } from './users';
import { watchStatesRepository } from './watchStates';

export type { UserId } from './userId';

export function createRepositories(db: Db) {
  return {
    alerts: alertsRepository(db),
    passkeys: passkeysRepository(db),
    telegram: telegramRepository(db),
    trackedShows: trackedShowsRepository(db),
    trakt: traktRepository(db),
    traktImport: traktImportRepository(db),
    users: usersRepository(db),
    watchStates: watchStatesRepository(db),
  };
}

export type Repositories = ReturnType<typeof createRepositories>;
