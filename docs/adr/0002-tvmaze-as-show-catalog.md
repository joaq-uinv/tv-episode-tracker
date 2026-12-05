# Use TVmaze as the Show and Episode catalog, behind a provider interface

Alerts depend on knowing exactly when an Episode airs. TVmaze is free, needs no API key, gives exact air timestamps and exposes a "recently updated shows" endpoint that makes incremental refresh cheap. TMDB has wider international coverage but less precise air times and needs a key. Trakt also has a catalog, but it is used here only as the user's watch-history service, not as the source of Show data.

## Consequences

- Coverage of anime and some non-US/UK shows may be weaker. The catalog is accessed through a `CatalogProvider` interface so a TMDB provider can be added for gaps.
- Shows are cross-referenced to other services (Trakt) through the external IDs TVmaze exposes (TVDB, IMDb).
