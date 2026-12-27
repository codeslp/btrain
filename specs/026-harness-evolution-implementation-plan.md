# 026 — Implementation plan

[Requirements](026-harness-evolution.md) · [Tasks and release checks](026-harness-evolution-tasks.md)

## Starting point

The review of [PR 166](https://github.com/codeslp/btrain/pull/166) exposed three independent costs. A running process could be killed at 600 seconds. A later process lacked resumable verification evidence. Cursor delivered useful findings but the adapter deliberately stopped at a report. A longer timer solves only the first. A quota reset is a separate provider condition.

| Decision | Evidence | Consequence |
| --- | --- | --- |
| Use the declared review policy | [023 FR-4](023-cross-lab-review-and-reviewer-fixes.md#fr-4-the-15-minute-window), [policy parser](../src/brain_train/review/review-config.mjs), [live loop](../src/brain_train/core.mjs) | Wire the existing attempt cap into execution. Keep selection, silence, process and bot clocks distinct. |
| Retain read-only review | [PR 122](https://github.com/codeslp/btrain/pull/122), [PR 163](https://github.com/codeslp/btrain/pull/163), [local review](../src/brain_train/local_review.mjs) | Let the harness commit a validated decision through existing gates. Never infer approval from prose. |
| Isolate the live Jev adapter | [System One](../src/brain_train/system-one.mjs), [PR flow](../src/brain_train/pr-flow.mjs), [021](021-jev-decision-plane.md) | A transport fallback belongs to the authorized live client. Keep offline pins, labels, budget manifests and scoring comparable. |
| Run a local experiment before adding infrastructure | [Research and pinned upstream sources](../research/repository-local-engineering-memory.md), [009](009-meta-harness-for-btrain.md), [010](010-meta-harness-for-btrain-implementation-plan.md) | Extend the benchmark registry, existing traces and local profiles. No new service in the pilot. |

The context search did not directly index this project or explain the reviewer limit. The repository sources and observed dispatches above are decisive. The implementation uses no knowledge imported from another project.

## Phase A · Runtime corrections in this change

**A1. Review dispatch.** Read `getReviewPolicy(config).attemptMaxMs`. Resolve both review and work budgets in milliseconds from the optional seconds flag. Select by the state of each round, including a role change mid-loop, and show the resolved seconds before execution. Hand-off and manual retry enter this same path. An explicit timeout is still validated before a review handoff is written. Existing reviewer termination, verdict reconciliation, authorization and provider outage classification remain intact.

| Input | Review round | Writer or repair round |
| --- | --- | --- |
| No override | 2,700 s | 600 s |
| `[review]` with `attempt_max = "1h15m"` | 4,500 s | 600 s |
| Same setting with `--timeout 30` | 30 s | 30 s |
| Malformed duration in the setting | 2,700 s and a doctor finding | 600 s |

The current release applies the wall-clock cap. The attempt coordinator in [request.mjs](../src/brain_train/review/request.mjs) has additional rules for dispatching and tracking reviewers. Do not claim those are connected to the live loop until phase B. To revert the timing change on one run, pass `--timeout 600`. Use `attempt_max = "10m"` for a repository-wide rollback of the default.

**A2. Jev transport.** The live caller reads the existing mode and configuration. Validate the endpoint, credentials, questions and size before the first send. Serialize once, snapshot the input, and call the primary. For `jev-latest` use 75% of the deadline for the first attempt. A qualifying failure can spend the remaining time on one send to `jev-1.14.0`. With the default 2,000 ms cap a fast failure leaves nearly the entire budget for recovery. A stalled alias leaves about 500 ms. Each attempt uses an independent abort signal. Repeat the size check after substituting the model. Preserve bounded parsing, cancellation, redirect policy and sanitized diagnostics. The reported latency covers both attempts. A rejected or timed-out first call may still consume provider resources.

`BTRAIN_JEV_MODEL` set to a non-alias pins a single model. `BTRAIN_JEV_MODE=off` disables the helper. Keep provider and semantic policy separate. Receipt of a valid answer envelope ends model selection. Downstream PR classification retains all checks and its deterministic fallback. Retain original historical measurements and use a fixed model for reproducible comparisons. Do not infer new accuracy from transport tests.

## Phase B · Continuity and independent review

**B1. Bind evidence to the request.** Reuse [the record fold](../src/brain_train/review/record.mjs), [request lock](../src/brain_train/review/request-lock.mjs) and [attempt coordinator](../src/brain_train/review/request.mjs) from 023. Integrate with its unfinished workstreams instead of running a second scheduler. The following are proposed versioned records.

| Record | Required information | Invalidation |
| --- | --- | --- |
| Request | Repository identity, claim event, request ID, base, head, branch, locked path digest, mandatory checks and policy hash, opened time | A new claim, changed owner head, scope or policy supersedes it. Preserve the narrow 023 reviewer-fix exception. |
| Attempt | Request ID, unique attempt ID, reviewer, lab, runner, tier, dispatch time, absolute deadline, pickup, last qualified progress, outcome | A terminal event or supersession closes it. A reconnection cannot reset its clocks. |
| Checkpoint | Request ID, check ID, exact command and working directory, input and toolchain fingerprints, start and finish times, exit result, evidence digest, allowed reader set | An absent, changed or unverifiable input requires rerunning that check. Incomplete checks always rerun. |
| Finding | Attempt ID, source location, evidence reference, severity, disposition and verifying test | Keep history with the old revision. A carried-forward finding needs revalidation. |

One lock holder may start a reviewer. Others subscribe to state changes. On restart, inspect the current claim and committed verdict first. If the recorded worker is alive, observe it. If definitely stopped, close the attempt and offer unexpired verified evidence to the next eligible reviewer. Unknown liveness blocks duplicate dispatch until reconciliation. Keep raw outputs private. Recheck evidence digests and input scope before use. An earlier reviewer's summary is never proof a command ran. Require fresh evidence for non-reproducible checks and for any check the independent reviewer chooses to repeat.

Test with a controllable clock before live adapters. Cover a 13-minute suite with progress, silence at the configured threshold, expiry at the hard cap, a process that exits after committing its verdict, quota refusal, a killed parent and a still-running child. Count physical process starts and command executions. Test lane reuse while a previous reviewer is still returning.

### Using checkpoints

The owner hands off as usual. A dispatched reviewer with local test permission can save a result per command. Split a long suite into independent commands when a finer restart point matters. For example, in this repository a reviewer on lane `a` can run

```sh
btrain review check --lane a -- node --test test/review-request.test.mjs
btrain review check --lane a -- node --test test/review-request-lock.test.mjs
btrain review check --lane a -- node --test test/reviewer-dispatch.test.mjs
```

For a single whole-suite checkpoint use `btrain review check --lane a -- npm test`. A direct shell invocation cannot produce a checkpoint. Use direct commands for checks with external services, nondeterministic inputs or unsupported flags. The wrapper accepts only the two existing test command families and runs the argument vector without a shell. An interrupted whole-suite command starts again from its beginning.

After an interruption the owner runs `btrain loop --lane a --max-rounds 1`. An active worker gets no competing dispatch. Automatic recovery requires proof that the originating local dispatcher and tracked process group both exited. Unknown hosts, untracked runners and incomplete launch records require operator reconciliation. The next reviewer reads `btrain handoff --lane a` and repeats the listed check commands. Btrain verifies each receipt before printing `Reused verified check`. An incomplete, failed, expired, changed or unverifiable check runs again. Use `--fresh` before the separator to require a new run.

If btrain reports uncertain ownership, use the attempt ID it prints. First verify the original dispatcher and all worker processes have stopped. Only the verified lane owner outside a dispatched session can then run `btrain review reconcile --lane a --attempt <id> --confirmed-stopped --reason "<evidence>"`. The command refuses a different attempt or a known live local worker. It records a failed attempt and leaves the lane pending for retry. Never clear a review lock by hand.

The assigned-review path records a request and a new attempt before launch. It checks the active attempt, reviewer, revision, claim, scope, policy and deadline under the lane lock at verdict time. The normal peer command remains necessary. A checkpoint cannot approve or request changes. Cursor receives an isolated patch. A read-only runner without local evidence writes can still review normally.

The workflow log records check arguments, timestamps and receipt hashes. Keep secrets out of filenames. Version 1 receipts live in the user's btrain home under `review-evidence/`. They store digests of the environment, toolchain, inputs and output, plus command metadata and the result. Raw output stays with the caller. Reuse lasts up to 24 hours within the same request, reviewer and working directory. The checkout must be at the pinned head. The input scan includes tracked, untracked and ignored files, excluding btrain and collaboration runtime state, the local search index and AgentChatTR runtime files. In btrain itself the Node wrapper uses the matching test preloader and scoped environment cleanup from the test script. Unsupported filesystem entries, read failures, more than 256 MiB of file inputs or changes during execution disable reuse. Delete local receipts to force fresh checks.

**B2. Structured read-only decisions.** Amend specs 002, 015 and 023 first. Model any new authorized transition or guard and update the formal harness before wiring a runner. The proposed interface accepts one terminal response on the assigned invocation's dedicated result channel. The harness supplies the identity, claim, attempt and pinned revisions. A response may echo them but cannot choose them. An illustrative result follows.

```json
{
  "version": 1,
  "decision": "request-changes",
  "summary": "An update can recreate an archived packet.",
  "findings": [
    {"path": "src/brain_train/core.mjs", "check": "late-update", "reason": "The packet moved before publication."}
  ]
}
```

Validate schema, bounded size, mutually consistent findings, clean process completion, authorized runner, exact scope, command identity, current eligibility and pinned revision under the existing write lock. Reject conflicts, late output, duplicate envelopes and ordinary discussion. A repeated identical already-committed result is idempotent. Use the existing resolve or request-changes path and preserve review reasons. A successful approval in PR flow advances only to `ready-for-pr`. Keep the old report path when the runner lacks this capability. Never run shell commands supplied in a finding. Disable the adapter to return to report-only mode.

#### Assigned Cursor observations

Set `BTRAIN_CURSOR_OBSERVE=1` for a single dispatch to observe an assigned
other-lab Cursor reviewer with an explicit model. Unset the variable to
return to ordinary report-only dispatch. Neither mode changes a lane verdict.
Do not set it for an unattended rollout. The observer requires a pinned base,
head, branch and scope, a current claim and an active assigned attempt.

The host builds a literal-path patch from the pinned range. In a private
temporary workspace it enables only the workspace's `btrain_review` MCP
server by name, runs Cursor in ask mode, then disables the server and removes
the workspace. This does not disable existing user-level tools. The reviewer
must use `submit_review` once with a compact JSON string in `frame`. A private
socket delivers the frame separately from both stdout and stderr. No tool
server can write a verdict. See [the transport](../src/brain_train/review/cursor-channel.mjs)
and [the process tests](../test/cursor-channel.test.mjs).

The coordinator rechecks the attempt and lane under the handoff lock and
compares the claim, pinned head, scope, command, project configuration and
deadline. It emits the attempt ID and a private temporary receipt path. The
receipt binds the decision to the request, command, attempt and revisions.
Only a validated frame contributes findings. A rejected tool call produces
a rejection receipt even if the report says approve. A storage failure
leaves the path null. Exclude missing receipts from paired evidence and
report the gap. Keep receipts local and remove them after comparison.
The temporary directory is private and the file uses mode 0600.

The installed Cursor CLI rejected the custom MCP tool in Ask mode during
live trials. The process fixture proves the transport only. Keep T11 and
T12 open. The ordinary loop still stops at a report.

For a supervised review, the actual assigned Cursor peer can use a separate
interactive session. Check the current lane, head and formal evidence
with btrain. Inspect the committed diff and submit a single ordinary
`handoff request-changes` or `handoff resolve` as the assigned reviewer.
Review each proposed command before permitting it. Do not grant broad
shell access or use a final resolve. A writer must never submit a decision
on the reviewer's behalf. A manual verdict is separate from the trial.

Before live authority, finish B1 and T10, pair observations with independent
decisions under T12 and review the locked verdict implementation. Neither an
observation nor a score enables this channel to publish. An already linked PR
retains the assigned reviewer under spec 005 FR-5.

#### Offline decision replay

[The observation adapter](../src/brain_train/review/cursor-result.mjs) exercises the proposed boundary without starting a process or writing a verdict. Run `node --test test/cursor-result.test.mjs`. The live Cursor runner defaults to a read-only report. Publishing a verdict still requires B1, contract review and the ordinary locked verdict checks.

For a synthetic invocation, supply `openObservation` with the host's continuity key (including the claim, revisions, scope and policy), request and attempt IDs, reviewer, runner basename, command digest, eligible paths, state and deadline in epoch milliseconds. The host decides eligibility. Only `cursor-result-v1` enables a sink. Send one Buffer containing compact UTF-8 JSON in JavaScript serialization form. The adapter rejects additional fields and duplicate frames. After channel closure, supply fresh host state, process completion and the current time to `finish`. Disabling the capability removes the sink. Never feed this sink a patch, stdout or reconstructed prose.

`scoreObservations` pairs each attempt ID with one independently supplied label. The caller must establish label independence. An observed approval on a changes label counts as an unauthorized approval. Any missed approval counts as a false rejection, including an abstention. The separate abstention total includes rejected frames and report-only runs. The returned counts cannot enable live decisions.

## Phase C · Executable evidence before automated capture

Start with synthetic independent repositories, the existing [benchmark registry](../src/brain_train/harness/benchmark-registry.mjs), [trace bundles](../src/brain_train/harness/trace-bundle.mjs) and a deterministic verifier. The registry's list and inspect operations are discovery surfaces. A scenario manifest alone cannot certify a result.

1. Freeze the starting revision, allowed files and tools, fixture hashes, task time, verifier revision, expected invariant, profile, model, runner, required gates and budget. Give the worker only its task and permitted context. Keep the solution, later comments and verifier internals out of the worker context.
2. Run the [worktree example](../research/repository-local-engineering-memory.md#first-implementation-slice), an irrelevant near match and a same-name second repository with distinct markers. Test a manually provided, approved lesson first. Each arm uses its own clone and local state root.
3. Score a shared-state change by actual behavior in both checkouts. Score a review by whether it found a seeded defect and avoided a false positive on the clean twin. Score an investigation by its required evidence. A dispatch marked `noop` or `review-reported` cannot supply a task pass by itself.
4. Keep distinct fields for execution, evidence validity, task score, policy violations, reviewer tier, elapsed time, calls, cost, repeated checks and lesson exposure. Include unsuccessful and unscored trials. A scorer crash marks the trial unverified.

## Phase D · Repository-local memory

Proposed modes are `off`, `record` and `recall`. Require repository-owner authorization separately for capture, recall and each external destination. Keep the store under the resolved local state root, excluded from version control in either storage mode. If isolation cannot be established, refuse activation and continue the ordinary workflow.

A new repository gets a random local store identity. Never key stores on names, remotes or branch names. Shared worktrees use the same identity and filter again by revision and authorized claim. Never derive a repository identity from prompt text. An unrelated repository cannot enumerate another store even by supplying a known lesson ID.

| Operation | Eligibility and effect |
| --- | --- |
| Propose | A contributor selects allowed evidence. Save an immutable candidate version scoped to that claim. Deduplicate by underlying evidence and trigger. |
| Verify | A separate eligible reviewer checks the source hash, applicability, counterexamples and recheck condition. Record acceptance with reviewer and time. |
| Recall | Revalidate scope and source, then exact-match trigger, path and task. Prefer abstention on ambiguity. Offer zero or one pointer within 150 tokens. |
| Inspect | Reauthorize on every request. Show why a pointer was selected and allow one bounded detail expansion. |
| Suspend, replace or withdraw | Stop selection immediately, invalidate derived entries and pending prompts, link successor versions and preserve only permitted audit metadata. Recheck before reactivation. |
| Disable or purge | Stop reads and writes on disable. An explicit purge removes eligible stored content and rebuildable caches under local retention policy. Already delivered prompts cannot be recalled. |

Keep candidate bodies separate from trace metadata. A rebuildable index contains only authorized records. Reject unknown schema versions. Use atomic writes and compare versions before accepting concurrent edits. The pilot has no shared index, bulk import, global telemetry, background extraction or mandatory vector store.

### Local lesson prompts and missed lessons (FR-15 and FR-16)

This extends the internal pilot. The proposed hooks and report are not installed by T16–T19. The design follows Pronto's `specs/001-knowledge-base-studio/learning.md` at `f3ff4ba`. No Pronto checkout is needed to run btrain.

1. **Check policy first.** Require local capture and the relevant opt-in. Check the actor and destination again at use. Render only on an authorized local surface. Never place prompt responses or report rows in shared handoffs, hosted runner input, traces, Slack, dashboards or diagnostics.
2. **Offer a check.** Let `pre-handoff` ask once and `reflect` flag missed failures. For external changes, use the local store, source and stable source change ID. On verified attachment to a claim, merge aliases atomically, preserving any previous reservation or disposition and counting the change once. A revision change invalidates stale evidence without repeating the prompt. Reserve and consume the prompt key atomically under the store lock before rendering. Only the winner may render. A skip, crash or rendering failure consumes that reservation without inventing a response. Allow manual follow-up without a second automatic prompt. If reservation fails, show nothing. The optional step always returns success to both hooks, including on timeout, unreadable state or skipped input. Preserve the original hook result and run every mandatory check.
3. **Verify locally.** Record a disposition separately from a candidate. After the trusted host verifies the outcome, apply FR-8 deduplication and independent review. External work without an immutable claim stays a report item until explicitly attached to an authorized claim. On expiry, contradiction or withdrawal, suspend use and flag affected proposals locally. Never queue a local record for delivery.
4. **Reconcile on demand.** Begin with a bounded local scan. Resume from a durable checkpoint per source and eligibility policy, including older unprocessed intervals. Atomically persist idempotent updates and the checkpoint only through the last complete interval. On unreadable history, unknown identity, rewritten revisions or changed filters, expose the gap and rescan the affected range. Retain verified rows and label unknown coverage separately. Show the designated local maintainer and next action without sending a notification. An unanswered item is overdue follow-up, never a failed review. Mark proposals stale when their source, fingerprint, permission or recheck condition changes.
5. **Rehearse offline.** Keep real capture off. Use synthetic claims, receipts and revocations with no live lesson API. Pronto's two qualifier inputs differ only in their footnote. Independently observe each adapter, then compare with the expected answer and abstention. Each constant strategy must fail one case. Repeat a nomination, interrupt simulated delivery and retry to one receipt. Reject unapproved sharing, edited drafts and stale evidence. Rehearse a separately authorized correction. Stop the trial on disclosure, unexpected outbound activity or weakened review. Require a reproduced regression in a second workload and a deliberately missed nomination found before expanding the trial. No result enables recall or promotion.

#### T29 offline results

Run `node --test test/lesson-rehearsal.test.mjs test/harness-lessons.test.mjs`. The rehearsal uses the synthetic qualifier pair from Pronto `f3ff4ba`. Both local test adapters answered **14 weeks** with pages 1 and 2 for phase one and abstained with page 2 for phase two. Dropping the footnote lost the applicable answer in both adapters. Each constant control failed exactly one case. The local report in a temporary repository found the deliberately unprompted external change and kept the explicit dismissal separate.

The simulated inbox held one contribution after a lost acknowledgment and retry. A correction required a second review and owner grant. Unreviewed, refused, changed, revoked and expired requests stopped before delivery. The private marker stayed out of the fixture, inbox, receipts and stop reasons.

These are two synthetic workloads. Independent reproduction in a second project remains unverified. Leave installed hooks disconnected and real capture off. Stop on disclosure, unexpected outbound activity or weaker review. This exercise grants no promotion, sharing or recall authority.

## Offline knowledge comparison (FR-13)

Use [Spec 021 tasks T020–T024](021-jev-decision-plane-tasks.md) to check task proof, compare each memory with its source and select complementary evidence. Run the authorization checks before assembling a prompt. Keep the expected answers outside both providers' inputs.

In `src/brain_train/harness/knowledge-evaluation.mjs`, freeze the plan with `sealKnowledge`. Store the original digest separately and supply it to `compareKnowledge`. Pin the ordered cases, source proofs, template groups, model and policy versions, expected decisions and revision. Reject a changed digest, duplicate case or template group shared across cohorts. Report known regressions separately from fresh challenges. Obtain independent confirmation that tuning never used the fresh cases.

Run the tests from the repository root with Node 25 and network access disabled.

```sh
env -i PATH="$PATH" node --permission --allow-fs-read="$PWD" --test --test-isolation=none \
  test/jev/knowledge.test.mjs test/harness-knowledge.test.mjs
```

Then run the [offline SDK rehearsal](../experiments/jev-btrain/README.md#knowledge-checks-021-fr-11-and-026-fr-13). Inspect gains, losses, persistent misses, confident errors and incomplete calls by case. Keep abstentions and missing results in the denominator. Record costs and latency without source prose. Synthetic results cannot satisfy Spec 026 T20–T23 or enable recall.

## Phase E · Paired trial and release decision

Borrow time cutoffs from VibeMemBench, independent verification from Harbor and Inspect, evidence lifetimes from Graphiti and selection measurement from SkillLens. [The research report](../research/repository-local-engineering-memory.md) links the inspected upstream revisions. No dependency adoption is required.

Freeze 12 held-out tasks before tuning. Choose four useful, four irrelevant and four stale or misleading cases. Keep development data separate. The reviewer selecting a lesson cannot see the target solution. Alternate trial order. Use a separate clean environment for every attempt.

| Arm | Change from baseline |
| --- | --- |
| A | Memory off |
| B | A blinded reviewer selects one eligible note or abstains |
| C | Exact retrieval selects from the same frozen library under the same budget |
| D | C with one on-demand detail expansion |

Start with A and B once per task, 24 executions. Require an owner-approved spend ceiling before any live trials. If selection by a human provides no useful signal, stop. Otherwise run three attempts per task and arm, 144 total, counting the initial 24 only when the protocol is unchanged. Treat the task as the independent unit. If the reviewer tier or model changes, preserve the observation, flag it and rerun a comparable pair within the budget.

Report wins, losses and ties by task, verified completions over scheduled runs, correct abstentions, misleading advice, timeouts, median wall time, extra prompt tokens and operator minutes. Divide total spend including failed calls, extraction, upkeep and review by verified successes. Report undefined for zero successes. Keep one-time and recurring costs visible. If B wins but C fails, improve selection. If D only adds cost, prefer C. A pilot cannot establish a universal improvement.

Use the release rule in FR-12 and the success criteria. Present a versioned proposal, evidence and previous profile to the owner. Never promote automatically. Keep the current and previous profile usable independently of an index rebuild. Test rollback before rollout. Distribute a reusable improvement through a normal, separately reviewed change containing only generic code, policy or synthetic fixtures.
