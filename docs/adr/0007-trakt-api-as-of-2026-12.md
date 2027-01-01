# Trakt sign-in with PKCE, rotating tokens and an import that runs in the background

The Phase 2 design ([ADR 0004](0004-two-way-trakt-sync.md), architecture §4–§8) was written against an older Trakt API. Trakt's developer documentation (the guides in `github.com/trakt/trakt-api`, `projects/developer`, checked on 2026-12-31 at commit `d3fa623`) now says:

- OAuth routes live on `https://auth.trakt.tv` (authorize, token and refresh, revoke); every other call stays on `https://api.trakt.tv`. PKCE (`S256` only) is the recommended sign-in; new apps get **no Client Secret** by default, and the secret is "deprecated for user sign-in".
- An access token is valid for **7 days**. Refresh tokens are **single-use**: each refresh returns a new access token and a new refresh token and invalidates the one sent. A token Trakt can no longer exchange answers `400` with `invalid_grant`.
- Standard (free) apps: `GET` 500 calls per 5 minutes per user, `POST`/`PUT`/`DELETE` 1 call per second per user; `429` carries `Retry-After`. `420` means an account limit was exceeded, and retrying does not help.
- `/sync/watched/{type}` is paginated (up to 100 items without `limit`, a `limit` capped at 250); clients follow the `X-Pagination-*` headers and read the applied limit from them. `GET /sync/history` takes `start_at` as a date (`YYYY-MM-DD`), not an instant.
- `POST /sync/history` does not check for duplicate plays; `POST /sync/history/remove` removes every play of an item.
- A new API app needs a verified GitHub account connected in Trakt's developer panel. A **Development** app lets its owner and up to 16 invited people sign in, with no review; production access is only needed for apps open to everyone.
- Since July 2026, a **free Trakt account keeps one connected community app** at a time (Trakt VIP removes the limit; the count is per app, not per device). Whether a Development app owned by the same account counts was not confirmed. The Owner has no VIP (2027-01-01).

## Decision

- **PKCE, no Client Secret.** The Worker starts the flow with a fresh `state` and `code_verifier`, stored hashed with the User and a 10-minute expiry (`trakt_oauth_states`), and exchanges the `code` with the verifier. Only `TRAKT_CLIENT_ID` is configured; there is no `TRAKT_CLIENT_SECRET`.
- **One Development app for both environments**, with the staging and production callback URLs registered. Staging is tested with a separate Trakt account, so tests never write to the Owner's real history; that account has its own one-app allowance.
- **Refresh once, early, and store first.** A token is refreshed when at most 2 days of its 7 are left, as the first unit of that User's Trakt work in a tick, so it starts far from the tick's deadline. The new pair is written to `trakt_accounts` before anything else uses it. If the response is lost (a cut or a network error) the old refresh token may already be spent: the next attempt that gets `invalid_grant` marks the account `needs_relink`, Trakt work for that User stops, the outbox keeps queuing, and Ajustes shows "Reconectar". Relinking resumes from the queued outbox; nothing the User marked is lost.
- **The import runs as a scheduler step, not inside a request.** A full history needs many Trakt pages and a TVmaze lookup and load per Show, far past one invocation's 50 subrequests and 10 ms of CPU. Linking starts an import; the `traktImport` step reads the watched set page by page, matches each Show (TVDB id, then IMDb id, through TVmaze's lookup) and loads it, a few Shows per tick, then marks the preview ready. Confirming writes Tracked Shows and Watch States; until then nothing the User sees changes. Re-import uses the same path.
- **Respect the limits by construction.** The outbox sends at most one `POST` per second per User and batches Episodes into one `POST /sync/history` where it can; a retried `add` still checks Trakt first (ADR 0004). Pulls re-read the cursor's whole day, which last-write-wins makes harmless. `420` fails the item for good and shows in Ajustes.

## Considered options

- **Ask Trakt for a Client Secret**: every request for one waits for a person at Trakt, and PKCE makes it unnecessary for a server that keeps the verifier.
- **Import inside the link request**: fails for any real history on the free tier (subrequests and CPU), and a cut request leaves a half-written import.
- **Two Trakt apps (staging, production)**: Trakt asks developers not to create extra apps, and a free account would then spend its one-app allowance on each.

## Consequences

- Linking Trakt on the Owner's free account may disconnect, or be refused by, another community app they already use; they choose before linking in production.
- A lost refresh response costs a relink, not data. It should be rare: one refresh a week, at the start of a tick.
- The import preview is not instant: for a long history it can take many ticks: each Show costs a TVmaze lookup plus the two calls of a Show load, within the tick's budget and TVmaze's rate limit, which `catalogRefresh` shares. Ajustes shows its progress.
- `TRAKT_CLIENT_ID` is public (it appears in every authorize URL); it is kept as a Wrangler secret only for uniformity. `TOKEN_ENCRYPTION_KEY` is generated per environment and never shared.
