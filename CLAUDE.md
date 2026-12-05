# TV Episode Tracker

Converse with the user in Spanish; write every file (code, docs, comments, commit messages) in English.

Domain language is in `CONTEXT.md`: use its terms in code and docs. Requirements, design and decisions live in `docs/` (`spec.md`, `architecture.md`, `design.md`, `plan.md`, `adr/`).

## Adversarial review gate

Run this gate before opening a pull request, and again before merging one into `main` (spec DP-1/DP-2):

1. Spawn one reviewer subagent with the Agent tool, `model: "sonnet"`, `subagent_type: "general-purpose"`, in the foreground. Give it: the diff against `origin/main`, the requirement or plan item the change implements, and the paths of `CONTEXT.md`, `docs/spec.md` and `docs/architecture.md` to read.
2. Brief it as an adversary whose goal is to break the change: wrong behaviour on edge cases, one User reaching another User's data, retries that duplicate effects (architecture §7), work that can exceed the free-tier budget (architecture §8), secrets in code, and anything that contradicts the spec, architecture or ADRs. Ask for findings ranked blocking / should-fix / nit, each with a concrete failing scenario and file:line.
3. Verify each finding yourself against the code before acting on it. Fix the real ones and commit; answer the rest with a reason.
4. Re-run the reviewer on the new diff while any blocking finding was fixed, until a run returns no blocking findings.
5. Record the result in the PR description's "Adversarial review" section: reviewed commit SHA and one line per finding with its outcome.

The gate is done when the latest reviewed SHA equals the branch head and the section accounts for every finding.
