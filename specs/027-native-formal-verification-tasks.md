# 027 — Implementation tasks and release checks

[Spec](027-native-formal-verification.md) · [Plan](027-native-formal-verification-implementation-plan.md)

## Automatic writer workflow · FR-02 and FR-03

btrain now asks the active writer for structured rules without an operator request. The [guide](../docs/formal-advisory.md#let-the-writer-find-and-model-risks) gives the sequence. The [writer tests](../test/formal-writer.test.mjs) cover a risk found only in the diff, an ordinary task, scoped and peer sessions, a fix round, an interrupted submission, an edited draft, an undetected agent and redaction.

- [x] T020 [US1] Give the writer instructions at claim, at dispatch and in `btrain review code`. Keep the exit status of `review code` unchanged.
- [x] T021 [US2] Add `btrain formal author` for the lane owner. Keep the machine and the TLC results private. Report the implementation as unverified.
- [x] T022 [US1] Remove candidates from test files and give one finding for each question. In the 20 merged changes before this work, the highest count of diff findings for one change went from 25 to 3. These counts measure volume, not detection accuracy.
- [x] T023 [US2] Let the owner author and decide while the lane is `changes-requested`, because each fix commit expires the earlier decisions.
- [x] T024 [US1] Align the `pre-handoff` and `speckit-formal` skills with this sequence, including lane-locked writers and fix rounds.

## General-purpose safety generation · FR-03 and FR-04

The [guarded model format](../docs/formal-advisory.md#generate-a-model-from-a-rule) accepts a committed JSON file or a block in the confirmed section. The writer supplies the intended behavior. Btrain generates the state space, TLA+, configuration, per-rule controls and implementation examples. The [generator tests](../test/formal-guarded.test.mjs) cover independent interleavings, two-rule publication, repeated attempts, rejected bounds and TLC counterexamples. Progress claims remain outside this format.

The local publication example reached four distinct states at depth four in TLC. The two mutations violated Safety0 and Safety1 with witnesses of three and four states respectively. Run `node --test test/formal-guarded.test.mjs` to reproduce. When the pinned jar or isolation is unavailable the integration test reports a skip. The other tests alone do not establish TLC coverage.

## Advisory release validation · 2026-12-14

The following results supersede the earlier milestones. T019 requires independent approval of this record before switching a clone. The review verdict and per-clone journals record approval and execution separately.

- A blinded independent reviewer classified the 31 shuffled synthetic changes without the expected answers. The set includes the 24 original implementer scenarios. No tuning followed labeling. On Git changes, all 12 risk recommendations and four mapped impacts matched, with zero misses, zero recommendations on 14 ordinary controls and one conservative unknown-base result. Relevance was 16/16. No disagreements or provider calls. These counts describe this fixture set only.
- Darwin arm64, Node 25.9.0, synthetic repository, 100 unrelated warm assessments, no provider or TLC launches. Cold 65.75 ms and warm p95 66.10 ms. Run `BTRAIN_FORMAL_BENCH=1 node --test test/native-formal.test.mjs` for a new measurement.
- The native suite covers private storage, draft preservation, phase interruption, promotion, stale review and outbound redaction. Synthetic pilot fixtures exercise implementation faults with a passing model and missing observations. The legacy LaneLock workflow remains separate.

### Cutover record for independent review

Both runners agreed on pins, bounded success, the expected mutant violation and partial probe coverage. Each isolated copy restored the original trigger and matched its original preview after rollback.

| Pilot | Model | States | Violated invariant | Additional implementation observation |
| --- | --- | ---: | --- | --- |
| ai_sales | ResetOnce | 6 | AtMostOne | Disposable database, concurrent consumption, replay and expiry |
| CallieBrain | RunRecovery | 26 | HonestRepair | Two competing reconcilers, one winning close after ledger repair |
| BrianBrain | IngestLedger | 72 | SkipSameVersion | Reload synthetic receipts after time and content changes |
| MiniBrain | DecisionReplay | 39 | FreshAtApproval | Replay tests with the isolated Git environment |

The owner approved all four advisory switches subject to review, parity and rollback. Require the repaired ledger to merge and recheck that revision before CallieBrain cutover. Compare the reviewed head, hook, candidate and probe immediately before apply. Stop on divergence. Verify one native replay and restore on failure per the [adoption guide](../docs/formal-advisory.md). Keep private inputs and receipts in each clone. Leave enforcement disabled.

## Implementation follow-up · 2026-12-14

The CLI now supports finite safety tables, bounded diagnostic retries, explicit acceptance records, atomic manifest imports, shorter check budgets and interrupt handling. Discovery follows changed static imports. The tests exercise a killed parent in phase three, linked and independent storage, peer evidence, implementation-only faults and synthetic pilot replays. See the [adoption guide](../docs/formal-advisory.md).

The 24 additional synthetic scenarios were labeled by the implementer. All 12 risk cases surfaced with zero false positives on 12 ordinary cases. Independent assessment, production pilot parity, validation across all outbound destinations and reviewed cutover remain release work. No live pilot was changed. Unchecked items include partial coverage.

## Advisory milestone · 2026-12-13

The [adoption guide](../docs/formal-advisory.md) covers the opt-in CLI, claim and review integration, lease draft, TLC controls, explicit implementation probes and pilot import. Unchecked tasks include partially implemented work whose full acceptance criteria remain open. Automatic promotion, general generation, independent discovery benchmarks, distinct cancellation and budget outcomes, exhaustive interruption and disclosure tests and consumer cutover remain outstanding.

Local comparison on four pilot heads showed matching pins, successful bounded checks and the intended mutant violations for ResetOnce, RunRecovery, IngestLedger and DecisionReplay. All four isolated probes exited zero with partial coverage. No hooks changed. A small synthetic repository measured 60 ms cold and 62 ms warm p95 over 100 unrelated assessments. This does not establish production latency or detection accuracy.

## A · Foundation — FR-01

- [x] T001 Freeze synthetic fixtures for the legacy LaneLock pipeline, skill-only consumer, disabled project and local-only project. Record baseline outcomes and unchanged files.
- [x] T002 Add versioned configuration, schema validation and effective policy in `src/brain_train/formal/`. Test absent flags, legacy defaults, malformed contracts, duplicate IDs, escape paths, linked worktrees and separate clones.
- [x] T003 Wire doctor and preview-first init into `cli.mjs`. Assert repeatable apply, reversible disable and no network, hooks or tracked changes in local mode.

## B · Discovery and generation — FR-02 to FR-04

- [x] T004 [US1] Freeze independently labeled assessment cases before tuning. Include a new caller, shared dependency, deleted contract, unknown base, renamed file, pure refactor and misleading keyword.
- [x] T005 [US1] Implement the reverse index, conservative fallbacks and deterministic risk rules. Connect planning, claim, repository scan and pre-review reassessment. Assert owner rationale expires on relevant changes and provider failure cannot hide matches.
- [x] T006 [US2] Add scoped source confirmation and conflict handling. Exercise plain Markdown, Spec Kit, missing source and conflicting requirements. No write or generation on unresolved intent.
- [x] T007 [US2] Build a staged writer with locks and diff preservation. Generate rule maps, TLA+, configuration, pins, reachable positive examples, mutants and adapter proposals. Verify refusal on absent approval, stale generation and exhausted repairs.
- [x] T008 [US2] Add semantic review and promotion tests for changed assumptions, weaker invariants, reduced bounds, manual edits, rejected candidates and concurrent promotion.

## C · Verification and recovery — FR-05 to FR-07

- [x] T009 [US2] Adapt pin and TLC execution behind the native interface. Preserve 014 results. Test malformed output, false-success exit, timeout, memory exhaustion, violated invariant, missing tool and wrong negative-control failure.
- [x] T010 [US2] Build the synthetic lease example through the real test adapter. Inject a stale update in implementation only. Require a mismatch with a passing model. Remove the observation and expect partial coverage.
- [x] T011 [US2] Test trusted adapter resolution and sandbox policy. Reject branch-provided execution grants, executable model overrides, secrets, real network or data access and unsupported isolation.
- [x] T012 [US3] Implement phase receipts, integrity checks, deadlines and serialized recovery. Vary every digest input separately. Kill the third of three checks, retry and prove only that phase repeats. Race two linked worktrees, block uncertain takeover and reject foreign evidence.

## D · Peer review — FR-08 and FR-09

- [x] T013 [US3] Integrate pre-handoff and direct CLI paths. Render current evidence in the handoff and reviewer prompts. Snapshot manual, automatic, report-only, unavailable, fallback and resumed cases.
- [x] T014 [US3] Recheck digests at disposition, verdict and PR head changes. Test late results, changed head, attempted self-approval, stale peer decisions, policy changes and simultaneous mismatch and tool failure.
- [x] T015 [US3] Exercise redaction with unique private markers in traces, errors and source references. Assert zero disclosure in external prompts, Slack, PR comments, analytics and other repositories.

## E · Migration and release — FR-10

- [x] T016 [US4] Implement read-only discovery and staged import for multiple contracts. Verify conflicts, rejected executable imports, disabled projects, no implicit promotion and no duplicate triggers.
- [x] T017 [US4] Exercise all four pilot scenarios from the plan with synthetic fixtures. Record parity, deliberate faults, partial probes, missing observations and rollback per repository.
- [x] T018 [US1] Run the frozen assessment and latency benchmarks against the thresholds in [release criteria](027-native-formal-verification.md#release-criteria). Publish counts, false negatives, false positives, cold cost and p95.
- [x] T019 [US4] Update bundled skills, CLI help and adoption guide. Run independent review of the cutover record before enabling any consumer. Rehearse restoring the previous trigger. Leave enforcement disabled.

**Dependencies** A precedes B and C. T006 precedes generation. T007 and T009 precede end-to-end controls. T012 precedes D. D precedes migration. No pilot changes are authorized by checking off this design.
