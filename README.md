# TV Episode Tracker

Personal tracker for TV shows: watched/unwatched episodes, reliable new-episode alerts (Telegram first, Web Push later) and two-way Trakt sync. Runs on free tiers (Cloudflare Workers + D1).

Status: Phase 1 (MVP) closed on 2026-12-31 and in production; Phase 2 (Trakt Sync) next. Staging deploys on every merge to `main`; production by hand (Production, below).

## Development

Requires Node 22+ and pnpm 10 (`corepack enable`).

- `pnpm install`
- `pnpm test` · `pnpm lint` · `pnpm typecheck` · `pnpm format:check`
- `pnpm --filter @tet/worker db:migrate:local` then `pnpm --filter @tet/worker dev` (API on :8787)
- `pnpm --filter @tet/web dev` (PWA, proxies `/api` to :8787)
- After changing `apps/worker/src/db/schema.ts`: `pnpm --filter @tet/worker db:generate`

- Glossary: [`CONTEXT.md`](CONTEXT.md)
- Spec: [`docs/spec.md`](docs/spec.md)
- Architecture: [`docs/architecture.md`](docs/architecture.md)
- UX & visual design: [`docs/design.md`](docs/design.md) · mockup sources in [`docs/mockup/`](docs/mockup/)
- Delivery plan: [`docs/plan.md`](docs/plan.md)
- Decisions: [`docs/adr/`](docs/adr/)
- Agent workflow (incl. the adversarial review gate): [`CLAUDE.md`](CLAUDE.md)

### Telegram bot (per environment)

A bot has one webhook, so each environment has its own bot (production: the one the Owner uses; staging: a test bot).

1. Create the bot with @BotFather and keep its token.
2. From `apps/worker`: `pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --env <env>`, then `TELEGRAM_WEBHOOK_SECRET` the same way: a random value of 32+ characters from `A-Z a-z 0-9 _ -`, e.g. `openssl rand -hex 32`, generated fresh for each environment and never shared between them: it also signs the message buttons, so a shared one would let a button sent by one environment act on the other's data.
3. From the repository root, with the same two values in the environment: `node scripts/telegram-webhook.mjs https://<worker-host>`.
4. In the app: Ajustes → Telegram → Vincular, then send the code to the bot.

If the bot does not answer: Ajustes → Estado del sistema says whether the Worker has the bot's secrets, and `TELEGRAM_BOT_TOKEN=… node scripts/telegram-webhook.mjs --info` (the token in the environment, as in step 3) prints where the webhook points and Telegram's last delivery error. No URL means step 3 never ran for this bot; a URL on another environment's host means that run took the bot over. The Worker answers 401 when the webhook secret differs from its own (secrets cannot be read back: store a new one with step 2, then re-run step 3 with it), 404 when it lacks the bot's secrets, and 500 on a transient failure, which Telegram retries. The last error stays listed after later deliveries succeed, so check its date. If the Worker holds the token of a different bot, its replies fail and the webhook still shows no error: compare the bot in step 1 with the one you message.

Rotating `TELEGRAM_WEBHOOK_SECRET` (re-run step 3) invalidates every button already sent. A new bot token for a different bot restarts Telegram's update ids: clear the `telegram_updates` table first, or its updates are dropped as duplicates until the rows expire.

#### Moving a bot to another environment

Sending needs no webhook, so an environment keeps sending through a bot while it holds the bot's token: take the bot off the old environment first, or every Alert goes out twice. For a bot moving from staging to production (the numbered steps in brackets are those of the list above):

1. Only if staging holds the bot's token (`pnpm exec wrangler secret list --env staging` from `apps/worker` lists `TELEGRAM_BOT_TOKEN`; Ajustes → Estado del sistema shows the bot as configured only when the webhook secret is stored too, so it is not the check): create a new staging bot [1], store its token and a fresh webhook secret on staging [2], clear staging's update ids (`pnpm exec wrangler d1 execute DB --env staging --remote --command "delete from telegram_updates"` from `apps/worker`), and register the new bot's webhook on the staging host [3]. From here staging sends nothing through the old bot. Staging's link survives the swap (a private chat has the same id with every bot), so its Alerts reach you through the new bot once you send it `/start`; until then Telegram refuses them and they are marked failed. Unlink in staging's Ajustes to stop them.
2. On production, store the moved bot's token and another fresh webhook secret [2], and register the bot's webhook on the production host [3], which takes it off staging. Buttons on messages staging sent through this bot stop working: they were signed with staging's secret.
3. Link production [4] once you can sign in there.

If you skipped step 1, staging has no bot yet: give it a test bot later with the list above.

### Trakt (one app, both environments)

Trakt Sync uses one Trakt API app, kept as a Development app, for staging and production ([ADR 0007](docs/adr/0007-trakt-api-as-of-2026-12.md)). Sign-in uses PKCE: there is no Client Secret to store.

