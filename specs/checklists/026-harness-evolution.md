# 026 — Specification quality checklist

**Reviewed 2026-12-13** · [Spec](../026-harness-evolution.md) · [Plan](../026-harness-evolution-implementation-plan.md) · [Tasks](../026-harness-evolution-tasks.md)

These checks assess the design. The linked task list tracks delivery.

- [x] The problem, affected users, priority, independent scenarios and release boundaries are stated.
- [x] Behavioral requirements are separate from proposed implementation and explicitly identify operator-facing configuration.
- [x] Each requirement has a pass or failure condition, a plan phase and a verification task.
- [x] Authority, data boundaries, assumptions, dependencies and non-goals are explicit.
- [x] Deadlines, progress, hard stops, concurrent callers and uncertain reviewer state are distinct.
- [x] Live model recovery is bounded. Historical pins, disabled use and deterministic gates remain intact.
- [x] A same-provider exception requires the existing eligibility rules. No author may approve their own work.
- [x] Review delivery, approval, task correctness and permission to merge are separate outcomes.
- [x] Repository isolation covers shared worktrees, private candidates, unrelated repositories, external destinations and withdrawal.
- [x] The experiment defines its baseline, held-out tasks, cutoff, denominator, costs, decision rule and explicit stop conditions.
- [x] Rollback and operator approval are defined. No unresolved placeholder or live experiment is required for the first release.
- [x] The design separates advisory prompts and local reconciliation from verification, recall, publication authority and merge gates.

| Requirements | Plan | Acceptance evidence |
| --- | --- | --- |
| FR-1, FR-2 | A | T01–T05, live defaults and bounded failure tests |
| FR-3, FR-4 | B1 | T06–T08, crash and clock fixtures |
| FR-5, FR-6 | B1–B2 | T09–T12, independence and result validation |
| FR-7, FR-8, FR-9 | D | T16–T19, isolation and withdrawal |
| FR-10, FR-11 | C, E | T13–T15, T20–T21, frozen verifiers and paired trials |
| FR-12 | E | T22–T23, rollback and human promotion |
| FR-15 | D | T25–T26, T29, optional prompts and evidence binding |
| FR-16 | D | T27–T29, reconciliation, privacy and offline rehearsal |
