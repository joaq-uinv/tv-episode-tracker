---
name: before-after-proof
description: Use when someone asks for proof that a change works: a before/after video, screen or terminal recording, side-by-side comparison, GIF or screenshots for a pull request or a review page; or when recording a browser with Playwright, comparing two branches visually, or attaching media to a PR.
---

# Before/after proof

Show the same steps, on the same data, run against the old code and the new code, side by side. Someone who never reads the diff should see what changed.

Scripts live next to this file. Run them with `node`, from the project root: `node <this-skill-dir>/scripts/<script>.mjs`. They work on macOS, Linux, Windows and WSL.

## 1. Preflight (about 10 seconds)

```bash
node <this-skill-dir>/scripts/check-proof-env.mjs --need docker
```

Fix every `[FAIL]` before you record. Each one has stopped a real recording: the wrong Node version, a Windows npm on WSL, a partial `node_modules`, no Docker.

## Two rules for every proof file

- **Captured, never typed.** Every log, screenshot and clip comes straight from the command that produced it (`cmd > before.log 2>&1`, `script`, Playwright). If you cannot capture something, say so in the report. Do not write the output out by hand. A hand-written "before" is not proof.
- **Kept in the project, in `.proof/`.** Not in `/tmp`, which other sessions share and which can hold another run's files. If `.proof/` is not ignored by git, say so in the report rather than committing it.

## 2. Get the "before" from the real old code

```bash
git worktree add --detach ../proof-before <base-ref>   # usually origin/main or the commit before your change
```

- Install dependencies inside that worktree (`npm ci`). Symlinking `node_modules` from another checkout resolves the wrong packages.
- Run before and after on **different ports**. Give each dev server its own cache directory: two Vite servers that share `node_modules/.vite` break each other.
- When you start a server, save its PID (`$!` in bash). To stop it, kill that PID and nothing else. `pkill -f <pattern>` can match your own shell and kill it.

## 3. Record with one script for both sides

| The change is in | Record | How |
|---|---|---|
| A web UI | Browser video | One Playwright script with `recordVideo` and a `BASE_URL` env var, run once per port |
| A CLI, an API or the backend | Terminal | `node <this-skill-dir>/scripts/record-terminal.mjs --out .proof/before --cwd ../proof-before -- "cmd 1" "cmd 2"`, then the same commands with `--out .proof/after --cwd .`. It writes a `.log` and an asciicast `.cast` without shell redirection, and records failures as `[exit N]` |
| Data or SQL | Query output | The same query before and after, saved as text |

- Use the same steps, the same data and the same viewport on both sides. Seed data or stub responses (Playwright `page.route`) instead of writing to a shared database.
- Show the user-visible result (the message, the screen state), not only the exit code.
- If Playwright browsers fail to launch (missing system libraries, no sudo), run them in the official image that matches your `@playwright/test` version: `docker run --rm --network host -v "$PWD":"$PWD" -w "$PWD" mcr.microsoft.com/playwright:v<version>-noble node record.mjs`.

## 4. Compose

```bash
node <this-skill-dir>/scripts/compose-before-after.mjs --before before.webm --after after.webm --out proof/
```

The script writes `proof/before-after.mp4` (side by side, the shorter clip holds its last frame) and `proof/before-after.gif`. It uses a native `ffmpeg` if there is one, otherwise Docker. Add `--dry-run` to print the ffmpeg commands without running them.

## 5. Publish

- **For a person:** an artifact or review page with the video, the two clips, and a one-line caption per side saying what appears.
- **In a pull request:** GitHub's API cannot upload attachments. Push the media to a media-only branch and embed it:

  ```bash
  node <this-skill-dir>/scripts/publish-pr-media.mjs --pr 123 --files proof/before-after.gif,proof/before-after.mp4 --dry-run
  ```

  Without `--dry-run`, the script commits the files to `pr-media/pr-123/` on a temporary worktree, pushes the commit, and prints the markdown to paste into the PR body. Pushing is outward-facing, so confirm with the person first. The script refuses `main`, `master` and the remote's default branch, and stops before pushing if it cannot work out the GitHub repo (pass `--repo owner/name`).

- Keep the recording scripts and helpers out of the product PR unless someone asks for them.

## Common mistakes

| Mistake | Effect | Instead |
|---|---|---|
| "Before" recorded after `git stash` | Untracked files and new dependencies leak into the "before" | Use a worktree at the base ref |
| Different steps on each side | The viewer cannot tell what changed | Run one script with a URL or directory parameter |
| Only the "after" | Nothing to compare | Always both, side by side |
| A 20 MB GIF | GitHub does not render it | The compose script caps the GIF at 6 fps and 1200 px wide |
