# Architecture — TV Episode Tracker

Status: agreed · Last updated: 2027-01-01
Requirements: [`spec.md`](spec.md) · Glossary: [`CONTEXT.md`](../CONTEXT.md) · Decisions: [`adr/`](adr/)

## 1. Overview

![System overview: Owner, PWA and Telegram reach a Hono Worker on Cloudflare; a scheduled Worker refreshes TVmaze, syncs Trakt, sends alerts and pings Healthchecks.io; both Workers use D1](diagrams/system-overview.svg)

_Source: [`diagrams/system-overview.architecture.json`](diagrams/system-overview.architecture.json) (Archify). Regenerate the interactive HTML with `archify finalize architecture` and re-export the SVG after changing it._

A single Worker script exposes two entry points: `fetch` (HTTP API + Telegram webhook) and `scheduled` (Cron). The same Worker serves the built PWA as static assets (`/` and every non-API path), and runs its own code first only for `/api/*`, so app and API share one hostname and the session cookie is first-party ([ADR 0005](adr/0005-worker-static-assets-instead-of-pages.md)).

## 2. Repository layout

```
/
├── CONTEXT.md
├── docs/ (spec, architecture, design, plan, adr/)
├── packages/
│   └── shared/            # DTO types, domain rules shared by client & server (no Zod: §8)
│       └── src/domain/    # pure functions: airedAt(), nextEpisode(), backlog(), upcoming(), isCompleted(), releaseBatches(), previousUnwatched(), upToHere(), seasonEpisodes()
├── apps/
│   ├── worker/            # Hono API, Telegram webhook, scheduled jobs
│   │   ├── src/
│   │   │   ├── index.ts           # fetch + scheduled entry points
│   │   │   ├── http/              # routes (thin): auth, shows, episodes, settings, telegram, system; api.ts assembles them, loaded on the first request
│   │   │   ├── services/          # use cases: tracking, alerts, traktSync, linking; scheduler/ = dispatcher, budget and the steps (deliverAlerts, detectAired, detectPostponed, catalogRefresh, weeklyDigest, housekeeping, …)
│   │   │   ├── repositories/      # the ONLY layer that touches D1; every user-owned method takes userId (catalog.ts: shared Shows/Episodes, no userId; alertQueue.ts, catalogRefresh.ts, housekeeping.ts and jobState.ts: scheduler-only, §5; systemStatus.ts: read-only `job_state` for `GET /system/status`, §6)
│   │   │   ├── providers/         # CatalogProvider (TVmaze), TraktClient, TelegramClient, Notifier
│   │   │   └── security/          # sessions, WebAuthn, recovery codes, rate limit, web hardening, crypto (AES-GCM), HMAC for callback data, redaction of logged errors
│   │   ├── migrations/            # Drizzle-generated SQL
│   │   └── wrangler.toml
│   └── web/               # React + Vite + vite-plugin-pwa + TanStack Query
└── pnpm-workspace.yaml
```

Layering rule: `http` → `services` → `repositories`/`providers`. The one exception is `security/` (the other, for purges by age, is in §5), which reads and writes the credential tables (`sessions`, `passkeys`, `recovery_codes`, `webauthn_challenges`, `rate_limits`, `telegram_links`, `telegram_link_codes`) to resolve *who* is calling before any `UserId` exists; everything a signed-in User does afterwards goes through repositories. Routes do validation (Zod) and auth only; services hold use cases; pure domain rules live in `packages/shared/src/domain` and are unit-tested without I/O. Where a repository answers a rule in SQL for speed (Next Episode, Backlog, Upcoming, Completed Show), a test checks on random data that it agrees with the domain function (Completed Shows also on hand-picked cases, which random data rarely produces).

## 3. Tech stack

