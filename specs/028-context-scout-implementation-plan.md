# 028 — Standalone context-scout implementation plan

**Proposed · 2026-12-21** · [Requirements](028-context-scout.md) · [Tasks](028-context-scout-tasks.md) · [Quality checklist](checklists/028-context-scout.md)

## Release decision

Ship a read-only investigation of a Git checkout first. A developer with the installed command and Git can find the production handler, its tests and relevant history without btrain setup. Save and resume come next. Only then attach the same investigation to a managed lane. A fresh checkout must pass the entire local suite with no provider credentials, Pronto files, search index or running service.

| Order | Deliverable | Depends on | Requirements |
| --- | --- | --- | --- |
| A | Frozen cases and baseline | Local test harness | FR-07, FR-13, FR-16 |
| B | Standalone command, questions and direct discovery | A development fixtures | FR-01, FR-05, FR-08, FR-09, FR-14 |
| C | Coverage, briefing and private resume | B | FR-03, FR-04, FR-08, FR-10, FR-14 |
| C2 | Reverse discovery from a proposed change | B and C | FR-03, FR-09, FR-15 |
| D | Optional lane attachment and skill coordination | C | FR-02, FR-04, FR-06, FR-11 |
| E | Disconnected release qualification and rollback | A–D including C2 | FR-05, FR-07, FR-12, FR-13, FR-16 |
| F | Connected research, simulation first | E | FR-02, FR-05, FR-11, FR-12 |
| G | Recorded Pronto compatibility exercise | C, independent of F | FR-03, FR-06, FR-07 |
| H | Optional MCP interface | E, independent of F and G | FR-05, FR-14, FR-15 |

