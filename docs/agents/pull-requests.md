# Open or update a PR

After validation, a request to open or ship a PR authorizes branch creation, commits, push, and PR creation. Merging and releasing need separate authorization.

## Validate

Follow [validation](testing.md).
A serialized gate stage can validate the pushed head instead.
An authorized incomplete draft can record a blocker. A blocker is not a pass.
Push once per review round. Each push restarts CI. Drafts skip device lanes.

For device-facing changes, follow [device verification](device-verification.md).
Report missing devices or commands.

- Published: the branch is pushed, the PR is open, and validation status is recorded at a named commit.
- Merge-ready: required checks pass at the head, with live evidence for device-facing changes.

Do not wait for CI merely to report publication.
Do not report skipped integration or coverage as passed.

## New public package

A new public package under `packages/` needs a safe transition on npm before its PR merges.
First, the maintainer publishes an empty placeholder version, for example `0.0.0`, under a dist-tag other than `latest`.
Then the maintainer configures the npm trusted publisher for the release workflow.
Only after these steps does the PR remove `"private": true`.

## Self-review

Give an independent reviewer the worktree, the merge-base SHA, the head SHA, and the task requirements.
In the first review, do not supply an implementation summary.
Review that SHA range with AGENTS.md and [review guidance](review.md).

In later rounds, supply the SHA reviewed before, its findings, and their dispositions.
Review the changes since that SHA and the interactions that they affect.
After a rebase, compare the branch ranges with `git range-diff <old-base>..<old-head> <new-base>..<new-head>`.
Fix accepted findings with the smallest change. Prefer configuration or deletion to new code.
Rerun affected checks.
For rejected findings, record a reason.
If no independent reviewer is available, read the full diff again cold. Report that limitation.
At the [review](review.md) growth thresholds, this fallback is not enough.

## Scope and commits

Keep gross diffs below 1,000 lines, or 2,500 for one coherent change in self-contained commits.
Stack only layers that can merge independently.
Rename-only `refactor(move)` PRs are exempt when `git diff -M90% --stat origin/main...HEAD` proves no material content change.
Use conventional commit prefixes, without agent tags.
Never push tags.
Put enforcement edits in a final `chore(gates): <what and why>` commit.

For conflicts or relevant upstream changes, rebase. Disjoint changes alone do not require rebase.
After a rebase, validate the new head. Keep old evidence attributed to its original SHA.

## PR body

The `pr-body` gate enforces the sections and the 250-word limit.
Update the body after each push. Open as draft only when requested or incomplete.

- `## Summary`: the invariant and behavior, the reason, the linked issue, and scope expansion.
- `## Before / after`: for `feat` and `fix`, up to 3 calls at base and head, with the
  output that differs. Or state `No observable change` with a reason.
- `## Value`: for a refactor, 2–4 numbers measured at base and head.
- `## Validation`: the tested SHA and receipt, command results, CI obligations, and unresolved risks.
  Use evidence accessible remotely.
  For docs-only changes, explain why runtime tests do not apply.

## Release and signing changes

`.github/CODEOWNERS` names the release owner for release and signing paths.
The branch ruleset on `main` and `0.22` requires the code owner's review for a PR that changes these paths.
A PR that changes no owned path needs no approval.
The release owner cannot approve a PR that they opened.
If the release owner opens such a PR, the release owner merges it with the admin bypass.
Use the admin bypass only for a reviewed release or signing change. Record the reason in the PR.
A job that holds a release secret runs only owned paths.
Do not add an unowned script, a dependency install, or a planned-source build to such a job.