| Concern | Choice |
|---|---|
| Language | TypeScript (strict) everywhere |
| API framework | Hono on Cloudflare Workers ([ADR 0003](adr/0003-hono-and-react-vite-over-nest-and-next.md)) |
| Database | Cloudflare D1 + Drizzle ORM ([ADR 0001](adr/0001-cloudflare-free-tier-hosting.md)) |
| Validation | Zod, in the API only (`packages/shared` stays free of it, §8) |
| Passkeys | `@simplewebauthn/server` / `@simplewebauthn/browser` (WebCrypto based) |
| Client | React, Vite, TanStack Query, React Router, `vite-plugin-pwa` (Workbox) |
| Catalog | TVmaze ([ADR 0002](adr/0002-tvmaze-as-show-catalog.md)) |
| Watch history | Trakt API ([ADR 0004](adr/0004-two-way-trakt-sync.md)) |
| Notifications | Telegram Bot API (MVP); Web Push with VAPID via a WebCrypto-based library (phase 3) |
| Monitoring | Healthchecks.io (dead-man's switch) + bot self-alerts |
| Tests | Vitest + `@cloudflare/vitest-plugin` (real D1 in tests), Playwright for PWA e2e |
| Tooling | pnpm workspaces, ESLint, Prettier, GitHub Actions CI, Wrangler deploy |

## 4. Data model (D1 / SQLite)

All timestamps are UTC ISO-8601 strings or epoch ms; conversion to the User's time zone happens at the edges.

```mermaid
erDiagram
  users ||--o{ passkeys : has
  users ||--o{ recovery_codes : has
  users ||--o{ sessions : has
  users ||--o{ tracked_shows : tracks
  users ||--o{ watch_states : marks
  users ||--o| telegram_links : "linked chat"
  users ||--o| trakt_accounts : "linked trakt"
  users ||--o{ alerts : receives
  users ||--o{ trakt_outbox : queues
  users ||--o{ sync_issues : has
  users ||--o| trakt_imports : "imports"
  users ||--o{ trakt_import_shows : stages
  users ||--o{ trakt_oauth_states : "signs in"
  users ||--o{ trakt_reconcile_set : reconciles
  shows ||--o{ episodes : has
  shows ||--o{ tracked_shows : "tracked as"
  episodes ||--o{ watch_states : "marked in"
  alerts ||--o{ alert_episodes : covers
  episodes ||--o{ alert_episodes : "alerted in"
```

### User-owned tables (every row has `user_id`)

| Table | Key columns |
|---|---|
| `users` | `id`, `display_name`, `time_zone` (default `America/Argentina/Buenos_Aires`), `locale` (`es-AR`), `quiet_start` (`00:00`), `quiet_end` (`08:00`), `digest_enabled`, `channels` (JSON: `["telegram"]`), `created_at` |
| `passkeys` | `id`, `user_id`, `credential_id` (unique), `public_key`, `sign_count`, `transports`, `nickname`, `created_at`, `last_used_at` |
| `recovery_codes` | `user_id`, `code_hash` (SHA-256, indexed: sign-in looks a code up before the User is known), `used_at` |
| `sessions` | `id_hash` (PK, SHA-256 of cookie token), `user_id`, `expires_at`, `user_agent` |
| `webauthn_challenges` | `id_hash` (PK, SHA-256 of the challenge id given to the client), `challenge`, `purpose` (`register`\|`login`), `user_id` (no FK: a bootstrap registration names a User created only on verify), `display_name`, `bootstrap`, `expires_at` (5 min). Deleted when verified, so each response is accepted once |
| `tracked_shows` | PK(`user_id`, `show_id`), `status` (`watching`\|`plan_to_watch`\|`paused`\|`dropped`), `added_at`, `status_changed_at` |
| `watch_states` | PK(`user_id`, `episode_id`), `watched` (bool), `first_watched_at`, `changed_at`, `source` (`app`\|`telegram`\|`trakt`\|`import`) |
| `applied_ops` | PK(`user_id`, `op_id`), `applied_at` — dedupes client operations (TTL 30 days) |
| `telegram_links` | PK `user_id`, `chat_id` (unique), `linked_at` |
| `telegram_link_codes` | `code_hash`, `user_id`, `expires_at`, `used_at` |
| `trakt_accounts` | PK `user_id`, `trakt_user_slug`, `status` (`active`\|`needs_relink`), `redirect_uri` (the callback URL of the sign-in, sent again on refresh), `sync_started_at` (null until an import is first confirmed: push, pull and reconcile wait for it), `access_token_enc`, `refresh_token_enc` (single-use: replaced on every refresh, [ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)), `expires_at`, `history_cursor`, `last_activities_episodes_at`, `last_reconcile_at`, `reconcile_cursor` |
| `trakt_reconcile_set` | PK(`user_id`, `trakt_show_id`, `season`, `number`) — the watched set read so far by the reconcile in progress, across ticks (the watched endpoint gives Episodes by season and number, not by id); emptied when a pass starts, diffed only once every page is held |
| `trakt_oauth_states` | `state_hash` (PK, SHA-256 of the OAuth `state`), `user_id`, `code_verifier_enc` (PKCE), `expires_at` (10 min). Deleted when used, so a callback is accepted once |
| `trakt_imports` | PK `user_id`, `kind` (`import`\|`reimport`), `status` (`running`\|`ready`\|`confirmed`\|`cancelled`\|`failed`), `cursor` (page, then Show), `shows_total`, `shows_done`, `started_at`, `ready_at` |
| `trakt_import_shows` | PK(`user_id`, `trakt_show_id`), `show_id` (null until matched), `external_ids` (JSON: TVDB, IMDb, TMDB), `watched` (JSON: season, number, first watched instant from the history), `match` (`pending`\|`matched`\|`not_matched`). Staged rows of the import in progress; not-matched ones become `sync_issues` rows on confirm; all deleted on confirm or cancel |
| `trakt_outbox` | `id`, `user_id`, `episode_id`, `action` (`add`\|`remove`), `changed_at`, `watched_at` (the play's instant sent to Trakt, for `add`), `status` (`pending`\|`done`\|`failed`), `attempts`, `next_attempt_at`, `last_error`. At most one `pending` item per (`user_id`, `episode_id`) (partial unique index): a new change replaces a pending item that was never attempted; one already attempted is finished (checked) first and the new change queues after it |
| `sync_issues` | `id`, `user_id`, `kind` (`show_not_matched`\|`episode_not_matched`), `external_ref` (JSON), `details`, `created_at`, `resolved_at`. Unique on (`user_id`, `kind`, `external_ref`): a Re-import updates a row instead of adding it again |
| `alerts` | `id`, `user_id`, `kind` (`new_episode`\|`postponement`\|`digest`\|`system`), `channel`, `deliver_after`, `status` (`pending`\|`sent`\|`failed`), `attempts`, `created_at`, `sent_at`, `external_message_id`. A New Episode Alert covers one Release Batch |
| `alert_episodes` | PK(`alert_id`, `episode_id`), `user_id`, `kind`; unique index on (`user_id`, `episode_id`, `kind`) for `new_episode` so an Episode is alerted once per User and air instant: an Episode postponed (a Postponement Notice made after its alert was sent) is alerted again when it Airs at an instant later than that send, its earlier sent alert giving it up; not when the postponement is undone back to an instant already out then, nor after a mere correction |
| `push_subscriptions` (phase 3) | `id`, `user_id`, `endpoint` (unique), `p256dh`, `auth`, `created_at` |

### Shared Catalog tables (no `user_id`; reference data)

Catalog rows that a User tracks or has marked are never deleted: foreign keys from user-owned tables use `NO ACTION`, so such a delete fails, and a Catalog refresh updates rows in place. Enum-like columns (`status`, `source`, `air_precision`) also carry `CHECK` constraints.

| Table | Key columns |
|---|---|
| `shows` | `id`, `tvmaze_id` (unique), `tvdb_id`, `imdb_id`, `trakt_id`, `name`, `status` (running/ended), `network_country`, `network_time_zone`, `poster_url`, `background_url`, `catalog_updated_at` (TVmaze `updated`), `refreshed_at` |
| `episodes` | `id`, `show_id`, `tvmaze_id` (unique), `season`, `number`, `name`, `air_date`, `airstamp`, `air_precision` (`exact`\|`date`\|`none`), `aired_at` (computed effective instant, indexed), `runtime`, `is_special`, `listed_at` (when first stored) |
| `episode_air_history` | `episode_id`, `previous_aired_at`, `new_aired_at`, `detected_at` — changed instants, and Episodes new to a Show past its first load (from no date); used by `detectAired` and for Postponement Notices |

### Operational tables

| Table | Purpose |
|---|---|
| `job_state` | PK `job`; `cursor`, `pass_started_at`, `last_success_at`, `consecutive_failures`, `last_error`, `last_self_alert_at` (§8) |
| `telegram_updates` | PK `update_id`, `processed_at` (TTL 7 days) |
| `rate_limits` | PK `key` (`<bucket>:<client>`), `window_start`, `count` — fixed-window counters for auth routes |

## 5. Data isolation

The main defence against leaks between Users is structural:

1. **Repositories require `userId`**. Every user-owned repository method signature starts with `userId: UserId` (a branded type declared in `repositories/userId.ts` and minted only by `security/mintUserId.ts`, from an authenticated session or a Linked Chat lookup). ESLint forbids importing the minter (or the `security` folder index) or casting to `UserId` outside `src/security/**`; routes may import the other security modules, which return a `UserId` only after verifying a credential, and type-aware rules stop `any` values (such as an unparsed request body) from flowing into it. There is no method that queries user-owned tables without it, with four exceptions for the scheduler: `repositories/catalogRefresh.ts` asks only whether anyone tracks a Show (for the `catalogRefresh` step, §8) and returns Catalog fields; `repositories/housekeeping.ts`, for the `housekeeping` step (§8), deletes rows past their retention across all Users and returns counts, never rows; `repositories/jobState.ts`, for the dispatcher, reads and writes `job_state` and queues the Owner's `system` alert (§8, without a `UserId`: the Owner is the earliest User); and `repositories/alertQueue.ts`, for the `detectAired`, `detectPostponed`, `weeklyDigest` and `deliverAlerts` steps (§8), finds the Users to alert about an Episode (or to tell of its postponement, or to send a Weekly Digest) and reads due alerts with their Episodes and Linked Chat, to send each one only to its own User's chat. ESLint lets only `services/scheduler/` import any of them. The Trakt steps of Phase 2 (§8) act per User and will need a way to do so under these rules; it is specified with them, before they are built. `repositories/systemStatus.ts` is not an exception: it reads only `job_state`, an operational table, for the Owner-only `GET /system/status` (§6), and returns no User's rows.
2. **Routes never accept a user id** from path, query or body.
3. **Composite keys**: user-owned tables use `(user_id, …)` primary keys, so an Episode id from another User's request still only touches the caller's rows.
4. **Bot**: every update resolves `chat_id → user_id` via `telegram_links` (`security/telegram.ts`, the only place a chat becomes a `UserId`); unknown chats only get `/start` and `/link`, and only private chats are served (a group is never linked, so its members can't see a User's data). Callback data is `v1:<action>:<entityId>:<hmac8>` (≤ 64 bytes): the first 8 base64url characters (48 bits) of an HMAC-SHA-256 over `chat_id:action:entityId`, with a key derived from `TELEGRAM_WEBHOOK_SECRET`, so a forwarded or forged button cannot act for another chat. Link codes are 8 Crockford base32 characters (40 bits), stored as SHA-256, valid 10 minutes, used once; a new code voids the User's earlier ones, and `/link` is limited to 5 tries per chat per 15 minutes.
5. **Isolation test suite**: a table-driven test creates Users A and B and calls every endpoint and bot action as A against B's entities and asserts that none of B's rows change and that A's answer reveals nothing of B's (no B-owned rows, B's Watch States never shown). Show routes (`/shows/:showId`, `/backlog?showId=`) are keyed by the shared Catalog id, not by a User-owned row, so they answer from A's own state (e.g. `tracked: null`, `DELETE` → 204 with nothing deleted, Watch-State ops → `not_tracked`), including when A and B track the same Show. Only a route that looks up a User-owned id (e.g. `DELETE /auth/passkeys/:id`) answers 404 for B's entity.
6. **Secrets** (`BOOTSTRAP_TOKEN`, `TOKEN_ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TRAKT_CLIENT_ID` (public, no secret: PKCE, [ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)), `HEALTHCHECK_URL`, `VAPID_*`) are Wrangler secrets. `BOOTSTRAP_TOKEN` is accepted only while no User exists, and the Owner deletes it after the first sign-in. Sessions need no secret: the cookie holds 32 random bytes and the database only their SHA-256.
7. **Web hardening**: strict CSP (PWA assets: `apps/web/public/_headers`, since the assets layer serves them without running Worker code; API responses: `default-src 'none'`, set by the Worker), `__Host-` session cookie with `HttpOnly; Secure; SameSite=Lax` plus an `Origin` check on every state-changing `/api` request (exempt: the Telegram webhook, which has its own secret), rate limiting on auth endpoints (D1 fixed-window counter per client IP, IPv6 by /64 — a client holding many /64s can spread across buckets, an accepted limit for a single-Owner app: passkey routes 30 per 10 min, recovery 5 per 15 min), no third-party scripts. `APP_ORIGIN` (a Wrangler var) names the canonical origin once a custom domain exists: passkeys are bound to its hostname and the `Origin` check requires it, so the same Worker reached through `*.workers.dev` cannot register or use passkeys for another RP id. Unset, the request's own origin is used. Expired WebAuthn challenges are also purged whenever a new one is stored.

## 6. HTTP API (Hono, JSON, all under `/api`, all authenticated unless noted)

| Method & path | Purpose |
|---|---|
| `POST /auth/passkey/register/options`, `POST /auth/passkey/register/verify` | Register passkey (first one only with the `BOOTSTRAP_TOKEN` secret the Owner sets before the first sign-in, and only while no User exists; later ones require a session). Once a User exists, a request with a bootstrap token and no session gets `409 already_bootstrapped` without the token being checked. Whitespace around the stored secret and the presented token is ignored; the 32-character minimum applies after trimming. The first registration returns the 10 recovery codes once |
| `POST /auth/passkey/login/options`, `POST /auth/passkey/login/verify` | Sign in (public) |
| `POST /auth/recovery` | Sign in with a recovery code (public, rate-limited) |
| `POST /auth/logout` | End session |
| `GET /auth/passkeys`, `DELETE /auth/passkeys/:id` | List / revoke own passkeys (any of them, the last one included: recovery codes still sign in) |
| `GET /me`, `PATCH /me/settings` | Profile, time zone, quiet hours, digest (channels join in phase 3, with Web Push); `isOwner` tells the PWA whether to show Estado del sistema |
| `GET /catalog/search?q=` | Search TVmaze (proxied, cached 1 h in the Cache API, which is a no-op on `*.workers.dev`). Results are saved as Show rows without Episodes so they get local ids; every `:showId` below is that local id |
| `GET /shows?status=` | Tracked Shows with Next Episode id, Aired and Unwatched counts, and `completed` (a Completed Show, FR-15) |
| `PUT /shows/:showId` | Track/update status `{ status }` (idempotent upsert; loads the Show's Episodes from the Catalog the first time it is tracked or viewed) |
| `DELETE /shows/:showId` | Untrack; also deletes the User's Watch States for its Episodes (FR-12). 204 also when not tracked, so a retry is harmless |
| `GET /shows/:showId` | Show detail: seasons, episodes, watch states, Specials apart; also for an untracked Show (search result) |
| `GET /backlog` | Backlog grouped by Show, ordered by each Show's most recently Aired pending Episode; the first 50 Episodes per Show plus the Show's full pending count. `GET /backlog?showId=&after=<last Episode id seen>` returns up to 500 more of one Show's Backlog, after that Episode in air order (a cursor, so Episodes marked between pages do not shift the next page) |
| `GET /upcoming?days=14` | Upcoming Episodes (`days` 1–30, at most 500) |
| `POST /watch-states` | Batch of ops `{ ops: [{ opId, episodeId, watched, changedAt }] }` (at most 1000) — used for single toggles, "up to here", season, and the offline queue. Answers each op's result: `applied`, `duplicate` or `not_tracked` (Episodes only of Shows the User tracks) |
| `GET /telegram/link` | Link status for Ajustes: `available` (bot secrets set), `linked`, `linkedAt` |
| `POST /telegram/link-code` | Generate a one-time link code; also returns the `t.me` deep link (bot username from `getMe`, cached per isolate) |
| `DELETE /telegram/link` | Unlink chat and close the User's pending New Episode Alerts, Postponement Notices and Weekly Digests unsent, in one D1 batch (FR-42; `system` alerts are left; 204 also when not linked) |
| `GET /trakt/oauth/start`, `GET /trakt/oauth/callback` | Link Trakt: start stores `state` and a PKCE verifier (`trakt_oauth_states`) and redirects to `https://auth.trakt.tv/oauth/authorize`; the callback (a top-level navigation, so the session cookie is sent) checks `state` against the caller, exchanges the `code` with the verifier at `https://auth.trakt.tv/oauth/token` and reads the Trakt user (`GET /users/settings`); on a first link it starts an import. Reconnecting a `needs_relink` account only replaces the tokens, and only when the Trakt user is the one already linked; another Trakt account is refused ("unlink first"), since its outbox and reconcile would act on the wrong history ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)) |
| `GET /trakt/import` / `POST /trakt/import/confirm` / `DELETE /trakt/import` | Import: progress, then the preview once ready (matched Shows, Not matched list, app marks to send to Trakt); confirm (adds missing Tracked Shows as Watching and missing Watch States; never changes an existing Show Status or watched state, but lowers `first_watched_at` to Trakt's earlier date; on the first confirm only, queues outbox `add`s for app marks Trakt lacks, unless the Episode already has an outbox item, and sets `sync_started_at`, `history_cursor` to the import's start and `last_reconcile_at` to now, [ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)); cancel. The work runs in the `traktImport` step (§8) |
| `POST /trakt/reimport`, `DELETE /trakt/link` | Re-import (starts a new import), unlink (revokes the token at `https://auth.trakt.tv/oauth/revoke`, best effort, and deletes the account row, its outbox, OAuth states, reconcile set, Trakt `sync_issues` and any import) |
| `GET /sync-issues` | "Not matched" report |
| `GET /system/status` | Ajustes → Estado del sistema (FR-72), for the Owner only (the earliest User, as in §8; anyone else gets `403 forbidden`; the PWA asks only when `/me` says `isOwner`, and hides the group on a 403): each scheduled job in §8's order with `lastSuccessAt` (when its last complete pass started, §8), `consecutiveFailures` and `lastError` (redacted when stored, §8), the Owner's own pending alerts (queued, Quiet Hours and the Weekly Digest's wait included), and whether the bot and the Healthchecks ping are configured (never the secrets). Trakt's last sync and pending outbox items join in phase 2 |
| `GET /export` | Full JSON export |
| `DELETE /me` | Delete account (requires fresh passkey assertion) |
| `POST /telegram/webhook` (public) | Telegram updates; requires `X-Telegram-Bot-Api-Secret-Token` |

## 7. Idempotency rules

| Path | Rule |
|---|---|
| `POST /watch-states` | Each op has a client-generated `opId` (UUID). Seen `opId` → skipped. An op for a Show the User does not track is refused and not recorded, so it applies if retried after tracking. The Watch State upserts and the `applied_ops` inserts for a batch run in one D1 transaction, each a single statement over the ops sent as one JSON parameter, so a batch costs a constant number of queries however many ops it has. Otherwise **last-write-wins on `changedAt`** against `watch_states.changed_at`; a change with an equal `changedAt` counts as already applied, and `first_watched_at` always keeps the earliest Watched time, even from a change that loses. The service clamps a client `changedAt` to at most the server's now plus 5 minutes, so a device with a wrong clock cannot freeze an Episode's state. Ops always carry the explicit target state and an explicit episode list (never "toggle" or "up to here" semantics on the server). |
| `PUT /shows/:id` | Upsert; same body twice = same state (`status_changed_at` moves only on a real change). |
| `DELETE /shows/:id` | Deleting what is already gone is a no-op answered 204. |
| Telegram webhook | Insert `update_id` into `telegram_updates` first; conflict → return 200 and do nothing. If handling then fails for a transient reason (D1, network, a Telegram 5xx or 429), the row is deleted and the webhook answers 500, so Telegram redelivers (a message may be sent twice; a watch change cannot apply twice, see the next row; a link already made answers "linked" again). A permanent Telegram refusal (any other 4xx, e.g. the User blocked the bot) is logged and acknowledged, so it is not retried. If the Worker dies between the insert and the end, the update is lost: an accepted gap for a single-User bot (the User repeats the action). Respond 200 quickly; heavy work stays bounded. |
| Telegram callback buttons | Map to the same `watch-states` service with `opId = "tg:" + callback_query.id`; a button that marks several Episodes (`t`, mark up to here) sends one op per Episode, `"tg:" + callback_query.id + ":" + episodeId`, so a redelivered press is a duplicate. |
| Trakt push (`add`) | Not idempotent on Trakt's side (multiple plays). An item's `attempts` is incremented (with its next retry time) in D1 before its `POST` is sent, alone or in a batch; any item with `attempts > 0` first gets `GET /sync/history/shows/:showTraktId?start_at=<watched_at's date>` for that user (Episodes have no stored Trakt id; Shows do) and looks for a play of that season and number at `watched_at`; if present, mark done without posting. |
| Trakt push (`remove`) | Idempotent. |
| Trakt pull | Applying a remote change equal to local state is a no-op; LWW on timestamps. `start_at` is a date, so each pull re-reads the cursor's whole day; the re-read plays are no-ops. |
| Trakt token refresh | Not retryable: a refresh token works once, so this unit is the exception to §8's "a unit must be safe to redo". The new pair is stored before it is used; a refresh answered `invalid_grant` marks the account `needs_relink` ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)). |
| Catalog refresh | Upserts keyed by `tvmaze_id`. |
| Alerts | At-least-once: alert row is created `pending` (unique per user/episode/kind), sent, then marked `sent` with the Telegram `message_id`. A crash between send and mark may resend once. |

## 8. Scheduled jobs

Free tier constraints: 5 Cron Triggers per account, **10 ms CPU**, **50 external subrequests** and **50 D1 queries** per invocation (network wait does not count as CPU; a D1 `batch()` counts as one query). Design consequence: one Cron Trigger every 5 minutes runs a **dispatcher** (`services/scheduler/`) that executes small, cursor-based steps until a budget is spent; unfinished work resumes on the next tick. If measured CPU proves too tight, the fallback is Workers Paid ($5/month) with no code changes.

- **Budget**: 40 `fetch` calls and 40 D1 queries per tick. Steps get repositories over a metered D1 binding, a metered `fetch` and the Worker's env without the D1 binding. API clients (TVmaze, Telegram) take that `fetch`. Steps never import `env` from `cloudflare:workers`, never use the global `fetch` (the clients default to it for HTTP routes) and never query `env.DB`. A call or query past the budget is refused before it is sent (`BudgetExhaustedError`), so a buggy step stops alone instead of failing the whole invocation. CPU cannot be measured from inside a Worker (the clock does not advance while it computes), so it is not budgeted. Steps keep their units of work small, and the CPU per tick is measured in staging. A cron isolate is usually cold. Whether its start-up (evaluating the bundle's modules) counts in the tick's CPU is not documented by Cloudflare; Workers have a separate start-up limit. On the hypothesis that it does, to confirm with the next staging measure: the entry (`src/index.ts`) imports the HTTP API (`http/api.ts`: Hono, Zod, WebAuthn) only on the first request, `packages/shared` does not use Zod, and the bot's `Intl` formatters are made on first use; Drizzle and the table definitions in `db/schema.ts` still load at start-up; `scripts/cold-tick-imports.test.mjs` parses the entry's imports with TypeScript and keeps Zod, WebAuthn and Hono off what a cold tick loads, directly or through a package's dependencies, optional or peer dependencies (an `import()` inside a function that is called at load escapes it; the closure counts an optional or peer dependency whenever it is installed). Measured in staging before that change (36 ticks): 0–1 `fetch` calls and 9–12 queries per tick, wall time up to 3.3 s, CPU 12–27 ms with every tick `ok` (the most with `catalogRefresh`); the start-up profiled locally (`wrangler check startup`, a different CPU, so indicative only) fell from roughly 30–45 ms to roughly 12 ms, still over 10 ms if it is billed to the tick. The trade-off: the API's evaluation (about 35 ms locally) moves from start-up into the first request of a cold isolate. If start-up is billed to the invocation, an HTTP request pays about the same as before and a tick pays less; if it is not, ticks gain nothing and a cold request (a login, the Telegram webhook) pays it inside its own CPU limit. The next staging measure decides: if it is not billed, the lazy import is reverted.
- **Deadline**: no unit of work starts later than 3 minutes after the tick took the lock, and each metered `fetch` is aborted after 25 s or at that deadline; an abort at the deadline counts as running out of budget, not as a failure. The wall clock does advance while a Worker waits on I/O, so a hung upstream cannot keep a tick running past its lease.
- **Steps**: each step declares how often a pass is due (the minimum time between the starts of two passes) and the most one unit of work can cost, including any once-per-pass prelude. It runs from its cursor while the budget covers a unit, calls `progress(cursor)` after each finished unit (with a cursor that moved), and returns the next cursor, or null when the pass is complete. A unit must be safe to redo. A pass in progress, or a step whose last run failed, runs on every tick. A step is not started unless the budget covers one unit plus the query that records its outcome. Steps run in priority order, so a busy high-priority step can delay the ones after it.
- **Outcomes**: a step that throws resumes from its last `progress` cursor, so only the failed unit is retried, and the next steps still run. A step that runs out of budget mid-unit (the refusal is recognized through wrapping errors such as Drizzle's and the TVmaze client's) is not a failure: it resumes from its last `progress` cursor on the next tick. That covers a metered request, or the read of its body, cut off at the deadline: when a fetch's timeout is the deadline, `meteredFetch` passes its body through a stream that turns a read failing after that timeout fired (and not the caller's own signal) into the same refusal, since workerd rejects the read with a new `TimeoutError`, not the signal's reason (checked against workerd's own `fetch` in `test/meteredFetch.test.ts`); a step's own timeout is still a failure. A cut before any `progress` call counts as a failure, since the unit exceeded what the tick had left for it and may never fit: a refusal by the fetch or query limit, or the deadline when the step started with at least 155 s left (the deadline less one fetch timeout: the first step to work in the tick, or one after less than a fetch timeout of earlier work; a step that starts later is not counted). A unit must therefore finish well within 155 s. A step whose declared unit cost no tick can afford makes every tick fail before anything runs.
- **`job_state`** (one row per step): `cursor`; `pass_started_at` (the tick time of the first run of the pass in progress, null when none is); `last_success_at` (the start of the last completed pass). A pass can span several ticks, so a step that scans a time window uses `(last_success_at, pass_started_at]`, both given to the step: consecutive passes then cover time without gaps, as `detectAired` needs. `last_success_at` is null on a step's first pass: a window step must bound that first window itself (the `detectAired` step defines how), never scan all of history. `consecutive_failures` (reset by any run without an error); `last_error` (best-effort redaction: root cause first, without Drizzle's bound parameters, the Worker's secrets, bot and bearer tokens, URL query values or Healthchecks ping ids; at most 500 characters).
- **Lock**: the `dispatcher` row's cursor holds a 4-minute lease, taken from the wall clock. A tick that cannot take it does nothing, so two ticks do not run steps at the same time (§7); this rests on the 3-minute deadline plus one fetch timeout fitting inside the lease, since a tick only notices a lost lease at its next save. Step outcomes are written only while the tick still holds its lease; a tick whose lease was taken over stops. A tick that dies leaves the lease to expire.
- Each tick logs one JSON line (steps run, failed and skipped; `fetch` calls and queries used) for tuning the budget. Staging keeps Workers Logs on (`wrangler.toml`, query strings redacted), which adds each invocation's CPU and wall time; since those logs are kept, every logged error goes through the same best-effort redaction as `job_state`'s `last_error` (`security/redact.ts`: `describeError`, or `describeForLog` where frames help debugging, which adds the stack frames of the root cause and the outer error, read only after the message and redacted too, with source maps uploaded in staging). The Worker's secret values are stripped where the env is at hand, tokens by pattern everywhere. ESLint refuses an error-like name (`error`, `err`, `e`, `cause`, `reason`, `message`, `stack`, `…Error`), as a variable or a property, anywhere in a `console` call's arguments outside a call to one of those two functions, and refuses passing `console` methods along or reaching them through `globalThis`; an alias or an error under another name still escapes it. Whether Cloudflare maps logged frames through the source maps is checked on the first staging logs.

