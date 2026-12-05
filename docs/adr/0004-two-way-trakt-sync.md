# Two-way Trakt Sync with an outbox and a daily reconcile

The Owner still marks episodes on Trakt occasionally, and built this app because Trakt's own alerts are unreliable. Watched marks must therefore flow both ways without losing or duplicating plays.

## Decision

- **Initial import**: when a User links Trakt, their full watched history is imported (first watched date kept).
- **App → Trakt**: every Watched/Unwatched change is written to an outbox and pushed to Trakt. `POST /sync/history` is not assumed to be idempotent (Trakt records multiple plays), so before retrying a push the worker checks whether Trakt already has the episode as watched.
- **Trakt → App (incremental)**: every 15 minutes the worker calls `last_activities`; only if episode activity changed does it fetch history since the last cursor. Re-reading a change the app itself pushed is a no-op.
- **Trakt → App (removals)**: Trakt history does not report removals, so once a day the worker diffs the full watched set. An episode unwatched on Trakt is unwatched in the app unless the app marked it after the previous reconcile; then the app wins.
- Shows and Episodes that cannot be matched between the Catalog and Trakt are listed for manual review and never block the rest of the sync.

## Considered options

- One-time import only: rejected, the Owner still uses Trakt.
- Trakt as the source of truth: rejected, it ties alerts and isolation of Users' data to a third party.
- Union ("watched anywhere wins"): rejected in favour of honouring deliberate un-marks on Trakt.
