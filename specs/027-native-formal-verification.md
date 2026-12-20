# 027 — Native formal verification for btrain repositories

**Proposed · 2026-12-13** · [Plan](027-native-formal-verification-implementation-plan.md) · [Tasks](027-native-formal-verification-tasks.md) · [Quality checklist](checklists/027-native-formal-verification.md)

## Decision

Make formal verification a native, repository-scoped part of planning and peer review. Start with bounded state machines. For each consequential rule, show the source of the promise, a sequence that could break it, and the evidence that the implementation handles that sequence. Keep everyday changes inexpensive.

Today the formal feature distributes skills. Btrain has its own LaneLock pipeline. Four consumer pilots use a machine-local command and Git hooks. None of these alone discovers a new risk and carries it through to a peer verdict. This proposal covers that gap. It does not turn existing flags into permission to execute code.

## User stories and independent acceptance

1. **P1 · Owner planning a change.** Add a second worker that retries a delivery after losing its lease. At claim time the owner sees the question “Can the first worker still acknowledge a job after the second takes over?” with the implicated paths. A copy-only edit outside these paths produces no model work. Both work without Spec Kit.
2. **P1 · Writer implementing a rule.** Given approved prose forbidding stale acknowledgements, btrain drafts a two-worker model, explores expiry and reacquisition, and shows the failing sequence when the ownership guard is removed. Without an authoritative rule it asks for the missing decision instead of inventing one.
3. **P1 · Peer reviewing a patch.** Even if the bounded model passes, a real stale acknowledgement in a synthetic implementation test is visible as a mismatch. After a fix the previous result cannot clear the new revision. The peer can inspect the witness and request changes through the existing lane.
4. **P2 · Maintainer adopting or pausing checks.** Import two contracts, run only the affected one, resume an interrupted run, then turn native automation off. Another repository and its evidence remain unchanged.

## Requirements

### FR-01 · Explicit scope and adoption

Support zero to many contracts per repository. Separate skill availability from native mode. Existing installations stay unchanged until the owner opts into `advisory`. Disabling formal suppresses native work. Recorded evidence remains attributable to its original revision. Disabling cannot satisfy a required policy. Preserve existing stricter gates, local-only storage and CI choices. No implicit model calls, new paid services, background schedules, hooks or changes to merge protection.

### FR-02 · Find risk before and after coding

Assess the objective, acceptance checks and locked paths at claim or plan time. Reassess the complete base-to-head diff before review, including deletions, renames, unclaimed paths, shared dependencies and configuration. An explicit repository scan can inventory existing risks without a lane. Record the input revision or label a planning preview as provisional.

Apply the following rules in priority order for each affected behavior. Combine results across contracts. A model suggestion may add a candidate and cannot remove a deterministic match.

| Evidence | Decision | Minimum response |
| --- | --- | --- |
| Pinned rule, model, bounds or invariant changes | Semantic review | Show old and new obligations and require a model decision |
| Mapped runtime, dependency, adapter, fixture or tool input changes | Revalidate | Select every dependent contract and explain the match |
| Uncovered durable state with competing actors, reordered events, retries, expiry, recovery, irreversible writes or permission transitions | Candidate | Cite evidence, name actors, a concrete bad sequence and a testable property |
| Consequential rule unclear, incomplete diff, unavailable input or uncertain dependency | Needs clarification | State what is missing and who can resolve it |
| Simple pure transformation, style or unrelated content with complete coverage information | Ordinary tests | Record why formal work adds little and skip generation |

Classify formatting-only pin edits as semantic until a reviewer confirms unchanged meaning. A keyword alone is insufficient. Catch new bypass paths outside mapped files. Deduplicate by behavior and source anchors. Record the owner's disposition of a candidate as model now, covered by an existing contract, defer with reason and revisit condition, or ordinary tests with rationale. Reopen on relevant evidence changes. Report uncovered risks even if all selected contracts pass.

### FR-03 · Ground the contract

Accept a stable heading or requirement identifier in a spec, design decision or reviewed repository document. Narrow work can start from a short written rule. Identify actors, authoritative state, permitted actions, fault assumptions, forbidden outcomes, boundaries and at least one plausible failing trace. Explicitly separate safety from progress. A progress claim needs stated fairness and a temporal property. Unsupported claims remain open. Conflicting or absent requirements stop generation for that behavior only. Code, comments and model suggestions are leads. The owner confirms intended behavior before generation.

### FR-04 · Create and challenge a candidate model

On an explicit request or under a previously approved generation policy, use the current writer or a permitted generator to create a reviewable candidate. Emit TLA+, TLC configuration, prose pins, rule-to-action and invariant mapping, bounds with rationale, exclusions, a negative control and a proposed implementation test. Keep generated files separate from accepted artifacts. Check locks before tracked writes. Preserve hand edits, show a diff on regeneration and reject concurrent replacement.

Run the checker on the candidate. Require a reachable intended sequence and, for each critical invariant, a broken guard or fixture that produces the expected violation. Reject vacuous passes, unrelated errors, missing invariants and weakened assumptions. Preserve the trace. Never remove an invariant, shrink a bound, strengthen an assumption or repin changed intent just to obtain a pass. Independent review is required before promotion. A candidate cannot bootstrap its own authority.

### FR-05 · Verify the actual implementation