Cron: `*/5 * * * *`. The dispatcher runs, in priority order:

| Step | Frequency | What it does |
|---|---|---|
| 1. `deliverAlerts` | every tick | Send `pending` New Episode Alerts, Postponement Notices, Weekly Digests and the Owner's `system` alerts (see after this table) with `deliver_after <= now` (Quiet Hours resolved at creation), oldest first, each to its own User's Linked Chat: one message per alert (a Release Batch was grouped at creation; alerts held by Quiet Hours go out when they end, FR-32), at most 20 messages a tick and 5 per chat (the rest follow on the next ticks), then mark it `sent` with the message id (§7). An Episode Watched, or a Show no longer Watching, since the alert was created is left out; an Episode a refresh moved back to the future, or to no date, is taken out of the alert, to be alerted when it Airs; an alert left with nothing is marked `sent` without a message. A Postponement Notice leaves out Episodes that have Aired since (it may have waited for Quiet Hours); one left with nothing is marked `sent` without a message. A Weekly Digest reads its Episodes when it is sent (non-Specials of Shows tracked as Watching airing in the next 7 days, up to 20 listed, with the count of the rest); with none, or with the Digest turned off since, it is marked `sent` without a message. A late Digest (it waited for Telegram) is still sent, listing the next 7 days from then, until next week's is made, which closes it unsent and replaces it. A User with no Linked Chat has no pending alert: none is created while they have none (every insert checks the Linked Chat again), and unlinking closes the pending ones unsent (FR-42); `due()` still skips any alert without one. An alert already being sent when the User unlinks may still reach that chat; its outcome is then not recorded and it stays closed without a message id, so an Episode in it moved later than the unlink is alerted once more when it Airs. Telegram refusing the chat (403, or a 400 saying the chat is gone) marks the alert `failed` for good. A 429 stops the run cleanly. Every other failed send retries that alert after 5 minutes, doubling up to an hour and never inside Quiet Hours; no alert is given up (FR-33; a late Digest closed when next week's is made is replaced, not lost: FR-35). A refusal that would repeat for every alert (401 for a bad token, 404, any other 4xx but 400) also fails the run there, every tick until fixed. Anything else (a 5xx, a network error, a 400 not about the chat, a message that cannot be built) goes on with the next alert; two in a row (Telegram, or our messages, broken) fail the run there. A budget cut stops it at once. Without the bot's secrets nothing is sent and alerts wait. |
| 2. `detectAired` | every tick | For Episodes whose `aired_at` is in `(last_success_at, pass_started_at]` (see `job_state` above; the first pass looks back 15 minutes), or that a Catalog refresh moved into the past from the future or from no date, taking changes stamped in `[last_success_at, pass_started_at)` (a refresh runs after this step in a tick and stamps the tick time, so a change stamped with the window's end belongs to the next window), unless the new instant is over a week older than the change: for each User with a Linked Chat tracking the Show as Watching and not having the Episode Watched → create one `new_episode` alert per Release Batch (unique constraint absorbs re-runs; Batches are paged whole, cursor: the last (Show id, instant) handled). `deliver_after` = now or end of Quiet Hours. Specials excluded. An Episode postponed since its alert (a Postponement Notice made after the alert was sent) is alerted again when its instant is later than that send; the earlier alert gives it up in the same batch (see `detectPostponed`). So is an Episode whose alert was closed without a message (as by an unlink, FR-42) before its instant now: that alert told the User nothing. An Episode the Catalog first lists after it Aired counts as moved from no date (see `catalogRefresh`). |
| 3. `detectPostponed` | every tick | Postponement Notices (FR-34): for Episodes a Catalog refresh moved, with changes stamped in `[last_success_at, pass_started_at)` like `detectAired`'s (read through the `detected_at` index, so a quiet tick reads nothing), from a known instant to one at least an hour later than it (a smaller move is a correction; the instant now counts, so a postponement taken back is none) that has not come yet: for each User who was sent a New Episode Alert or an earlier Postponement Notice for the Episode (with a message: one closed without a message does not count), still has a Linked Chat, tracks the Show as Watching and has not Watched it → one `postponement` alert per User and Show, unless a notice for it is pending (it will show the instant as it is when sent), was sent after the change (it showed it; one sent in the change's own tick went out before the refresh, which runs last), or was made at or after it (a redone unit). Each later postponement is told again. `detectAired` then alerts the Episode again when it Airs at an instant later than the earlier alert was sent (FR-30); not if the postponement is undone back to an instant already out then. Shows are paged whole, cursor: the last Show id handled. `deliver_after` = now or end of Quiet Hours. Specials and rows from no date excluded. A postponement the User is not told of (the Show not Watching or no Linked Chat at the time) also means the Episode is not alerted again at its new instant; an alert closed without a message is not a telling, so its Episode is alerted then (see `detectAired`). |
| 4. `traktPush` | every tick | Process up to N outbox items with backoff (1 m, 5 m, 30 m, 2 h, 12 h), at most one `POST` per second per User (Trakt's limit), batching first attempts into one `POST /sync/history` (or `/remove`), each item marked attempted before the `POST` (§7). Skips Users whose account is `needs_relink` or has no `sync_started_at`; their items wait. Steps 5 and 7 skip them too. A `420` fails the item for good. Before any Trakt call for a User, a token with at most 2 days left is refreshed as its own unit ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)); steps 5, 7 and 8 do the same. |
| 5. `traktPull` | every 15 min per User | `GET /sync/last_activities`; if `episodes.watched_at` changed → `GET /sync/history/episodes?start_at=<cursor's date>` (paginated across ticks, following `X-Pagination-*`) → apply LWW. |
| 6. `catalogRefresh` | hourly + on demand | `GET /updates/shows?since=day` once per tick of the pass (none when nothing is tracked); walk tracked Shows in id order (cursor: the last Show id handled) and refresh each one whose TVmaze `updated` > ours, or last refreshed 24 h ago or more: `GET /shows/:id` plus `GET /shows/:id/episodes?specials=1` (two subrequests per Show, since `embed=episodes` leaves Specials out), at most 8 Shows a tick to stay under TVmaze's rate limit. One D1 batch per Show recomputes `aired_at` and records in `episode_air_history` changed instants and, past a Show's first load, its new Episodes (from no date). A Show TVmaze no longer has, or answers unusably for (a 400, 410, 422 or other 4xx about the request, a payload missing its id, name or Episode list), keeps its rows, is logged and looked at again only after 24 h, even if TVmaze lists it as updated meanwhile (a never-loaded Show stays unloaded, for tracking to load on demand). Any other TVmaze error (a 5xx, 401, 403, 408, unreadable JSON) defers that Show to the next pass. Either way the other Shows go on and the run is not a failure, so a single Show that keeps failing shows only in the logs; but two deferrals in a row (TVmaze down) or three skips in a row (TVmaze changed) stop the run there as a failure. A rate limit or a budget cut stops the run at once, resuming at that Show. `episode_air_history` records every change of instant (a network time-zone change rewrites date-only Episodes too); `detectPostponed` keeps only already-alerted Episodes moved later (never rows from no date). "On demand" is the first load when a Show is tracked or opened (`ensureLoaded`), which records history the same way. |
| 7. `traktReconcile` | daily 05:00 ART per User | `GET /sync/watched/shows` (paginated: always send `page` and `limit`, read the applied limit and page count from `X-Pagination-*`; Trakt caps a page at 250), each page added to `trakt_reconcile_set` (cursor: `reconcile_cursor`) across ticks. A pass empties the set and records `last_activities` when it starts; if Trakt's episode activity changed by the time the last page is read, items may have moved between pages, so the pass is discarded and starts again. The diff (ADR 0004) runs only on a complete set, so a cut pass never unwatches anything, and never unwatches an Episode with a `pending` or `failed` outbox item (Trakt may not have it yet, or may never accept it). |
| 8. `traktImport` | every tick while an import is `running` | Reads `/sync/watched/shows` page by page into `trakt_import_shows`, then `GET /sync/history/episodes` page by page for each staged Episode's earliest play (the first watched date, FR-61), then matches each Show (TVDB id, then IMDb id, via TVmaze `GET /lookup/shows` with `redirect: 'manual'`: the TVmaze id is read from the `Location` of its 301, so a lookup costs one subrequest; a 404 is no match) and loads it (`ensureLoaded`), at most 4 Shows per tick within the budget and TVmaze's rate limit (shared with `catalogRefresh`), then Episodes by season and number; a Show or Episode with no match is staged as `not_matched`. The same `last_activities` check as `traktReconcile` restarts the reads if Trakt changed during them. Marks the import `ready` when every Show is handled. Writes nothing the User sees until confirmed ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)). |
| 9. `weeklyDigest` | every tick, Sunday 19:00 – Tuesday 21:00 UTC | Weekly Digest (FR-35): from Monday 09:00 in each User's time zone, for a day, create one `digest` alert for each User with the Digest on (Ajustes) and a Linked Chat, and closes their older Digest still pending (it replaces it), unless one was made in the last three days (a redone unit, a later tick that day, or a User who changed time zone mid-week; checked with an index on `alerts` (`user_id`, `kind`, `created_at`)). Inside the window each tick reads every User who wants the Digest and has none from the last three days, 50 per query (those whose Monday 09:00 has not come yet included). A Monday missed for a whole day is skipped, and so is a week whose Digest an unlink closed (the dedupe counts it; FR-42). `deliver_after` = now or end of Quiet Hours. Users paged by id (cursor: the last User id handled). Outside that UTC window no zone is in its Digest window, and the step reads nothing. |
| 10. `housekeeping` | daily | Purge expired sessions and WebAuthn challenges, link codes a day past expiry, `rate_limits` rows a day old, `telegram_updates` after 7 days, `applied_ops` after 30 days, `trakt_oauth_states` a day past expiry, the staged rows of an import left `ready` or `failed` for 30 days (the import is then `cancelled`): one D1 batch per unit, at most 200 rows per table, repeated while a table had a full batch, at most 5 batches a day, logging the counts when that cap leaves rows behind (each purged time column is indexed, at one more write per insert). |

