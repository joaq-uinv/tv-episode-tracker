# Delivery Plan — TV Episode Tracker

Status: agreed · Last updated: 2027-01-01
Inputs: [`spec.md`](spec.md), [`architecture.md`](architecture.md), [`design.md`](design.md), [`adr/`](adr/).

Approach: vertical slices, test-first for domain rules and isolation. Each phase ends deployable. Estimates assume one developer part-time and are indicative.

## Throughout

- Renew the repository's interaction limit (collaborators only) before it expires on 2027-06-12, then re-date this item: GitHub caps each limit at six months (ADR 0006).
- Every pull request passes the adversarial review gate (spec DP-1/DP-2; procedure in [`CLAUDE.md`](../CLAUDE.md), record in the PR template).

## Phase 0 — Foundations (≈ 2–3 days)

- [x] Monorepo: pnpm workspaces (`apps/worker`, `apps/web`, `packages/shared`), TS strict, ESLint, Prettier.
- [x] `wrangler.toml` with `staging`/`production` environments; the Worker also serves the PWA as static assets (ADR 0005).
- [x] Owner: Cloudflare account and D1 databases `tet-staging` / `tet-production` (ids in `wrangler.toml`).
- [x] Owner: account API token (Workers Scripts edit + D1 edit, no IP filter), stored as secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` on the GitHub environment `staging`; `DEPLOY_ENABLED=true` as a **repository** variable (a job-level `if` cannot see environment variables). On the public repository (ADR 0006) the secrets were re-created on 2026-12-12; `DEPLOY_ENABLED` was created on 2026-12-13, after the two pinning items below.
- [x] Drizzle schema + first migration (users, passkeys, recovery_codes, sessions, shows, episodes, tracked_shows, watch_states, applied_ops, job_state).
- [x] Pin the CI's third-party actions by commit SHA and add `.github/dependabot.yml` for version updates, before the deploy is re-enabled: on a public repository a moved action tag would otherwise run with the Cloudflare token. `pnpm lint` rejects unpinned actions (`scripts/check-action-pins.mjs`, tested in `pnpm test`).
- [x] Once the pinning is on `main`, enable the repository setting that requires actions pinned to a full commit SHA, so GitHub refuses unpinned actions too, and restrict allowed actions to GitHub's own and `pnpm/action-setup`; then check that CodeQL default setup still runs, and expect a Dependabot bump to an action outside that list to fail CI until the list is widened. What stays unpinned: pnpm itself, downloaded by `pnpm/action-setup` at the version in `packageManager`, and CodeQL default setup, whose actions GitHub manages.
- [x] Protect `main` on GitHub: the public repository's ruleset "Protect main" blocks deletion and force pushes and requires a pull request with the CI job `check` passing (ADR 0006). The `staging` environment deploys only from `main`.
- [x] Vitest with `@cloudflare/vitest-plugin` (successor of `vitest-pool-workers`); GitHub Actions: lint, format, typecheck, test, build; deploy to staging on `main` once enabled.
- [x] `UserId` branded type + repository base that requires it; isolation test harness (Users A/B fixture); ESLint forbids importing the minter or casting to `UserId` outside `src/security/**`, and type-aware rules block `any` values from reaching it.
- [x] First staging deploy: migration `0000_init` applied to `tet-staging`, Worker and PWA published, `GET /api/health` returns `{"status":"ok"}` (2026-12-12).
- **Exit**: empty Hono app and PWA shell deployed to staging; CI green. Met on 2026-12-12 in the archived repository; on the public repository the staging deploy runs since 2026-12-13, when `DEPLOY_ENABLED` was created.

## Phase 1 — MVP: track, mark, alert via Telegram (≈ 2–3 weeks)

### 1a. Auth
- [x] Passkey registration (bootstrap token for the first one) and login; sessions; logout; list/revoke passkeys.
- [x] Recovery codes (generate, hash, use once).
- [x] Origin check, CSP, rate limit on auth routes.
- [x] Owner: before the first sign-in on each environment, `wrangler secret put BOOTSTRAP_TOKEN --env <env>` with a random value of at least 32 characters (e.g. `openssl rand -base64 32`); once the Owner exists it is refused and the setup form says the account is already set up (409), and the Owner deletes it after the first sign-in (`wrangler secret delete BOOTSTRAP_TOKEN --env <env>`). Set and used on staging and production (the Owner signed in on both by 2026-12-31); its deletion afterwards is not confirmed (see 1f). Once a custom domain exists, set `APP_ORIGIN` to it (architecture §5.7).

### 1b. Catalog & tracking
- [x] `CatalogProvider` + TVmaze implementation (search, show with episodes, updates) with fixtures (built in TVmaze's documented shape; re-check against live payloads once staging can reach TVmaze).
- [x] Domain: `airedAt`, `nextEpisode`, `backlog`, `releaseBatches`, `upcoming` (unit tests first); the SQL queries behind Next Episode, Backlog and Upcoming are tested to agree with them.
- [x] Endpoints: search, track/untrack/status, show detail, backlog, upcoming.
- [x] `POST /watch-states` with opId dedupe + LWW; "previous N" prompt support (`previousUnwatched`), season / up-to-here (`seasonEpisodes`, `upToHere`) in `packages/shared`.
- [x] Isolation tests for all of the above.

### 1c. PWA screens
- [x] App shell, tab bar, theming tokens (light/dark), sign-in screen.
- [x] Pendientes with optimistic "Visto" + undo; Show detail; Mis series + search/add sheet; Próximos. (Design §3.3's long-press menu on a poster is not built: status and Quitar are on the Show detail's status chip.)
- [x] Ajustes: account, passkeys, quiet hours, digest toggle.
- [x] `vite-plugin-pwa`: manifest, icons, offline read-only cache.

### 1d. Telegram
- [x] Owner: bot created with BotFather; secrets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET`; `scripts/telegram-webhook.mjs` run per environment. Staging and production each have their own bot, linked by 2026-12-31.
- [x] Webhook with secret token; `telegram_updates` dedupe.
- [x] Link flow (one-time code, `/link`, deep link); unlinked-chat guard; unlink in Ajustes.
- [x] Callback data HMAC; `✅ Visto` / `↩️ Desmarcar` editing the message.
- [x] Commands: `/next`, `/backlog`, `/upcoming`, `/search`, `/shows`, `/help`. ("Mark up to here" (`t`) and the Release Batch list (`l`) came with Alerts in 1e.)

### 1e. Scheduler & alerts
- [x] Dispatcher with budget + cursors; `job_state` (metered `fetch` and D1, per-step cadence, lock; no steps yet).
- [x] `catalogRefresh` (updates endpoint + per-show refresh, `episode_air_history`).
- [x] `detectAired` → alerts with Quiet Hours; `deliverAlerts` (Release Batch grouping, at-least-once). Until the buttons below, a Release Batch alert opens its season page (`v`).
- [x] The alert buttons "mark up to here" (`t`) and "list the Batch" (`l`) (spec FR-51, architecture §9).
- [x] The single-Episode alert's `[📋 Pendientes de la serie]` button (design §4).
- [x] Postponement Notices (`detectPostponed`; `deliverAlerts` sends them).
- [x] Weekly Digest (`weeklyDigest`; `deliverAlerts` sends it).
- [x] `housekeeping` step: purge expired sessions, WebAuthn challenges, stale `rate_limits` rows, link codes, `telegram_updates`, `applied_ops` (architecture §8).
- [x] Healthchecks.io ping + self-alert after 3 failures.
- [x] System status in Ajustes (spec FR-72): jobs, failures, pending alerts; Trakt's last sync and outbox arrive with Phase 2.
- [x] Check how workerd rejects a metered response body cut off at the tick's deadline: with a new `TimeoutError`, not the signal's reason, so `meteredFetch` now tells that cut apart by which signal fired (architecture §8; `test/meteredFetch.test.ts`).
- [x] Measure CPU/subrequests per tick in staging (Workers Logs, on in staging); tune budgets. First measure: calls and queries far within budget; CPU 12–27 ms over the 10 ms limit, all ticks `ok`. Second measure (2027-01-01, after loading the API on the first request): 24 h of ticks still at 12–28 ms with 0 errors, one cold first request 47 ms, so start-up is not billed to the invocation and the lazy import of the API is reverted (architecture §8). Tick CPU over 10 ms is recorded as an accepted risk on the free plan; Workers Paid, the Owner's decision, if `exceededCpu` appears.
- [x] An alert whose `sendMessage` Telegram answered 200 but whose body read was cut is sent again (next tick after a deadline cut, after the retry backoff after a network one). Decided (Owner, 2026-12-26): keep the resend. Recording it as sent with no message id would read as "told the User nothing" (no Postponement Notice, a re-alert if it moves), so it would need a new marker; the case is rare and a duplicate is harmless.

### 1f. Production
- [x] Manual production deploy: `.github/workflows/deploy-production.yml` (run by hand on `main`, in the GitHub environment `production`; only the tip of `main`, once staging deployed it and the checks pass again; migrations, then the Worker and PWA).
- [x] Owner: GitHub environment `production`, set up before the first run (deployment branches: `main` only; required reviewer: the Owner; secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`), then the first deploy (README: Production). First deploy on 2026-12-29 (7b2de9d); the environment's protections are not confirmed (open item below).
- [x] Owner: production secrets (`BOOTSTRAP_TOKEN` for the first passkey, `HEALTHCHECK_URL` from a production check) and a bot of its own (README: Telegram bot (per environment); each environment's webhook secret generated fresh, never shared). Done by 2026-12-31: the Owner signed in on production and linked a production bot created for it, so staging kept its own bot and no move was needed (README: Moving a bot to another environment applies only to a bot an environment already holds). `HEALTHCHECK_URL` and the fresh webhook secret are not confirmed (open item below).
- [x] Walk the MVP acceptance criteria (spec §7: 1, 3, 4, 5, 6, 8, 9) in production; criterion 4's "on Trakt" part comes with Phase 2. Walked on 2026-12-31 with a step list for every criterion; the Owner reported that it all went well, as a whole, not criterion by criterion. Criterion 9 is the isolation tests, which pass in CI and in the production workflow.
- [ ] Owner: confirm what the walk did not confirm one by one: criteria 1 (Face ID on iPhone and a passkey on desktop), 3 (an unlinked chat gets no data; the guard is also covered by tests), 4 (an Episode airing at 22:00 ART alerted by 22:15, with a working `✅ Visto`), 5 (an Episode airing at 03:00 ART alerted at 08:00) and 6 (one Alert for a whole season) as such Episodes air in daily use; criterion 8 (pings stopped → Healthchecks.io email) and production's `HEALTHCHECK_URL` and a production webhook secret generated fresh, not staging's; `BOOTSTRAP_TOKEN` deleted on both environments (`pnpm exec wrangler secret list --env <env>` from `apps/worker`); and the GitHub environment `production`'s protections (`main` only, the Owner as required reviewer).
- **Exit**: acceptance criteria 1, 3, 4, 5, 6, 8, 9 from the spec pass in production. Owner uses it daily. Closed by the Owner on 2026-12-31 after the walk; not yet verified one by one: the open item above. The staging CPU measure (1e) was not taken before closing; it was taken on 2027-01-01 (the lazy import reverted, tick CPU over 10 ms accepted).

## Phase 2 — Trakt Sync (≈ 1–1.5 weeks)

Order: link first, then import (the most value: it brings the history in), then push, then pull and reconcile. Each slice is a pull request that works on its own.

- [x] Update the design to Trakt's current API: PKCE without a Client Secret, 7-day access tokens with single-use refresh tokens, rate limits, paginated watched endpoints, the import as a scheduler step, one Development app, the free account's one-app limit ([ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)).
- [x] Before the scheduler steps below: specify how the Trakt steps act per User under the isolation rules (architecture §5.1: `security/traktUsers.ts`).
- [x] With the first Trakt scheduler step: run the token refresh (`refreshIfDue`) as the first unit of each User's Trakt work in a tick (ADR 0007), so no token lapses. The `traktImport` step refreshes every linked account's token when due, import or not, until the push and pull steps take it over.
- [ ] Owner: before linking, the Trakt app and secrets (Owner setup checklist, item 3), a separate Trakt account for staging, invited to the Development app, and, since the Owner's account is free (one connected community app), whether any other app connected to it may be disconnected.
- [x] Trakt OAuth with PKCE (`trakt_oauth_states`); link/unlink (revoke); AES-GCM token encryption; refresh at most 2 days before expiry, storing the new pair first; `needs_relink` and "Reconectar" in Ajustes. The refresh is built and tested as a unit (`services/traktLink.ts`, `refreshIfDue`) but nothing runs it yet: the first Trakt scheduler step runs it first for each User, after the per-User isolation item above. Until then an access token lapses 7 days after it is issued (used or not), which nothing in this slice needs; unlinking with a lapsed token may not reach Trakt, and Ajustes then says to remove the app in Trakt's Connected apps. A first link does not start an import yet: the import slice starts one for every account that has neither an import nor `sync_started_at`.
- [x] Before the import: the staging CPU measure of Phase 1e, since Trakt adds work to the ticks. Taken on 2027-01-01 (Phase 1e); the import's own ticks will be measured in staging too.
- [x] Matching (TVDB/IMDb → TVmaze via its lookup; season/number, regular seasons only) + `sync_issues` report.
- [x] Import as the `traktImport` step, with progress and preview in Ajustes, then confirm or cancel; Re-import. A first link starts an import, and so does the slice's release for every account linked before it that has neither an import nor `sync_started_at` (the step starts it). At most 2 Shows matched per tick (the Owner's choice, 2027-01-01); its ticks are measured in staging (`exceededCpu`). The Trakt and TVmaze lookup fixtures are hand-built from the documentation, not recorded: the first staging import checks them against live answers. A first confirm queues outbox `add`s that nothing sends yet.
- [ ] Outbox push with backoff, at most one `POST` per second per User, and a check on Trakt before every `add`, retries included (ADR 0007). With it, every watch change queues an item (the cancel rule of architecture §4), and a first-confirm `add` whose Episode is no longer Watched is skipped, since changes made before this slice queued nothing. Before it reaches production, staging must not push to the Owner's real Trakt account (a second Trakt account, or staging unlinked).
- [ ] Pull via `last_activities` + paginated history; daily reconcile with removals (ADR 0004).
- [ ] Integration tests with recorded Trakt fixtures, including duplicate-play prevention.
- [ ] Trakt's last sync and pending outbox items in Ajustes → Estado del sistema (spec FR-72).
- **Exit**: acceptance criteria 2 and 7 pass.

## Phase 3 — Offline queue, Web Push, data rights (≈ 1–1.5 weeks)

- [ ] IndexedDB op queue, flush on focus/online, pending indicators (FR-27).
- [ ] Web Push: VAPID keys, subscription management, iOS "add to Home Screen" guidance, notification click → Episode in PWA; channel selection in Ajustes.
- [ ] Export JSON; delete account with fresh passkey assertion.
- [ ] Playwright e2e on WebKit + Chromium.

## Phase 4 — Nice to have (backlog, unscheduled)

- [ ] TMDB `CatalogProvider` for Shows TVmaze lacks.
- [ ] Manual air-time override per Show.
- [ ] Invite-only additional Users (no schema change needed).
- [ ] Stats (episodes/hours watched per month).

## Owner setup checklist (things only the Owner can do)

1. Create a Cloudflare account (free) and a GitHub repository.
2. Create one Telegram bot per environment with @BotFather and keep each token (a bot has one webhook).
3. Register one Trakt API application, kept as a Development app (it needs a verified GitHub account connected in Trakt's developer panel), with both callback URLs (`https://<staging host>/api/trakt/oauth/callback` and `https://<production host>/api/trakt/oauth/callback`) and the staging test account invited; PKCE needs no Client Secret. Store its Client ID as `TRAKT_CLIENT_ID` and a fresh random `TOKEN_ENCRYPTION_KEY` in each environment (README: Trakt; [ADR 0007](adr/0007-trakt-api-as-of-2026-12.md)).
4. Create one Healthchecks.io check per environment (period 5 min, grace 15 min) and store each ping URL as that environment's `HEALTHCHECK_URL` secret (README: Healthchecks.io).
5. Store all secrets with `wrangler secret put` (never in the repo), starting with `BOOTSTRAP_TOKEN` for the first passkey.
6. Create the GitHub environment `production` (main only, the Owner as required reviewer, the Cloudflare secrets) and run "Deploy production" (README: Production).

## Open risks to watch

- Free-tier CPU limit (10 ms per tick; not measurable from inside a Worker, so measured in staging). Ticks measure 12–28 ms, consistently over; accepted by the Owner on 2027-01-01 (spec NFR-5) while no tick is stopped. Fallback: Workers Paid, $5/month, the Owner's decision, if `exceededCpu` appears in staging (architecture §8).
- Trakt API changes (ADR 0007 records the API as checked on 2026-12-31; watched endpoints are paginated since July 2026).
- The Owner's free Trakt account allows one connected community app: linking this app may mean disconnecting another (ADR 0007).
- TVmaze coverage for non-US/UK shows.
