# 026 — Implementation tasks and release checks

[Requirements](026-harness-evolution.md) · [Plan](026-harness-evolution-implementation-plan.md)

Checked items have implementation and targeted tests. Release requires independent review and CI. Work through B1 before B2 and C before D. B and C can proceed independently when file locks permit. Use distinct claims and PRs for changes to authority, capture, evaluation and promotion.

## A · Live defaults

- [x] T01 · FR-1 · Reproduce the 600-second limit with automatic dispatch and a manual retry. Cover explicit seconds, a custom duration, malformed config and the unchanged writer turn in `test/reviewer-dispatch.test.mjs`.
- [x] T02 · FR-1 · Apply the parsed review policy in `src/brain_train/core.mjs` per round, print the effective budget and preserve failure handling. Verify a timeout cannot approve and a committed verdict survives runner shutdown.
- [x] T03 · FR-2 · Reproduce failed alias responses with fake transports in `test/system-one.test.mjs`. Cover success, explicit pins, a stalled transport, authentication, rate limits, redirects and two failures.
- [x] T04 · FR-2 · Implement the bounded live fallback in `src/brain_train/system-one.mjs`. Check alternate model attribution, response cancellation and deterministic PR fallback. Keep replay isolated.
- [x] T05 · FR-1–2 · Release only after code review, CLI contracts, full suite, formal advisory disposition and PR gates. Confirm the installed CLI separately from the source checkout. Record any provider smoke test as a separate authorized activity.

