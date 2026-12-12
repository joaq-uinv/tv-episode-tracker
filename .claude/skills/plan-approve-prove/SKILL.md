---
name: plan-approve-prove
description: Use when the user asks which files would change, what and why, before any implementation; says "don't implement yet" or wants to approve a plan first; asks for before/after proof (a video, recording or screenshots) of a change; or wants the errors found during a change turned into tests or lint rules. Also when invoked as /plan-approve-prove <task>.
---

# Plan, approve, prove

Three gates. Nothing is edited before the person approves. Nothing is done until there is proof they can watch. Every error found on the way leaves a test, a lint rule or a check behind.

Reply in the language the person writes in.

## Phase 1: Plan. Your turn ends here.

Read-only work only: read files, search, run the code to reproduce the problem. No edits, no new files, no installs, no commits.

Your answer has these parts, in this order:

1. **Recommendation**, one line: what you will change and why this approach.
2. **Evidence**: the command that shows the problem today and its real output.
3. **Files**: a table `| File | Change | Why |`. Mark new files `(new)`. Name tests and lint files too.
4. **UX / DX / AX**: one line each. What gets better for the end user, the developer, and the next agent that works here. "No change" is a valid answer.
5. **Risks**: what could break and how the plan avoids it.
6. **Guards**: which errors from the evidence become a test, a lint rule or a check (see Phase 3).
7. **Proof**: what the before/after recording will show, and how (see `before-after-proof`).
8. **Estimate**: concrete time.
9. **Question**: the last line asks for approval and names the actions: "Approve editing X and Y and adding test Z?"

Then stop and wait.

| Thought | Reality |
|---|---|
| "It's a one-line fix" | One-line fixes still get the plan. The plan is short. |
| "They said 'fix it'" | Invoked through this skill, "fix it" means plan it. |
| "I'll write the test now, it's harmless" | A new file is an edit. Wait. |
| "I'll do it and show the plan after" | The old behavior is gone, so there is no "before" to record. |

**Approval** is an explicit yes. If the person changes the plan, show only the rows that changed and ask again.

## Phase 2: Implement in checkpoints

1. **Record "before" first**, from the unchanged code, before the first edit.
2. **Write the failing test** that reproduces the problem. Run it and keep the red output.
3. **Make the change.** Run the test (green) and the project's full test and lint commands.
4. **Report each checkpoint** as `Checkpoint N of M done: <what>. Evidence: <command + result>. Next: <what>.` If the person has asked to validate each checkpoint, stop after each one.

## Phase 3: Every error leaves a guard

"Errors" means the reported problem plus every mistake found while working: a failed command, a wrong assumption, a flaky step.

| Kind of error | Guard | Proof the guard works |
|---|---|---|
| Wrong behavior in the code | Regression test | It fails on the old code and passes on the new |
| A pattern visible in source text (banned call, wrong import, missing option) | Rule in the project's existing linter (a custom rule or `no-restricted-syntax`) | The lint fails on a sample that has the pattern |
| An environment or tooling trap (wrong runtime version, partial install) | A preflight check script with a test | The check fails in the broken setup |
| A process mistake by the agent | One line in the project's agent instructions (CLAUDE.md, AGENTS.md) | None needed |

- Use the project's existing test runner and linter. Do not add a new framework for a single guard.
- If lint config or CI is protected in this project, propose the rule in the report rather than editing it.
- If an error cannot be guarded, say so and why.

## Phase 4: Prove and report

Use the `before-after-proof` skill to build the recording. Then run the `adversarial-review` skill on the change; never merge or report done before it is recorded. If its fixes change recorded behaviour, record the "after" again. Then report:

- **Proof**: a link or path to the before/after media.
- **Checkpoints**: each with its status.
- **Guards added**: file, plus the red-then-green evidence.
- **Review**: reviewer and model, rounds, last verdict, findings fixed and findings recorded.
- **Not verified**: anything you could not run, stated plainly.
- **Next action**: one, small.

## Common mistakes

- Recording "before" after editing, with `git stash`. This misses untracked files and new dependencies. Record before you edit, or use a separate worktree at the base commit.
- Writing a test that passes on the old code. That test guards nothing. Run it red first.
- Writing a UX/DX/AX line in general terms ("improves maintainability"). Name the concrete change: "support no longer sees 'OK' for `ana@`".
