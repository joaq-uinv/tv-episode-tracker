# TV Episode Tracker

Personal tracker for TV shows: watched/unwatched episodes, reliable new-episode alerts (Telegram first, Web Push later) and two-way Trakt sync. Runs on free tiers (Cloudflare Workers + D1).

Status: Phase 1 (MVP) in progress: staging deploys on every merge to `main`; production by hand (Production, below).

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
2. From `apps/worker`: `pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --env <env>`, then `TELEGRAM_WEBHOOK_SECRET` the same way: a random value of 32+ characters from `A-Z a-z 0-9 _ -`, e.g. `openssl rand -hex 32`.
3. From the repository root, with the same two values in the environment: `node scripts/telegram-webhook.mjs https://<worker-host>`.
4. In the app: Ajustes → Telegram → Vincular, then send the code to the bot.

If the bot does not answer: Ajustes → Estado del sistema says whether the Worker has the bot's secrets, and `TELEGRAM_BOT_TOKEN=… node scripts/telegram-webhook.mjs --info` (the token in the environment, as in step 3) prints where the webhook points and Telegram's last delivery error. No URL means step 3 never ran for this bot; a URL on another environment's host means that run took the bot over. The Worker answers 401 when the webhook secret differs from its own (re-run step 3 with the stored value), 404 when it lacks the bot's secrets, and 500 on a transient failure, which Telegram retries.

Rotating `TELEGRAM_WEBHOOK_SECRET` (re-run step 3) invalidates every button already sent. A new bot token for a different bot restarts Telegram's update ids: clear the `telegram_updates` table first, or its updates are dropped as duplicates until the rows expire.

### Healthchecks.io (per environment)

The scheduled Worker pings a Healthchecks.io check after every tick. It pings `/fail` instead when a job has failed 3 times in a row, or at once when a tick itself throws (architecture §8, spec FR-70), so the Owner is emailed when ticks stop or break.

1. Create one check per deployed environment (e.g. `tv-tracker-staging`, later `tv-tracker-production` once production is deployed): a single check would mask one environment's silence with the other's pings. Schedule: period 5 minutes, grace 15 minutes. Healthchecks.io emails the account's address by default.
2. Store the check's ping URL (`https://hc-ping.com/<uuid>`) as that environment's `HEALTHCHECK_URL` secret, either from `apps/worker` with `pnpm exec wrangler secret put HEALTHCHECK_URL --env <env>` (logged in to the account that owns the Worker), or in the Cloudflare dashboard: Workers → the environment's Worker → Settings → Variables and Secrets → Add → type Secret → Deploy.
3. Confirm on the check's page that its first ping arrives within about 5 minutes. Ajustes → Estado del sistema showing "Healthchecks: Configurado" only means the secret exists, not that pings arrive. If none arrives, check the URL; on staging, the logs say why it was refused.

The ping URL is a secret: anyone holding it can mark the check up or down. It must be an `https` URL with no query, fragment or login, or the Worker refuses it and logs only that. If it leaks, make a new check with the same schedule (step 1), replace the secret, then delete the old check. Without the secret, nothing is pinged.

### Production

Production is the Worker `tv-episode-tracker` with the D1 database `tet-production`. It is deployed by hand, never on merge: staging deploys every merge to `main`, and production takes a commit once it has run on staging.

1. GitHub → Settings → Environments → New environment `production`: Deployment branches and tags → Selected branches → `main`; Required reviewers → the Owner; Environment secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` (the same values as `staging`'s).
2. Actions → Deploy production → Run workflow (branch `main`), then approve it. It applies the D1 migrations to `tet-production`, then deploys the Worker and the PWA. The log ends with the Worker's URL (`https://tv-episode-tracker.<subdomain>.workers.dev`).
3. Secrets, from `apps/worker` with `--env production`: `BOOTSTRAP_TOKEN` before the first sign-in (Phase 1a in docs/plan.md), the bot's two (Telegram bot, above) and `HEALTHCHECK_URL` from a production check (Healthchecks.io, above). A secret takes effect without a redeploy.
4. Sign in on the production URL with the bootstrap token, delete `BOOTSTRAP_TOKEN`, link Telegram, and check Ajustes → Estado del sistema.

A migration reaches production only when it is deployed there, after staging has run it. Production keeps no Workers Logs.

### Logs (staging)

Staging keeps Workers Logs (`apps/worker/wrangler.toml`; free plan: a daily allowance, kept 3 days); production has none. In the dashboard: Workers → `tv-episode-tracker-staging` → Observability. Filter `$workers.eventType` = `scheduled` for the ticks: each invocation shows its CPU and wall time; a completed tick also logs a `{"tick": …}` line with the steps run and the `fetch` calls and queries used, and a failed one logs `dispatcher: tick failed` instead (a tick killed for exceeding the CPU limit logs neither). Logged errors are redacted (architecture §8).
