# 028 — Specification quality checklist

[Context-scout requirements](../028-context-scout.md) · 2026-12-21

These checks assess the draft. The Pronto rehearsal tests synthetic evidence only. A live btrain integration remains out of scope.

## Content quality

- [x] The decision explains the value of fewer repeated searches and visible gaps.
- [x] Writer, reviewer and owner stories describe observable results.
- [x] The import example explains evidence coverage without assuming product knowledge.
- [x] Scope, requirements and outcomes leave implementation choices open.

## Requirement completeness

- [x] No unresolved placeholders remain.
- [x] FR-01 and FR-02 specify routing, stopping conditions and repeat-search controls.
- [x] FR-03 and FR-04 distinguish source count, coverage, current inputs and approval.
- [x] FR-05 covers withheld queries, permissions and redisclosure.
- [x] FR-06 separates publication, local adoption, expiry and withdrawal.
- [x] FR-07 distinguishes verified outcomes from observations and missing data.
- [x] Success measures include counts, paired losses and cost per verified success.
- [x] Optional dependencies, disabled behavior and rollback have defined boundaries.
- [x] FR-08 and FR-09 cover standalone work, scope changes, attachment and shallow history.
- [x] FR-10 and FR-11 preserve visible warnings and coordinate concurrent requests and spend.
- [x] FR-12 distinguishes service health, coverage, subscription refusals and quota recovery.
- [x] FR-13 separates local evaluation, simulated providers, partner comparisons and live adoption.

## Feature readiness

- [x] Each requirement has an observable acceptance condition.
- [x] The shared case covers partial, complete and stale evidence.
- [x] Additional local controls cover reuse, conflicts and revoked access.
- [x] The draft distinguishes proposed budgets and outcomes from measured results.

## Implementation plan review

[Standalone implementation plan](../028-context-scout-implementation-plan.md) · These checks cover the design. Execution remains pending.

- [x] A defines six groups of five, separates held-out families and scores local work independently.
- [x] B starts in a fresh checkout without btrain initialization, automatic execution or optional services.
- [x] C defines private save, cross-session validation, selective invalidation and deletion.
- [x] D binds eligible evidence to one claim without relaxing lane or peer authority.
- [x] E requires local qualification and rollback before expanding managed use.
- [x] F and G keep provider simulations and Pronto comparisons outside the local release gate.

## Task breakdown

[Implementation tasks](../028-context-scout-tasks.md) · The checks below concern planning only.

- [x] B1 covers deterministic retrieval, profiles and the optional co-change experiment.
- [x] C1 and C2 specify scoped follow-ups and change impact with direct and inferred evidence separated.
- [x] E1 separates performance targets, offline evaluation and authorized outcome comparisons.
- [x] H preserves CLI permissions and evidence parity for optional MCP use.
- [x] Task IDs, story labels, phase order and parallel batches identify a local preview and independent release gate.

## Alpha 1 development evidence · 2026-12-21

