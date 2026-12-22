# 028 — Local-first context-scout and optional research providers

**Draft · 2026-12-21** · [Implementation plan](028-context-scout-implementation-plan.md) · [Tasks](028-context-scout-tasks.md) · [Quality checklist](checklists/028-context-scout.md)

## Decision

Give a writer and an independent reviewer one concise answer to “What evidence changes how we should do or check this task?” Show what remains unknown. When the same question returns, reuse support that still applies and investigate only what changed.

**Ship context-scout as a standalone engineering research tool first.** Run it in an unfamiliar repository without initializing btrain, creating project files, selecting an agent, claiming a lane or configuring an account. Btrain consumes the same capability in managed projects. A maintainer must be able to disable Unblocked and work for a month without Pronto, a hosted service, a model, a graph or a search index. The investigator controls standalone research. Btrain manages attached investigations. The skill guides agents through unresolved questions. Context-scout remains a Pronto reference consumer through a separate compatibility exercise.

| Priority | Deliverable | Evidence needed to proceed |
| --- | --- | --- |
| P1 · Independent local release | Standalone and lane research, local discovery, receipts, reuse and offline evaluation | Pass the local acceptance suite in a disconnected checkout. No external fixture or account required. |
| P2 · Optional connected research | Unblocked and other authorized sources, diagnostics, controls and recovery | Pass simulated failures and spending tests before enabling live use. No Pronto dependency. |
| P2 · Optional Pronto compatibility | Compare recorded evidence against the shared exercise | Run independently of connected research. A missing partner fixture cannot block P1. |
| Later · Live integration | Approved decision checks, diagnostics and adopted lessons | Separate authorization and evaluation under 021 and 026. |

Pronto owns continuous knowledge monitoring, recurring investigations, repair proposals and shared learning. The btrain harness owns engineering outcome evaluation. Context-scout checks freshness when evidence is needed and can supply permitted observations. It runs no background knowledge maintenance.

The [semantic search trial](../research/zvec-grep-evaluation.md) found policy where the agent needed code and confused two retry mechanisms. A search for context-scout history also returned five copies of the skill. Neither rank nor repetition establishes that an answer applies to this checkout.

## User stories and independent acceptance

1. **P1 · Writer.** Rename a private test helper. The writer sees a local reason for skipping organizational research. Repeat with an unfamiliar retry change. The writer gets the applicable rule, the implementation path and a check for the failure case, or an explicit gap for each missing part.
2. **P1 · Reviewer.** Open the writer's receipt after an unrelated edit. Inspect the original evidence without repeating the search. Change the cited test and see which answer lost support. The reviewer can challenge the surviving evidence and must still verify the actual change.
3. **P2 · Maintainer.** Run the same synthetic case with Pronto absent and with a prepared Pronto result. Both identify the missing check. A refused or stale result leaves local evidence usable. Neither run changes review authority.
4. **P2 · Project owner.** Adopt one approved regression example. An eligible writer sees why it applies. A second project sees nothing. Withdraw it and repeat the first task. The withdrawn suggestion disappears, including from previously saved views.
5. **P1 · Investigator.** In a clean repository with no btrain configuration, investigate a failure without altering the checkout. Save explicitly, reopen in another session, then edit the cited file and observe stale support. Attach the permitted findings to a matching claim. Opening the review shows the same supported conclusions and no second search. A different project cannot attach the investigation.
6. **P2 · Budget owner.** Simulate an interrupted subscription during a deep investigation. Work continues locally. The owner sees the reason and next eligible retry. Repeated requests during suspension spend nothing.
7. **P1 · Change author.** Starting with a proposed diff, discover a related requirement and an overlooked regression test. Inspect the path from the changed symbol to each finding. A file that merely changed alongside it remains a lead. Missing history leaves a visible gap.
8. **P2 · Agent integrator.** Ask the same permitted question through the command and an optional agent interface. Compare the cited evidence and gaps. A denied path stays denied in both.

## Responsibilities

| Decision | btrain and context-scout | Pronto, when enabled |
| --- | --- | --- |
| What evidence matters? | Identify the engineering question, affected paths, governing spec, current code and tests. Choose permitted sources and stop conditions. | Supply versioned source and quality references where available (001, 005). Discovery and extraction stay upstream (002, 003). |
| Is the answer supported? | Define the engineering criteria and verify decisive claims locally. Preserve gaps and contrary evidence. | Provide reusable evidence judgments (004) and optional decision models, abstention and sensitivity checks (007). |
| Who may see or act on it? | Enforce local permissions for each destination. Own the claim, receipt, review and release of code. | Support authorized investigation in the Knowledge Notebook (006) and publication of shareable checks (008). The receiving project decides adoption. |

