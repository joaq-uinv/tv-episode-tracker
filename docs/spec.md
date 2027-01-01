# Product Spec — TV Episode Tracker

Status: agreed · Last updated: 2027-01-01
Glossary: see [`CONTEXT.md`](../CONTEXT.md). Decisions: see [`docs/adr/`](adr/).

## 1. Problem

The Owner follows many TV shows and uses Trakt, but Trakt's new-episode notifications sometimes never arrive. They want a personal, free-to-run tracker that **reliably** tells them when a new Episode Airs, lets them mark Episodes Watched from the alert itself, and stays in sync with Trakt.

## 2. Goals

1. Never miss a New Episode Alert for a Watching show (reliability is the core value).
2. Mark Episodes Watched/Unwatched from a browser, an iPhone and Telegram, with one tap where possible.
3. Keep Watched marks consistent with Trakt in both directions.
4. Run at zero cost on free tiers.
5. Keep every User's data private: no User can ever read or change another User's data.

## 3. Non-goals

- Streaming availability ("is it on Netflix in Argentina?"): no reliable free data source.
- Movies, ratings, reviews, social features, recommendations.
- Rewatch counting (only Watched/Unwatched + first watched date).
- Native App Store app.
- Public sign-up. The instance has one Owner; more Users can be added later by invitation without schema changes.

## 4. Users and platforms

- **Owner** uses an iPhone (Safari, PWA installed to Home Screen) and a desktop browser. Time zone: `America/Argentina/Buenos_Aires`.
- UI and bot language: Rioplatense Spanish (strings externalised for future locales). Code, docs and identifiers in English.

## 5. Functional requirements

### 5.1 Account & security

- **FR-1** Sign-in with passkeys (WebAuthn); no passwords. The very first passkey is registered with a one-time bootstrap token that the Owner generates and stores as a platform secret before the first sign-in, and deletes afterwards; there is no public sign-up. A User can register several passkeys and revoke any of them.
- **FR-2** On first passkey registration the User gets 10 single-use recovery codes, shown once.
- **FR-3** Sessions are server-side, referenced by an `HttpOnly; Secure; SameSite=Lax` cookie, idle-expire after 30 days.
- **FR-4** Every read and write of user-owned data is scoped by the authenticated User on the server. Client-supplied user identifiers are never trusted.
- **FR-5** A User can export all their data as JSON.
- **FR-6** A User can delete their account; this deletes Tracked Shows, Watch States, Trakt tokens, the Linked Chat, passkeys and pending Alerts. Shared Catalog data (Shows, Episodes) is kept.
- **FR-7** Account and security settings (passkeys, linking/unlinking Telegram or Trakt, export, delete) are available **only** in the PWA, never through the bot.

### 5.2 Shows

- **FR-10** Search the Catalog (TVmaze) by title and add a Show as a Tracked Show with a Show Status (default **Watching**).
- **FR-11** When adding a Show, optionally "mark everything Watched up to Episode X".
- **FR-12** Change a Tracked Show's Show Status: Watching, Plan to Watch, Paused, Dropped. Remove a Tracked Show (keeps no Watch States).
- **FR-13** List Tracked Shows filtered by Show Status.
- **FR-14** Show detail: seasons (collapsible), each Episode with title, air date/time in the User's time zone and a Watched toggle. Specials are listed separately.
- **FR-15** In the PWA's Mis series, Completed Shows (CONTEXT.md) are listed apart, under "Finalizadas", and not under Watching (the bot's `/shows` still lists them as Watching). A Completed Show keeps its Show Status Watching, so its Alerts are unchanged, and it goes back to the Watching list as soon as it stops being Completed: a non-Special Episode gets a future air time (a new one, or an undated one that gets a date), Airs or appears Aired without being Watched, or is marked Unwatched.

### 5.3 Watching

- **FR-20** Toggle an Episode Watched/Unwatched. The UI updates optimistically.
- **FR-21** When marking an Episode Watched while earlier non-Special Episodes are Unwatched, the PWA offers "also mark the N previous ones". The bot does not ask (it marks only that Episode).
- **FR-22** "Mark whole season" and "Mark everything up to here" actions.
- **FR-23** Specials never count towards Next Episode, Backlog or Alerts unless explicitly marked.
- **FR-24** **Next Episode** per Tracked Show and **Backlog** (all Aired, Unwatched Episodes of Watching shows), grouped by Show, most recently aired first.
- **FR-25** **Upcoming**: Episodes of Watching shows airing in the next 14 days.
- **FR-26** Offline (MVP): the PWA shows the last loaded Backlog, Upcoming and Show details read-only; marking requires a connection.
- **FR-27** (phase 3) Offline queue: changes are stored locally with a client timestamp and operation id, and sent when the app is next open and online (iOS has no Background Sync). Pending changes are visibly marked.