[PR 167](https://github.com/codeslp/btrain/pull/167) merged as `d290b5b`. The shared npm installation matched that revision for the CLI, loop, review configuration, lane pool, Jev client and `bth`. Seven installed-package tests passed for automatic and manual time budgets, overflow archival and Jev with a simulated transport. No hosted inference ran for this check.

## B1 · Recover a review without rerunning the whole suite

- [ ] T06 · FR-3–4 · Reconcile the unfinished [023 tasks](023-cross-lab-review-and-reviewer-fixes-tasks.md) with active code. Connect one request coordinator, attempt record fold and lock to both dispatch paths. Prove simultaneous callers start one reviewer.
  - [x] T06a · Guard automatic and manual CLI review in the shared loop, including backup dispatch. Read the current claim's attempt history and recheck the handoff after acquiring the lane lock. A concurrent caller detaches with a wait command. Verify one physical launch across linked worktrees, independent lanes and retry after timeout.
  - [ ] T06b · Finish 023 T020 and T023–T027 before switching reviewer selection and verdict handling to `runReviewRequest`.
    - [x] Bind dispatched attempts to the claim and revision. Serialize recovery and reconcile the dispatcher and detached worker group. A live worker keeps its deadline. An observer never approves. A new attempt on the same request can use verified checkpoints.
    - [x] Committed POSIX foreground requests use the coordinator for automatic reassignment, manual pickup and escalation. The CLI dispatch and loop tests exercise both paths with local executables.
  - [ ] Complete the remaining 023 T025 reviewer-commit exit handling with WS7 before closing T06b.
- [x] T07 · FR-3 · Add versioned check evidence and source validation. Kill the parent after two of three checks. Resume the same request. Only check three reruns. Change the head, policy, worktree inputs, command or toolchain and confirm old evidence cannot satisfy the new requirement. See [using checkpoints](026-harness-evolution-implementation-plan.md#using-checkpoints).
- [ ] T08 · FR-4 · Drive pickup, long quiet test activity, silent hangs, operator cancellation, exhausted quota, runner exit and hard deadlines with a fake clock. Verify no deadline reset on attach and no orphan process after confirmed cancellation.
  - [x] The request coordinator waits for runner exit before replacement. Fake-clock tests cover quiet progress, original deadlines on reattach, cancellation, a racing verdict and a stop that cannot be confirmed. A real child must exit before the coordinator returns.
  - [x] Verify that progress before pickup cannot defer the silence limit and that cancellation signals the worker before a replacement runs. The fake clock in `test/review-request.test.mjs` preserves the original other-lab window across single-dispatch calls. The foreground case in `test/review-late.test.mjs` checks that the fallback process has exited before accepting a late verdict.
  - [ ] Verify recovery of a retired worker with a pending `stop-unconfirmed` escalation. The live coordinator refuses dispatch while this hold exists. The owner reconciliation CLI covers an active attempt with a matching nonce. A retired attempt may no longer be active. Require process-group exit evidence and actionable operator guidance before clearing that hold.
- [x] T09 · FR-6 · Exercise a healthy other-lab reviewer, an unavailable provider, an eligible fresh same-lab fallback and no eligible reviewer. Verify the decision trail, author exclusion, round limits and required human authorization. Confirm that a timeout cannot activate the quota fallback.
  - [x] Coordinator tests cover the candidate order, previous authors, unavailable executables, fallback reason and timing, empty candidate lists and timeout precedence over stale quota text. The CLI lab-claim suite checks the human override.
  - [x] Exercise the shipped CLI with offline runners. In `test/reviewer-dispatch.test.mjs`, a quota exit reaches the healthy backup, a timeout with quota output grants no outage evidence, a same-lab child gets a fresh session without the writer marker, and missing candidates or the round limit escalate without approval. See `test/review-late.test.mjs` for live same-lab replacement and `test/review-lab-claim.test.mjs` for the owner grant and author exclusions. This verifies selection separately from the remaining T025 fix workflow.

## B2 · Read-only reviewer decisions

- [ ] T10 · FR-5–6 · Review and amend 002, 015 and 023 before changing verdict authority. Update executable contracts, formal model and pins where behavior changes. Verify the current approval and PR invariants.
- [ ] T11 · FR-5 · Add a capability-gated result channel in the isolated Cursor runner. Validate a bound approval and a change request. Test a clean prose report, injected patch text, inconsistent findings, duplicate result, wrong reviewer, new revision, cancellation, a reused lane and a failed process. None may grant an unintended transition.
  - [x] T11 observation path · Isolate the per-attempt tool, validate the terminal frame and recheck the assigned attempt under lock. Exercise a separate process and report-only rollback in `test/cursor-channel.test.mjs`.
  - [ ] After B1 and T10, join the validated result to the ordinary locked peer command with idempotent delivery and independent review. No automatic approval is enabled.
- [ ] T12 · FR-5 · Roll out in observation mode against independently adjudicated decisions. Require zero unauthorized approvals, report false rejections and demonstrate report-only rollback before allowing explicit opt-in.

- [x] Offline T11–T12 preparation · [Replay](026-harness-evolution-implementation-plan.md#offline-decision-replay) one host-bound frame, exercise report-only rollback and score synthetic decisions against separate labels. No live authority, channel integration or independent field sample is claimed.

## C · Measure task correctness

The offline checks in `test/harness-evaluation.test.mjs` and `test/harness-pilot.test.mjs` use synthetic observations. The offline adapter in [trial-trace.mjs](../src/brain_train/harness/trial-trace.mjs) is opt-in. Live trial approval and real held-out results remain separate.

For a replay, the trusted host creates a bundle with the task ID as `scenarioId`, the frozen profile as `profileId` and the row from `planTrials` as `context.trial`. Pass the finalized `readTraceBundleSummary` result, the frozen pilot and independent measurements to `trialFromTrace`. The measurements identify the run and isolation key, actual protocol, review verdict, lesson exposure, calls, overhead and safety checks. The observer must return the same run and isolation key with its observation. A bundle cannot certify its own task result. Pass the complete scheduled task list to `compare` even when a bundle is missing or rejected. See [the replay tests](../test/harness-trial-trace.test.mjs).

- [x] T13 · FR-10 · Add a linked-worktree scenario, an irrelevant twin, two same-name repositories, a seeded review defect, a clean twin and a missing-evidence case to the existing benchmark registry. Freeze inputs and deterministic verifier expectations.
- [x] T14 · FR-10 · Run synthetic fixtures without network or hosted models. Prove a successful no-op and a delivered review that misses a defect both fail task scoring. Preserve failed attempts and distinguish a verifier error from a task failure.
- [x] T15 · FR-11 · Add a comparison report keyed by task and trace IDs. Golden-test a paired loss, mismatched reviewer tier, quota change, zero successes, repeated checks, fallback call costs, missing trial and a changed verifier.

## D · Local engineering evidence

The internal `lessonStore` pilot requires a trusted host to supply the attached repository, actor, unique claim, current owner policy and permission callbacks. Omitted policy disables recall and capture. The synchronous `canRecall` callback must approve the receiving claim, exact file and source class for that destination. Pass the mandatory prompt separately. Call `dispatch(request, send)` at delivery, with an optional third argument for a previously issued pointer. The sender receives a pointer, a detail or `null`. Never queue a rendered pointer. No production runner or default profile enables recall here.

- [x] T16 · FR-7 · Add off, record and recall modes, independent destination permissions and isolated state roots. Test ordinary upgrades, unattached operation, separate clones, forks, linked worktrees, disabled reads and a corrupt store.
- [x] T17 · FR-8 · Implement nomination, deduplication, independent verification, suspension, replacement and withdrawal. Test contrary evidence, a missing revision, concurrent updates and branch divergence. No unverified or superseded note may appear.
- [x] T18 · FR-9 · Filter before ranking and again before dispatch. Verify exact-match abstention, the 150-token cap, one expansion, changed policy and forbidden destinations. Check prompts, caches, diagnostics, traces and dashboards for synthetic cross-project markers.
- [x] T19 · FR-7–9 · Demonstrate disable, purge and index rebuild. Verify a stale candidate cannot reappear after rebuilding. Retain an audit record without the withdrawn body.

The trusted delivery API checks eligibility before selection and at send. The tests deny unauthorized destinations before storage access and cover withdrawal, corrupt records, disabled capture, linked worktrees and a same-name clone.
The CLI reinitialization test checks the dashboard’s status JSON, handoff output, trace and local caches for private markers. Verify each live consumer separately before wiring it. No trace, dashboard or runner integration is enabled.

### Proposed local workflow

- [ ] T25 · FR-15 · Implement local eligibility, separate opt-ins, the advisory `pre-handoff` prompt and `reflect` follow-up. Test all four switch combinations, missing permissions, unattached operation, skipped prompts, concurrent worktrees and crashes before and after reservation. Compare both passing and failing hook results with the feature off.
  - [x] Internal host adapter in `lessonStore.withLessonPrompt(mandatory, options)`. Run mandatory checks first and preserve their result. The local host supplies the immutable claim, actor, current policy, capture permission and synchronous `canPrompt` role and destination check. Set `lessonPrompts` explicitly, authorize `local`, and select exact files or directory prefixes ending in a slash in `lessonPaths` or exact test categories in `lessonCategories`. The independent report switch grants no prompt access.
  - [x] Use `pre-handoff` for a writer offer or manual answer and `reflect` for an explicit reviewer flag. Use a trusted local change callback and renderer. A response records intent only. Tests cover both sides of a process exit, linked worktrees, fresh claims and opt-out.
  - [ ] Keep both adapters disconnected from live hooks until T29. Verify the installed hooks and report separately before rollout.
- [x] T26 · FR-15 · Bind nominations to verified outcomes and FR-8 independent verification. Test reviewer nominations, duplicate reports, reused lanes, changed revisions, missing or conflicting evidence and withdrawal after disable. Reject self-verification and approval by merge alone. Internal only. The trusted local host supplies current verified work independently of the draft via a synchronous workOutcome lookup. No hook activation or delivery.
- [x] T27 · FR-16 · Implement on-demand reconciliation with stable IDs, an atomic checkpoint and explicit coverage. Seed a missed external change and a dismissal. Test interrupted and duplicate scans, a gap older than seven days, rewritten history, changed filters, alias attachment and unknown identities.
- [x] T28 · FR-16 · Render authorized counts, stale assignments, local follow-up and optional noise measures. Check isolated clones and claims. Verify zero private markers in external surfaces, including diagnostics. Confirm disabled reporting performs no scans or writes.
- [x] T29 · FR-15 and FR-16 · Run the [offline rehearsal](026-harness-evolution-implementation-plan.md#local-lesson-prompts-and-missed-lessons-fr-15-and-fr-16) before enabling hooks. Test both constant controls, retry receipts, rejected sharing, changed content or destination, expiration and correction. Record stop conditions and second-workload evidence separately from a promotion decision.

## E · Experiment and promotion

- [x] Offline rehearsal only · Replay 24 and 144 synthetic traces. Show paired results by task and separate extraction, review and upkeep costs. Exercise the budget stop, owner decision and rollback without changing defaults.
- [ ] T20 · FR-10–11 · Freeze the corpus, cutoff, source library, profile, model, reviewer tier, rubric, scorer and spend ceiling. Record owner approval separately. Do not schedule live runs from this checklist.
- [ ] T21 · FR-11 · Run 24 A/B screening trials. Inspect paired regressions and stop conditions before expanding to 144 total. Exclude future knowledge and keep mismatched or incomplete trials visible.
- [ ] T22 · FR-12 · Require the owner to compare the candidate with the baseline and choose reject, revise or advance to a larger held-out trial. Rehearse rollback and test that an adverse result leaves the baseline selected.
- [x] T23 offline distribution check · `test/harness-lessons.test.mjs` packs staged source with a verified synthetic lesson and a private trace. It checks the archive for private markers and verifies that a second offline installation can recall only its own lesson. Live promotion remains separate.
- [ ] T23 · FR-12 · Require separate human promotion to change any default. For a reusable improvement, review a generic patch and synthetic fixture independently. Confirm a second installation receives no private evidence.
- [x] T24 · FR-13 · Rehearse [021 T020–T024](021-jev-decision-plane-tasks.md) with the network disabled. Verify the negative path, source support, memory relationships and authorized evidence selection. Test case and template leakage, a changed pin, a confident error and an incomplete call. Report gains and regressions by case for each cohort. Follow the [offline comparison procedure](026-harness-evolution-implementation-plan.md#offline-knowledge-comparison-fr-13) for digest, denominator and privacy checks. The rehearsal produced one known gain and one fresh-cohort loss across eight synthetic cases. It cannot establish freshness, satisfy Spec 026 T20–T23, enable recall or change defaults.