- The initial offline package test failed because npm had no context-scout executable. The next run exposed a guide repeating the question ahead of the handler. A separate failing test exposed silently skipped long lines. All six tests passed after the fixes with `node --import ./test/helpers/git-test-env.mjs --test test/context-scout/*.test.mjs`.
- Packed into a temporary home and installed offline in the test. The isolated checkout retained its files and Git metadata. The provider, hook and network tripwires stayed quiet. A targeted run of local-init, Unblocked, review-checkpoint, harness-knowledge and Jev knowledge passed 51 tests.
- Development smoke test on the working btrain checkout based on `3b9e4eb` with Alpha 1 staged. The reviewer-recovery question returned [readReviewerRecovery](../../src/brain_train/local_review.mjs#L832) and [restoreLateRecoveredReviewer](../../src/brain_train/review/continuity.mjs#L347) first. The first reads prior fallback state and the second restores a late assignment. Neither alone proves how every provider failure is handled. The tool reported an oversized input and also returned a task document repeating the question.
- Ranking is lexical and heuristic. Only eligible tracked working files are searched. Hidden paths, binary inputs and selected generated or private paths are excluded. No persisted investigation, historical traversal, impact command, managed activation, independent benchmark score or release qualification is claimed.

## Alpha 1.1 · Development checks

[Usage, comparison method and results](../../docs/context-scout.md)

- [x] Reproduced missing identifier, literal, guidance, explanation and cancellation failures before changing the command.
- [x] All 14 standalone tests and 51 related tests passed, including the installed binary in a temporary unmanaged repository. No full repository suite or independent release benchmark was run.
- [x] An in-flight SIGINT returned exit 130 with partial JSON and a cancellation gap. A 1 ms deadline returned an incomplete scan. Linked checkout and nested-directory controls passed.
- [x] Fixed 40-case suite and five read-only repository comparisons completed. The original 30 held-out cases remain separate. No external provider or model was needed for the pilot.
- [x] T146 was superseded by the full branch review under T233. Review the exact-hit boundary, protected exclusions and incomplete coverage, especially the ai_sales resource limit. Graph audit unavailable.

## Final standalone Alpha 1.11 closeout

- [x] The frozen comparison covers 50 fresh discovery questions, 25 retained controls and ten separate risky lookalikes. The curator retained the key. The experimental retrieval changes did not improve primary outcomes and were removed from the final build.
- [x] Shared Git child deadlines, byte limits, partial results and offline installation passed focused testing. Both reference and retained builds passed the 40 development cases.
- [ ] Independent targets remain open for test files, complete pairs, improved exact pairs and correct routine skips. The 45/50 production file count meets the revised file milestone only.
- [x] T233 closed with independent approval of c37e469 in [PR #286](https://github.com/codeslp/btrain/pull/286). Benchmark scoring does not confer approval. See the [decision and evidence](../../docs/context-scout.md#alpha-111--final-standalone-evaluation).

## Alpha 2 closeout

- [x] [PR #287](https://github.com/codeslp/btrain/pull/287) merged as 5a12d11. Claude approved 68b2055 after the rank correction. Five coverage tests, 188 focused tests, 40 development questions and 3,565 full-suite tests with zero failures. Node 22 passed on retry after a reviewer-dispatch fixture lock timeout. The graph advisory remained degraded.
- [x] The accounting controls used synthetic observations. Discovery supplies leads only. T227 and T231 remain release requirements.

## Alpha 3 continuity

- [x] T118 and T122 milestone evidence at `69be1e1` includes the [standalone commands and scope](../../docs/context-scout.md#resume-a-private-investigation) and [five pilots](../../docs/context-scout.md#alpha-3-offline-continuity-pilot). Run `npm pack --offline --ignore-scripts`, install the tarball in a disposable prefix, and pass the resulting executable to `node test/context-scout/development.mjs`. All 40 cases passed.
- [x] T121 focused checks passed all 196 tests via `node --import ./test/helpers/git-test-env.mjs --test test/context-scout/*.test.mjs test/{harness-benchmark-registry,local-init,unblocked-context,review-checkpoint,harness-knowledge,jev/knowledge}.test.mjs`. Packed restart, access denial and network tripwires passed. The two skill files match byte for byte.
- [x] Initial review found stale skill hashes. Regenerated with `node scripts/generate-skill-manifest.mjs`. Its `--check` and 158 scout and skill-refresh tests passed. BTrain tracks final independent approval and full-suite results against the reviewed commit. The graph advisory was degraded. No live adapter or Windows persistence was tested.

## Alpha 4 reverse impact

- [x] T050–T061, T130–T132 and T243–T245 are covered by the five `impact` and `cochange` test files. See the [usage](../../docs/context-scout.md#trace-the-impact-of-a-change) and [evaluation](../../docs/context-scout.md#alpha-4-reverse-impact-evaluation).
- [x] An adversarial review found three blocking and nine other required corrections. Each has a regression test. Removing each of 25 guards in a scratch copy makes a test fail. The traversal visited set and the lazy-fetch block have no dedicated test.
- [x] Both correction rounds are used. Co-change hints stay opt-in. T227 and T231 remain open release requirements.
- [x] T246 needs independent approval of the reviewed commit. Approved at `eec722f` by a same-lab reviewer under an owner-confirmed override. No other-lab review or GitHub bot review ran.

## Beta managed integration

- [x] T062–T084 and T247–T249 are covered by `attach`, `managed`, `receipt` and `sync` under `test/context-scout/`. See the [usage](../../docs/context-scout.md#use-a-private-investigation-on-a-btrain-lane) and [evaluation](../../docs/context-scout.md#beta-managed-integration-evaluation).
- [x] The feature is off unless its key is true. Existing review, claim and handoff behavior is unchanged without it, apart from managed instructions and helper installs that now follow the feature settings.
- [x] T250 closed. Approved at `3bbd5af` by a same-lab reviewer under an owner-confirmed override. No other-lab or GitHub bot review ran.

## Local release qualification

- [x] T085, T086, T090, T121 and T135 are covered by `month`, `rollback`, `qualification`, `release` and `regressions` under `test/context-scout/`. T087–T089 are covered by `harness`.
- [x] T253 scored 25 fresh cases once at `89a3157`. See the [results](../../docs/context-scout.md#local-qualification). The cases and key stay private. Their digests are in the [task record](../028-context-scout-tasks.md#30--local-release-qualification).
- [x] Safety, offline and rollback controls pass. Release targets for discovery and correct skips do not. The release decision is hold.
- [x] T254 closed. Approved at `2ba11c8` by a same-lab reviewer under an owner-confirmed override. No other-lab or GitHub bot review ran.

## Optional provider simulation

- [x] T092–T103 are covered by `provider`, `budget` and `recovery` under `test/context-scout/`. See the [settings](../../docs/context-scout.md#optional-provider-requests--simulation-only) and [results](../../docs/context-scout.md#provider-simulation).
- [x] A repository without `[context_provider]` keeps its earlier behavior. No command creates the accounting store, so the path cannot reach a live provider.
- [x] T257 closed. Approved at `16d1102` by a same-lab reviewer under an owner-confirmed override. No other-lab or GitHub bot review ran.

## Optional Pronto compatibility and adoption

- [x] T104–T111 are covered by `pronto`, `pronto-stale`, `adoption` and `withdrawal` under `test/context-scout/`. See the [results](../../docs/context-scout.md#pronto-compatibility).
- [x] Normal checks need no Pronto checkout. Without the pinned file, that one comparison is skipped with a stated reason.
- [x] T259 closed. Approved at `22e86f7` by a same-lab reviewer under an owner-confirmed override. No other-lab or GitHub bot review ran.

## Optional local MCP interface

- [x] T112–T117 are covered by `mcp-parity` and `mcp-policy` under `test/context-scout/`. See the [guide](../../docs/context-scout.md#optional-mcp-interface).
- [x] The CLI needs no server. Nothing registers or starts the server automatically.
- [x] T262 closed. Approved at `6a94c05` by a same-lab reviewer under an owner-confirmed override. No other-lab or GitHub bot review ran.

## Outcome comparison rehearsal

- [x] T119–T120 are covered by `outcomes` under `test/context-scout/`. See the [rules](../../docs/context-scout.md#outcome-comparison-rehearsal).
- [x] No live or paid comparison ran. There is no evidence yet that context-scout improves engineering outcomes.
- [x] T264 closed. Approved at `3f490b1` by a same-lab reviewer under an owner-confirmed override. No other-lab or GitHub bot review ran.

## Routine recognition

- [x] T265–T267 are recorded with the [decision](../../docs/context-scout.md#routine-task-recognition). The wider automatic rule was rejected and removed.
- [ ] T227 stays open. Its automatic skip target is unmet, and nobody has measured agents that pass `--kind routine`.
- [ ] T268 needs independent review.