After each tick:
- **Self-alert (FR-71).** A step's outcome is saved to `job_state`. From its 3rd failure in a row, the same D1 batch (one query) queues a `system` alert for the Owner. The Owner is the earliest User, by `created_at`, then id. The alert is queued only if the Owner has a Linked Chat and has no `system` alert pending, and at most once an hour per job (`last_self_alert_at`, stamped even when no alert was queued then, so an Owner who links Telegram right after may wait up to that hour; Healthchecks reports it meanwhile). `deliverAlerts` holds it until the Owner's Quiet Hours end. It then sends every job failing 3 times or more in a row at that moment (so a job can appear in two messages within the hour when another job's alert follows its own), with its count and last error (`last_error`, stored redacted). If they all recovered meanwhile, it is closed without a message. Unlinking Telegram leaves it pending.
- **Ping (FR-70).** A tick that ran, without finding the lock taken or losing it, POSTs to the `HEALTHCHECK_URL` secret. It POSTs to `<url>/fail` instead when a step has failed 3 times or more in a row (run in the tick and failed again, or skipped for budget while still failing), or when the tick itself threw, so the Owner is emailed even when Telegram is what broke. The ping is outside the step budget, best effort (10 s timeout), and never fails the tick. Its URL is never logged. Without the secret, nothing is pinged. If pings stop, Healthchecks.io emails the Owner (check period 5 min, grace 15 min).

**Air time computation** (`packages/shared/src/domain/airedAt.ts`, pure):
- `airstamp` and `airtime` present → `aired_at = airstamp`, precision `exact`.
- only `airdate` (an `airstamp` with an empty `airtime` also counts as date-only) → `aired_at = airdate 23:59:59` in `network_time_zone` (or the web channel's country zone), precision `date`. With no zone at all, UTC.
- neither → `aired_at = null`, precision `none`.

**Quiet Hours** (`deliverAfter(now, user)`, pure): if `now` in the User's local window `[quiet_start, quiet_end)`, return today's/tomorrow's `quiet_end` in the User's zone, else `now`. Equal `quiet_start` and `quiet_end` is an empty window: no Quiet Hours.

## 9. Telegram bot

- Webhook registered with `setWebhook(url, secret_token, allowed_updates=["message","callback_query"])` by `scripts/telegram-webhook.mjs` (the Owner runs it once per environment). Without `TELEGRAM_BOT_TOKEN` and a `TELEGRAM_WEBHOOK_SECRET` of at least 32 characters the webhook answers 404 and Ajustes says the bot is not configured.
- Router in `http/telegram.ts` → `services/bot/*`. Messages rendered from templates in `es-AR`.
- Commands: `/start`, `/link <code>`, `/next`, `/backlog`, `/upcoming`, `/search <q>`, `/shows`, `/help`.
- Callback actions (`v1:<a>:<id>:<hmac8>`, `<a>` one or two letters; the full list is `CALLBACK_ACTIONS` in `security/telegram.ts`): `w`/`u` Watched/Unwatched on an Episode message; `nw` Watched from the `/next` list; `ew`/`eu` Watched/Unwatched in a season page; `v` open the season page holding an Episode; `t` mark up to here (every Aired, Unwatched Episode up to that one in story order: non-Specials plus the Episode itself, FR-22) from a Release Batch alert or its list, or from a Show's Backlog list; `l` list a Release Batch alert's Episodes with their Watch States (the id is the User's alert id; another User's alert reads as gone); `b` list a Show's Backlog from a single-Episode alert (the id is the Show id; read through the User's own Watching Shows, so another User's Show lists nothing); `o` open a Show; `f` the `/shows` status menu; `p<status>` a page of Tracked Shows (the id is the page); `s<status>` set a Show's Show Status from its Show view; `a<status>` add a `/search` result. `<status>` is `w` Watching, `q` Plan to Watch, `p` Paused, `d` Dropped.
- A button that changes data redraws the message it is on from the User's current data (the `/next` list, the season page, the Show view). `/search` calls the Catalog and is limited to 10 per chat per minute; a Catalog failure gets a reply instead of a retry.
- After a callback, the original message is edited (e.g. "✅ Visto" → "↩️ Desmarcar") so the chat reflects the current state.

## 10. PWA

- React SPA, routes: `/` (Pendientes), `/proximos`, `/series` (with search, design §3.3), `/series/:id`, `/ajustes`.
- TanStack Query for server state; optimistic updates on watch-state mutations with rollback on error.
- `vite-plugin-pwa`: precache app shell; runtime cache `GET /api/me|backlog|upcoming|shows*` network-first (5 s timeout) for offline read-only (FR-26); `GET /api/system/status` is not cached. Not stale-while-revalidate: a stale answer served online would undo optimistic marks on refetch. The cache holds the signed-in User's data despite the API's `Cache-Control: no-store`, so a successful sign-out, any 401 and the sign-in screen delete it. A sign-out the server did not confirm (e.g. offline) keeps the session and the cache, and says sign-out needs a connection.
- Phase 3: IndexedDB op queue flushed on `online` / app focus; Web Push subscription in Settings with iOS install guidance.
- Theme follows `prefers-color-scheme`; design tokens in CSS variables. See [`design.md`](design.md).

## 11. External APIs and limits

| Service | Auth | Limits / notes |
|---|---|---|
| TVmaze | none | ~20 calls / 10 s per IP; cache aggressively; use `/updates/shows` for incremental refresh. Attribution required (CC BY-SA). |
| Trakt | OAuth app, PKCE (client id only) on `auth.trakt.tv`; API on `api.trakt.tv` | Standard app: `GET` 500 per 5 min and `POST`/`PUT`/`DELETE` 1 per second, per user; `429` with `Retry-After`; `420` = account limit (do not retry). Access token 7 days; refresh tokens single-use. Watched endpoints paginated (cap 250 per page): follow `X-Pagination-*`. One Development app for both environments; a free Trakt account keeps one connected community app ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)). |
| Telegram Bot API | bot token | ~30 msgs/s global, 1 msg/s per chat; ample for one User. |
| Healthchecks.io | ping URL | Free tier: 20 checks. |
| Cloudflare free | — | 100k requests/day, 10 ms CPU/invocation, 50 external subrequests and 50 D1 queries per invocation (a `batch()` is one query), 5 Cron Triggers, D1 5 GB with daily row read/write quotas. |

