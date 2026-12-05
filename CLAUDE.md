# TV Episode Tracker

Converse with the user in Spanish; write every file (code, docs, comments, commit messages) in English.

Domain language is in `CONTEXT.md`: use its terms in code and docs. Requirements, design and decisions live in `docs/` (`spec.md`, `architecture.md`, `design.md`, `plan.md`, `adr/`).

## Adversarial review gate

Every pull request passes this gate, docs-only and one-line changes included (spec DP-1/DP-2). Run it before opening the PR, and re-run it whenever the branch head moves afterwards: new commits, a rebase, or an update from `main`.

1. `git fetch origin main`, then write `git diff origin/main...HEAD` to a file in the scratchpad.
2. Spawn one reviewer with the Agent tool: `model: "sonnet"`, `subagent_type: "general-purpose"`, foreground. Give it the diff file path, the head SHA, the requirement or plan item the change implements, and these paths to read: `CONTEXT.md`, `docs/spec.md`, `docs/architecture.md`, `docs/plan.md`, `docs/adr/`. On a re-run, also give it the previous findings and say which commits are new.
3. Brief it as an adversary whose goal is to break the change. For code: wrong behaviour on edge cases, one User reaching another User's data, retries that duplicate effects (architecture §7), work that can exceed free-tier limits (architecture §8 and §11), secrets in code. For docs: contradictions between documents, stale cross-references, wording that would mislead an agent. For both: anything that contradicts the spec, architecture or ADRs. Ask for findings ranked **blocking** / **should-fix** / **nit**, each with file:line and a concrete failing scenario.
4. Verify each finding yourself against the files. Fix the real ones and commit; answer the rest with a reason.
5. Re-run steps 1–4 on the new head. Stop after the third run that still returns blocking findings, and hand the decision to the Owner.
6. Open the PR (or update it), then fill its "Adversarial review" section: "Review run on" = the reviewed SHA, "Findings" = one line per finding with its outcome, plus the reviewer's ranked list. Editing the PR description does not move the head and needs no re-run.

**Blocking** means the change, if merged, would cause data loss, let one User reach another User's data, duplicate an external effect, break a stated requirement, or contradict the spec, architecture or an ADR. A blocking finding you rebut needs the Owner's sign-off before merge.

If the reviewer cannot be run on a Sonnet model (tool or model unavailable, subagent fails), stop and tell the Owner; the gate passes only with a Sonnet reviewer.

The gate is done when the "Review run on" SHA equals the branch head, every finding has an outcome, and no blocking finding is open without the Owner's sign-off.
