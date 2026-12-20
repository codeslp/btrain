---
name: speckit-formal
description: Orchestrate the full TLA+ gate across specs/tla/ — pin sync, TLC runs, and trace narration — and produce one consolidated verdict for CI or review packets. TRIGGER when the user says "run formal checks", "verify the spec", "check all TLA", "run the spec gate", "formal verdict", "does the spec pass", or when CI runs the spec-verification job. Do NOT trigger from pre-handoff (pre-handoff runs tla-pin-sync --check only per spec 002 §5.3). Do NOT trigger when only one .tla is in question (use the specific skill — tla-pin-sync, tla-run-tlc, or tla-trace-explain) or when specs/tla/ is empty (phase 0; this skill is a no-op).
---

# Speckit Formal

Use this skill to run the full TLA+ gate over every `.tla` under `specs/tla/` and produce a single consolidated verdict. Wraps `tla-pin-sync`, `tla-run-tlc`, and `tla-trace-explain`.

## Goal

Single-command answer to "does the formal surface of the spec pass right now, and if not, where?" — suitable for CI exit codes and reviewer review-packets. Pre-handoff uses `tla-pin-sync --check` only (spec 002 §5.3).

## Native advisory evidence

When the repository opts into native advisory checks, run this sequence. It is the same
sequence `pre-handoff` step 5 gives, so writer and reviewer use the same commands:

1. Operator, once, in an unscoped session: `btrain formal doctor`.
2. Writer, on the final commit: `final=$(git rev-parse HEAD)`. In an unscoped session, run
   `btrain formal assess --lane <id> --base <Base> --head "$final"` to list the finding IDs.
   A lane-locked session (`BTRAIN_LANE_LOCKED=1`, as the loop dispatches) cannot run `assess`,
   and its `show` returns only a summary, so it cannot list finding IDs. Run steps 2 and 3 from
   an unscoped session as the lane owner, or record the missing decisions as a `--gap`; the
   needs-review transition still assesses the committed diff (step 4).
3. Writer, while the lane is `in-progress` (btrain accepts `decide` only from the owner of an
   `in-progress` lane, and no designated transition leads from `changes-requested` back to
   `in-progress`; on a fix commit after a change request, record each decision you could not
   renew as a `--gap`), for each finding ID the assessment reports:
   `btrain formal decide --lane <id> --contract <finding-id> --action <model|covered|defer|ordinary> --head "$final"`
   (with `--source` and `--heading` for `model`, and `--reason` and `--revisit` for the others).
   A decision is valid only on its commit, so repeat steps 2 and 3 after any further commit.
4. btrain: the transition to needs-review checks the applicable contracts once before dispatch.
5. Writer: inspect the packet with `btrain formal show --lane <id>`.
6. Reviewer only: read `btrain formal show --lane <id>` before the verdict. A scoped review
   session gets only the status, digest, head and summary; raw witnesses stay local. Check that
   the head is the lane's review head and that the summary covers each applicable contract, and
   ask the writer or operator for the source, bounds, control witness and implementation
   observations when the summary is not enough. Cite
   `formal <digest-prefix> accept`, `formal <digest-prefix> request changes`, or
   `formal <digest-prefix> defer <reason>`. The writer never cites a disposition.

Keep raw traces private. Leave pilot migration, adapter execution and promotion to the
authorized operator. Retain stricter existing gates.

## Workflow

1. Run `tla-pin-sync` across all `.tla` under `specs/tla/`. If any pin is stale, stop and return the stale list. Do not proceed to TLC — a stale pin means the `.tla` may be checking a spec that no longer matches its current prose, and a passing verdict would be misleading.
2. For each `.tla`, run `tla-run-tlc`. It verifies any cached `specs/tla/.tlc-results/<name>.json` with `python3 scripts/tla_pin.py --verify-verdict specs/tla/.tlc-results/<name>.json` (requires `TLC_JAR` or `--tool-jar`) and re-runs TLC on a cache miss, so this orchestrator never folds in a stale or overclaiming result. Collect, per model, the recorded `status`, the `tlc` and `validation` blocks, and the verifier exit code.
3. Aggregate:
   - Counts: total pass / counterexample / state_space_exhausted.
   - For each counterexample: run `tla-trace-explain` and attach the narrative.
   - For each state_space_exhausted: attach the depth reached and the bound-reduction suggestion.
4. Produce a consolidated output:
   - **Top line:** overall status derived from each model's recorded status, never from exit codes alone (spec 014 verification outcomes): `pass` only when every model is `pass`; `fail` when any model is `counterexample`, `validation_mismatch`, or `stale_model`; `warn` when there is no `fail` but at least one `state_space_exhausted`; `tool_unavailable` and `policy_blocked` are reported in their own line and never counted as a pass.
   - **Per-TLA table:** name, verdict, invariants checked, states explored.
   - Counterexample narratives inline under the table.
5. Exit codes, matching spec 002 §5.4:
   - 0 on overall `pass`
   - 1 on overall `fail` (CI blocks)
   - 124 on overall `warn` (CI comments but does not block)
6. Cache the consolidated result at `specs/tla/.tlc-results/_aggregate.json` so pre-handoff, CI comments, and review packets consume the same artifact. Record each model's recorded status and the verifier exit code from step 2 in it.

## Constraints

- Do not duplicate logic from `tla-pin-sync`, `tla-run-tlc`, or `tla-trace-explain`. This is an orchestrator; delegate.
- Do not treat state-space exhaustion as failure. Per spec 002 decision 4, exhaustion warns, counterexample blocks.
- Do not skip the pin-sync step. Running TLC on a stale-pin `.tla` is worse than not running TLC — a passing verdict against the wrong prose silently misleads review.
- Do not run this skill when `specs/tla/` is empty (spec 002 phase 0). It is a no-op and should report "no formal surface yet".
- Do not write anywhere outside `specs/tla/.tlc-results/`. All side effects land in that directory.

## Default Output

- Overall status: pass / fail / warn
- Per-TLA verdict table
- Counterexample narratives for any failures
- Warnings for any exhaustions with bounds reached
- Path to `specs/tla/.tlc-results/_aggregate.json`

## Relationship to other skills

- `pre-handoff` runs `tla-pin-sync --check` only (spec 002 §5.3). Pre-handoff does NOT run the full formal gate — that is a phase 4 consideration once three real `.tla` files have shaped the workflow.
- CI calls `speckit-formal` directly on PRs that touch `specs/` or `specs/tla/` (spec 002 §5.4). Counterexample blocks the PR; stale pin blocks; state-space exhaustion warns.
- Review packet includes the aggregate result so a reviewer opens the PR already knowing the formal verdict.

## Failure mode to avoid

Treating `warn` as equivalent to `pass` silently. Exhaustion means TLC did not finish exploring — the invariants might still fail at greater depth. Surface the warning, name the bound reached, and log the suggested bound reduction so the next author can resolve it instead of sweeping it under the rug.
