# 028 — Context-scout as a Pronto reference consumer

**Draft · 2026-12-21** · [Quality checklist](checklists/028-context-scout.md)

## Decision

Give a writer and an independent reviewer one concise answer to “What evidence changes how we should do or check this task?” Show what remains unknown. When the same question returns, reuse support that still applies and investigate only what changed.

Start with ordinary local work and one shared synthetic exercise with Pronto. A project can use context-scout without a knowledge base, hosted provider, model, graph or search index. A reference consumer supplies real engineering questions and expected outcomes so both projects can test their work independently.

The [semantic search trial](../research/zvec-grep-evaluation.md) found policy where the agent needed code and confused two retry mechanisms. A search for context-scout history also returned five copies of the skill. Neither rank nor repetition establishes that an answer applies to this checkout.

## User stories and independent acceptance

1. **P1 · Writer.** Rename a private test helper. The writer sees a local reason for skipping organizational research. Repeat with an unfamiliar retry change. The writer gets the applicable rule, the implementation path and a check for the failure case, or an explicit gap for each missing part.
2. **P1 · Reviewer.** Open the writer's receipt after an unrelated edit. Inspect the original evidence without repeating the search. Change the cited test and see which answer lost support. The reviewer can challenge the surviving evidence and must still verify the actual change.
3. **P1 · Maintainer.** Run the same synthetic case with Pronto absent and with a prepared Pronto result. Both identify the missing check. A refused or stale result leaves local evidence usable. Neither run changes review authority.
4. **P2 · Project owner.** Adopt one approved regression example. An eligible writer sees why it applies. A second project sees nothing. Withdraw it and repeat the first task. The withdrawn suggestion disappears, including from previously saved views.

## Responsibilities

| Decision | btrain and context-scout | Pronto, when enabled |
| --- | --- | --- |
| What evidence matters? | Identify the engineering question, affected paths, governing spec, current code and tests. Choose permitted sources and stop conditions. | Supply versioned source and quality references where available (001, 005). Discovery and extraction stay upstream (002, 003). |
| Is the answer supported? | Define the engineering criteria and verify decisive claims locally. Preserve gaps and contrary evidence. | Provide reusable evidence judgments (004) and optional decision models, abstention and sensitivity checks (007). |
| Who may see or act on it? | Enforce local permissions for each destination. Own the claim, receipt, review and release of code. | Support authorized investigation in the Knowledge Notebook (006) and publication of shareable checks (008). The receiving project decides adoption. |

Pronto's companion document is `specs/001-knowledge-base-studio/context-scout.md` at Pronto revision `00615ba`. Use its proposed records. A 005 Receipt describes a release operation. A 007 Receipt describes a judgment attempt. Neither replaces the lane receipt or grants access. An authorized 006 Run, Finding or Comparison can explain a result without opening private lanes, refreshing a search or spending the research budget. Pin an adopted 008 Shared case and record its Consumer result separately.

The first exercise needs only permitted evidence and a recorded result. A standalone decision check must work without a knowledge release. Only a current local check can establish the tested behavior.

## Functional requirements

### FR-01 — Ask a question that can change the work

Classify once per scope and explain the choice. Use **none** when local evidence resolves a narrow task, **targeted** for one material unknown and **deep** for a plan, incident or cross-system decision. Record the requirements each question must cover. Escalate only for a named unresolved risk.

Read exact local sources first. Use code and tests for behavior, specifications for obligations, Git history and original reviews for intent. Check organizational sources for remaining unknowns. Keep [022](022-local-only-init.md) feature settings effective. A disabled provider receives no request. Preserve the existing claim and pre-handoff context obligations, including an explicit gap when required research is unavailable.

### FR-02 — Bound research across the claim

Count claim, skill and reviewer research against one visible allowance. Proposed defaults are zero external searches for none, one for targeted and one initial search plus up to two focused expansions for deep. Count failed attempts. Respect any tighter time, cost or disclosure limits. Reuse a matching claim result before spending again. Stop at sufficient coverage or a limit. Name any unanswered question and allow the reviewer to request a separately authorized expansion. Mandatory checks always run independently.

### FR-03 — Separate coverage from search success

Group mirrors of the same evidence by origin and revision. Retain attribution. Unknown origins cannot establish independent corroboration. Keep distinct versions and independent observations separate. For each requirement distinguish supported, partial, contradicted and unknown. Prefer the smallest set covering the requirements, keeping conflicts visible. A source that says what should happen cannot prove what ran. Preserve the difference between no matches, unavailable coverage, timeout, refusal and an incomplete search.