### 5.4 Alerts

- **FR-30** A **New Episode Alert** is sent when an Episode of a Watching show Airs. Air time rules:
  - exact air timestamp → that instant;
  - date only → end of that day in the network's country time zone;
  - no date → never Aired.
- **FR-31** Episodes of the same Show Airing at the same instant form a **Release Batch** and produce one Alert ("8 new episodes of X (S2)") with a "see list" action.
- **FR-32** Alerts falling inside **Quiet Hours** (default 00:00–08:00, User's time zone) are held back and delivered when Quiet Hours end, one message per Release Batch (at most 5 messages per chat every 5 minutes, so a busy night arrives over a few minutes).
- **FR-33** Delivery is **at-least-once**: a rare duplicate is acceptable, a lost Alert is not (an Alert cancelled by an unlink, FR-42, or a Digest replaced by the next one, FR-35, is not lost).
- **FR-34** If an Episode the User was already alerted about is moved to a later air time, one **Postponement Notice** is sent.
- **FR-35** **Weekly Digest** every Monday 09:00 (User's time zone): Episodes of Watching shows airing in the next 7 days. Can be disabled. A Digest still undelivered when the next one is made is replaced by it; that is not a lost Alert (FR-33).
- **FR-36** Each Alert offers "✅ Watched" (per Episode) directly in the notification.
- **FR-37** No Alerts for Paused, Dropped or Plan to Watch shows, and none for Episodes already Watched when they Air (e.g. synced from Trakt).

### 5.5 Notification Channels

- **FR-40** MVP channel: **Telegram** bot. Phase 3: **Web Push** (on iPhone only when the PWA is installed to the Home Screen, iOS ≥ 16.4; action buttons are not shown on iOS, so tapping opens the Episode in the PWA).
- **FR-41** The User chooses which channels are active in Settings.
- **FR-42** Linking Telegram: the PWA shows a one-time code (valid 10 minutes); the User sends `/link <code>` to the bot. The bot ignores every chat that is not a Linked Chat, except for `/start` and `/link`. Unlinking (in the PWA) closes the User's pending Alerts (New Episode Alerts, Postponement Notices, Weekly Digests) unsent: it cancels their delivery, which is not a lost Alert (FR-33), and a later link, to the same chat or another, gets no backlog (that week's Digest included); what Airs after it is alerted as usual.

### 5.6 Telegram bot

- **FR-50** Commands: `/next` (Next Episode per Watching show), `/backlog`, `/upcoming`, `/search <title>` (results with "add" buttons), `/shows` (Tracked Shows by status, with buttons to change status and to open a Show's seasons), `/help`.
- **FR-51** Inline buttons: mark Watched/Unwatched, mark up to here, change Show Status, add Show.
- **FR-52** Messages include Show and Episode names (accepted: Telegram can see them).
- **FR-53** Repeated webhook deliveries are processed once (dedupe by `update_id`).

### 5.7 Trakt Sync

- **FR-60** Link Trakt via OAuth (with PKCE) from the PWA. Tokens are stored encrypted (AES-GCM, key held as a platform secret) and refreshed before expiry. If Trakt refuses a refresh, the PWA shows Trakt as needing to be reconnected; changes keep queuing and are sent once it is reconnected (ADR 0007).
- **FR-61** On linking, import the full watched history (first watched date kept) and add the corresponding Shows as Tracked Shows with status Watching (User can review before confirming). The import runs in the background; the PWA shows its progress and the preview once it is ready, and nothing changes until the User confirms. Confirming keeps every Show Status and watched state the app already has (an earlier first watched date from Trakt replaces the app's). On the first import, Episodes Watched in the app but not on Trakt are sent to Trakt, and the preview says how many; a Re-import sends nothing.
- **FR-62** Every Watched/Unwatched change in the app is pushed to Trakt through an outbox with retries. Before retrying an "add to history", check Trakt to avoid duplicate plays.
- **FR-63** Every 15 minutes, check Trakt `last_activities`; if episode activity changed, pull history since the last cursor and apply it.
- **FR-64** Daily reconcile: diff the full Trakt watched set; an Episode unwatched on Trakt becomes Unwatched in the app unless the app changed it after the previous reconcile (then the app wins and is pushed again), or its push to Trakt is still pending or was refused by Trakt (it lacks that Show or Episode, or an account limit was hit), until a later push succeeds or Trakt is seen to have it (ADR 0007).
- **FR-65** Shows/Episodes that cannot be matched (via TVDB/IMDb ids, then season/episode numbers) are listed in a "Not matched" report in Settings; they never block the sync.
- **FR-66** "Re-import from Trakt" action in Settings.

### 5.8 System health

- **FR-70** Every scheduled run pings a dead-man's-switch monitor (Healthchecks.io free tier), which emails the Owner if pings stop.
- **FR-71** If a job fails 3 consecutive times, the bot sends the Owner a "system problem" message (at most once per hour per job).
- **FR-72** Settings shows the Owner system status: last successful Catalog refresh, last Trakt sync, pending outbox items, recent failures.

## 6. Non-functional requirements

- **NFR-1 Cost**: $0/month on Cloudflare free tier (Workers with static assets, D1, Cron Triggers) + TVmaze (no key) + Trakt API (free) + Telegram Bot API + Healthchecks.io free.
- **NFR-2 Alert latency**: an Alert is sent within 15 minutes of the Episode Airing (outside Quiet Hours).
- **NFR-3 Isolation**: automated tests prove that User A cannot read or modify User B's data through any HTTP endpoint or bot command.
- **NFR-4 Idempotency**: every write path tolerates retries (see architecture §7).
- **NFR-5 Platform limits**: each scheduled invocation stays within free-tier limits (10 ms CPU, 50 external subrequests, 50 D1 queries) by processing bounded batches and resuming from a cursor: subrequests and queries are counted against a per-tick budget, and CPU is kept low by small units of work, measured in staging. Exception accepted by the Owner on 2027-01-01: ticks measure 12–28 ms of CPU, over the 10 ms; none was stopped in staging over the 24 h measured. The app stays on the free plan (NFR-1) while that holds; if Cloudflare starts stopping ticks, moving to Workers Paid is the Owner's decision (architecture §8).
- **NFR-6 Secrets**: never in the repository; stored as Cloudflare secrets.
- **NFR-7 Accessibility**: WCAG 2.2 AA contrast in light and dark themes; all actions reachable by keyboard and VoiceOver.
- **NFR-8 Performance**: PWA shell loads < 2 s on 4G; Backlog interaction feels instant (optimistic updates).

## 7. Acceptance criteria

Criteria 2 and 7 belong to phase 2 (Trakt Sync); the rest to the MVP. See [`plan.md`](plan.md).

1. Owner signs in with Face ID on iPhone and Touch ID/another passkey on desktop.
2. Owner links Trakt; the import shows matched Shows and a "Not matched" list; confirming creates Tracked Shows and Watch States.
3. Owner links Telegram with a one-time code; an unlinked chat gets no data from the bot.
4. A Watching show's Episode airing at 22:00 ART produces a Telegram Alert by 22:15 with a working "✅ Watched" button; the Episode then appears Watched in the PWA and on Trakt.
5. An Episode airing at 03:00 ART is alerted at 08:00 ART.
6. A whole season released at once produces exactly one Alert.
7. Marking an Episode on trakt.tv shows up as Watched in the app within 15 minutes; un-marking it on Trakt is reflected after the next daily reconcile.
8. Stopping the scheduled job results in a Healthchecks.io email.
9. Isolation tests pass for every endpoint.

## 8. Development process

- **DP-1 Adversarial review**: changes reach `main` only through pull requests. Every pull request, with no exemptions, is reviewed before it is opened and again whenever its branch head moves before merge into `main`; the reviewer is an independent subagent running on a Sonnet model, with no access to the authoring conversation (on a re-run it also receives the previous findings and the raw log and diff of what changed since the last run). Its brief is adversarial: it tries to break the change (bugs, cross-User data leaks, idempotency violations, free-tier limit overruns, drift from this spec, [`architecture.md`](architecture.md), [`design.md`](design.md) and the ADRs) rather than confirm it.
- **DP-2 Findings**: every finding is either fixed or answered with a reason, and the outcome is recorded in the pull request description under "Adversarial review". A change with an open blocking finding is not merged; disputing a blocking finding needs the Owner's sign-off. The review runs at most four times per pull request; after the fourth run the Owner decides, and may waive a further run for any later head change. If the reviewer cannot run, the change waits until it can, or until the Owner waives the gate. Every waiver covers one head: it is recorded in the pull request with that head's SHA, and a later head move needs a new waiver.
- The procedure the coding agent follows lives in [`CLAUDE.md`](../CLAUDE.md).
