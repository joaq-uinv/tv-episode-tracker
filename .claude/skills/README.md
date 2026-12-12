# Agent skills (vendored)

These skills are copied unchanged from [joaq-uinv/agent-skills](https://github.com/joaq-uinv/agent-skills) at commit `17ab43a`, under its MIT license (`LICENSE` in this folder).

- `plan-approve-prove`: plan before any edit, approval before work, before/after proof after it.
- `before-after-proof`: before/after recordings for a review page or pull request.
- `adversarial-review`: a different reviewer tries to break the change before it merges.

The project's own rules win over these skills. In particular, the adversarial review gate in `CLAUDE.md` is this project's review rule, so `adversarial-review` defers to it (its `project` reviewer path).

The scripts are excluded from this repository's ESLint and Prettier runs; they are linted and tested upstream. To update, copy `skills/` from a newer upstream commit and change the commit above. If the `agent-skills` plugin is also installed, turn it off for this project (`"enabledPlugins": {"agent-skills@joaq-uinv-skills": false}` in `.claude/settings.local.json`) so the agent does not see two copies.
