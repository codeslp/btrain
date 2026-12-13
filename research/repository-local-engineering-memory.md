# Should btrain remember how a repository works?

**12 December 2026 · Research recommendation · btrain `f343d89`**

**Start with a small, optional library of verified engineering lessons in one repository.** Give a future agent one useful pointer at the point of need. Measure whether it finishes more tasks correctly or does the same work for less. Keep the default off. Defer a shared memory service, automatic skill changes and cross-repository exchange.

The first question is whether a *known good* lesson helps. If a human selecting the right historical lesson cannot improve a task, better search has little to offer on that task. If the lesson helps but automatic selection fails, improve retrieval before collecting more history.

**Read these three implementations first.** [VibeMemBench](#how-to-evaluate-without-teaching-to-the-test) shows how to keep tomorrow's answer out of yesterday's evidence. [SkillLens](#how-to-turn-experience-into-a-skill) separates learning a procedure from deciding when to read it. [Hindsight](#what-to-store-and-when-to-retire-it) shows how to preview what a summary refresh would change. Each solves a different problem. The first experiment needs only their design patterns.

This study compares ten upstream implementations with published evaluations. The GitHub links pin the source revisions inspected. Reported results belong to their authors. No external model runs, installations or benchmark reproductions were performed for this study. All proposed interfaces, fixtures and thresholds below are design options.

## What enabling this would mean

Consider a developer fixing stale state in a linked Git worktree. Today an agent may rediscover why the working directory and the lane state directory differ. On a later task, btrain could surface this short note.

> **When changing a state path in a linked worktree**, check the distinction between repository state and checkout files in [worktree.mjs](../src/brain_train/worktree.mjs). Read shared lane state from the resolved state root. Run Git operations in the requested checkout. Test both a primary checkout and a linked worktree.

This is a useful candidate because it names a trigger, a source and a check. It would be harmful if generalized to “always use the main checkout.” A change to the resolver should suspend the note until revalidated. A task about prompt wording should receive nothing.

Three decisions belong to the repository owner.

| Decision | Proposed default | Effect |
|---|---|---|
| Record engineering lessons? | Off | Existing lanes, reviews and skills continue to work with no memory store. |
| Show verified lessons to agents? | Off until evaluated and enabled | A local experiment can measure retrieval without changing live prompts. |
| Share learned material? | Off, with no export path in the pilot | A btrain upgrade can distribute better software without reading another project's evidence. |

An application can maintain its own knowledge base while btrain remembers only how to develop the application. A test for resuming an interrupted import is a possible engineering lesson. The documents being imported, customer names, meeting transcripts and example payloads are outside the scope of this feature. Even a generic-looking summary can disclose private details. Curate the permitted inputs before synthesis.

## Evidence that changed the recommendation

| Study | What it measured | Implication for btrain |
|---|---|---|
| [VibeMemBench](https://arxiv.org/abs/2609.23570) | On 111 targets from 90 repositories selected for useful prior experience, direct injection helped four of five held-out solvers by 1.1–4.5 percentage points. Eleven of twelve solver and memory-system pairings failed to beat their memory-off comparison. | Include both a human-selected lesson and an automatic retrieval arm. Include ordinary tasks with no useful history. The study's selection process favors tasks with reusable experience. |
| [REM](https://arxiv.org/abs/2610.27377) | On SWE-ContextBench Lite, the authors report 27.6% resolution versus 24.9% at 17% lower cost. They supplied a short account early, delayed implementation details until difficulty was observed and removed those details after one exposure. | Test *when* to supply detail. A cheap first version can offer a pointer and let the agent request the evidence. Budget the extraction cost as well. This is a paper finding, not a reproduced result. |
| [SkillsBench v4](https://arxiv.org/abs/2602.12670v4) | Across 87 tasks and 18 configurations, curated skills raised the aggregate pass rate from 33.9% to 50.5%. Gains varied by configuration. | Test a small curated skill as a separate treatment. A gain for curated skills says little about the quality of automatically generated ones. |
| [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988) | In the authors' coding tasks, repository context files tended to reduce success and increased inference cost by over 20%. | Leave mandatory workflow instructions intact in every arm. Avoid appending an ever-growing journal to agent instructions. |
| [Experience reuse study](https://arxiv.org/abs/2604.27003) | On ALFWorld and BabyAI, abstract procedures transferred more reliably than detailed histories. Bad transfers disproportionately hurt hard cases. | Add misleading near matches and report regressions by difficulty. These environments differ from software work, so treat this as a hypothesis. |

Taken together, the results justify testing **selective reuse**. They give no reliable forecast of savings for btrain. A high retrieval score can coexist with worse code.

## Implementation findings

### What to store and when to retire it

**Hindsight** · [Recall implementation](https://github.com/hindsightai/hindsight/blob/fe2a6ddba4b05af7a0acced50cc207bcc97ec001/hindsight-api-slim/hindsight_api/engine/memory_engine.py#L9882) · [Refresh records](https://github.com/hindsightai/hindsight/blob/fe2a6ddba4b05af7a0acced50cc207bcc97ec001/hindsight-api-slim/hindsight_api/engine/mental_model_refresh.py#L292-L323)

Hindsight scopes recall to a bank and exposes budgets for facts, entities, chunks and source material. Its mental model refresh tracks the source query, change operations, retractions, warnings and usage. A dry run can preview a refresh. Borrow the distinction between original evidence and a replaceable summary. Show what changed and which sources disappeared before accepting a refresh. Defer operating a memory server until an offline comparison shows an advantage over local files.

**Graphiti** · [Fact representation](https://github.com/getzep/graphiti/blob/d34b01a4c3931ee320ced9ac72756075f970d3d1/graphiti_core/edges.py#L80-L100) · [Temporal invalidation](https://github.com/getzep/graphiti/blob/d34b01a4c3931ee320ced9ac72756075f970d3d1/graphiti_core/utils/maintenance/edge_operations.py#L771-L840)

Graphiti links facts to episodes and distinguishes when a fact stopped being true from when it was retired in the system. For btrain, a migration can land on Tuesday and be noticed on Friday. A Thursday replay must distinguish what was true from what the agent could have known. Record source revision, applicable revisions and observation time. Branches can diverge, so check ancestry and relevant content fingerprints before reuse. A graph database can wait.

**LangMem** · [Memory tools](https://github.com/langchain-ai/langmem/blob/103dbd0c9e11eefd652e792bd4597aece8de2456/src/langmem/knowledge/tools.py#L25-L42) · [Prompt optimization](https://github.com/langchain-ai/langmem/blob/103dbd0c9e11eefd652e792bd4597aece8de2456/src/langmem/prompts/optimization.py#L27-L58)

LangMem parameterizes storage by namespace and enumerates permitted operations. It also exposes prompt optimization separately. Give the task runner a repository-bound read interface. Send proposed edits through a different path. Derive scope from the active repository and lane in trusted code. A free-form selector supplied by an agent is insufficient isolation.

**Agentic Context Engineering (ACE)** · [Paper](https://arxiv.org/abs/2510.04618) · [Role setup](https://github.com/ace-agent/ace/blob/82709de050e1db6e6ef2f07bcb0393560b94992a/ace/ace.py#L58-L63) · [Curator](https://github.com/ace-agent/ace/blob/82709de050e1db6e6ef2f07bcb0393560b94992a/ace/core/curator.py#L327-L397)

ACE separates execution, reflection and curation. In the inspected implementation, the curator's proposal filter keeps only additions even though the module describes more operations. This matters for a long-lived project. Give correction, withdrawal and replacement explicit tests from day one. Start with the existing [reflection skill](../.agents/skills/reflect/SKILL.md) producing a candidate. A repeated explanation alone cannot establish correctness.

### How to turn experience into a skill

**Microsoft SkillLens** · [Parallel extraction](https://github.com/microsoft/SkillLens/blob/471e833f4d507caf62f3ae00ac88ce335057bd49/skilllens/extraction/parallel.py#L351) · [Read-only provider](https://github.com/microsoft/SkillLens/blob/471e833f4d507caf62f3ae00ac88ce335057bd49/skilllens/inference/skill_provider.py#L186-L245)

SkillLens processes individual trajectories and merges the results separately. Its consumer can list descriptions, inspect a skill and read an attachment as distinct actions. This makes it possible to distinguish *available*, *opened* and *used effectively*. Record exposure and requests separately from verified outcomes. Start with text-only suggestions. Installing a reusable skill or executable helper remains a reviewed code change.

**SkillsBench** · [Matched experiment](https://github.com/benchflow-ai/skillsbench/blob/c4fd665ad7221c9071263668fd77adf6ad3703d7/experiments/scripts/run_opencode_daytona_ablation.py#L1-L12) · [Condition selection](https://github.com/benchflow-ai/skillsbench/blob/c4fd665ad7221c9071263668fd77adf6ad3703d7/experiments/scripts/run_opencode_daytona_ablation.py#L321-L340)

One supplied driver reuses the task directory and varies whether it supplies a skills directory. For btrain the control must also exclude the candidate from startup context, skill mirrors, caches and prior session history. Test the actual context consumed. Comparing configuration flags alone can hide an accidental copy in both arms.

### How to evaluate without teaching to the test

**VibeMemBench** · [Memory interface and history rules](https://github.com/AlibabaResearch/DAMO-ConvAI/blob/faf754671f5b850e1b4d1ff870db37a6a2480df6/VibeMemBench/scripts/memory_interface.py#L1-L34)

The adapter separates adding history from searching it. The harness restricts history to earlier items in the repository and excludes target solution material. Its issue-number cutoff is a proxy because release data lacks dates. For btrain, use a frozen Git base **and** evidence available by the original task start. An older issue can acquire an answer after the cutoff. Exclude that later comment, its summaries and any derived skill.

**LongMemEval** · [Paper](https://arxiv.org/abs/2410.10813) · [Retrieval metrics](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/retrieval/eval_utils.py#L12-L29) · [Answer scoring](https://github.com/xiaowu0162/LongMemEval/blob/9e0b455f4ef0e2ab8f2e582289761153549043fc/src/evaluation/evaluate_qa.py#L25-L35)

A correct hit and complete evidence coverage are different measures. LongMemEval separately evaluates temporal reasoning, updates and abstention. For a changed review policy, ask which rule applied then, which applies now and what happens if no current source exists. Use deterministic assertions on source IDs, version eligibility and expected silence wherever possible.

**Harbor and Inspect AI** · [Harbor verifier](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/src/harbor/verifier/verifier.py#L69-L119) · [Inspect scoring](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/src/inspect_ai/_eval/score.py#L125-L165)

Harbor validates verifier output and rejects malformed rewards. Inspect can score an existing log with a new scorer. Preserve observations separately from versioned scores. Treat missing or invalid verifier output as an evaluation error. Re-scoring can fix a measurement mistake. Measuring a new prompt or a different memory selection requires a fresh execution.

**Dependency decision.** Use these projects as design references. First try a Node fixture runner and plain files. If measured failures justify additional machinery, try SkillLens for extraction, Hindsight for recall or Harbor for environment isolation against the same frozen cases. Avoid adding all three at once. Check the license of any specific code, task data or model before importing it.

## Fit with btrain

The existing scaffolding covers much of the pilot. The missing link is a trustworthy outcome for each task.

| Existing component | Reuse | Gap to close |
|---|---|---|
| [Spec 009](../specs/009-meta-harness-for-btrain.md) and [plan 010](../specs/010-meta-harness-for-btrain-implementation-plan.md) | Bounded bootstrap, profile comparisons and explicit promotion | Complete the executable part of workstreams 6 and 7 before automatic optimization. |
| [Benchmark registry](../src/brain_train/harness/benchmark-registry.mjs) and [CLI](../src/brain_train/cli.mjs) | `btrain harness eval list` and `inspect` expose scenario manifests. Three bundled scenarios cover writing, reviewing and diffless research. | Pair each selected case with fixtures, a frozen initial state and a verifier. A manifest alone cannot tell whether an agent followed the lesson. |
| [Loop classification](../src/brain_train/core.mjs) and [trace bundles](../src/brain_train/harness/trace-bundle.mjs) | Preserve dispatch results, run IDs and artifact references. | `classifyLoopTraceResult` maps both `noop` and `review-reported` to pass. A delivered review can miss a defect. Score task correctness independently. |
| [Trace discovery](../specs/013-unified-trace-discovery.md) and [JEV replay](../src/brain_train/jev/replay.mjs) | Discover existing evidence and reuse source-hash validation patterns. | Discovery does not confer permission to ingest an artifact. Keep local evidence references separate from approved text. |
| [Spec 021, FR-1 and FR-9](../specs/021-jev-decision-plane.md) | Preserve mandatory context, local filtering, version links and deterministic authority. | A recalled note cannot change a lock, approve a lane, alter a review tier or replace a mandatory instruction. |
| [Previous search trial](zvec-grep-evaluation.md) | Use exact paths and symbols first. | The trial found duplicate mirrors and wrong concepts among semantic results. Compare a simple local baseline before adding embeddings. |

### Proposed lifecycle

1. **Capture a narrow observation.** A reviewer or agent proposes a short note after verified work. Accept only explicitly selected engineering evidence, such as a test result, a numbered spec section or a code reference. Exclude automatic transcript, wiki, customer file and general trace ingestion.
2. **Check the evidence.** Resolve source revision, content fingerprint, observation time and permitted scope. Deduplicate multiple accounts of one underlying event. Prefer encoding a deterministic invariant in a test when possible. Keep a note only if it helps someone decide *when* to run the check or *where* to look.
3. **Review and store.** Keep candidates out of normal recall until reviewed. Record who accepted the claim, its scope, supporting and contrary evidence, and a recheck condition. Use versioned local files with an optional rebuildable search index. Keep runtime data outside tracked content in both local and tracked installations.
4. **Retrieve sparingly.** Filter by repository, authorized lane, revision and applicable policy before ranking. Try exact subsystem and task matches. Return zero or one short pointer, capped initially at 150 tokens. Omit the pointer if the budget is exhausted. Offer details only on request within the same scope.
5. **Retire or replace.** Suspend a lesson when evidence changes, goes missing or conflicts with the current spec. Link replacements to prior versions. Remove withdrawn content from lookup tables, caches and generated prompts. Preserve permitted audit metadata under local retention rules. A reversal must work without editing agent instruction files.
6. **Measure before changing behavior.** Log which lesson version was eligible, shown and opened, plus cost and task result. A successful run after exposure is weak evidence of causation. Compare against matched controls before promoting a new default.

A candidate record for the worktree example could look like this. Unverified candidates are deliberately ineligible for normal retrieval.

```json
{
  "id": "state-root-01",
  "version": 1,
  "status": "candidate",
  "scope": "current-repository",
  "trigger": ["linked-worktree", "state-path-change"],
  "lesson": "Resolve shared lane state separately from the checkout used for Git operations.",
  "source": {
    "revision": "f343d893311fcd4394d3c448baba4e1e1431e4b0",
    "path": "src/brain_train/worktree.mjs",
    "symbol": "resolveStateRoot"
  },
  "recheck": "Suspend when the resolver or its contract changes."
}
```

### Isolation that can be tested

- **Different repositories.** Use a repository-bound store and a fresh identifier per independent clone. Never infer permission from a project name, matching remote, shared machine or presence in the btrain registry. Give two disposable repos identical names and different synthetic markers. Neither marker may appear in the other's candidates, results, prompts, logs, exports or caches.
- **Linked worktrees.** [State-root resolution](../src/brain_train/worktree.mjs) intentionally shares state. Keep draft observations lane-private. Even an approved note must be applicable to the checkout's revision. Test sibling branches with conflicting guidance. Use independent repositories for evaluation arms to avoid shared state.
- **External processing.** Local storage alone does not prevent disclosure. A note added to a hosted agent's prompt leaves the machine. Keep external synthesis, embeddings and memory injection into hosted runners disabled unless the repository explicitly permits the source class and destination. If eligibility is unknown, omit the note. Include telemetry, review packets and dashboards in the checks.
- **Ordinary upgrades.** Test that upgrading the CLI leaves private stores alone and that disabling memory restores baseline behavior. No cross-repository catalog, automatic uploads or pooling of metrics in this pilot. If an owner later requests reuse, review a separately authored generic change with synthetic fixtures through the normal PR process.

These checks cover the proposed feature. They do not establish operating-system isolation between arbitrary programs running as the same user.

## A pilot that can disprove the idea

**Stage 1 — deterministic fixtures.** Use synthetic data and scripted runners first. Require repeatable expected results with no network or model dependency.

| Case | Expected result |
|---|---|
| Worktree change with a current source | Show the relevant note once. Verify both state sharing and checkout-local Git behavior. |
| Similar wording in an unrelated CLI formatting task | Show nothing. |
| Earlier guidance conflicts with the current spec | Exclude it from current advice. Retain the earlier version only for authorized historical replay. |
| One incident appears in a trace, a review and a retrospective | Count one incident. |
| Review report delivered but seeded defect missed | Record dispatch success and task failure separately. |
| Different repository, sibling lane, missing source or unapproved runner | Omit ineligible evidence before ranking. Emit no private payload in diagnostics. |
| Source appears after task start or contains the target solution | Exclude it and all derived summaries from the trial. |

**Stage 2 — paired historical tasks.** Start with 12 held-out tasks in one opted-in repository. Choose four with useful prior evidence, four with no relevant evidence and four with stale or deceptively similar guidance. Freeze the cases and scoring rules before tuning. Keep development examples separate. Do not include known solutions, later comments or verifier internals in prompts.

| Arm | What changes | Question |
|---|---|---|
| A | Current workflow, memory disabled | What is the baseline? |
| B | A reviewer selects one eligible pre-task lesson, or abstains, without seeing the solution | Is useful advice available? |
| C | Exact-match retrieval chooses from the same frozen library under the same budget | Can btrain select it? |
| D | Same selection as C with optional on-demand detail | Does extra evidence justify the cost? |

Use three independent attempts per task and arm, **144 executions** in total. First spend 24 executions on A and B once per task. Stop there if the material is unhelpful or the data boundaries fail. Count those 24 toward the full run only if the protocol stays frozen. Approve a spending ceiling before live trials. No live trials are scheduled.

Reset each trial in a disposable repository. Hold model, runner, task, allowed tools, mandatory instructions and review policy constant. Alternate arm order. Record code, fixture, memory snapshot, profile, scorer and model versions. If a quota change forces a different reviewer tier, preserve the observation, flag the mismatch and rerun the pair under comparable conditions. Do not silently drop failed attempts.

**What to report**

- Verified successes over all scheduled attempts, with errors, missing evidence and incomplete trials broken out. Report paired wins and losses by task, including any baseline success that became a failure. Repeats of one task do not create new independent tasks.
- Retrieval precision, eligible evidence recall, correct abstention, stale advice shown and cross-scope disclosures. Distinguish retrieval errors from accurate advice the agent ignored.
- Total spend divided by verified successes, including failed attempts, extraction, maintenance and review. Report human time separately, plus median wall time and extra prompt tokens. If no task succeeds, report the total cost and mark cost per success undefined.

**Decision rule.** Any unauthorized disclosure or workflow violation stops the pilot. If B helps and C does not, work on selection. If C helps and D adds cost without benefit, retain C. If no arm helps, keep memory off and invest in tests or documentation. Advance a candidate to a larger held-out trial only if it improves verified completions at no higher cost per success or lowers cost per success without losing completions, with no unexplained paired regressions. Twelve tasks cannot establish a general advantage. Promotion still requires an explicit decision under spec 009.

## First implementation slice

Implement only the worktree fixture, its irrelevant twin and the two-repository isolation check. Run them with memory disabled and with a manually supplied note. Record task scores alongside existing trace IDs and verify that a withdrawn note disappears. That small change tests the value of a lesson, the integrity of the scorer and the repository boundary before selecting a memory product or adding an ingestion job.