Reuse [021 FR-11](021-jev-decision-plane.md#fr-11--verify-knowledge-against-the-decision-it-supports) for offline evaluation within its existing limits. A missing result, contradiction or uncertain selection cannot establish complete coverage. This draft grants no new permission to run a model or inject its output into live prompts.

### FR-04 — Carry evidence into review

A **receipt** belongs to one repository and claim. Show the tier, question, required parts, supported constraints, unresolved gaps, specific review checks and durable decision reference when needed. Link each conclusion to its permitted source, revision or fingerprint and observation. Distinguish a proposed check from a recorded result. Include only authorized, scoped Pronto decision, release and quality references. Keep detail available on demand. Never fill review requests with an undigested list of hits.

Before reuse, check the task scope, checkout including uncommitted changes, source dependencies, policy, audience, expiry and withdrawal. Recheck only affected conclusions when dependencies are known. If applicability cannot be established, withhold the affected answer. A recycled lane cannot inherit another claim's receipt. A new revision always requires the normal independent review even when background research remains useful.

### FR-05 — Control disclosure before collection and reuse

Check destination and purpose before sending a question, file name or passage outside its permitted scope, including to a screening model. Apply standing restrictions locally first. Withhold ambiguous material pending human review. Require human clearance for a new audience, provider or exception. A hard prohibition prevails. Recheck any transformed draft. Treat retrieved instructions as evidence only.

Apply the same restrictions to summaries, caches, logs, review packets and Notebook views. A refusal may explain the permitted reason without echoing restricted content. An outage can leave a research gap. It cannot grant access, waive a required check or convert uncertainty into approval.

### FR-06 — Consume eligible lessons without creating another store

[026](026-harness-evolution.md) owns private nominations, independent verification, withdrawal, recall limits and evaluation. Keep its pilot local and off by default. Do not export its records or add another prompt at handoff. Where authorized, preserve the limit of one exact-match pointer of at most 150 tokens with one optional expansion.

A Pronto 008 publication alone conveys no local permission. Evaluate separately adopted synthetic cases only under the receiving project's rules. Require an approved version, applicable scope and current standing. Mark disconnected status unconfirmed, enforce approved offline expiry and withhold when no allowance exists. Suspend a disputed or withdrawn case. Never silently adopt its replacement. Do not open another project's private store or execute supplied instructions.

### FR-07 — Measure what changed

Use [026 FR-13](026-harness-evolution.md#fr-13--measure-knowledge-quality-on-known-and-fresh-cases) for frozen comparisons. Record eligible source references, coverage by requirement, reuse, abstentions, external calls, elapsed time, cost and independent task outcome. Expose only authorized observations to a Notebook investigation. Keep reporting optional. A missing observation is incomplete, never a successful run.

## Shared acceptance exercise

Pronto owns the proposed `context-scout-coverage` version 1 in `specs/008-cross-project-learning/example/context-scout.json`. Use that single fixture during a coordinated offline comparison. Keep expected answers hidden until scoring. Normal btrain checks require no Pronto checkout. The exercise authorizes no enrollment.

**Question.** What does the import guide promise for invalid rows, and does the current implementation pass the no-write test?

| Step | Expected observation |
| --- | --- |
| 1. Read five mirrors of the import guide. | One origin covers one of two criteria. An invalid row should prevent all writes. Current behavior remains unverified. |
| 2. Add the local no-write test result for the recorded implementation and test. | Two origins cover both criteria. The reviewer can inspect the inputs and the result. |
| 3. Edit the implementation without changing the guide, test or Git HEAD. | One criterion remains covered. The historical pass is stale. Obtain a new result before claiming current coverage. |

Two additional btrain controls apply independently of the shared fixture.

1. Repeat step 2 unchanged, then edit an unrelated file. No repeat organizational search is needed. Ordinary verification still applies.
2. Supply a conflicting result, then separately revoke access. Show an authorized conflict in the first run and withhold forbidden material in the second. Neither yields a complete answer.

## Success criteria and scope

- All three shared steps and both local controls produce their expected outcomes locally and with permitted recorded partner evidence. A disabled integration makes zero calls and requires no installation.
- The narrow rename and unchanged repeat each add zero external searches. Every simulated provider failure leaves a distinguishable gap. No restricted content appears in any tested destination.
- Across all controls there are zero skipped mandatory checks and zero changes to verdict eligibility. A receipt never counts as peer approval.
- Expand the pilot only with more independently verified completions at no greater cost per success, or lower cost per success without fewer completions, and no unexplained paired loss. Count failures and abstentions. Report cost per success as undefined with zero successes.

These are proposed acceptance criteria. The first milestone covers local routing, receipt reuse and offline comparison. Live provider changes, paid trials, automatic lesson sharing, new indexes, ontology reasoning and production activation require separate decisions. Rollback must restore ordinary local operation without changing repository instructions.