1. On Trakt, connect a verified GitHub account in the developer panel, then create the app at `https://app.trakt.tv/settings/apps/api/new` with both callback URLs, one per line, exactly: `https://<staging host>/api/trakt/oauth/callback` and `https://<production host>/api/trakt/oauth/callback` (the host of `APP_ORIGIN` once it is set). Invite the staging test account to the app, so staging tests never touch your real history.
2. From `apps/worker`, for each environment: `pnpm exec wrangler secret put TRAKT_CLIENT_ID --env <env>` (the app's Client ID, the same in both), then `TOKEN_ENCRYPTION_KEY` the same way: a random value of 32+ characters, e.g. `openssl rand -hex 32`, generated fresh for each environment and never shared. Changing it later makes the stored tokens unreadable: unlink and link again in Ajustes (once the sync steps run, a refresh with an unreadable token also marks the account for "Reconectar").
3. In the app: Ajustes → Trakt → Vincular. A free Trakt account keeps one connected app at a time: linking may disconnect another app you use there.

### Healthchecks.io (per environment)

The scheduled Worker pings a Healthchecks.io check after every tick. It pings `/fail` instead when a job has failed 3 times in a row, or at once when a tick itself throws (architecture §8, spec FR-70), so the Owner is emailed when ticks stop or break.

1. Create one check per deployed environment (e.g. `tv-tracker-staging` and `tv-tracker-production`): a single check would mask one environment's silence with the other's pings. Schedule: period 5 minutes, grace 15 minutes. Healthchecks.io emails the account's address by default.
2. Store the check's ping URL (`https://hc-ping.com/<uuid>`) as that environment's `HEALTHCHECK_URL` secret, either from `apps/worker` with `pnpm exec wrangler secret put HEALTHCHECK_URL --env <env>` (logged in to the account that owns the Worker), or in the Cloudflare dashboard: Workers → the environment's Worker → Settings → Variables and Secrets → Add → type Secret → Deploy.
3. Confirm on the check's page that its first ping arrives within about 5 minutes. Ajustes → Estado del sistema showing "Healthchecks: Configurado" only means the secret exists, not that pings arrive. If none arrives, check the URL; on staging, the logs say why it was refused.

The ping URL is a secret: anyone holding it can mark the check up or down. It must be an `https` URL with no query, fragment or login, or the Worker refuses it and logs only that. If it leaks, make a new check with the same schedule (step 1), replace the secret, then delete the old check. Without the secret, nothing is pinged.

### Production

Production is the Worker `tv-episode-tracker` with the D1 database `tet-production`. It is deployed by hand, never on merge: staging deploys every merge to `main`, and the production workflow deploys only the tip of `main`, once staging has deployed that commit and the checks pass again in the workflow.

1. Before the first run (a run names the environment, and GitHub would create it unprotected): GitHub → Settings → Environments → New environment `production`: Deployment branches and tags → Selected branches → `main`; Required reviewers → the Owner; Environment secrets `CLOUDFLARE_API_TOKEN` (the account token staging uses, or a new one with the same permissions; GitHub never shows a stored secret) and `CLOUDFLARE_ACCOUNT_ID`. The approval gates this workflow only: the same token can change any Worker of the account.
2. Actions → Deploy production → Run workflow (branch `main`), then approve it. It refuses a commit that is not the tip of `main` or that staging has not deployed successfully, runs the checks, applies the D1 migrations to `tet-production`, then deploys the Worker and the PWA. The log ends with the Worker's URL (`https://tv-episode-tracker.<subdomain>.workers.dev`).
3. Secrets, from `apps/worker` with `--env production`: `BOOTSTRAP_TOKEN` before the first sign-in (Phase 1a in docs/plan.md) and `HEALTHCHECK_URL` from a production check (Healthchecks.io, above). Storing a secret with `wrangler secret put` deploys it at once.
4. The bot: production's own bot, with steps 1 to 3 of Telegram bot (per environment) above (`--env production`, the production host). To give production a bot that staging holds instead, follow steps 1 and 2 of Moving a bot to another environment (above).
5. Sign in on the production URL with the bootstrap token, delete `BOOTSTRAP_TOKEN`, link Telegram [4], and check Ajustes → Estado del sistema.

A migration reaches production only when it is deployed there, after staging has run it. Migrations are forward-only and are applied before the new Worker goes live, so each must keep the Worker already deployed working (add tables and nullable columns; drop or rename only in a later release, once no deployed code uses them). Production may take several migrations at once and deploys only the tip of `main`, so a pull request that drops what an earlier one stopped using waits until production runs that earlier one. Production keeps no Workers Logs (`observability` off in `wrangler.toml`).

If a deploy goes wrong, from `apps/worker`: `pnpm exec wrangler deployments list --env production`, then `pnpm exec wrangler rollback <version-id> --env production` with the version deployed just before the first bad code deploy: the entry right above it in the list (newest last), even when its source is a secret change, since it holds the good code and the secrets of that time. Not the last code upload: secrets stored after it (as in steps 3 and 4) are not in it, and rolling back to it would drop them. Without an id, rollback takes the deployment before the latest one, and every `wrangler secret put` or `secret delete` is a deployment too, so it may keep the bad code. A rollback restores the chosen version's secrets: when they differ, wrangler lists them and asks to confirm, so read the list first. Migrations stay applied, so the previous Worker must still work on the new schema (the rule above).

Data can be restored to a point in time with D1 Time Travel (`wrangler d1 time-travel restore DB --env production --timestamp …`; the free plan keeps 7 days). It undoes everything written since, schema included (also revoked sessions and passkeys, used recovery codes and unlinked chats come back): a restore to before a migration reverts it under the deployed Worker, and Alerts sent since become pending and are sent again.

To ship a fix, merge it and run the workflow again. Re-running an old run is refused once something newer is on `main`; while the rolled-back commit is still the tip, a re-run would deploy it again (it still needs your approval).

### Logs (staging)

Staging keeps Workers Logs (`apps/worker/wrangler.toml`; free plan: a daily allowance, kept 3 days); production has none. In the dashboard: Workers → `tv-episode-tracker-staging` → Observability. Filter `$workers.eventType` = `scheduled` for the ticks: each invocation shows its CPU and wall time; a completed tick also logs a `{"tick": …}` line with the steps run and the `fetch` calls and queries used, and a failed one logs `dispatcher: tick failed` instead (a tick killed for exceeding the CPU limit logs neither). Logged errors are redacted (architecture §8).