## 12. Testing strategy

- **Domain (unit)**: `airedAt`, `deliverAfter`, `nextEpisode`, `backlog`, `releaseBatches`, LWW merge, reconcile diff, callback HMAC. Table-driven with edge cases (DST in network zone, date-only, specials, season drops).
- **Integration** (Workers Vitest plugin + real D1): every route; isolation suite; webhook dedupe; outbox retry with Trakt "already present"; job steps with fake providers and a fake clock; budget exhaustion and cursor resume.
- **Contract**: recorded fixtures for TVmaze and Trakt responses.
- **E2E** (Playwright, WebKit + Chromium): sign-in with virtual authenticator, add show, mark watched, offline read.

## 13. Risks

| Risk | Mitigation |
|---|---|
| 10 ms CPU limit exceeded by large payloads | Small units of work per step (CPU cannot be budgeted from inside a Worker, §8); measure in staging; fallback Workers Paid ($5/mo). |
| TVmaze lacks a Show / wrong air time | `CatalogProvider` interface; TMDB provider later; manual override of air time per Show (phase 3). |
| Trakt API/terms change for free apps | Sync is isolated behind `TraktClient`; app keeps working standalone. |
| iOS Web Push only when installed; no action buttons | Telegram stays the primary channel. |
| Duplicate Trakt plays | Outbox pre-check before retry. |
| Lost Trakt refresh response (single-use refresh tokens) | Refresh early, once a week, at the start of a tick; store the new pair first; `needs_relink` + "Reconectar" in Ajustes, with the outbox kept ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)). |
| The Owner's free Trakt account allows one connected community app | The Owner chooses before linking in production; staging uses a separate test account. |
