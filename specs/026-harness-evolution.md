# 026 — Review continuity and repository-local learning

**Draft for review · 2026-12-13 · v0.1.0**

[Implementation plan](026-harness-evolution-implementation-plan.md) · [Tasks](026-harness-evolution-tasks.md) · [Quality checklist](checklists/026-harness-evolution.md)

## Decision

Ship one versioned harness. Each repository chooses whether to remember engineering lessons and which reviewed changes to adopt. A repository can improve its local guidance without publishing its history, forking btrain or changing how another project works. A project with learning disabled still gets improvements to review reliability.

Start with an expensive, observable failure. A reviewer spent ten minutes inspecting a patch and running tests, timed out, and started over. On [PR 166](https://github.com/codeslp/btrain/pull/166) Grok also found a real case where adding an agent hid an archived lane. The useful long-term result is a regression test and evidence of when the check applies. A transcript of the session would be an expensive substitute.

**Delivery boundary.** The first change implements FR-1 and FR-2. The [task list](026-harness-evolution-tasks.md) tracks subsequent implementation and offline pilots. FR-15 and FR-16 propose optional local workflows. The initial delivery grants no new approval authority and sends no new class of data to a model.

## Who needs this

| Priority | User story | Independent acceptance scenario |
| --- | --- | --- |
| P1 | As a developer, I want a thorough review to survive a long test suite. | A working reviewer finishes after 13 minutes without a restart. A writer still gets the ordinary budget. A deliberate 30-second limit wins. |
| P1 | As an operator, I want Jev to recover when the latest model fails. | A failed alias is followed by one call to the requested fallback. Both failing leaves the original deterministic PR decision in force. |
| P1 | As a reviewer, I want to resume work safely and submit a decision from a read-only runner. | A second caller joins the first review. An interrupted reviewer sees applicable completed checks. An old response cannot approve a newer change. |
| P2 | As a maintainer, I want the next agent to see one useful lesson and no private material from another project. | Two projects with the same name and one shared harness recall different lessons. A withdrawn note disappears before the next dispatch. |
| P2 | As a maintainer, I want to notice missed engineering lessons without delaying a review. | A retry shows no duplicate prompt. The local report finds an eligible change made outside btrain and marks an unreadable interval incomplete. |
| P2 | As a harness owner, I want to see whether a proposed improvement earns its cost. | A comparison shows wins, losses, missing evidence and total cost. A faster run that misses a required check cannot be promoted. |

## Scope and existing contracts

- [009](009-meta-harness-for-btrain.md) owns profiles, traces, evaluation, search and human promotion. [The research report](../research/repository-local-engineering-memory.md) supplies the pilot and evidence limits. This spec makes the first experiment and release decision concrete.
- [002](002-multi-lane-handoffs.md), [015](015-lane-transition-contract.md) and [023](023-cross-lab-review-and-reviewer-fixes.md) own lane state, lock retention, reviewer eligibility, fallback and fix authority. The verdict proposal requires an explicit amendment to those contracts before enabling it.
- [021](021-jev-decision-plane.md) owns typed advisory decisions, privacy, offline pins and evidence gates. A model suggestion never grants a review, merge, override or lock release.
- [PR 164](https://github.com/codeslp/btrain/pull/164) and [PR 166](https://github.com/codeslp/btrain/pull/166) supply elastic claims, compact displays and automatic overflow archiving. A lane ID is reusable. A claim, review attempt and lesson must each have a distinct identity.

## Requirements

### FR-1 — Give each review its own time budget

Automatic handoff dispatch and a manual `btrain loop` retry must use the same rule on every round. An explicit `--timeout` in seconds wins. Otherwise a review uses `[review].attempt_max`, whose existing default is 45 minutes. Other work keeps ten minutes. A malformed configured duration uses the policy default and is diagnosable by `doctor`. Invalid explicit duration input must fail before dispatch. Print the effective round budget.

The review time limit is separate from the 15-minute other-lab window, five-minute silence policy, bot waiting period, quota reset and `handoff wait`. A timeout leaves the lane pending with locks intact unless an authorized transition already won the race. A timeout alone never proves provider exhaustion. Raising the limit cannot recover a process that has already exited.

### FR-2 — Give live Jev decisions one bounded fallback

Use `jev-latest` by default. If it fails, attempt `jev-1.14.0` once using the same approved request and endpoint. Preserve explicit non-alias model selections and pinned offline comparisons. Each new decision starts with its configured primary. Never silently replace a pin or relabel an older benchmark as evidence for the alias.

- Retry a model/request rejection (400, 404 or 422), HTTP 408, provider 5xx, transport failure, timeout or unreadable or malformed answer envelope. A successful envelope ends transport selection. Low confidence or disagreement with policy is not a reason to ask again.
- Do not retry a disabled client, missing credentials, failed local validation, oversized data, explicit redirect response, denied access or rate limit. A provider problem cannot authorize an additional destination.
- Both attempts share one configured wall-clock budget. Reserve one quarter for recovery when using the alias. Skip the second call if there is no time or byte allowance left. Abort an expired attempt. Preserve response limits, discard unsafe metadata and identify the returned model, using the attempted ID when absent.
- After exhaustion return a bounded failure through the existing deterministic path. Count both calls in cost studies. Neither a successful retry nor a Jev classification of “clear” substitutes for bot clearance.

### FR-3 — One review request survives an interrupted process

Bind a request to the repository, claim, base, head, authorized scope, required checks and policy revision. One caller owns dispatch at a time. A duplicate caller observes the existing request and can wait or detach. Losing the terminal must not create a second live reviewer. Do not reset the original window or attempt budget on reconnection.

Record pickup, meaningful progress, completed checks and findings incrementally. A recorded check requires its command, inputs, environment fingerprint, result, finish time and evidence reference. A new process first reconciles the lane and live attempt. It may use matching completed evidence, must repeat incomplete or invalidated checks and must show what it reused. An interrupted review resumes from evidence even when the provider cannot resume its conversation. No claim of token-level continuation is required.

### FR-4 — Separate activity, silence, cancellation and completion

Apply the progress rules in spec 023. A supervised, bounded test process with verified activity may report progress during quiet output. A waiting observer, timer tick or repeated banner cannot extend a dead attempt. Honor the hard limit even with progress. At expiry, stop the attempt, reconcile a concurrent verdict, preserve checkpoints and record the reason. On uncertain ownership, do not spawn a competing writer or reviewer. No background daemon is required.

### FR-5 — Accept an explicit verdict from a read-only reviewer

A configured Cursor/Grok reviewer must be able to request changes or approve without write access to the checkout, GitHub or handoff files. The harness validates an explicit decision against the assigned reviewer, running attempt, claim and exact revision, then applies the ordinary peer command once. A report, prose, process success, stale response or malformed result is insufficient. Findings in a report remain available for triage. Existing report-only runners remain compatible.

A reviewer can change only the local review decision. PR-enabled repositories still require the author to publish the reviewed head, request bots and reconcile merge. A revision change invalidates prior approval, even when the same reviewer is assigned again.

### FR-6 — Prefer an independent reviewer and record exceptions

Prefer a different lab whenever available. For an unavailable reviewer, use the other eligible labs before a fresh same-provider reviewer. Apply spec 023's window, progress, authorization, attempt limits and explicit override rules. A fresh same-model reviewer is a last resort. It receives the evidence and patch in a separate session. It must have no authorship of the change. Record the reason, attempted alternatives and independence tier. If policy has no eligible reviewer, keep the work pending and show the operator the available choices. An author's self-check is useful evidence but never a peer verdict.

### FR-7 — Make learning optional and private to a repository

The default is off. With no repository attached, no learning context is read or stored. An attached owner may enable recording, then separately enable evaluated recall. No setup, hosted service, embedding index or other project is required. Upgrading the CLI preserves existing settings and disabled behavior.

Separate installations, clones and forks have independent stores even with identical names or remotes. Linked worktrees share the repository boundary. Drafts stay private to their originating claim. A verified lesson still needs compatible sources in the receiving checkout. The pilot has no cross-project lookup, synchronization, export or pooled telemetry. Use a separately authored, reviewed generic change with synthetic examples to share an improvement.

### FR-8 — Turn verified evidence into a reversible lesson

A contributor can nominate a narrow engineering observation, trigger, recommended check and supporting or contrary evidence after verified work. Prefer a regression test for an executable invariant. No bulk ingestion of transcripts, product content, customer data, secrets, personal knowledge bases or raw model prompts. Record the selected source revision, fingerprint, observation time, reviewer, permitted scope and recheck condition. Duplicate accounts of one event count once.

An independent reviewer may verify, reject or replace a candidate. Missing, changed, contradictory or expired evidence suspends recall until revalidated. Withdrawal immediately prevents future use, invalidates derived copies and retains only permitted audit facts. A superseded version links to its replacement. An agent may propose a change to a skill, profile, test or spec. It cannot edit its own governing instructions through learning.

### FR-9 — Recall less, with a reason

Filter by owner authorization, repository, claim visibility, checkout revision, source class, policy and runner destination before ranking. A hosted prompt is external disclosure even when the store is local. Without explicit destination permission omit the note. Apply the same checks to previews, detail requests, caches, traces, logs, dashboards and review packets. Never include excluded content in rejection messages.

Return at most one exact-match pointer of at most 150 tokens, or abstain. A pointer names the trigger, check and source. Explain selection and allow optional detail once. Missing budget, unknown eligibility, conflicting advice or an unreadable store produces ordinary baseline behavior. Mandatory instructions and checks always take priority.

### FR-10 — Score completed work independently of runner success

Use frozen cases and independent verifiers. Record dispatch success, review verdict and verified task outcome separately. A successful no-op, report delivery or passing command without required evidence cannot count as task success. Keep all scheduled trials in the denominator, including failures, timeouts, unsupported runs and missing evidence. A missing verifier result is never a pass.

### FR-11 — Compare a candidate with a fixed baseline

Use the staged pilot in the plan. Freeze evidence available before each task, exclude later solutions and derived summaries, isolate trials, fix the model and reviewer tier, and record all changes to the comparison. Show paired wins and losses by task, cost per verified success, elapsed time, human intervention, repeated work, retrieval failures and disclosures. Experimental changes to mandatory checks, reviewer authority, spending ceilings or the verifier invalidate the comparison.

### FR-12 — Promote only after review and retain rollback

An improvement proposal names a single change, expected effect, supporting and contrary examples, evaluation results, owner, scope and rollback target. An operator must explicitly choose promotion. A baseline regression requires a disposition before expansion. Any unauthorized disclosure or weakened gate stops the trial, disables exposure and preserves permitted diagnostic evidence. Reverting the profile or disabling recall must restore baseline behavior without an instruction-file edit.

Use a numbered spec, reviewed plan, task list and testable acceptance criteria for complex changes to behavior, evidence, isolation or authority. A local correction or narrowly scoped regression test can use the normal lane packet and review. A passing experiment creates no automatic release.

### FR-13 — Measure knowledge quality on known and fresh cases

Run Spec 021 FR-11 in a private, offline comparison. Keep known regressions
and fresh challenge cases in separate cohorts. Pin the ordered inputs,
source proofs, expected decisions, template groups, baseline and candidate
models, policies and revision before execution. Reject duplicate cases or a
group shared across cohorts. Freshness requires independent confirmation that
the examples were unseen during tuning. Synthetic controls only rehearse the
protocol and never establish that fact.

Score source support, memory relationships, review gaps and complementary
evidence selection against external expectations. Never pass labels to either
provider. Report case-level gains, regressions, persistent misses and incomplete
runs separately for both cohorts, plus calls, latency, spend and confident
errors. Missing observations and abstentions stay in the denominator. A net gain
cannot erase a regression. No result promotes a profile, activates recall,
waives a verifier or authorizes paid trials. Follow FR-11 and FR-12 for any
later real trial.

Acceptance requires a known miss paired with a correct near-neighbor, a
fresh challenge from a different group, a confident incorrect prediction,
an incomplete call, a changed pin and a blocked unauthorized source. Verify
that the report distinguishes every case without exposing source prose.

### FR-14 — Track reviewer availability and recover automatically

For Spec 023 FR-15, keep local per-route attempt counts, timing, outcomes
and retry bounds. Distinguish provider quota, authentication failure, service
outage, process failure, identity conflict and an actual report. Report
text, including a quoted quota error, cannot change provider health. A
failed status probe or absent optional integration grants no authority.

AI Switch may supply a local quota overview for a specifically mapped
account. Read primary and weekly windows separately. Ignore stale, ambiguous
or malformed observations, and never let a snapshot shorten a local hold.
No client configuration edits, proxy takeover, paid fallback, network
health probes or Slack dependency. Keep operator consent and upstream
billing controls outside the patch. Test with simulated clocks and local
runner doubles, including recovery across invocations, missing identity,
cross-lab eligibility, unexpected model substitution and an exhausted pool.

### FR-15 — Offer one local lesson prompt

The proposed owner policy has two independent switches, `lessonPrompts` and `missedLessonReport`. Both default to off. Either can run alone in `record` or `recall` mode with capture enabled. Neither enables recall. Require an attached repository, current owner authorization and permission for the actor, claim and local destination before access and again at use. Otherwise skip these features without reading evidence or writing state. Explicitly authorized withdrawal and purge remain available under FR-8. Never require Slack, a model, a hosted service or handoff history.

Use owner-selected paths and test categories to identify relevant changes, such as parser fixes, failed approaches, benchmark changes and revisions to evidence rules. Before review, ask the writer at most once per eligible change, “What should another project test after this change?” Offer **nothing transferable**, **local only** and **propose a generic example**. All choices stay local. Even a generic proposal queues no delivery. The writer may skip. A reviewer with capture permission can flag a missed lesson independently, without changing the writer's response or verifying their own nomination.

For prompts and counts, one btrain change means one immutable claim in one local store. Use that pair as the prompt key. A retry, new commit or linked worktree keeps that key. A new claim on a reused lane gets a new key. Revisions and fingerprints identify evidence versions separately. A skipped or interrupted prompt remains unanswered until an explicit response. Only an explicit dismissal counts as nothing transferable.

A response records intent. Only a verified work outcome can support a nomination. Bind the evidence to its immutable claim, revision and fingerprint under FR-8. A separate reviewer must verify the lesson. A passing command, peer approval or merge alone cannot do that. The optional step always succeeds, even on skip, interruption or rendering failure. Both `pre-handoff` and `reflect` preserve all original checks and their pass or failure results. A skipped prompt, rejected proposal or unavailable report never changes lane state, mandatory checks, verdict eligibility or merge permission.

### FR-16 — Report missed lessons locally

An owner-designated local maintainer can request a private report comparing eligible reviewed changes with recorded decisions. For work completed outside btrain, count one change per local store, source and stable source change ID. If evidence later links it to a claim, count the pair once. Mark unidentified work incomplete. Start with the last seven days of ingestion, retrieval and evaluation test changes. This is a starting range, never a waiting period. Catch up after missed runs. Identify the covered range and mark gaps **incomplete**. Never report zero misses for an unexamined interval.

Count distinct eligible changes. Show which were never prompted, which went unanswered and which were dismissed as having nothing transferable. Report local nominations separately by status, including pending, verified, rejected, stale and withdrawn. Show generic proposals awaiting review, approved examples awaiting Pronto review and second-project replays only from authorized local receipts. Label missing status unknown. Never query another project. Route unanswered and stale items to a named local maintainer in the report. Allow a local sample of dismissals and optional recording of review time to assess noise.

Keep all dispositions, evidence, mappings and reports in the originating repository's private state. The owner may delegate read access to change IDs, disposition status and follow-up dates across named claims and sources. Filter before counting or displaying anything. Exclude unauthorized rows and totals. With no report scope, return no data. Maintainer status never grants access to private drafts. No cross-project lookup, synchronization, export of records or pooled metrics. Pronto owns shared synthetic examples, regression tools and publication review. A contributor may independently author an example with invented inputs. Require independent publication review even after structural checks. Never include source files, transcripts, prompts, handoff logs or private records. The source owner must authorize each exact artifact and destination before delivery, including each correction or withdrawal notice. Editing the artifact or changing the destination invalidates that authorization. No prompt, report or recall permission authorizes delivery.

## Success and release criteria

1. Both dispatch paths honor the configured limit and explicit override. A review exceeding ten minutes but finishing before its limit can complete in one attempt. Failure never grants approval.
2. A successful live primary makes one request. A qualifying failure makes at most two under one deadline. The offline evaluation never substitutes a different model.
3. In the recovery fixtures, concurrent observers start one reviewer, matching completed checks run once, stale evidence is rejected and exactly one valid verdict can advance the request.
4. In every isolation and withdrawal fixture there are zero unauthorized disclosures and zero skipped mandatory checks. Disabled execution makes zero memory calls.
5. A pilot earns a larger trial only with more verified completions at no greater cost per success, or lower cost per success without fewer completions, and no unexplained paired loss. An inconclusive result leaves learning off.
6. With prompts and reporting disabled, ordinary work produces no lesson prompts, scans or records. With both enabled, retries produce at most one prompt and one current disposition per eligible change. A replay finds a deliberately missed change once, distinguishes a dismissal from silence and shows incomplete coverage after an interrupted scan. Mandatory review outcomes remain identical in all modes.

## Non-goals and assumptions

This work assumes a trusted local harness and existing repository access controls. It does not provide operating-system isolation for arbitrary processes under one account. It does not pool project knowledge, replace an application's own knowledge base, train model weights, bypass rate limits, make all projects adopt a spec workflow, or change the meaning of a merged PR. No live benchmark budget or automatic promotion is authorized here.