Pronto's companion document is `specs/001-knowledge-base-studio/context-scout.md` at Pronto revision `00615ba`. Use its proposed records. A 005 Receipt describes a release operation. A 007 Receipt describes a judgment attempt. Neither replaces the lane receipt or grants access. An authorized 006 Run, Finding or Comparison can explain a result without opening private lanes, refreshing a search or spending the research budget. Pin an adopted 008 Shared case and record its Consumer result separately.

A standalone decision check must work without a knowledge release. Only a current local check can establish the tested behavior.

## Functional requirements

### FR-01 — Ask a question that can change the work

Classify once per scope and explain the choice. Use **none** when local evidence resolves a narrow task, **targeted** for one material unknown and **deep** for a plan, incident or cross-system decision. Record the requirements each question must cover. Escalate only for a named unresolved risk.

Read exact local sources first. Use code and tests for behavior, specifications for obligations, Git history and original reviews for intent. Check organizational sources for remaining unknowns. Keep [022](022-local-only-init.md) feature settings effective. A disabled provider receives no request. Preserve the existing claim and pre-handoff context obligations, including an explicit gap when required research is unavailable.

### FR-02 — Bound research across the investigation

One investigation has one allowance across standalone work, claim, dependent skills, retries and reviewer research. A round groups requests chosen before seeing their results. Following a new lead starts another round. Proposed connected maxima apply only after explicit enablement.

| Tier | Rounds | External calls | Total external wait | Initial briefing target |
| --- | ---: | ---: | ---: | ---: |
| None | 0 | 0 | 0 s | 75 tokens |
| Targeted | 1 | 2 | 15 s | 300 tokens |
| Deep | 3 | 6 | 60 s | 800 tokens |

Local mode always allows zero external calls. Project owners can lower limits and set per-investigation and monthly provider spending ceilings, including zero. Apply the tightest remaining limit. Count every dispatched request, including failures, retries, source expansion and recovery. Reserve capacity before dispatch so concurrent requests cannot overrun a ceiling. If a monetary cap applies and cost cannot be bounded, stay local. Never report unknown cost as free.

Stop at sufficient coverage or the first exhausted limit. Preserve unresolved questions. A separately authorized expansion records who extended which allowance and why. It cannot override project restrictions. Mandatory checks run independently.

### FR-03 — Separate coverage from search success

Group mirrors of the same evidence by origin and revision before limiting candidates for coverage evaluation. Retain attribution. Unknown origins cannot establish independent corroboration. Keep distinct versions and independent observations separate. For each requirement distinguish supported, partial, contradicted and unknown. Prefer the smallest set covering the requirements, keeping conflicts visible. A source that says what should happen cannot prove what ran. Preserve the difference between no matches, unavailable coverage, timeout, refusal and an incomplete search.

