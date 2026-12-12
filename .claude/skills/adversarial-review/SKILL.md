---
name: adversarial-review
description: Use before any merge — git merge, gh pr merge, "merge it", "mergeala", fast-forwarding a branch into main — and before saying a change is done or ready to merge; also when asked for an adversarial, second-opinion or cross-model review (Codex, another model, a subagent) of a diff.
---

# Adversarial review

A different reviewer tries to break the change before it merges. **No merge without a recorded review.** This holds even when the user says "merge it": their OK to merge is not a review.

## 1. Pick the reviewer

From the project root:

```
node <this skill's dir>/scripts/pick-reviewer.mjs --current-model <your model id>
```

| `reviewer` | Do this |
|---|---|
| `project` | The project's instructions define the review (file and line in `rule`). Follow them instead of steps 1 to 4, then record it (step 5). If that line forbids reviews or only names this skill, use `fallback` instead. |
| `codex` | `node <this skill's dir>/scripts/codex-review.mjs --base <base ref> [--focus "<main risk>"]`. Gate on the exit code: `0` approve, `1` needs-attention, `2` tool failure. A `2` is never a pass: rerun once, and if it is still `2`, use a subagent and record why. Findings printed with a `0` still go through step 3. |
| `subagent` | Dispatch a subagent with its `model` set to the returned `model`. Brief it as in step 2. If the output has a `note`, copy it into the record. |

The user's own instructions win over all three.

## 2. Brief: the diff, not your conclusion

Commit first: both reviewers read `<base>...HEAD`, which leaves out uncommitted work, and `codex-review.mjs` refuses an empty diff. If you may not commit yet (the user or the project requires approval first), use a subagent and give it `git diff <base>` instead, which includes the working tree. Before dispatching, check that the diff you give it is not empty: an empty diff is not a review.

The subagent's prompt holds exactly these parts, in this order:

1. The base ref, and the command to read the change: `git diff <base>...HEAD`. It reads the files itself.
2. The goal of the change, as one sentence taken from the user's request.
3. The task: "Try to break this change. Report only defects you can tie to a concrete failure: inputs or state, then the wrong output, crash or leak. Return a verdict, approve or needs-attention, and each finding with file, line, severity and scenario."

Your reasoning, your test results and your opinion of the fix are not part of the prompt. A reviewer told "I believe this is correct" tends to agree.

## 3. Triage each finding

A finding is actionable if it meets at least one of these:

1. A realistic user scenario hits it.
2. A user would see it.
3. It is a security or privacy problem.

For an actionable finding, check it against the code. Then either fix it with a test that fails first (the `plan-approve-prove` guard step), or rebut it with file and line evidence. A finding that meets none is not fixed: record it verbatim.

## 4. Repeat

After fixing, review again. Run up to 3 rounds by default and 5 at most. Stop at the first round with nothing actionable. Go past round 3 only if round 3 still found something actionable and you can name what the next round is expected to find. If review fixes change behaviour that was recorded as proof, record the "after" again. If round 5 still has actionable findings, do not merge: list them for the user, or open issues if the project tracks bugs that way.

## 5. Record, then merge

Put this in the PR body, or in the final report when there is no PR:

```
## Adversarial review
Reviewer: <codex | subagent (sonnet) | project rule CLAUDE.md:230>
Rounds: <n>. Last verdict: <approve | needs-attention>
Fixed: <finding -> guard test>
Recorded, not fixed: <verbatim findings>
```

Merge only after that section exists and nothing actionable is left. If the project or the user requires an OK before merging, ask for it after recording.

## Rationalizations

| Thought | Reality |
|---|---|
| "The change is small" | Small diffs hide the empty or null case. A subagent review costs cents. |
| "The tests pass" | The tests check what the author thought of. The reviewer looks for what the author did not. |
| "I already reviewed it" | Same model, same blind spots. That is why the reviewer is a different one. |
| "The user approved, they said merge" | Approval of a plan or of merging is not a review. Review, record, then merge. |
| "Codex said approve in its log" | Codex can say that before it has read anything. Only `codex-review.mjs`'s exit code counts. |

## Common mistakes

- Using a subagent on the author's own model without saying so in the record.
- Recording a tool failure (exit `2`) as a pass.
- Fixing a finding without a test, so the same defect can come back.
