/** Response shapes of the Worker API (docs/architecture.md §6). */
import type { ShowStatus } from '@tet/shared';

export type AirPrecision = 'exact' | 'date' | 'none';

export interface Episode {
  id: number;
  season: number;
  number: number;
  name: string | null;
  airedAt: number | null;
  airPrecision: AirPrecision;
  isSpecial: boolean;
}

export interface Me {
  displayName: string;
  timeZone: string;
  locale: string;
  quietStart: string;
  quietEnd: string;
  digestEnabled: boolean;
  recoveryCodesLeft: number;
  /** The earliest User: sees Ajustes → Estado del sistema (FR-72). */
  isOwner: boolean;
}

export type SettingsPatch = Partial<
  Pick<Me, 'displayName' | 'timeZone' | 'quietStart' | 'quietEnd' | 'digestEnabled'>
>;

export interface BacklogShow {
  showId: number;
  showName: string;
  posterUrl: string | null;
  pending: number;
  latestAiredAt: number;
  episodes: Episode[];
}

export interface UpcomingEpisode extends Episode {
  showId: number;
  showName: string;
  posterUrl: string | null;
}

export interface TrackedShowSummary {
  showId: number;
  status: ShowStatus;
  name: string;
  posterUrl: string | null;
  aired: number;
  unwatched: number;
  watchedAired: number;
  nextEpisodeId: number | null;
  /** A Completed Show (CONTEXT.md): shown under "Finalizadas", not "Viendo". */
  completed: boolean;
}

export interface SearchResult {
  id: number;
  name: string;
  premiered: string | null;
  network: string | null;
  posterUrl: string | null;
}

export interface ShowEpisode extends Episode {
  watched: boolean;
}

export interface ShowDetail {
  id: number;
  name: string;
  status: string | null;
  posterUrl: string | null;
  backgroundUrl: string | null;
  networkCountry: string | null;
  tracked: { status: ShowStatus; addedAt: number } | null;
  seasons: { season: number; episodes: ShowEpisode[] }[];
  specials: ShowEpisode[];
}

export interface WatchOp {
  opId: string;
  episodeId: number;
  watched: boolean;
  changedAt: number;
}

export interface TelegramLink {
  /** False until the Owner sets the bot's secrets. */
  available: boolean;
  linked: boolean;
  linkedAt: number | null;
}

export interface TraktLink {
  /** False until the Owner sets the Trakt app's secrets. */
  available: boolean;
  linked: boolean;
  /** `needs_relink`: Trakt refused a token refresh; "Reconectar" (spec FR-60). */
  status: 'active' | 'needs_relink' | null;
  username: string | null;
  linkedAt: number | null;
}

/** The Trakt import (spec FR-61), from `GET /trakt/import`. */
export interface TraktImport {
  status: 'none' | 'running' | 'ready' | 'confirmed' | 'cancelled' | 'failed';
  kind: 'import' | 'reimport' | null;
  /** Still reading Trakt's list of watched Shows (the total is not known yet). */
  listing: boolean;
  showsTotal: number;
  showsDone: number;
  startedAt: number | null;
  preview: TraktImportPreview | null;
  /** Unresolved "Sin coincidencia" rows. */
  issues: {
    kind: 'show_not_matched' | 'episode_not_matched';
    title: string;
    year: number | null;
    episodes: string[];
  }[];
}

export interface TraktImportPreview {
  matched: {
    showId: number;
    name: string;
    posterUrl: string | null;
    episodes: number;
    newEpisodes: number;
    tracked: boolean;
  }[];
  notMatched: { title: string; year: number | null }[];
  episodesNotMatched: number;
  toSend: number;
}

export interface TelegramLinkCode {
  code: string;
  expiresAt: number;
  botUsername: string | null;
  deepLink: string | null;
}

export interface PasskeySummary {
  id: string;
  nickname: string | null;
  createdAt: number;
  lastUsedAt: number | null;
}

/** One scheduled job's health (spec FR-72; architecture §8). */
export interface JobStatus {
  job: string;
  lastSuccessAt: number | null;
  consecutiveFailures: number;
  lastError: string | null;
}

/** GET /api/system/status: Ajustes → Estado del sistema, Owner only. */
export interface SystemStatus {
  jobs: JobStatus[];
  pendingAlerts: number;
  botConfigured: boolean;
  healthcheckConfigured: boolean;
}
