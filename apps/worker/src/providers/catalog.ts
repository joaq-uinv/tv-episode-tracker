/**
 * The Catalog behind an interface (ADR 0002), so another source (TMDB) can be
 * added for Shows TVmaze lacks. Values are as the Catalog gives them; air
 * times are turned into instants by the shared `airedAt` rule.
 */
export interface CatalogShowSummary {
  tvmazeId: number;
  name: string;
  premiered: string | null;
  network: string | null;
  posterUrl: string | null;
}

export interface CatalogShow {
  tvmazeId: number;
  tvdbId: number | null;
  imdbId: string | null;
  name: string;
  /** As the Catalog words it, e.g. "Running", "Ended". */
  status: string | null;
  networkCountry: string | null;
  /** IANA zone of the network or web channel, for date-only Episodes. */
  networkTimeZone: string | null;
  posterUrl: string | null;
  backgroundUrl: string | null;
  /** Catalog's last-change time (epoch ms). */
  updatedAt: number | null;
}

export interface CatalogEpisode {
  tvmazeId: number;
  /** Specials are season 0, numbered in Catalog order (CONTEXT.md "Special"). */
  season: number;
  number: number;
  name: string | null;
  airdate: string | null;
  airtime: string | null;
  airstamp: string | null;
  runtime: number | null;
  isSpecial: boolean;
}

export interface CatalogProvider {
  search(query: string): Promise<CatalogShowSummary[]>;
  /** The Show with every Episode, Specials included; undefined if unknown. */
  show(tvmazeId: number): Promise<{ show: CatalogShow; episodes: CatalogEpisode[] } | undefined>;
  /** Shows changed in the last day or week, with their change time (epoch ms). */
  updatedShows(since: 'day' | 'week'): Promise<Map<number, number>>;
  /** The Catalog id of the Show with this TVDB or IMDb id; undefined if none. */
  lookup(by: 'thetvdb' | 'imdb', id: string): Promise<number | undefined>;
}

/** The Catalog could not answer (rate limit, outage, bad payload). */
export class CatalogUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterSeconds = 30,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CatalogUnavailableError';
  }
}

/** The Catalog asked us to slow down. */
export class CatalogRateLimitError extends CatalogUnavailableError {
  constructor(retryAfterSeconds: number) {
    super('Catalog rate limit', retryAfterSeconds);
    this.name = 'CatalogRateLimitError';
  }
}

/**
 * The Catalog answered, but not usably for this one item (a client error
 * that is about the request, such as 400, 410 or 422, or a payload missing
 * required parts). Retrying soon would get the same answer.
 */
export class CatalogDataError extends CatalogUnavailableError {
  constructor(message: string) {
    super(message);
    this.name = 'CatalogDataError';
  }
}
