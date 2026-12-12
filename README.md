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