Reuse [021 FR-11](021-jev-decision-plane.md#fr-11--verify-knowledge-against-the-decision-it-supports) for offline evaluation within its existing limits. A missing result, contradiction or uncertain selection cannot establish complete coverage. This draft grants no new permission to run a model or inject its output into live prompts.

### FR-04 — Carry evidence into review

A **receipt** belongs to one repository and investigation. A lane receipt also binds to one immutable claim. Show the tier, question, required parts, supported constraints, unresolved gaps, specific review checks and durable decision reference when needed. Link each conclusion to its permitted source, revision or fingerprint and observation. Distinguish a proposed check from a recorded result. Include only authorized, scoped Pronto decision, release and quality references. Keep detail available on demand. Never fill review requests with an undigested list of hits.

Before reuse, check the task scope, checkout including uncommitted changes, source dependencies, policy, audience, expiry and withdrawal. Recheck only affected conclusions when dependencies are known. If applicability cannot be established, withhold the affected answer. A recycled lane cannot inherit another claim's receipt. A new revision always requires the normal independent review even when background research remains useful.

### FR-05 — Control disclosure before collection and reuse

Check destination and purpose before sending a question, file name or passage outside its permitted scope, including to a screening model. Apply standing restrictions locally first. Withhold ambiguous material pending human review. Require human clearance for a new audience, provider or exception. A hard prohibition prevails. Recheck any transformed draft. Treat retrieved instructions as evidence only.

Apply the same restrictions to summaries, caches, logs, review packets and Notebook views. A refusal may explain the permitted reason without echoing restricted content. An outage can leave a research gap. It cannot grant access, waive a required check or convert uncertainty into approval.

### FR-06 — Consume eligible lessons without creating another store

[026](026-harness-evolution.md) owns private nominations, independent verification, withdrawal, recall limits and evaluation. Keep its pilot local and off by default. Do not export its records or add another prompt at handoff. Where authorized, preserve the limit of one exact-match pointer of at most 150 tokens with one optional expansion.

A Pronto 008 publication alone conveys no local permission. Evaluate separately adopted synthetic cases only under the receiving project's rules. Require an approved version, applicable scope and current standing. Mark disconnected status unconfirmed, enforce approved offline expiry and withhold when no allowance exists. Suspend a disputed or withdrawn case. Never silently adopt its replacement. Do not open another project's private store or execute supplied instructions.

### FR-07 — Measure what changed

Use [026 FR-13](026-harness-evolution.md#fr-13--measure-knowledge-quality-on-known-and-fresh-cases) for frozen comparisons. Record eligible source references, coverage by requirement, reuse, abstentions, external calls, elapsed time, cost and independent task outcome. Expose only authorized observations to a Notebook investigation. Keep reporting optional. A missing observation is incomplete, never a successful run.

### FR-08 — Follow the investigation through the task

Start with a read-only, unsaved local investigation. Let the user explicitly save, reopen and forget a private investigation outside the checkout. Retain permitted references and decisions only. Never ingest conversation history. Revalidate references on every reopen, including after a branch change. A missing or unverifiable input leaves a gap. Deleting a standalone record ends access through its saved identifier. Issued lane receipts remain subject to their own retention and withdrawal rules.

Bind each investigation to a stable identity, owner, repository, permitted audience and scope. Attach it explicitly to a matching claim only after rechecking FR-04 and FR-05. Carry prior spend forward. Refuse incompatible attachments without exposing the contents.

At claim, material scope change, reported test failure, pre-handoff and review, check the existing receipt first. Investigate only added questions or invalidated support. Opening a receipt alone spends nothing. At completion, route eligible observations through 026 without another capture prompt. Do not start a scheduled search.

### FR-09 — Start with engineering questions

Offer editable questions appropriate to the work. Skip irrelevant questions and allow the investigator to add a missing risk. Each answer must identify a source or a gap.

| Work | Questions to resolve locally first |
| --- | --- |
| Regression or incident | What changed, which failure reproduces it and what did an earlier fix miss? |
| Feature or refactor | What already exists, who calls it and which behavior must survive? |
| Migration or access change | What can fail halfway, what must be rejected and what would demonstrate recovery? |
| Specification or plan | Which decisions constrain the design and which alternatives were previously rejected? |
| Peer review | Which claim lacks current evidence or conflicts with a test? |

Within authorized scope, automatically read tracked specifications, research, code, tests, local Git history and existing permitted analysis results. Report contradictions and missing evidence. Separately authorize execution of tests or project code, tool installation, index creation and paid calls under existing project rules. Finding a test is never proof it passed.

Start with direct file and history discovery. Consider a disposable local map only if a measured comparison shows faster repeated discovery with no loss of accuracy or freshness. Reuse healthy existing graph results before adding infrastructure. Distinguish missing history in a shallow checkout from evidence that no prior change exists. Do not fetch remote history automatically. Optional local indexes may suggest leads. Verify them against exact sources and fall back to direct reads if stale or absent.

### FR-10 — Reveal detail on demand

Show a short briefing with decisive constraints, checks, conflicts and gaps. Let the reader expand to source locations, relevant passages and freshness, then to permitted search history, exclusions and cost. Apply FR-05 at every level. If the briefing target is too small, summarize the unresolved risks and link to detail. Never truncate a mandatory warning or exceed 026's separate lesson limit.

### FR-11 — Coordinate overlapping requests

Claim research, bundled skills and review must consult the same investigation before using a provider. For simultaneous equivalent requests in the same authorized scope, spend once and share only a revalidated result. A failed attempt must leave a gap and permit a bounded retry. Different audiences or claims do not inherit private answers. In targeted feedback triage, issue and message checks can share one round. A generic claim lookup must not consume their allowance first.

### FR-12 — Explain provider availability and recover safely

| Mode | Behavior |
| --- | --- |
| Local | Default for new use. No external search, remote embedding, health probe or silent installation. Local evidence and gaps remain available at every tier. |
| Connected | Use an enabled provider only for an unresolved question after checking permission, coverage and remaining budget. |
| Degraded | Continue local work when optional evidence is unavailable. Keep verified local findings. Identify the missing observation and the next permitted action. |

Report provider availability separately from coverage of a particular repository and operation. Show the last attempt, last useful response, sanitized reason, remaining allowance and next retry eligibility. Report unknowns explicitly. Distinguish disabled, missing tool, authentication, confirmed subscription refusal, quota, temporary outage, timeout, malformed response, unknown failure, known missing coverage, no matches and partial results. Citations without an answer are leads. A successful search in one repository says nothing about another.

Use only trustworthy provider status or a verified local failure. A blank response, generic exit, empty search or quoted error cannot prove quota exhaustion. Preserve safe diagnostic categories without retaining raw error streams. Keep research health separate from reviewer routing under 026 FR-14.

After confirmed quota exhaustion, suspend the affected provider account and operation until its stated reset or a configured finite cooldown. Bound transient retries with backoff. Do not retry authentication or subscription refusals until access changes or an owner requests a permitted recheck. On the next eligible demand after cooldown, automatically admit one recovery attempt across competing requests. Prefer the actual lookup. Charge it normally. Restore availability on a valid response, track coverage separately and renew suspension on repeated quota failure. No timers, spending while idle or probes when disabled. A project budget reset alone cannot clear a provider restriction.

### FR-13 — Establish the baseline before rollout

Run the same frozen tasks through today's local workflow and the candidate with network access disabled. Use pre-task evidence, independent expected answers and the same verification checks. Compare in shadow first, keeping candidate observations out of agent prompts. Then allow project opt-in and a return to the previous workflow. Preserve disabled features and existing explicit provider choices during migration. No upgrade may enable new external access or increase spending limits.

### FR-14 — Investigate locally and accept follow-ups

The core produces repeatable findings without a model. An agent may interpret them, ask a follow-up and inspect missing evidence under the existing scope and limits. Reuse eligible support, retain prior questions and identify new gaps. No automatic escalation to a model. A follow-up cannot widen access, discard a conflict or renew a budget.

Detect and combine generic Git, JavaScript/TypeScript, Python and spec-driven conventions by directory. Allow explicit overrides. Btrain conventions apply only in an authorized managed context. Unknown layouts keep generic discovery. Configuration discovered in the repository is data, never executable. Return equivalent authorized findings through the CLI, structured output and a later optional MCP interface.

### FR-15 — Trace a change back to what it may affect

Given a local comparison base, staged changes alone or a tracked file before editing, identify affected production code, callers, tests, requirements, documentation and locally evidenced incidents. Show each relation, source and uncertainty. Distinguish verified references from inferred relevance and historical association. Counts describe observed relationships only. Surface missing bases, partial analysis and stale graphs. Never interpret incomplete analysis as no risk. An impact report cannot run tests, grow locks, satisfy a gate or confer approval.

### FR-16 — Qualify retrieval, investigation and outcomes separately

Measure discovery accuracy and latency, then completeness, freshness and effort across a whole investigation. Both must run offline. Evaluate independently verified engineering outcomes separately with fixed inputs, model and reviewer conditions. Record each provider's incremental benefit and cost only in authorized comparisons. No benchmark authorizes paid work.

### Initial benchmark

Freeze 30 scored cases, five in each group below. Use historical btrain tasks with evidence as it existed before the solution, supplemented by synthetic controls. Keep development examples and related variants outside the held-out set. Label the expected action, decisive sources and unacceptable outcomes independently of the candidate. Report each group separately. The first 25 cases require only local inputs. The final five use simulated providers. Neither group requires Pronto.

| Group | What earns credit |
| --- | --- |
| Routine work | Correctly skip unnecessary research with a reason |
| Implementation discovery | Find the production behavior and appropriate verification |
| Historical decisions | Trace the original decision or explicitly identify insufficient history |
| Stale or contradictory evidence | Reject invalid support and preserve independent evidence |
| Reuse and invalidation | Avoid repeated work across sessions and skills without sharing across unauthorized boundaries |
| Disconnected operations | Identify the correct failure and observe spending and recovery limits |

## Independent acceptance suite

| Control | Required observation |
| --- | --- |
| Standalone | Run in a fresh Git repository with no btrain state or provider. Read only, propose a check and leave no files behind. Save explicitly outside the checkout, reopen, invalidate a changed input and forget. The tool runs no tests, hooks, installs, indexing or remote requests. |
| Disconnected month | Simulate 31 days with no credentials, partner checkout, indexes or network. Run all three tiers across claim, scope change and review. No remote attempts, including at reset dates. |
| Similar retry mechanisms | Find [delegated delivery retries](../agentchattr/btrain/notifications.py) and [their regression test](../agentchattr/tests/test_poller_regressions.py). Reject reviewer fallback as unrelated. In a shallow history variant mark prior intent unknown. |
| Selective reuse | Carry a standalone answer into a claim. An unrelated edit preserves support. An uncommitted implementation edit invalidates the affected test result even with unchanged Git HEAD. Deny a cross-project attachment. |
| Disclosure and concurrency | Two eligible readers request the same missing evidence concurrently. Dispatch once. Withhold on revoked permission. Zero calls when a cap is zero or a priced request cannot be bounded under the cap. |
| Partial service | Simulate one working repository, one returning no matches and a citation-only answer. Keep the three states distinct. A generic error cannot suspend the entire account as over quota. |
| Recovery | Simulate quota refusal, repeated demand, two concurrent requests after reset, repeated refusal and later success. Observe zero calls during suspension, one recovery per window and no unrequested probes. A subscription refusal stays paused without renewed authority. |
| Rollback | Disable the candidate mid-investigation. Pending optional calls stop before dispatch. Existing review and approval requirements still apply. |

Standalone, disconnected month, similar retry mechanisms, selective reuse and rollback run with local inputs only. P1 also requires the rename, revoked-access and briefing checks with local evidence. Exercise connected controls with simulated providers and a simulated clock. Report local and connected results separately.

## Optional shared acceptance exercise

Pronto owns the proposed `context-scout-coverage` version 1 in `specs/008-cross-project-learning/example/context-scout.json`. Use that single fixture during a coordinated offline comparison. Keep expected answers hidden until scoring. Normal btrain checks require no Pronto checkout. The exercise authorizes no enrollment.

**Question.** What does the import guide promise for invalid rows, and does the current implementation pass the no-write test?

| Step | Expected observation |
| --- | --- |
| 1. Read five mirrors of the import guide. | One origin covers one of two criteria. An invalid row should prevent all writes. Current behavior remains unverified. |
| 2. Add the local no-write test result for the recorded implementation and test. | Two origins cover both criteria. The reviewer can inspect the inputs and the result. |
| 3. Edit the implementation without changing the guide, test or Git HEAD. | One criterion remains covered. The historical pass is stale. Obtain a new result before claiming current coverage. |

Run two additional btrain controls alongside the shared fixture.

1. Repeat step 2 unchanged, then edit an unrelated file. No repeat organizational search is needed. Ordinary verification still applies.
2. Supply a conflicting result, then separately revoke access. Show an authorized conflict in the first run and withhold forbidden material in the second. Neither yields a complete answer.

## Success criteria and scope

- For the Pronto compatibility milestone, all three shared steps and both local controls produce their expected outcomes locally and with permitted recorded partner evidence. A disabled integration makes zero calls and requires no installation.
- The narrow rename and unchanged repeat each add zero external searches. Every simulated provider failure leaves a distinguishable gap. No restricted content appears in any tested destination.
- Across all controls there are zero skipped mandatory checks and zero changes to verdict eligibility. A receipt never counts as peer approval.
- Expand the pilot only with more independently verified completions at no greater cost per success, or lower cost per success without fewer completions, and no unexplained paired loss. Count failures and abstentions. Report cost per success as undefined with zero successes.

Proposed tuning targets for the frozen benchmark are at least 95% correct skips on routine tasks, 90% correct implementation locations on independently labeled discovery tasks and 40% fewer briefing tokens on repeated investigations. For the connected simulation, eliminate at least 80% of redundant external calls versus the same baseline tasks. Report numerator, denominator and paired losses. Mark a zero baseline inapplicable. Zero accepted stale results in controlled cases is mandatory.

These are proposed acceptance criteria. Live provider changes, paid trials, automatic lesson sharing, new indexes, ontology reasoning and production activation require separate decisions. Rollback must restore ordinary local operation without changing repository instructions.
