# Host everything on Cloudflare's free tier (Workers, D1, Pages, Cron Triggers)

The app must cost nothing to run, be reachable from a browser and an iPhone, receive Telegram webhooks and check for newly aired episodes every few minutes. We chose Cloudflare Workers (API + bot webhook), D1 (SQLite database), Pages (PWA) and Cron Triggers (schedule), all in TypeScript.

## Considered options

- **Supabase**: Postgres and auth included, but free projects are paused after about 7 days of low database activity. A personal tracker can easily be idle that long, and a paused project means missed alerts.
- **Vercel Hobby**: cron jobs run at most once per day, too coarse for "notify when an episode airs".
- **Cloudflare**: always on, minute-level cron on the free tier, HTTPS endpoints for webhooks, single language across client and server.

## Consequences

- We are bound to D1's SQLite dialect and the Workers runtime (no Node-only libraries, CPU time limits per request). Keeping data access behind a repository layer limits the cost of moving later.
