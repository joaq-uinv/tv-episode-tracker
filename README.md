# TV Episode Tracker

Personal tracker for TV shows: watched/unwatched episodes, reliable new-episode alerts (Telegram first, Web Push later) and two-way Trakt sync. Runs on free tiers (Cloudflare Workers + D1).

Status: Phase 1 (MVP) in progress.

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

1. Create the bot with @BotFather and keep its token.
2. From `apps/worker`: `pnpm exec wrangler secret put TELEGRAM_BOT_TOKEN --env staging`, then `TELEGRAM_WEBHOOK_SECRET` the same way: a random value of 32+ characters from `A-Z a-z 0-9 _ -`, e.g. `openssl rand -hex 32`.
3. From the repository root, with the same two values in the environment: `node scripts/telegram-webhook.mjs https://<worker-host>`.
4. In the app: Ajustes → Telegram → Vincular, then send the code to the bot.

Rotating `TELEGRAM_WEBHOOK_SECRET` (re-run step 3) invalidates every button already sent. A new bot token for a different bot restarts Telegram's update ids: clear the `telegram_updates` table first, or its updates are dropped as duplicates until the rows expire.

### Healthchecks.io (per environment)

The scheduled Worker pings a Healthchecks.io check after every tick. It pings `/fail` instead when a job has failed 3 times in a row, or at once when a tick itself throws (architecture §8, spec FR-70), so the Owner is emailed when ticks stop or break.

1. Create one check per deployed environment (e.g. `tv-tracker-staging`, later `tv-tracker-production` once production is deployed): a single check would mask one environment's silence with the other's pings. Schedule: period 5 minutes, grace 15 minutes. Healthchecks.io emails the account's address by default.
2. Store the check's ping URL (`https://hc-ping.com/<uuid>`) as that environment's `HEALTHCHECK_URL` secret, either from `apps/worker` with `pnpm exec wrangler secret put HEALTHCHECK_URL --env <env>` (logged in to the account that owns the Worker), or in the Cloudflare dashboard: Workers → the environment's Worker → Settings → Variables and Secrets → Add → type Secret → Deploy.
3. Confirm on the check's page that its first ping arrives within about 5 minutes. Ajustes → Estado del sistema showing "Healthchecks: Configurado" only means the secret exists, not that pings arrive. If none arrives, check the URL; on staging, the logs say why it was refused.

The ping URL is a secret: anyone holding it can mark the check up or down. It must be an `https` URL with no query, fragment or login, or the Worker refuses it and logs only that. If it leaks, make a new check with the same schedule (step 1), replace the secret, then delete the old check. Without the secret, nothing is pinged.

### Logs (staging)

Staging keeps Workers Logs (`apps/worker/wrangler.toml`; free plan: a daily allowance, kept 3 days); production has none. In the dashboard: Workers → `tv-episode-tracker-staging` → Observability. Filter `$workers.eventType` = `scheduled` for the ticks: each invocation shows its CPU and wall time; a completed tick also logs a `{"tick": …}` line with the steps run and the `fetch` calls and queries used, and a failed one logs `dispatcher: tick failed` instead (a tick killed for exceeding the CPU limit logs neither). Logged errors are redacted (architecture §8).