A–E including C2 are P1. Ship an Alpha 1 vertical slice of B before profile and history work. Follow the [review slices](028-context-scout-tasks.md#review-slices-and-milestones) for staged delivery. F, G and H do not gate local release. The [task list](028-context-scout-tasks.md) identifies the working Alpha 1 subset. Remaining commands and modules are proposed.

## Design evidence and constraints

Deep context assessment against btrain `1054221`. Which existing paths can run without initialization, which observations can survive an edit and who owns a learned lesson?

- [Package entry points](../package.json) ship together. Add a separate `context-scout` executable in this package using the existing Node runtime. Keep its dependency graph independent of the [managed CLI](../src/brain_train/cli.mjs), agent detection, project settings, startup hooks and post-command Slack delivery. Test the packed executable outside this repository. Separate distribution can follow only if required.
- [Local feature controls](022-local-only-init.md) and [skill synchronization](../src/brain_train/core.mjs) must support a scout without bundled provider tools. Preserve customized skills on refresh. An existing enabled feature alone cannot authorize new spending.
- [Search evaluation](../research/zvec-grep-evaluation.md) found misleading retry matches and policy results missing code. Direct file and Git discovery provide a reproducible baseline. Defer construction of a map. Existing graph output is optional and the current graph audit was degraded.
- [Review checkpoints](../src/brain_train/review/checkpoint.mjs) bind execution evidence to inputs. Keep those rules intact. A still-useful guide reference cannot extend the life of a passing test. [021](021-jev-decision-plane.md) limits model-based selection to offline work. [026](026-harness-evolution.md) owns lessons, evaluation and promotion.
- Earlier Unblocked results returned mirrors and incomplete repository coverage. Reuse the investigation and Pronto's recorded boundary at `00615ba`. No fresh paid lookup, new cross-project authority or assumption about subscription state. Record engineering decisions here and in 028. Keep private research out of distributed fixtures.

## A · Freeze the comparison before tuning

Start with development examples for a harmless rename and two retry paths. Keep these public examples out of scoring. Extend [benchmark registration](../src/brain_train/harness/benchmark-registry.mjs) with a versioned scout manifest and validators without changing scores for existing scenarios. Reuse [trace bundles](../src/brain_train/harness/trace-bundle.mjs) and the comparison discipline in [knowledge evaluation](../src/brain_train/harness/knowledge-evaluation.mjs). Keep the 026 lesson pilot separate.

Freeze six groups of five held-out cases. Use the following strata to select cases. An independent curator chooses the actual revisions and keeps solutions private.

| Group | Five case types |
| --- | --- |
| Routine | Formatting, private rename, spelling, deterministic test data, local label |
| Discovery | CLI dispatch, worker retry, validation guard, configuration default, worktree resolution |
| History | Original decision, regression, superseded alternative, revert, shallow history |
| Evidence | Mirrors, contradictory rule, dirty code, changed test, revoked access |
| Reuse | Restart, unrelated edit, changed scope, competing readers, recycled lane |
| Provider simulation | No service for 31 days, exhausted quota, subscription refusal, partial coverage, transient failure |

Pin case ID, family, task text, pre-task commit, permitted files and history, policy, clock, simulated observations and independent expected outcomes. Exclude related variants across splits. Reconstruct history ending at the task base, with no later refs, solutions, derived summaries or answer labels available to the reader. Use synthetic fixtures for permission and outage boundaries. Reject missing pins and duplicate families across tuning and scoring. Freeze before candidate tuning. Once a held-out case informs a change, replace its family before claiming fresh results.

Compare the current local skill procedure at the pinned baseline against the candidate using the same questions and allowed inputs. Record the exact local search commands and returned passages for replay. Where baseline support is absent, mark it unavailable. A scripted replay measures retrieval, not a coding agent's success. Keep expected answers in the scorer. Record misses, exclusions, abstentions and interrupted runs in the denominator. Report the 25 local cases independently of the five simulated cases.

## B · Standalone interface and discovery

Add a small executable under `src/context_scout/` with separate argument parsing, discovery, coverage, rendering and storage. Inject file access, local Git, clock and policy. The core takes a question, criteria and permitted sources and returns observations. Include no automatic package downloads or initialization step. Btrain imports this core through a managed adapter. The standalone entry point never imports the lane controller or runs project-provided scripts. Reject standalone scope expansion when launched under a locked lane or peer review. Route those callers through the existing scoped managed path.

### Quickstart and command contract

After implementation, run from an ordinary checkout with no initialization. Use a locally available comparison ref.

```sh
context-scout scout --repo . --task "Where is a missed delivery retried?" --kind regression
context-scout scout --repo . --task "Which test covers delivery retry?" --save --json
read -r id  # Enter the ID from the saved result above
context-scout ask "$id" "Which caller initiates that retry?"
context-scout impact --repo . --base main --json
context-scout impact --staged
context-scout impact --file src/example.mjs
context-scout show "$id" --repo . --detail sources
context-scout gaps "$id" --repo .
context-scout refresh "$id" --repo .
context-scout forget "$id"
```

| Operation | Guarantee |
| --- | --- |
| scout | Default to the current Git worktree, local mode and no persistence. Accept repeated path scopes and explicit criteria. Return an ID usable later only on successful save. |
| ask | Add a question to an owned saved investigation. Revalidate first. Append only the new criteria and eligible observations atomically. A failed write leaves the previous revision intact. |
| impact | Require exactly one of --base, --staged and --file. Report the resolved comparison, changed paths, supported links, leads and gaps without persistence by default. |
| show / gaps | Revalidate permitted references before display. Never launch new research. Offer briefing, sources and audit detail. |
| refresh | Revisit changed or unresolved criteria only. Preserve valid independent evidence. Save a new revision atomically. |
| forget | Remove private saved content and lookup entries for this owner. Repeat safely. Keep mandatory accounting independent of the record. |

Version JSON output as schema 1. Include operation, scope, tier and reason, persistence status, criteria with coverage and support references, gaps, limits and counts. Exit 0 when inspection completes, including a partial answer. Exit 1 for an unavailable requested operation and 2 for malformed or forbidden requests. A failed save cannot return a usable ID. Diagnostics must be safe on both output streams. A command exit never establishes coverage or approval.

Resolve the worktree from an explicit path or current directory. Reject bare repositories, missing roots and paths outside scope. An unborn repository may return a history gap. Treat repository text as data, including instructions embedded in files. Enumerate tracked paths with local Git, read current working bytes and honor deletions. Exclude private collaboration state, generated runtime data, hidden secrets, binary content, symlink escapes and submodules outside scope. Restrict Git to local reads, disabling lazy fetch, optional writes, external diff, hooks, filesystem monitors and text conversion. Pass literal paths and arguments. Bound file size, inspected bytes, process time and result counts. Surface truncation. Test with missing objects and no network.

Select an editable FR-09 question set from explicit kind or local task cues. Use identifiers, path matches and exact quotations first. Follow definitions, callers and test names into production and verification sources. Use scoped history and change searches for intent. Rank by criterion fit, exact match and source type with stable path and location tie breaks. A vague task gets a proposed question and an explicit gap. Distinguish suggestions from verified facts. No automatic test execution or index construction.

### B1 · Deterministic retrieval and agent reasoning

Keep the source contract internal. Each source declares its identity, supported questions, availability, external access, cost, freshness basis and cancellation behavior. Return versioned local observations and explicit gaps. Never load repository-provided adapters. Alpha 1 uses one direct tracked-text source. Curate the held-out split independently of the synthetic development track.

The caller supplies intent and decides what to ask next. The core never starts a model. Return each criterion with stable source IDs, ranked leads, verified support, contrary evidence and an optional next question. Keep caller interpretations distinct from source observations. For equivalent inputs and policy, CLI text and JSON must agree on references and gaps. Normalize only run metadata such as time and opaque IDs when testing determinism.

Compose built-in profiles for each affected package. Generic Git always supplies file and history evidence. Package manifests, source extensions and test naming select JS/TS or Python conventions. Numbered requirements and plans enable spec links. Add btrain metadata only through D. Accept repeated `--profile` overrides from this fixed list of local profiles and report effective choices. Unknown names fail clearly. A forced generic profile suppresses auto-detection. Never load plugins from a checkout.

| Layer | Behavior and verification |
| --- | --- |
| Exact and terminology | Preserve quoted phrases and exact symbols first. Split camel case, snake case and hyphens. Expand bounded, versioned aliases. Show matched terms. An alias cannot displace an exact definition on its own. |
| Structure | Trace definitions, literal imports, direct callers, test references and spec identifiers within package boundaries. Verify locations against current bytes. Mark unresolved dynamic dispatch or multiple definitions ambiguous. |
| History | Consult scoped log, blame and pickaxe for introducing changes and prior rationale. Label missing history. Do not read remote PRs implicitly. |
| Optional enrichment | Accept already permitted cgraph, QMD or zvec results as leads. Validate paths, revision and audience before use. Skip missing or unhealthy tools. Never build an index or invoke a remote embedding model in local mode. |

**P1 co-change experiment.** Compare direct discovery with and without file co-change hints on the same frozen inputs. Bound history to the latest 200 reachable non-merge commits before the comparison cutoff. Exclude generated files and sweeps touching over 50 paths. Show joint and seed commit counts. Require at least two joint commits, rank by joint fraction then stable path and return at most three leads. Test noisy bulk edits, renamed paths, sparse history and unrelated frequent files. Leave off unless recall improves without precision loss or unacceptable latency. Co-change alone never supplies support.

## C · Evidence, receipts and session continuity

| Record | Required fields and checks |
| --- | --- |
| Investigation | Opaque ID, version, owner, repository identity, worktree, scope, audience, policy revision, question set, tier, allowance and optional immutable claim ID |
| Criterion | Stable ID, question, expected evidence type, required inputs and permitted checks |
| Observation | Origin, revision, locator, current input fingerprints, time, authority, provenance, restrictions, expiry and criterion relationship |
| Receipt | Investigation revision, selected support, contrary references, stale or missing inputs, review checks, budget totals and optional decision references |

Keep unsaved results in memory until exit. For saved investigations use a user-private state directory outside the checkout, configurable by trusted environment. Create it only on explicit save. Scope by owner and canonical local repository identity including the common Git directory and filesystem identity. A remote URL or name cannot identify a clone. Verify the receiving worktree separately. If identity or permissions cannot be established, deny reuse. Use opaque names, owner-only permissions, atomic replacement and revision checks. Reject competing stale writers, corrupt records and unsupported versions. Never store source bodies, raw provider errors, transcripts or secrets. Re-read permitted passages on demand.

On reopen, verify ownership, policy, audience and source dependencies before rendering anything. Changed branch, dirty files, renames, deletions and expired permission trigger revalidation. Compare the actual guide, implementation, test and other relevant inputs independently. If a test's dependencies cannot be bounded, require fresh verification. A historical result may remain visible as stale when authorized. Recheck before publishing to avoid racing an edit. Missing or changed authority withholds content immediately.

Group known mirrors by origin and revision before limiting candidates. Equal text alone cannot establish independent provenance. For each criterion, keep supported, partial, contradicted and unknown states plus stale references. A path match is a lead. Require a directly verified observation of the requested type for support. A located test cannot satisfy a passing-result criterion. Preserve conflicts before selecting the smallest complete support set, with stable rank tie breaks. Use bounded enumeration for small sets. If the search is cut short, report incomplete selection. Reuse [offline selection](../src/brain_train/jev/knowledge.mjs) for comparison only.

Render constraints, proposed checks and gaps first. Expand permitted sources and audit detail without spending. Measure briefing size consistently across both arms. Never hide a conflict to meet the target. Test save, restart, branch switch, linked worktree, separate clone, interrupted replacement, revocation and forget.

### C1 · Question continuity

Store a parent question ID, new criteria and investigation revision per follow-up. Preserve the original purpose, repository, owner, audience and remaining allowance. Reuse fresh references by origin and inputs. Resolve ambiguous pronouns by asking for a specific target. Out-of-scope follow-ups require a new authorized investigation. No transcript ingestion. Two simultaneous appends must serialize or return a revision conflict without losing prior questions.

## C2 · Reverse context-scout

Start after ordinary discovery and receipt validation. Group explanations by direct dependencies, documented obligations, suggested verification and historical associations. In staged mode compare HEAD to the index, using staged blobs without working edits. On an unborn branch use the empty tree. In file mode trace a tracked path in its current state before any edits and label the output prospective. In base mode resolve the supplied base locally and pin its merge base with HEAD. Compare the merge base with the current tracked worktree, including staged and unstaged changes. Include committed branch changes, report exclusions such as untracked files, and skip binary or generated content with reasons. Preserve old and new paths on rename. Trace a deletion against the old snapshot and mark historical evidence. Missing or ambiguous merge bases give an explicit gap and no clean verdict.

Seed B1 with affected paths, changed symbols and diff hunks. Follow direct callers and test references, then explicit links to requirements, documentation and incident records. Bound traversal to two hops with a visited set. Reuse fresh [cgraph evidence](../src/brain_train/cgraph_adapter.mjs) when eligible. Fall back to direct reads. Revalidate the diff before display. Flag concurrent changes and refuse to reuse dependent findings.

Each finding names a changed location, relation chain, target locator, source revision and basis (direct, inferred or historical). Deduplicate by target and category while preserving multiple explanations. Count distinct targets by category and list unresolved edges separately. Report an empty diff separately from a changed file with no observed links. Test an overlooked negative-path test, removed caller, unrelated co-change, stale graph, restricted target, shallow clone, cycles and truncation. No lock changes, executions or approval implications.

## D · Managed adoption and cross-skill reuse

1. Add a managed adapter under `src/brain_train/context/`. Resolve repository, actor and lane through existing gates in [cli.mjs](../src/brain_train/cli.mjs). Serve scoped inspection through `btrain review context --lane <lane> --local`. For unscoped owners propose `btrain context attach <id> --lane <lane>`. Never broaden the locked command allowlist to permit arbitrary repository reads. Exclude inspection from post-command delivery. Test that inspection neither sends Slack events nor changes workflow status.
2. Attach explicitly to a matching active claim after checking the current actor, worktree, scope, question, destinations and policy. Under the existing workflow lock recheck the immutable claim identity. Bind a filtered receipt and prior spend once, even after retries. Never pass a private storage path to another agent. A reviewer receives permitted references and independently checks sources. A changed claim ID ends reuse, even in the same lane. Forgetting the standalone copy grants no new rights and does not erase a required lane record.
3. Integrate at claim validation in [core.mjs](../src/brain_train/core.mjs). Reject invalid or duplicate claims before expensive discovery. Do not hold the workflow lock during research. Recheck eligibility before attaching results. Render through existing preflight, why, gap and review-ask fields. Preserve manual edits and existing diff, review and merge gates. Never read or edit handoff files from the scout.
4. Route material scope changes and reported failures through the same criterion check. Preserve existing [review context](../src/brain_train/review/context.mjs) behavior for legacy callers until opt-in. Use 026's authorized exact-match recall only when independently enabled. No new store, nomination prompt or background scan.
5. Update both bundled skill surfaces and managed instructions together. Inventory direct helper calls in planning, feedback triage, deploy debugging, root cause analysis, secure review and simplification. Route enabled investigations through the shared allowance. Local mode records an explicit gap instead of adding a disabled provider flag. Keep explicit legacy flag errors and [feature settings](../src/brain_train/repo_mode.mjs) intact. Test single-skill, full and forced sync without installing disabled helpers or overwriting local customizations. Recheck skill mirrors and CLI help.

## E · Prove independence and roll out

Build temporary repositories in the existing Node test suite. Test the installed binary from a packed archive in an empty home with no btrain settings, model keys, network, index or optional executables. Compare tracked, untracked and Git metadata before and after unsaved calls. Use failing tripwires for provider calls, hook execution, installs, Slack delivery and writes. Exercise a shallow or partial clone and linked worktrees. Use a simulated clock across 31 days including month boundaries. Require the [independent acceptance suite](028-context-scout.md#independent-acceptance-suite) local controls and unchanged ordinary verification.

| Proposed test scope | Release evidence |
| --- | --- |
| Standalone CLI and discovery | Clean checkout, scoped file reads, real Git history, missing sources, negative controls and deterministic output |
| Receipt and rendering | Five mirrors, conflicting evidence, dirty test, selective expiry, access changes and bounded summaries |
| Managed adapter | Duplicate claim, concurrent attach, same lane reused, peer restrictions, disabled features and manual receipt preservation |
| Regression suite | Existing local init, Unblocked, review checkpoint, Jev knowledge and harness knowledge suites plus the full repository test run |

Keep candidate results hidden in shadow runs. Compare correct skips per routine task, correct production locations per labeled discovery task and paired briefing token totals. Report raw counts alongside the targets in 028. With only five examples, both 95% and 90% require five successes. Treat this as a pilot. Block promotion for any disclosure, stale acceptance, skipped gate or unexplained paired loss. Record independent completion and cost when available. Missing live evidence cannot authorize expansion. A local owner can opt into the preview independently of a wider release.

Ship with managed integration off. On rollback cancel pending optional dispatch, stop new attachment and restore the legacy path under the same or tighter permissions. Keep records readable only under current authorization. Never replay a queued call on downgrade. Evaluate a disposable map only after direct discovery is measured. Compare cold and repeated runs including rebuild cost and stale-input controls. Discard it if it fails FR-09.

### E1 · Performance and outcome comparisons

Record machine, OS, runtime, commit count, working bytes and path count. Use a small fixture, a mixed-language 10,000-file monorepo and a permitted real checkout. Separate cold launches from repeated runs. Report median and p95 over at least 20 runs per operation and size, peak memory, bytes read, calls and incomplete results. Measure startup with help and all other operations end to end. These are initial targets pending calibration, never measured claims.

| Operation | Target |
| --- | ---: |
| CLI startup | <250 ms |
| Exact identifier | <500 ms |
| Routine investigation | <2 s |
| Multiple local sources | <5 s |
| Deep history | <15 s |
| Reopen unchanged receipt | <500 ms |

Start with a 2 MiB text-file cap and 32 MiB aggregate content cap per local pass. Record skipped paths safely. Bound process time independently of performance targets. Stop child reads on deadline or cancellation. Return an explicit incomplete reason and never commit a partial refresh as complete. Compare any disposable map against direct search including cold build, update, peak memory and stale-input failures.

1. **Retrieval, offline.** Score relevant production and verification locations in the first five distinct hits, false associations and misses by profile.
2. **Investigation, offline.** Score coverage per criterion, correct skips, stale reuse, conflicts, repeated reads, token totals and time. Keep agent reasoning out of deterministic scoring.
3. **Engineering outcome, separately authorized.** Pair native tools alone, local scout and local scout plus one connected provider at a time. Pin task base, model, reviewer, tools, budgets and independent verifier. Alternate order and isolate attempts. Compare completion, interventions, elapsed time and total cost per verified success. Report incremental subscription cost separately from usage and include failed attempts. Missing approval or spend limit means no live runs.

## F · Optional provider work after local qualification

Adapt [claim research](../src/brain_train/unblocked/context.mjs) and the [helper](../.claude/scripts/unblocked-context.sh) behind a single authorized request path. Use fake responses and a fake clock before any separately approved live pilot.

- Keep mode, service availability and per-repository operation coverage separate. Preserve safe machine-readable failure categories before the helper discards diagnostics. Treat generic failures as unknown. An empty result cannot establish account state. Recheck permission on the exact payload and destination before dispatch. Do not let a hosted screening step authorize itself.
- Under a short accounting lock, check investigation, project and monthly limits, reserve the maximum charge and elect one caller per equivalent request. Compare identity, policy, source, scope and audience. Dispatch outside the lock. Record actual use or retain a conservative reservation on uncertain completion. Surviving retries and restarts cannot double-spend or reset limits. Reject unknown cost under a spending ceiling. Keep authentication material out of records.
- Enforce FR-02 across every skill. Feedback triage reserves the issue and message pair in a single round. Count failures, retries and recovery. Preserve existing provider opt-outs. Rollback and revocation prevent queued dispatch. A missing accounting store closes external access and leaves local research available.
- Apply FR-12 at the confirmed restriction scope. A trusted quota signal pauses until reset or configured finite cooldown. One permitted lookup on subsequent demand tests recovery. A repeated failure renews the pause. Subscription and authentication refusals require changed access or authorized recheck. Test concurrency, month rollover, clock changes, refusal, malformed payload, unknown errors and zero budget. Report redundant-call reduction only with a measured nonzero baseline.

## G · Pronto compatibility without a runtime dependency

Accept a separately supplied, pinned synthetic fixture during an explicit comparison. Use the [shared exercise](028-context-scout.md#optional-shared-acceptance-exercise) from Pronto revision `00615ba`. Validate identity, version and permitted fields. Feed only inputs to the reader. Score expected coverage 1/2, 2/2, 1/2 and stale origin independently. Missing fixtures skip this comparison explicitly. They never affect local installation or P1 scoring.

Keep release and decision receipts as scoped references. Verify adoption, withdrawal and offline expiry before accepting a Shared case. Notebook inspection has no execution rights. Exercise unavailable, conflicting and revoked observations. Leave generalized screening, learning, publication and maintenance with Pronto. No automatic enrollment, synchronization or activation.

## H · Optional MCP interface

Expose investigate, find implementation, find tests, trace history, explain evidence, check freshness, list gaps, follow-up and impact through a local opt-in adapter. Map operations onto the same core and schema 1. Pin allowed roots, identity and audience at startup. Reject scope changes, arbitrary commands and unauthorized writes. No additional model, independent cache, new allowance or automatic registration. Test parity with CLI JSON on identical fixtures, including refusal, cancellation and stale results. No service is needed for CLI use.

## Implementation sequence

Start with A's isolated fixture builder and B's first failing packed-command test. Require a check that a developer can inspect a fresh repository without leaving a file behind. Then add local discovery, followed by C's first save and invalidation test. After C, run C2 (T050–T061) and D (T062–T084) independently. Join them at E (T085–T091) for offline qualification. Run the existing pre-handoff and formal assessments on each actual implementation diff. Reassess authority and concurrency when attachment and spending reservations are introduced. This plan authorizes no runtime or provider change.