Each rule needs an observable implementation path and a named adapter mapping actions and observations to the property. Exercise synthetic boundary cases and replay representative traces including the bad sequence against the actual code. Distinguish an allowed rejection from a violation. A second copy of the model, a source hash, or an unrelated green test suite provides no conformance evidence. Record unobserved transitions, mocks, skipped tests and excluded dependencies. A partial probe stays partial.

### FR-06 · Select and run bounded checks safely

Use the trusted policy from the accepted base and the union of base and proposed mappings. A patch cannot remove its own obligations or grant execution permission. Inspect proposed models and validators as untrusted inputs. Disable project-provided executable overrides and external access in automatic checks. Run implementation adapters only under separately authorized isolation with synthetic inputs. If unavailable, retain the gap and supply a safe next step. Never execute commands from prose or handoff content.

Limit candidate generation to one draft and two diagnostic repairs per requested contract by default. Bound time, parallelism, memory, model spend and output independently. Apply the smaller remaining lane budget. Stop on cancellation, preserve completed work and disclose exhaustion. A missing tool or provider refusal must not create an endless retry or count as evidence.

### FR-07 · Preserve evidence and resume

Address each result by repository identity, contract and exact semantic inputs. Bind a review packet to claim, base, head and policy. Record model, bounds, pinned sections, runtime and dependency closure, validator, fixtures, tools, effective environment, seed, coverage and execution source. Only verified completed successes with matching inputs may satisfy a new check. Carry the original tested revision alongside a fresh binding to the reviewed head. Never reuse a verdict, incomplete execution, dirty preview or negative control as proof. Share work across linked worktrees only when identity and inputs match. Separate clones, forks and repositories cannot read one another's evidence.

### FR-08 · Report findings where review happens

Before dispatch, persist the assessment and per-contract evidence under the lane. Show the same compact summary in `btrain handoff`, the reviewer prompt and the structured review packet. Support manual, automatic, resumed and report-only review. Include the exact revision, risk, rule, bounded result, implementation result, exclusions, reused checks, unresolved decisions, reproduction command and a reviewer question. Keep full evidence locally retrievable. Only send allowlisted summaries to permitted destinations. No private traces in PRs, external prompts, Slack or shared memory by default.

Example for a hypothetical delivery change

> **delivery-lease · review needed** · head 86a04d2 · FR-7
>
> TLC passed for two workers and one expiry. Implementation mismatch on late acknowledgement.
> A claims → lease expires → B claims → A acknowledges → B loses the job.
>
> Inspect with `btrain formal show --lane a --contract delivery-lease`. Can the final write succeed without matching the current lease?

Ask the peer to check the prose mapping, realistic interleavings, assumptions, mutation sensitivity and the implementation observation. Record accept, request changes or explicit advisory deferral with reason and evidence digest. Use existing reviewer identity and fallback policy. Authors, generators, checkers and report-only reviewers cannot grant approval. Recheck freshness at verdict time and PR head changes. Stale evidence cannot be presented as current. Never restart a live reviewer merely to refresh a report.

### FR-09 · Preserve outcome and authority

Keep assessment, pin, TLC, negative controls, implementation and peer disposition separate. Use [014 outcomes](014-specula-formal-verification-pilot.md#verification-outcomes) with distinct pending, unverified, stale evidence, cancelled, invalid input, partial and not-applicable states. Preserve simultaneous failures. Only a current accepted contract with all obligations satisfied can be green. Never describe a finite check as proof of the application.

Advisory findings travel to the peer without blocking dispatch or silently clearing risk. A future required mode needs a separate owner decision per contract, a trusted exact-head runner, explicit infrastructure and exception policy, and measured pilot results. In that mode only complete current passes satisfy the gate. Delivery of findings must remain possible on failure. No new overrides or automatic promotion in this release.

### FR-10 · Migrate and retire deliberately

Inventory existing tools, model ownership, conflicting IDs, current hooks and storage before import. Dry-run by default. Compare native results alongside the pilot on identical commits before any cutover. Preserve local-only contracts as local. Do not copy confidence, executables or receipts from the pilot. Keep one automatic trigger per contract after approved cutover and support rollback without replacing user hooks. Removing a contract requires a reason, peer review and an explicit coverage decision.

## Release criteria

- On a frozen, independently labeled set of at least 24 changes, including 12 high-risk and 8 ordinary cases, surface every high-risk case, at least 80% of recommendations judged relevant and zero model calls on ordinary controls. Report counts and disagreements. Do not tune on the acceptance set.
- Cover every contract input class with a one-input invalidation test. With three independent checks interrupted during the third, repeat only the third on identical inputs. Zero cross-repository reads or duplicate launches in the isolation suite.
- Each pilot must show a bounded pass, an expected counterexample, a real implementation observation and an honest gap when that observation is removed. Run a separate implementation-only fault that leaves TLC green.
- On 100 unrelated warm changes in a recorded reference environment, p95 added assessment time stays below two seconds with no provider calls or TLC launches. Report cold cost separately.
- Every peer entry point shows the same head and evidence digest. Zero stale passes after head movement, tampering, policy change or an attempted contract deletion.

## Boundaries

This release specifies native discovery, generation, verification and peer evidence. It excludes a new proof language, autonomous edits to business requirements, continuous live experiments and mandatory organization-wide gates. [014](014-specula-formal-verification-pilot.md) retains ownership of btrain's pilot. [022](022-local-only-init.md), [023](023-cross-lab-review-and-reviewer-fixes.md) and [026](026-harness-evolution.md) govern storage, reviewer authority and recovery respectively.
