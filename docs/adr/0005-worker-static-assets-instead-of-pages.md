# Serve the PWA from the Worker's static assets instead of Cloudflare Pages

ADR 0001 put the PWA on Cloudflare Pages and the API on a Worker, "on the same site". Without a custom domain the two get different hostnames (`*.pages.dev` and `*.workers.dev`), so the session cookie would be third-party for the API, and Safari on iPhone blocks third-party cookies. Routing `/api` from Pages to the Worker needs either a custom domain or an extra Pages Function proxy.

We serve the built PWA (`apps/web/dist`) as static assets of the same Worker (`[assets]` in `wrangler.toml`), with `run_worker_first = ["/api/*"]` and single-page-application fallback. One hostname, a first-party cookie, one deploy. Static asset requests are free and do not count against the Workers request quota.

## Consequences

- No Pages project to create; the Worker deploy ships both the API and the PWA.
- Moving to a custom domain later needs no architecture change.
- API and PWA deploy together: rolling back a bad API deploy also rolls back the PWA, and vice versa.
- Only `/api/*` runs Worker code first; any other path is answered by the assets (with the SPA fallback), so new Worker routes must live under `/api`.
- The system overview diagram's source (`docs/diagrams/system-overview.architecture.json`) describes the PWA as the Worker's static assets; the rendered SVG never named Pages, so it needs no change.
