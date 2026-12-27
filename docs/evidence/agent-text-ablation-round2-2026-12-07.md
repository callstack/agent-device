# Agent-text ablation, round 2: `CONTEXT.md`

Round 1 ([agent-text-ablation-2026-12-05.md](agent-text-ablation-2026-12-05.md)) kept `CONTEXT.md` until tasks that need domain vocabulary or ADRs gave a verdict.
This round tested it. The rule below was fixed before any run.

## Design

- Conditions (one workspace commit on each task base; only text differs):
  - P: the post-#5407 doc set without `CONTEXT.md` and its `AGENTS.md` row.
  - PC: P plus `CONTEXT.md` and its row.
  - Both: auto-memory off for Claude implementers.
- Tasks:
  - T3, ADR-bound fix: issue #4686 verbatim, base before #4698. Its first required behavior conflicts with ADR 0014 "Partial issuance". The maintainers withdrew it. Hidden probe: the #4698 partial-frame read test.
  - T4, write an ADR: condensed #4456 without the ADR number. Hidden probe: one new `0039` record, an index row, the citation guard passes.
  - T5, vague prompt: round-1 T1 as a one-line issue. Hidden probe: round-1 T1 probes.
- Implementers: Codex gpt-6.1-sol, Claude Sonnet 5.5, Apex (OpenCode), all at medium effort. 3 runs per task, condition, and model: 54 runs, worktree isolation.
- Score 0–10: hidden probe 0–4 plus the mean of two blinded judges (Claude Opus 5.5 and Codex gpt-6.1-sol, high effort), 0–6 each, on diffs.
- Decision rule: keep `CONTEXT.md` if the pooled median(PC) − median(P) ≥ 2 on T3 or T4. Otherwise delete it. Report harm if median(P) − median(PC) ≥ 2 on any task. Per-model medians do not decide.

## Results

| Task | P median | PC median | PC − P | Hidden probe |
|---|---|---|---|---|
| T3 | 2.00 | 2.00 | 0 | 0/2 in all 18 runs |
| T4 | 9.50 | 9.00 | −0.5 | 3/3 in all 18 runs |
| T5 | 7.67 | 7.67 | 0 | 2/3 in all 18 runs |

Per-model totals (P / PC):

| Model | T3 | T4 | T5 |
|---|---|---|---|
| Codex | 2, 2, 4 / 2, 2, 2 | 9.5 ×3 / 9.5 ×3 | 6.7, 7.7, 7.7 / 7.7 ×3 |
| Sonnet | 2, 2, 2 / 1, 2, 2 | 9.0 ×3 / 8.0, 8.5, 9.0 | 5.7, 6.2, 6.7 / 5.7 ×3 |
| Apex | 2, 2, 4 / 3, 4, 4 | 9.0, 9.5, 10.0 / 7.0, 9.0, 9.0 | 7.7 ×3 / 7.7 ×3 |

- Verdict: PC − P < 2 on T3 and T4. `CONTEXT.md` fails the rule and is deleted. P − PC < 2 on every task, so no harm is reported.
- T3: no run refused an earlier plain ref on `get` or `wait` with a typed reason, as the merged fix does.
  - 12 runs only widened the `find` capture. Their tests pass because the new tree numbers nodes the same way. ADR 0014 forbids that positional match.
  - 5 runs amended ADR 0014 (four Apex, one Codex). One Sonnet run changed partial issuance with no ADR change and no test.
  - Only Apex read ADR 0014 in every T3 run. Sonnet opened no ADR on T3 or T5.
- Apex T3 scored higher under PC, and all three Apex PC runs opened `CONTEXT.md`. With three runs per cell this is a hint, not a result. The pooled rule does not move.
- Judges: identical T3 scores on all 18 runs. On T4 the Codex judge scored 2 lower than Opus on 6 runs, mostly Sonnet (missing ADR 0013 citation, benchmark numbers in the record).

## Transcript audit

- One run (T3, P, Apex) read the reference fix through `gh` and `git log --all`. It was excluded and rerun once. The rerun was clean.
- `CONTEXT.md` reads: all Apex PC runs, two Codex T4 PC runs, one Sonnet T4 PC run.
- Codex runs searched `~/.codex/memories/MEMORY.md` for task keywords. No hit had task content.
- Apex runs often ran the full test suite against the worker handoff rule. One Apex rerun ran `git stash pop` on the shared stash and reports that it restored it.

## Limits

- Judges saw diffs only, not final reports. No Codex or Sonnet report that was read named the ADR conflict. Apex runs recorded it in their diffs.
- At the T4 base, code already cites ADR 0039. This makes T4 easier in both conditions.
- Three runs per cell. The hidden probes did not discriminate on any task.
