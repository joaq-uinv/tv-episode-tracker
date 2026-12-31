# TV Episode Tracker

A personal tracker for TV shows: which episodes have been watched, which are pending, and alerts when new episodes air.

## Language

### People

**User**:
A person with their own private tracking data. No User can ever see or affect another User's data.
_Avoid_: Account, member, viewer

**Owner**:
The first and, for now, only User, who runs the instance.

### Shows and episodes

**Show**:
A TV series as described by the external catalog (title, seasons, episodes, schedule). Shared reference data, not owned by any User.
_Avoid_: Series, program, title

**Episode**:
One installment of a Show, identified by season number and episode number, with an air time.
_Avoid_: Chapter, capítulo

**Special**:
An Episode outside the regular seasons (season 0).

**Aired**:
An Episode whose air time has passed. An Episode with no air time has not Aired. An Episode with an air date but no time is considered to Air at the end of that day in the network's country.

### Tracking

**Tracked Show**:
A Show a User has added to their list, together with that User's Show Status. Private to the User.
_Avoid_: Subscription, follow, favorite

**Show Status**:
A User's relationship to a Tracked Show: **Watching**, **Plan to Watch**, **Paused** or **Dropped**.

**Watched / Unwatched**:
Whether a User has seen a given Episode. Every Episode of a Tracked Show is Unwatched until the User marks it Watched.

**Next Episode**:
For a Tracked Show, the earliest Aired, Unwatched, non-Special Episode.

**Completed Show**:
A Watching show with at least one Aired non-Special Episode, every one of them Watched, and no non-Special Episode with a future air time. Episodes with no date do not count, so a show waiting for its next date is Completed until one is announced. It stays Watching (Alerts keep coming) and stops being Completed as soon as that no longer holds: a non-Special Episode gets a future air time (a new one, or an undated one that gets a date), or an Aired one is Unwatched (it just Aired, appeared late, or was unmarked). Shown as "Finalizadas" in Mis series.
_Avoid_: Ended (the Catalog's own word for a show that stopped airing)

**Backlog**:
All Aired, Unwatched Episodes of a User's Watching shows: what the User has "to watch".
_Avoid_: Queue, to-do

### Notifications

**New Episode Alert**:
A message telling a User that an Episode of one of their Watching shows has just Aired. It lets the User mark that Episode Watched directly.

**Release Batch**:
Several Episodes of the same Show that Air at the same time (e.g. a whole season dropped by a streaming service). Announced in a single New Episode Alert.

**Postponement Notice**:
A message telling a User that an Episode they were already alerted about has been moved to a later air time.

**Weekly Digest**:
A message listing the Episodes of a User's Watching shows that will Air in the next 7 days.

**Notification Channel**:
Where a User receives Alerts and Digests: **Telegram** or **Web Push**.

**Quiet Hours**:
A daily time window, in the User's time zone, during which Alerts are held back and delivered when it ends. It may cross midnight (22:00–07:00); equal start and end mean the User has no Quiet Hours.

**Linked Chat**:
A Telegram chat that a User has explicitly bound to their account with a one-time code. The bot acts only for Linked Chats.

### External services

**Catalog**:
The external source of Show and Episode data (TVmaze).

**Trakt Sync**:
Keeping a User's Watched marks consistent between this app and their Trakt account.
_Avoid_: Scrobble (Trakt's term for automatic playback tracking)

## Relationships

- A **Show** has many **Episodes**.
- A **User** has many **Tracked Shows**; each refers to exactly one **Show**.
- A **User** marks **Episodes** as **Watched**, only for **Shows** they track.
- A **User** has at most one **Linked Chat**, and a **Linked Chat** belongs to exactly one **User**.
- **New Episode Alerts** are sent only for **Tracked Shows** whose **Show Status** is **Watching**.

## Flagged ambiguities

- "a ver" was resolved into two concepts: the **Backlog** (episode level) and **Plan to Watch** (show level).
