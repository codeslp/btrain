# 027 — Implementation tasks and release checks

[Spec](027-native-formal-verification.md) · [Plan](027-native-formal-verification-implementation-plan.md)

## Implementation follow-up · 2026-12-14

The CLI now supports finite safety tables, bounded diagnostic retries, explicit acceptance records, atomic manifest imports, shorter check budgets and interrupt handling. Discovery follows changed static imports. The tests exercise a killed parent in phase three, linked and independent storage, peer evidence, implementation-only faults and synthetic pilot replays. See the [adoption guide](../docs/formal-advisory.md).

The 24 additional synthetic scenarios were labeled by the implementer. All 12 risk cases surfaced with zero false positives on 12 ordinary cases. Independent assessment, production pilot parity, validation across all outbound destinations and reviewed cutover remain release work. No live pilot was changed. Unchecked items include partial coverage.

## Advisory milestone · 2026-12-13

The [adoption guide](../docs/formal-advisory.md) covers the opt-in CLI, claim and review integration, lease draft, TLC controls, explicit implementation probes and pilot import. Unchecked tasks include partially implemented work whose full acceptance criteria remain open. Automatic promotion, general generation, independent discovery benchmarks, distinct cancellation and budget outcomes, exhaustive interruption and disclosure tests and consumer cutover remain outstanding.

Local comparison on four pilot heads showed matching pins, successful bounded checks and the intended mutant violations for ResetOnce, RunRecovery, IngestLedger and DecisionReplay. All four isolated probes exited zero with partial coverage. No hooks changed. A small synthetic repository measured 60 ms cold and 62 ms warm p95 over 100 unrelated assessments. This does not establish production latency or detection accuracy.

## A · Foundation — FR-01

- [ ] T001 Freeze synthetic fixtures for the legacy LaneLock pipeline, skill-only consumer, disabled project and local-only project. Record baseline outcomes and unchanged files.
- [ ] T002 Add versioned configuration, schema validation and effective policy in `src/brain_train/formal/`. Test absent flags, legacy defaults, malformed contracts, duplicate IDs, escape paths, linked worktrees and separate clones.
- [x] T003 Wire doctor and preview-first init into `cli.mjs`. Assert repeatable apply, reversible disable and no network, hooks or tracked changes in local mode.

## B · Discovery and generation — FR-02 to FR-04

- [ ] T004 [US1] Freeze independently labeled assessment cases before tuning. Include a new caller, shared dependency, deleted contract, unknown base, renamed file, pure refactor and misleading keyword.
- [ ] T005 [US1] Implement the reverse index, conservative fallbacks and deterministic risk rules. Connect planning, claim, repository scan and pre-review reassessment. Assert owner rationale expires on relevant changes and provider failure cannot hide matches.
- [ ] T006 [US2] Add scoped source confirmation and conflict handling. Exercise plain Markdown, Spec Kit, missing source and conflicting requirements. No write or generation on unresolved intent.
- [ ] T007 [US2] Build a staged writer with locks and diff preservation. Generate rule maps, TLA+, configuration, pins, reachable positive examples, mutants and adapter proposals. Verify refusal on absent approval, stale generation and exhausted repairs.
- [ ] T008 [US2] Add semantic review and promotion tests for changed assumptions, weaker invariants, reduced bounds, manual edits, rejected candidates and concurrent promotion.

## C · Verification and recovery — FR-05 to FR-07

- [ ] T009 [US2] Adapt pin and TLC execution behind the native interface. Preserve 014 results. Test malformed output, false-success exit, timeout, memory exhaustion, violated invariant, missing tool and wrong negative-control failure.
- [x] T010 [US2] Build the synthetic lease example through the real test adapter. Inject a stale update in implementation only. Require a mismatch with a passing model. Remove the observation and expect partial coverage.
- [ ] T011 [US2] Test trusted adapter resolution and sandbox policy. Reject branch-provided execution grants, executable model overrides, secrets, real network or data access and unsupported isolation.
- [ ] T012 [US3] Implement phase receipts, integrity checks, deadlines and serialized recovery. Vary every digest input separately. Kill the third of three checks, retry and prove only that phase repeats. Race two linked worktrees, block uncertain takeover and reject foreign evidence.

## D · Peer review — FR-08 and FR-09

- [ ] T013 [US3] Integrate pre-handoff and direct CLI paths. Render current evidence in the handoff and reviewer prompts. Snapshot manual, automatic, report-only, unavailable, fallback and resumed cases.
- [ ] T014 [US3] Recheck digests at disposition, verdict and PR head changes. Test late results, changed head, attempted self-approval, stale peer decisions, policy changes and simultaneous mismatch and tool failure.
- [ ] T015 [US3] Exercise redaction with unique private markers in traces, errors and source references. Assert zero disclosure in external prompts, Slack, PR comments, analytics and other repositories.

## E · Migration and release — FR-10

- [x] T016 [US4] Implement read-only discovery and staged import for multiple contracts. Verify conflicts, rejected executable imports, disabled projects, no implicit promotion and no duplicate triggers.
- [ ] T017 [US4] Exercise all four pilot scenarios from the plan with synthetic fixtures. Record parity, deliberate faults, partial probes, missing observations and rollback per repository.
- [ ] T018 [US1] Run the frozen assessment and latency benchmarks against the thresholds in [release criteria](027-native-formal-verification.md#release-criteria). Publish counts, false negatives, false positives, cold cost and p95.
- [ ] T019 [US4] Update bundled skills, CLI help and adoption guide. Run independent review of the cutover record before enabling any consumer. Rehearse restoring the previous trigger. Leave enforcement disabled.

**Dependencies** A precedes B and C. T006 precedes generation. T007 and T009 precede end-to-end controls. T012 precedes D. D precedes migration. No pilot changes are authorized by checking off this design.
