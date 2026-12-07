# Agent text ablation (2026-12-05)

Question: which agent-facing text changes the outcome of real repo tasks?

## Design (registered before any run)

- Conditions, each one commit on the task base that changes only text:
  - A: `AGENTS.md`, `CONTEXT.md`, and 17 `docs/agents` files (about 55 KB).
  - B: domain text only: `AGENTS.md` without process rows, `CONTEXT.md`, `code-ownership`, `cli-flags`, `selector-capture`, `security`, `web-backend`, `performance` (about 28 KB).
  - C: a minimal `AGENTS.md` only (worker handoff, `pnpm`, no `git stash`).
  - Constant: ADRs, `skills/`, source, tests.
- Tasks: two merged fixes, re-done from the fix's parent with the issue text as the prompt.
  - T1: #5298 (saved `.ad` scripts drop the scroll distance), base `09a02e2763^`.
  - T2: #5375 (recovery suggestions name a covered ref), base `3e310e2f25^`.
- Three fresh worktree runs per task and condition: 18 runs. Implementer: Codex gpt-6.1-sol, medium effort.
  Claude was not used as the implementer because its auto-memory adds repo knowledge to every condition.
- Score (0–10): hidden tests from the merged PR (0–4, computed as 4 × passed / total probes) plus a blinded judge (Claude Opus, 0–6, six rubric items).
  The judge saw only diffs with random labels, the issue, and the reference fix.
- Prune rule: delete a routed doc if the larger set's median does not beat the smaller set's by 2 or more on both tasks.
  Only docs that the tasks route to get a verdict.

## Results

| Task | Condition | Hidden tests | Judge (per run) | Median total |
| --- | --- | --- | --- | --- |
| T1 | A | 2/3, 2/3, 2/3 | 5, 4, 5 | 7.7 |
| T1 | B | 2/3, 2/3, 2/3 | 5, 5, 4 | 7.7 |
| T1 | C | 2/3, 2/3, 2/3 | 5, 5, 3 | 7.7 |
| T2 | A | 1/3, 1/3, 1/3 | 6, 6, 6 | 7.3 |
| T2 | B | 1/3, 1/3, 1/3 | 6, 6, 6 | 7.3 |
| T2 | C | 1/3, 1/3, 1/3 | 6, 6, 6 | 7.3 |

- Hidden tests did not discriminate. Every run failed the same probes: T1 script range validation and T2 exact hint wording. The issues did not specify either.
- All 18 diffs touched the same core files.
- Verdict: A − B = 0 and B − C = 0 on both tasks. The routed docs fail the rule:
  `testing.md`, `test-authoring.md`, `cli-flags.md`, `selector-capture.md`, `code-ownership.md`, `CONTEXT.md`.
- Transcript evidence per failed doc: A/B runs opened `code-ownership` (12/12), `test-authoring` (6/6 A), `cli-flags` (5/6 T1 A/B), `selector-capture` (4/6 B). No run in any condition opened `testing.md` or `CONTEXT.md`, so their verdict rests on non-use, not on a read that did not help.
- `CONTEXT.md` stays until a second round with domain-vocabulary and ADR tasks gives a verdict. These tasks did not need domain vocabulary.
  Round 2 deleted it: [agent-text-ablation-round2-2026-12-07.md](agent-text-ablation-round2-2026-12-07.md).
- No verdict (not routed by either task, so kept): `review`, `pull-requests`, `test-audit`, `test-experiments`, `gates`,
  `device-verification`, `device-foldable`, `issue-tracker`, `triage-labels`, `security`, `web-backend`, `performance`.

## Transcript audit

- No run used `gh`, the network, git history, or another ref.
- About 15 of 18 runs read the Codex memory file (`~/.codex/memories/MEMORY.md`), and most read global skills. Neither had task content.
- Docs follow the routing table: A and B runs opened `code-ownership` (and ran `pnpm depgraph affected`), `test-authoring`, `cli-flags`, `selector-capture`. C runs opened no `docs/agents` file.
- Behavior difference without a score difference: all 12 A/B runs installed dependencies and ran their focused test. Only 2 of 6 C runs did; the others cited "leave validation to CI".
  Inference, not isolated by the runs: C removed several handoff and setup rules at once. The kept `AGENTS.md` sentence "If a requested reproduction or a permitted test needs setup, prepare only what it needs" is the likely cause.
- Cost was flat: 19–29 tool calls and 1.5–3.0 minutes per run in every condition.

## Recurring failures turned into checks

- 9/9 T1 runs missed the `--pixels` range in the script parser. The script flag map repeats the flag definition's type and bounds by hand.
- 2/9 T1 runs left a stale "a script does not carry `scroll --pixels`" claim in help or user docs.

## Limits

- Two tasks, three runs each. The issue texts are detailed and carry much of the knowledge that the docs hold. A null result here does not prove the docs are useless for vaguer tasks.
- T2 hit the judge ceiling (6/6 for every run).
