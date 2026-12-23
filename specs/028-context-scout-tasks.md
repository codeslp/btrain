# 028 — Context-scout implementation tasks

[Requirements](028-context-scout.md) · [Implementation plan](028-context-scout-implementation-plan.md) · [Design checklist](checklists/028-context-scout.md)

**Start with T001–T003 and T013.** Establish a controlled checkout and a failing installed-command test before writing the executable. Alpha 1 exercises a thin vertical slice of the preview. T035 finishes the broader discovery preview. A curator can prepare the frozen comparison separately. Keep all results unscored until the split is frozen. No task authorizes a live provider, paid evaluation, public release or project enrollment.

**Beta · [Usage and evaluation](../docs/context-scout.md) · managed integration merged in [#294](https://github.com/codeslp/btrain/pull/294). Local qualification ran and does not support a wider release. Alpha 4 merged in [#291](https://github.com/codeslp/btrain/pull/291).** Run `./src/context_scout/cli.mjs scout --task "How does btrain recover a failed reviewer?"` from this checkout, or use the installed `context-scout` command from a newly packed copy. Optional flags include `--kind`, repeatable `--criterion`, `--history`, repeated `--profile`, `--mode auto|exact|discover`, `--explain`, `--compact`, `--no-syntax`, `--read-limit`, `--progressive --json`, `--candidates --json`, `--timeout-ms`, `--repo`, repeatable `--scope`, `--limit` and `--json`. See §27 for standalone continuity. A ranked lead does not verify behavior. T019 covers standalone resource controls. T009 defines the in-memory record contract. See §27 for the stopping rule.

## Review slices and milestones

Use these slices for review. Task IDs remain stable. A partial implementation leaves its checkbox open. After Alpha 1 use the packed command on btrain itself, including “How does btrain recover a failed reviewer?” Keep observed examples in development only. Do not tune against held-out cases.

| Slice | Deliverable | Work and prerequisites |
| --- | --- | --- |
| 1 | Development fixtures and local boundaries | T001–003, T009–010, T013. Run T004–008 and T011–012 as a separate curator track. Freeze before tuning or scoring. |
| 2 | Alpha 1 · ask, search and inspect ranked citations | After 1's development track, T123–125 and the local subset of T014–019, T025–026, T031–034. No profiles, model, network or persistent state required. |
| 2a | Alpha 1.1 · correctness and pilot comparison | T136–T146 after Alpha 1. Hold Alpha 2 for review. |
| 2b | Alpha 1.2 · scan cost, coverage and ranking | T147–T153 after T145. Keep T146 open through review. |
| 2c | Alpha 1.3 · standalone retrieval and evaluation | T154–T163, advancing slices 3–4. Review T146 and T153 before Alpha 2. |
| 2d | Alpha 1.4 · adaptive selection, direct links and criteria | T164–T171 after the Alpha 1.3 comparison. Keep Alpha 2 on hold. |
| 2e | Alpha 1.5 · statement and assertion leads, compact citations | T172–T179 after Alpha 1.4. Review both frozen comparisons before promotion. |
| 2f | Alpha 1.6 · evidence selection and cost | T180–T187 after Alpha 1.5. Keep Alpha 2 on hold. |
| 2g | Alpha 1.7 · block selection, bounded evidence and read budget | T188–T195 after 1.6. Keep Alpha 2 on hold. |
| 2h | Alpha 1.8 · decisive statements, complementary tests and progressive retrieval | T196–T203 after 1.7. Keep Alpha 2 on hold. |
| 2i | Isolated experiments after 1.8 | T204–T208. No runtime changes or promotion. |
| 2j | Alpha 1.9 · evidence candidates and disposable investigation maps | T209–T216. Keep Alpha 2 on hold. |
| 2k | Alpha 1.10 · local statement choices and sparse discovery | T217–T224. Keep Alpha 2 on hold. |
| 2l | Alpha 1.11 · final standalone evaluation | T225–T233. Freeze before deciding on Alpha 2. |
| 3 | Profiles and terminology | After 2, T016, T020–026, T126. |
| 4 | Structure and history | After 2, T015, T027–030, T127–128. Run alongside 3 using separate modules. Join for T031–035 and finish deferred preview checks. |
| 5 | Alpha 2 · implementation, test and coverage discovery | After 3–4, T009 and peer review. T036, T039–040, T047 briefing and T129. Stop under §26. |
| 6 | Alpha 3 · resume and follow-ups | After 5, remaining T037–049. |
| 7 | Alpha 4 · reverse impact | After 4–6, T050–061 and T130–132. The co-change comparison needs frozen cases. |
| 8 | Beta · managed integration | After 6, T062–084. Can run alongside 7. |
| 9 | Local release qualification | After 7–8 and the curator track, T085–091 and T133–135. Apply T118, T121–122 to each milestone. |
| 10 | Optional provider simulation | After 9, T092–103. |
| 11 | Optional Pronto compatibility | After 6, T104–111. |
| 12 | Optional MCP | After 9, T112–117. Keep T119–120 separate from live runs. |

The slice order takes precedence over numerical order. Early CLI acceptance covers the Alpha 1 surface only. Development fixtures and the packaged smoke test may proceed while independent held-out cases are assembled.

## Dependencies and delivery

Run tasks in order within each group unless a dependency below allows an earlier start. [P] denotes independent files within a named batch after its prerequisites. Join a batch before its consumers. Keep concurrent changes to shared CLI, core, registry and scoring files serialized. Every path is repository-relative and may be new.

| Stage | Tasks | Count | Prerequisite and parallel examples |
| --- | --- | ---: | --- |
| Setup · A | T001–T006 | 6 | T001–T003 can start together. Complete registry and validation before freezing. |
| Foundations · A and B | T007–T013 | 7 | T007–T008 use the manifest. T009–T010 need only development fixtures. T013 needs only T001–T003. |
| Writer · B and B1 · P1 preview | T014–T035 | 22 | T014–T016 after T013 and core contracts. T021–T023 after profile detection. Freeze before tuning. |
| Investigator · C and C1 · P1 | T036–T049 | 14 | T036–T038 after preview. Attachment completes with T062–T069. |
| Change author · C2 · P1 reverse context-scout | T050–T061 | 12 | T050–T052 after C. Run C2 alongside D. T061 needs the frozen comparison. |
| Reviewer · D · P1 managed adapter | T062–T084 | 23 | T062–T064 after C. T079–T084 can run together after T078. |
| Local qualification · E and E1 | T085–T091 | 7 | T085–T087 after A through D including C2. Apply documentation and release checks to P1 without waiting for P2. |
| Budget owner · F · P2 simulation | T092–T103 | 12 | T092–T094 after local qualification. Run only fake providers. |
| Maintainer · G · P2 compatibility | T104–T107 | 4 | T104–T105 after C. Independent of F and H. |
| Project owner · G · P2 adoption | T108–T111 | 4 | T108–T109 after T107. No use of a private foreign store. |
| Agent integrator · H · P2 MCP | T112–T117 | 6 | T112–T113 after E. Independent of F and G. |
| Release documentation and cross-cutting checks | T118–T122 | 5 | Run T118, T121 and T122 for each applicable milestone. T119–T120 use synthetic observations only. |

**Verification.** Run the relevant Node tests under `test/context-scout/` at each increment. Use the repository Git test environment for checkout tests. For managed changes also run local-init, Unblocked, review checkpoint, Jev and harness knowledge tests. Run `npm test` before release review. Record skips and unmeasured outcomes explicitly. Maintain the same review and approval checks throughout.

## 1 · Setup · A

Build development fixtures. Only synthetic data enters the repository. The held-out cases stay separate.

- [x] T001 [P] Build isolated Git fixtures with a temporary home and fixed clock in `test/context-scout/repo.mjs`.
- [x] T002 [P] Fail on network, provider launch, project hooks, installs or unexpected writes in `test/context-scout/guards.mjs`.
- [x] T003 [P] Define a harmless rename and two unrelated retry paths with expected source locations in `test/context-scout/examples.mjs`.
- [x] T004 Register a versioned scout scenario type without changing existing categories’ scores in `src/brain_train/harness/benchmark-registry.mjs`.
- [x] T005 Reject missing pins, duplicate cases, shared tuning families and exposed answer labels in `test/context-scout/manifest.test.mjs`.
- [x] T006 Validate pre-task history bounds, permissions, independent labels and disjoint groups in `src/brain_train/harness/scout-manifest.mjs`.

## 2 · Foundations · A and B

Freeze before tuning. Curators work separately from implementers. Use private input references in the runner and keep answer keys outside the checkout.

- [x] T007 [P] Record the pinned native-search baseline, allowed sources, commands and passages for replay in `src/brain_train/harness/scout-baseline.mjs`.
- [x] T008 [P] Score top-five retrieval, missing results and per-criterion coverage outside the reader in `src/brain_train/harness/scout-score.mjs`.
- [x] T009 [P] Define schema 1 question, criterion, origin, gap, limits and receipt records in `src/context_scout/contract.mjs`.
- [x] T010 [P] Deny out-of-root access, peer or locked standalone use and automatic external actions in `src/context_scout/policy.mjs`.
- [x] T011 Check a curator-supplied frozen manifest has six groups of five and no future evidence in `test/context-scout/freeze.test.mjs`.
- [x] T012 Freeze independent case IDs and digests for 25 local and five simulated cases using the validator in `src/brain_train/harness/scout-manifest.mjs`.
- [x] T013 First reproduce the missing standalone command with an offline packed-install test outside btrain in `test/context-scout/packed.test.mjs`.

## 3 · Writer · B and B1 · P1 preview

A fresh checkout yields the correct retry handler and test or an explicit gap. A private rename suggests no research. No files or requests are created.

- [x] T014 [P] [US1] Specify text and JSON parity, exit codes, scoped refusals and unsaved operation in `test/context-scout/cli.test.mjs`.
- [x] T015 [P] [US1] Cover quoted terms, ambiguous callers, mixed packages, shallow history and missing objects in `test/context-scout/discovery.test.mjs`.
- [x] T016 [P] [US1] Cover generic fallback, composable detection, overrides and inert project configuration in `test/context-scout/profiles.test.mjs`.
- [x] T017 [US1] Resolve a local worktree and restrict Git to literal read operations with lazy fetch and hooks disabled in `src/context_scout/git.mjs`.
- [x] T018 [US1] Bound tracked file reads and reject excluded, binary, escaping and symlink paths in `src/context_scout/reads.mjs`.
- [x] T019 [US1] Enforce cancellation, child deadlines and byte caps with typed partial results in `src/context_scout/limits.mjs`.
- [x] T020 [US1] Detect package boundaries and combine fixed local profiles with validated overrides in `src/context_scout/profiles.mjs`.
- [x] T021 [P] [US1] Identify JS and TS modules, import paths and test conventions in `src/context_scout/profiles/javascript.mjs`.
- [x] T022 [P] [US1] Identify Python packages, modules and pytest or unittest naming in `src/context_scout/profiles/python.mjs`.
- [x] T023 [P] [US1] Relate numbered requirements to plans, tasks and tests in `src/context_scout/profiles/specs.mjs`.
- [x] T024 [US1] Select editable FR-09 criteria by kind and task cues with a reason for the tier in `src/context_scout/questions.mjs`.
- [x] T025 [US1] Preserve exact phrases and expand case splits and versioned aliases within a fixed bound in `src/context_scout/terms.mjs`.
- [x] T026 [US1] Rank exact locations, then terminology matches, with stable path and line ties in `src/context_scout/search.mjs`.
- [x] T027 [US1] Trace direct definitions, imports and callers with ambiguity markers in `src/context_scout/relations.mjs`.
- [x] T028 [US1] Link candidate tests and specification citations without claiming execution in `src/context_scout/verification.mjs`.
- [x] T029 [US1] Add scoped log, blame and pickaxe with rename handling and missing-history gaps in `src/context_scout/history.mjs`.
- [x] T030 [US1] Validate supplied optional graph or semantic leads against current paths without invoking tools in `src/context_scout/enrichment.mjs`.
- [x] T031 [US1] Assemble per-criterion leads, exclusions and proposed next questions under one local allowance in `src/context_scout/scout.mjs`.
- [x] T032 [US1] Emit deterministic text and schema 1 JSON with safe error categories in `src/context_scout/render.mjs`.
- [x] T033 [US1] Parse scout, task kind, repeated scopes, criteria and profile choices without importing managed startup in `src/context_scout/cli.mjs`.
- [x] T034 [US1] Expose the context-scout executable and run the packed-command tripwire test in `package.json`.
- [x] T035 [US1] Verify exact-definition precedence, no unnecessary research and identical source IDs across reruns in `test/context-scout/preview.test.mjs`.

## 4 · Investigator · C and C1 · P1

Save outside the checkout, resume after a restart, ask a narrower question and invalidate only changed support. The explicit lane attachment portion is tested in D.

- [x] T036 [P] [US5] Reproduce mirrors crowding out a test, unknown origin, contrary evidence and incomplete scans in `test/context-scout/coverage.test.mjs`.
- [x] T037 [P] [US5] Cover dirty input, branch switch, linked worktree, separate clone, corrupt state and forget in `test/context-scout/resume.test.mjs`.
- [x] T038 [P] [US5] Cover ambiguous questions, concurrent appends, audience changes and budget continuity in `test/context-scout/ask.test.mjs`.
- [x] T039 [US5] Group mirrors by origin and revision before selection and retain contrary observations in `src/context_scout/coverage.mjs`.
- [x] T040 [US5] Select the smallest eligible support set and preserve gaps when enumeration truncates in `src/context_scout/coverage.mjs`.
- [x] T041 [US5] Bind owner, canonical clone, worktree, policy, audience and scope to each investigation in `src/context_scout/identity.mjs`.
- [x] T042 [US5] Implement explicit private save and atomic revision checks with safe opaque IDs in `src/context_scout/store.mjs`.
- [x] T043 [US5] Add owner-only reopen and idempotent forget, excluding transcripts and raw source bodies in `src/context_scout/store.mjs`.
- [x] T044 [US5] Verify changed working bytes, dependency inputs, permissions and expiry before display in `src/context_scout/freshness.mjs`.
- [x] T045 [US5] Refresh affected criteria only and preserve the previous revision on interruption in `src/context_scout/refresh.mjs`.
- [x] T046 [US5] Append a scoped follow-up with parent ID and prior spend, retaining unresolved conflicts in `src/context_scout/ask.mjs`.
- [x] T047 [US5] Add tiered briefing, sources and audit views with mandatory warnings preserved in `src/context_scout/render.mjs`.
- [x] T048 [US5] Wire save, ask, show, gaps, refresh and forget with schema and exit tests in `src/context_scout/cli.mjs`.
- [x] T049 [US5] Restart the installed command and prove unchanged reuse and denial after revocation in `test/context-scout/continuity.test.mjs`.

## 5 · Change author · C2 · P1 reverse context-scout

Start from a local diff. Surface an overlooked requirement and negative test with inspectable paths. Missing bases and incomplete analysis never imply safety.

- [x] T050 [P] [US7] Cover staged, unstaged, committed, renamed and deleted files plus missing and ambiguous bases in `test/context-scout/impact.test.mjs`.
- [x] T051 [P] [US7] Cover cycles, misleading neighbors, stale graph data, restricted targets and no observed links in `test/context-scout/impact-links.test.mjs`.
- [x] T052 [P] [US7] Create unrelated bulk edits, repeated pairs, sparse history and rename controls in `test/context-scout/cochange.test.mjs`.
- [x] T053 [US7] Pin the local merge base, enumerate tracked changes and report excluded paths in `src/context_scout/diff.mjs`.
- [x] T054 [US7] Extract changed symbols and old-side deletion references, detecting mid-read edits in `src/context_scout/diff.mjs`.
- [x] T055 [US7] Traverse verified callers, tests and requirement links with a visited set and two-hop cap in `src/context_scout/impact.mjs`.
- [x] T056 [US7] Link locally cited incidents and documentation, labeling inference separately from direct evidence in `src/context_scout/impact.mjs`.
- [x] T057 [US7] Implement the bounded joint-commit experiment under B1 with counts and default-off hints in `src/context_scout/cochange.mjs`.
- [x] T058 [US7] Merge eligible graph leads, retain multiple explanations and count unique targets per category in `src/context_scout/impact.mjs`.
- [x] T059 [US7] Add impact --base with schema 1 and explicit empty, partial and missing-base outcomes in `src/context_scout/cli.mjs`.
- [x] T060 [US7] Verify the packed impact command leaves tests, locks and approvals untouched in `test/context-scout/impact-cli.test.mjs`.
- [x] T061 [US7] Compare precision, recall and time on identical frozen inputs and leave hints off on inconclusive results in `src/brain_train/harness/scout-cochange.mjs`.

## 6 · Reviewer · D · P1 managed adapter

Open an attached receipt without launching research. Reject cross-claim reuse and preserve reviewer independence. Run this alongside C2 after C.

- [x] T062 [P] [US2] Cover cross-project denial, duplicate attachment, recycled lanes and changed audience in `test/context-scout/attach.test.mjs`.
- [x] T063 [P] [US2] Assert lane restrictions, zero Slack delivery, no helper calls in local mode and manual field preservation in `test/context-scout/managed.test.mjs`.
- [x] T064 [P] [US2] Check both skill surfaces and full, single and forced refresh with disabled helpers in `test/context-scout/sync.test.mjs`.
- [x] T065 [US2] Resolve actor, state root, claim and permitted worktree through existing managed gates in `src/brain_train/context/adapter.mjs`.
- [x] T066 [US2] Recheck active claim under lock and publish filtered references with prior spend exactly once in `src/brain_train/context/attach.mjs`.
- [x] T067 [US2] Add owner-only context attach and read-only local review context with scoped dispatch guards in `src/brain_train/cli.mjs`.
- [x] T068 [US2] Exclude local inspection from post-command delivery and test existing review behavior in `src/brain_train/cli.mjs`.
- [x] T069 [US2] Validate claim eligibility before discovery and recheck after discovery outside the lock in `src/brain_train/core.mjs`.
- [x] T070 [US2] Merge gaps, preflight, why and review asks without replacing manual entries in `src/brain_train/context/receipt.mjs`.
- [x] T071 [US2] Revalidate changed inputs, displayed sources and optional authorized 026 pointers in `src/brain_train/review/context.mjs`.
- [x] T072 [US2] Revisit only affected criteria on scope changes, failure reports and pre-handoff in `src/brain_train/context/lifecycle.mjs`.
- [x] T073 [US2] Wire lifecycle checks and receipt rendering behind managed opt-in with legacy behavior preserved in `src/brain_train/core.mjs`.
- [x] T074 [US2] Separate local scout availability from provider and index helper installation in `src/brain_train/repo_mode.mjs`.
- [x] T075 [US2] Align managed instructions and targeted synchronization with feature settings and preserve overrides in `src/brain_train/core.mjs`.
- [x] T076 [US2] Document standalone and managed paths and synchronize the matching .agents mirror in `.claude/skills/context-scout/SKILL.md`.
- [x] T077 [US2] Route reuse and gaps through the receipt and synchronize the matching .agents mirror in `.claude/skills/pre-handoff/SKILL.md`.
- [x] T078 [US2] Check planning, feedback, simplification, deployment, root-cause and secure-review skills against the direct-call inventory in `test/context-scout/sync.test.mjs`.
- [x] T079 [P] [US2] Apply the local receipt and disabled-provider rules in `.claude/skills/speckit-plan/SKILL.md` and `.agents/skills/speckit-plan/SKILL.md`.
- [x] T080 [P] [US2] Apply the local receipt and disabled-provider rules in `.claude/skills/feedback-triage/SKILL.md` and `.agents/skills/feedback-triage/SKILL.md`.
- [x] T081 [P] [US2] Apply the local receipt and disabled-provider rules in `.claude/skills/code-simplifier/SKILL.md` and `.agents/skills/code-simplifier/SKILL.md`.
- [x] T082 [P] [US2] Apply the local receipt and disabled-provider rules in `.claude/skills/deploy-debug/SKILL.md` and `.agents/skills/deploy-debug/SKILL.md`.
- [x] T083 [P] [US2] Apply the local receipt and disabled-provider rules in `.claude/skills/bug-rca/SKILL.md` and `.agents/skills/bug-rca/SKILL.md`.
- [x] T084 [P] [US2] Apply the local receipt and disabled-provider rules in `.claude/skills/secure-by-default/SKILL.md` and `.agents/skills/secure-by-default/SKILL.md`.

## 7 · Local qualification · E and E1

Stop here for the P1 release decision. No optional work can substitute for a missing local check.

- [x] T085 [P] Simulate 31 offline days across all tiers, restarts and reset dates with zero provider attempts in `test/context-scout/month.test.mjs`.
- [x] T086 [P] Disable managed use mid-run and verify legacy behavior, no queued dispatch and unchanged mandatory gates in `test/context-scout/rollback.test.mjs`.
- [x] T087 [P] Measure cold and repeated operations across the three E1 sizes with 20 runs, p95, memory and truncation in `src/brain_train/harness/scout-performance.mjs`.
- [x] T088 Report retrieval and investigation separately with all 25 local cases, denominators and paired losses in `src/brain_train/harness/scout-score.mjs`.
- [x] T089 Compare shadow and baseline briefings without exposing candidate prompts or changing verdicts in `src/brain_train/harness/scout-pilot.mjs`.
- [x] T090 Run local controls including mixed monorepo, cap expiry and interrupted refresh against the packed binary in `test/context-scout/qualification.test.mjs`.
- [x] T091 Record offline results, rollback procedure and whether measurements justify a disposable map experiment in `docs/context-scout.md`.

## 8 · Budget owner · F · P2 simulation

After E, use fake time and scripted providers. Demonstrate no charge during suspension and exactly one eligible recovery across concurrent requests.

- [x] T092 [P] [US6] Cover partial coverage, empty output, citations only, subscription refusal and deceptive quota text in `test/context-scout/provider.test.mjs`.
- [x] T093 [P] [US6] Cover overlapping requests, monthly rollover, unbounded prices and interruption after reservation in `test/context-scout/budget.test.mjs`.
- [x] T094 [P] [US6] Exercise cooldowns, backoff, disabled modes, concurrent recovery and explicit reauthorization in `test/context-scout/recovery.test.mjs`.
- [x] T095 [US6] Preserve safe status categories while discarding private error content in `.claude/scripts/unblocked-context.sh`.
- [x] T096 [US6] Classify service availability separately from repository and operation coverage in `src/brain_train/unblocked/context.mjs`.
- [x] T097 [US6] Atomically reserve maximum allowed charges across overlapping limits and retain uncertain spend in `src/brain_train/context/budget.mjs`.
- [x] T098 [US6] Pause confirmed failures at the correct scope and admit one demand-driven recovery in `src/brain_train/context/recovery.mjs`.
- [x] T099 [US6] Recheck payload permissions, coalesce equivalent requests and charge failures and retries in `src/brain_train/context/dispatch.mjs`.
- [x] T100 [US6] Coordinate the feedback issue and message pair within one round and deny queued work after rollback in `src/brain_train/context/dispatch.mjs`.
- [x] T101 [US6] Route opt-in reviewer requests through the shared dispatch path in `src/brain_train/review/context.mjs`.
- [x] T102 [US6] Route eligible opt-in claim requests through that same path after duplicate checks in `src/brain_train/core.mjs`.
- [x] T103 [US6] Report the five simulated cases and redundant requests separately from local scores in `src/brain_train/harness/scout-score.mjs`.

## 9 · Maintainer · G · P2 compatibility

After C, run recorded inputs only. Pronto absence skips just this comparison.

- [x] T104 [P] [US3] Assert the fixture reader cannot access answer labels, private reports or a live service in `test/context-scout/pronto.test.mjs`.
- [x] T105 [P] [US3] Check the three coverage steps, stale origin and missing partner fixture behavior in `test/context-scout/pronto-stale.test.mjs`.
- [x] T106 [US3] Validate the explicitly supplied version, authorized fields and pinned source references in `src/brain_train/context/pronto.mjs`.
- [x] T107 [US3] Score mirrors, complement and edited inputs against the separate answer key and compare local results in `src/brain_train/harness/scout-pronto.mjs`.

## 10 · Project owner · G · P2 adoption

Exercise synthetic local adoption independently of any live enrollment. Project B cannot recall project A’s example.

- [x] T108 [P] [US4] Test denied access, version mismatch and independent project approval in `test/context-scout/adoption.test.mjs`.
- [x] T109 [P] [US4] Test disputed cases, offline expiry, reconnection and revoked saved views in `test/context-scout/withdrawal.test.mjs`.
- [x] T110 [US4] Check adopted version and eligibility at each use without automatic replacement in `src/brain_train/context/adoption.mjs`.
- [x] T111 [US4] Revalidate scoped references before exposure and keep Notebook inspection read-only in `src/brain_train/context/pronto.mjs`.

## 11 · Agent integrator · H · P2 MCP

After E, run a local test client. Match CLI evidence, scope denials and gaps without connecting either provider.

- [x] T112 [P] [US8] Compare all nine proposed operations with their deterministic CLI equivalents in `test/context-scout/mcp-parity.test.mjs`.
- [x] T113 [P] [US8] Reject changed roots, broader audiences, unauthorized writes and cancellation leaks in `test/context-scout/mcp-policy.test.mjs`.
- [x] T114 [US8] Bind immutable roots, permissions, allowances and caller identity at opt-in startup in `src/context_scout/mcp/policy.mjs`.
- [x] T115 [US8] Map investigation, implementation, test and history queries to shared criteria in `src/context_scout/mcp/tools.mjs`.
- [x] T116 [US8] Map explanation, freshness, gaps, follow-ups and impact to the same core in `src/context_scout/mcp/tools.mjs`.
- [x] T117 [US8] Add optional local transport with explicit configuration and no automatic registration in `src/context_scout/mcp/server.mjs`.

## 12 · Release documentation and cross-cutting checks

Apply relevant checks to each increment. Keep live comparisons separately authorized.

- [x] T118 Publish CLI and JSON examples, scope rules, partial results and optional adapter requirements in `docs/context-scout.md`.
- [x] T119 Rehearse failed attempts and missing budgets with fake outcomes and no paid calls in `test/context-scout/outcomes.test.mjs`.
- [x] T120 Define the three-arm engineering comparison with fixed verifier, cost accounting and default refusal of unauthorized runs in `src/brain_train/harness/scout-outcomes.mjs`.
- [x] T121 Check packed CLI isolation, skill parity and adapter regressions, then run the complete repository suite in `test/context-scout/release.test.mjs`.
- [x] T122 Record commands, exact revisions, remaining gaps and independent review results separately from design checks in `specs/checklists/028-context-scout.md`.

## 13 · Additional acceptance tasks by slice

- [x] T123 [US1] Define the internal source contract for identity, capabilities, availability, external access, cost, freshness, cancellation and results in `src/context_scout/contract.mjs`.
- [x] T124 [US1] Test the Alpha 1 packed binary on an uninitialized repository for ranked citations, scoped exclusion and unchanged inputs in `test/context-scout/packed.test.mjs`.
- [x] T125 [US1] Record the local reviewer-recovery smoke test, its limitations and no held-out scoring in `specs/checklists/028-context-scout.md`.
- [x] T126 [P] [US1] Separate same-named symbols by package and prefer current behavior over obsolete guidance in `test/context-scout/profiles.test.mjs`.
- [x] T127 [P] [US1] Follow a moved and renamed function where history permits, leaving a gap otherwise, in `test/context-scout/history.test.mjs`.
- [x] T128 [P] [US1] Disambiguate two retry systems and reject a test that never exercises the target branch as proof in `test/context-scout/discovery.test.mjs`.
- [x] T129 [US5] Keep mirror collapse and dirty implementation invalidation as permanent controls in `test/context-scout/coverage.test.mjs`.
- [x] T130 [US7] Test three mutually exclusive impact modes, unrelated co-changes and four distinct result groups in `test/context-scout/impact-cli.test.mjs`.
- [x] T131 [US7] Compare the index alone to HEAD for --staged and trace an unchanged tracked --file without a diff in `src/context_scout/diff.mjs`.
- [x] T132 [US7] Render direct dependencies, obligations, suggested verification and historical leads with provenance in `src/context_scout/impact.mjs`.
- [x] T133 Capture only aggregate results of permitted, read-only btrain and Pronto pilots in `docs/context-scout.md`.
- [x] T134 Run equivalent Python, application and domain vocabulary pilots on permitted Calliebrain, ai_sales and mech_ai checkouts, recording unavailable pilots separately in `docs/context-scout.md`.
- [x] T135 Add a synthetic regression fixture for each confirmed retrieval failure without publishing private inputs in `test/context-scout/regressions.test.mjs`.

## 14 · Alpha 1.1 hardening before Alpha 2

Run after Alpha 1 and before slices 3–5. Retain every existing ID. Freeze the public development cases and private pilot questions before changing retrieval. Only aggregate results leave the pilot checkouts. Keep all examples out of the independent 30-case evaluation.

- [x] T136 [US1] Pin 40 synthetic cases in six groups and run the original packed behavior in `test/context-scout/development.mjs`.
- [x] T137 [US1] Reproduce absent identifiers, prefix collisions and hidden guidance omissions in `test/context-scout/cli.test.mjs`.
- [x] T138 [US1] Separate auto, case-sensitive exact and explicit discovery with distinct alternatives in `src/context_scout/search.mjs`.
- [x] T139 [US1] Allow only selected tracked skill, workflow and template documents subject to protected exclusions in `src/context_scout/policy.mjs`.
- [x] T140 [US1] Explain lexical matches, source kinds and verification limits consistently in `src/context_scout/render.mjs`.
- [x] T141 [US1] Preserve partial results and expose interruption, byte, file and line limits in `src/context_scout/scout.mjs`.
- [x] T142 [US1] Exercise linked worktrees, nested paths, cancellation, protected scopes and resource limits in `test/context-scout/cli.test.mjs`.
- [x] T143 [US1] Verify installed usage, no configuration, no provider dispatch and no checkout mutations in `test/context-scout/packed.test.mjs`.
- [x] T144 [US1] Compare both versions on the fixed public development cases and five permitted repositories, recording counts, time, memory and misses in `docs/context-scout.md`.
- [x] T145 [US1] Document installation, modes, explanations, exclusions and coverage boundaries in `docs/context-scout.md`.
- [ ] T146 [US1] Record independent review and resolve any Alpha 1.1 blockers before starting Alpha 2 in `specs/checklists/028-context-scout.md`.

## 15 · Alpha 1.2 standalone performance and coverage

Keep the Alpha 1.1 development cases and five pilot question sets fixed. Separate first observations from repeated measurements. Do not build a map or start Alpha 2.

- [x] T147 [US1] Preserve the Alpha 1.1 baseline and diagnose the ranking miss separately from byte truncation in `docs/context-scout.md`.
- [x] T148 [US1] Reproduce early and late binary rejection, read accounting, and inflected discovery ranking in `test/context-scout/cli.test.mjs`.
- [x] T149 [US1] Bound binary probes, preserve read consistency checks and account for partial reads in `src/context_scout/reads.mjs`.
- [x] T150 [US1] Skip impossible lines before tokenization and align regular inflections while preserving exact, quoted and Unicode behavior in `src/context_scout/search.mjs`.
- [x] T151 [US1] Check filter equivalence, interrupted reads and repeatable performance observations in `test/context-scout/performance.test.mjs`.
- [x] T152 [US1] Compare development cases and five read-only pilots with Alpha 1.1, including first observations, repeated latency, memory, coverage, misses and negative controls in `docs/context-scout.md`.
- [ ] T153 [US1] Obtain independent review alongside T146 before Alpha 2 in `specs/checklists/028-context-scout.md`.

## 16 · Alpha 1.3 standalone retrieval

[Results and remaining gaps](../docs/context-scout.md#alpha-13--standalone-results). The registry exposes an isolated scenario. The host supplies the approved pre-task pins, isolated snapshots and native execution. The registry validates plans and records native passages for private replay. Profiles identify packages and rank direct syntax. Full module resolution, renamed-symbol traversal, optional enrichment and per-criterion briefings remain in slices 3–4.

Measure against 042706a. Freeze independent labels before tuning. Keep the prior evaluation separate from fresh scores. No new map, service, persistence or managed activation.

- [x] T154 [US1] Freeze fresh independent reader and answer digests outside the checkout. Preserve the development and pilot questions.
- [x] T155 [US1] Reproduce inflection, long request and verification crowding failures in `test/context-scout/discovery.test.mjs`.
- [x] T156 [US1] Bound alternate spellings and term extraction without dropping quoted constraints in `src/context_scout/terms.mjs`.
- [x] T157 [US1] Add inert package profiles and syntax-based definition, import, caller and verification labels. Cover mixed packages in `test/context-scout/profiles.test.mjs`.
- [x] T158 [US1] Rank source and test candidates in one pass, reserving three plus two slots at five and returning unused capacity in `src/context_scout/search.mjs`.
- [x] T159 [US1] Exercise local bounded history signals and missing-history gaps in `test/context-scout/history.test.mjs`.
- [x] T160 Register offline reader validation, native replay and independent scoring in `src/brain_train/harness/`. Exclude private inputs from source control.
- [x] T161 Compare 40 development cases, all five permitted repository pilots and the new independent 25 + 5 split. Report unsupported outcomes and paired losses in `docs/context-scout.md`.
- [x] T162 Verify installed isolation, cancellation, scoring, task IDs and regression tests.
- [ ] T163 Hold Alpha 2 for review of T146, T153, residual slice 3–4 work and pilot results. Targets are 40/40 development, 5/5 production files, at least 4/5 designated tests, preserved performance and no unexplained paired losses.

## 17 · Alpha 1.4 standalone retrieval

Compare against 7b49053 without changing prior examples. Keep fresh cases isolated from development and earlier diagnostic families. No Alpha 2, service calls, persistent index or changes to other checkouts.

- [x] T164 Freeze 25 local and five simulated inputs with an independent curator and private scoring key before tuning.
- [x] T165 Reproduce production displacement, weak verification and misleading comment hits in `test/context-scout/discovery.test.mjs`.
- [x] T166 Replace fixed quotas with evidence-sensitive selection within the same result and scan limits in `src/context_scout/search.mjs`.
- [x] T167 Trace direct calls and imports, package-local verification and numbered specification references in `src/context_scout/verification.mjs`.
- [x] T168 Add local criterion selection, safe overrides, gap reporting and stable citations to the CLI in `src/context_scout/questions.mjs`.
- [x] T169 Compare the development set, five paired pilots, prior regression and a fresh independent freeze in `docs/context-scout.md`.
- [x] T170 Recheck history, exclusions, cancellation, scoring, installed isolation and related regressions.
- [ ] T171 Hold Alpha 2 for human assessment of results, peer review and unresolved preview tasks. Retain 5/5 production and 4/5 verification targets.


[Alpha 1.4 evidence](../docs/context-scout.md#alpha-14--standalone-results) covers the first freeze, the diagnostic comparisons and the separate discovery confirmation. Preserve first-run losses. Only discovery gets replacement cases. Keep the remaining 25 controls in the regression set. Do not combine the discovery denominators.

The completed profile and criterion items cover direct syntax, selected in-scope candidates, named criterion overrides and unresolved questions. Dynamic module resolution, executed verification, receipt persistence and managed activation remain outside this preview. T146, T153 and T163 are still pending.

## 18 · Alpha 1.5 standalone evidence

Keep Alpha 1.4 at b3c4a7e as the paired baseline. Use no runtime downloads, project execution, map, private key access by the reader or changes to other projects. Do not begin Alpha 2.

- [x] T172 Freeze disjoint private cases with an independent curator before tuning. Retain earlier subjects only for diagnostic replay.
- [x] T173 Reproduce declarations hiding guards, incidental test mentions and duplicate citations in `test/context-scout/syntax.test.mjs`.
- [x] T174 Bound a parser shortlist from the same working bytes. Preserve exact and quoted matching, cancellation, limits and fallback in `src/context_scout/syntax.mjs`.
- [x] T175 Link direct production calls to assertion expressions, distinguishing static evidence from execution in `src/context_scout/verification.mjs`.
- [x] T176 Add compact citation references and retain detailed output compatibility in `src/context_scout/render.mjs`.
- [x] T177 Check offline packed installation, source isolation, malformed files and deterministic output.
- [x] T178 Measure retrieval, evidence size and resource tradeoffs on the development set, five paired repository pilots and independent replay in `docs/context-scout.md`.
- [ ] T179 Hold Alpha 2 pending peer review, verification relevance and decisive-line results. Report paired losses and retain the five-file and four-test targets.

[Alpha 1.5 evidence](../docs/context-scout.md#alpha-15--standalone-results) records the initial regression, correction, five replacement questions, checkout timeouts and compact output. T179 remains open alongside T146, T153, T163 and T171.

## 19 · Alpha 1.6 standalone comparison

Pair with 8c08ef4. Freeze 20 fresh discovery questions and five cases per other group before tuning. Keep private answers with the curator. Report all outcomes. After a regression, retire the exposed discovery set to diagnostics and freeze replacement questions before correction. No external services, activation, project execution or persistent map.

- [x] T180 Extend manifest validation for an explicit 20-question discovery group. Preserve the 30-case default and all permission, family and digest checks.
- [x] T181 Reproduce wrong statement and assertion choices with synthetic development fixtures.
- [x] T182 Select behavior-specific expressions inside the matched declaration while preserving exact, quoted, bounded and fallback searches.
- [x] T183 Trace direct and local result assertions to the imported call and reject unrelated expectations. Keep evidence unverified.
- [x] T184 Compare 1.5 and 1.6 with and without syntax plus native search on the larger independent set. Separate file misses from within-file misses and report paired changes.
- [x] T185 Repeat the five checkout pilots, measure first-touch inventory and reads separately from syntax, and reassess a repository map.
- [x] T186 Verify offline packaging, development retrieval, targeted tests and resource tradeoffs. Record results in `docs/context-scout.md`.
- [ ] T187 Hold Alpha 2 for review of all open gates. Retain 100% production and at least 80% test retrieval in five, 40/40 development and scrutiny of decisive lines, assertion pairs, performance and paired losses.

[Alpha 1.6 evidence](../docs/context-scout.md#alpha-16--standalone-results) separates both 20-question sets, the retained assertion loss, syntax costs and file access timing. T187 remains open alongside T146, T153, T163, T171 and T179.

## 20 · Alpha 1.7 standalone multi-repository comparison

Pair with 9e683fa. Keep activation, external providers, project execution and persistent maps out of scope. Freeze discovery before tuning. Keep private questions, labels and snapshots outside the checkout.

- [x] T188 Pin repository identity and historical base for each discovery case. Have an independent curator label 20 fresh cases across multiple projects. Retain 25 controls separately.
- [x] T189 Test separate scoring for file, enclosing function or test, exact line and bounded span. Preserve exact-line labels and report paired losses.
- [x] T190 Select the relevant production function and test block before refining the line. Keep binding and disabled-test safeguards.
- [x] T191 Add inclusive evidence spans of at most seven lines around an anchor without echoing source content or claiming execution.
- [x] T192 Experiment with opt-in path-prioritized reads. Preserve full scan defaults, scope and permission checks, cancellation and explicit partial coverage.
- [x] T193 Compare native, 1.6, 1.7 and syntax-off across repositories. Measure selective reading separately.
- [x] T194 Repeat five checkout pilots, 40 development cases, offline packaging and targeted tests. Document retrieval, cost and limitations.
- [ ] T195 Hold Alpha 2 for review of evidence, performance and open gates. Retain 20/20 production and at least 16/20 verification files in five. Do not count a span as an exact line.

[Alpha 1.7 evidence](../docs/context-scout.md#alpha-17--standalone-multi-repository-evaluation) records the shared-scope comparison, lost test file, proximity control and read-budget costs. T195 remains open alongside T146, T153, T163, T171, T179 and T187.

## 21 · Alpha 1.8 standalone comparison

Pair with 8367e28. Freeze before tuning. Require ten fresh discovery questions for each of five repositories, with the 25 prior controls reported separately. Keep questions and labels private. No provider calls, checkout execution, persistent map or activation.

- [x] T196 Validate explicit 50-case discovery manifests and repository balance without relaxing existing sizes or pins.
- [x] T197 Reproduce wrong statement choices, complementary test displacement and streaming requirements with development fixtures.
- [x] T198 Improve production-line selection within the chosen function. Preserve exact matching, scope and fallback behavior.
- [x] T199 Keep strong complementary checks eligible for the second verification slot. Replay the prior loss as a diagnostic.
- [x] T200 Compare simple proximity and block-clipped citations at the same seven-line maximum on identical anchors. Score exact hits separately.
- [x] T201 Add opt-in progressive search with a provisional response, one scan and the same final ranking. Test cancellation and partial coverage.
- [x] T202 Run 40 development questions, offline package tests, five paired pilots and the independent comparison. Record first-response and completion costs, ranking changes and limitations.
- [ ] T203 Hold Alpha 2 for peer review and open gates. Retain 50/50 production and 40/50 test files in five, inspect exact pairs and account for every paired loss.

[Alpha 1.8 evidence](../docs/context-scout.md#alpha-18--standalone-multi-repository-evaluation) records the independent comparison, two Pronto test losses, prior diagnostic, equal-width ranges and progressive response tradeoffs. T203 remains open alongside T146, T153, T163, T171, T179, T187 and T195.

## 22 · Standalone experiments after Alpha 1.8

Keep 545b260 and the frozen 9a0a18c5 discovery set fixed. These are development comparisons on previously scored questions. Keep all new code in the test harness. No pilot changes the installed command, enrolls repositories, installs dependencies or grants new access. Use network-denied local models and disposable data within the approved snapshot scope.

- [x] T204 Verify the frozen comparison, unchanged runtime, independent labels and available local models. Retain baseline and all misses.
- [x] T205 Compare a disposable declaration and dependency map, local code embeddings and hybrid rank fusion. Measure first build and repeated routing separately. Restrict routed reads to at most 32 eligible paths.
- [x] T206 Hold file lists fixed to compare a rule-based statement selector and a local neural reranker over the same candidates. Preserve fallback on unavailable observations.
- [x] T207 Test filtering, ranking, fallback and isolation. Score all 50 questions independently. Separate paired gains, losses, per-project variation and resource costs.
- [ ] T208 Keep activation and Alpha 2 on hold. Require fresh validation before promoting a winning experiment. Record the decision in `docs/context-scout.md`.

[Experiment report](../docs/context-scout.md#offline-experiments-after-alpha-18) covers the path control, map, embeddings, hybrid and fixed-file reranking. T208 and the earlier review gates remain open.

## 23 · Alpha 1.9 standalone comparison

- [x] T209 Independently freeze ten new discovery questions per repository and retain the 25 controls before tuning. Pin reader, key, scorer and snapshots.
- [x] T210 Collect at most eight distinct locations per shortlisted file across functions, statements, tests and checks. Keep exact, quoted and syntax-off paths and existing read limits.
- [x] T211 Rank production evidence separately from verification. Preserve successful assertion anchors. Expose location-only candidates on request.
- [x] T212 Prototype investigation-local hybrid routing with screened local inputs, edit invalidation, close and fallback. Keep it outside the installed command.
- [x] T213 Exercise multi-question sessions on five repositories and check rebuilds after disposable edits. Include validation costs.
- [x] T214 Run development, packed install, regression tests and five paired CLI pilots against 1.8.
- [x] T215 Compare native, 1.8, 1.9 and syntax-off independently. Separate top-five candidate ceilings from selected lines and paired changes.
- [ ] T216 Hold Alpha 2 pending peer review, 40/40 development, 50/50 production and at least 40/50 test files in five, paired loss review and earlier open gates.

[Alpha 1.9 evidence](../docs/context-scout.md#alpha-19--standalone-five-repository-evaluation) records unchanged selected answers, matched candidate budgets, five paired pilots and edit invalidation. T216 remains open with T208 and earlier gates.

## 24 · Alpha 1.10 standalone comparison

- [x] T217 Freeze ten new discovery questions per project and 25 unchanged controls independently before retrieval tuning. Retain earlier cases for diagnosis only.
- [x] T218 Investigate Pronto production and test misses separately. Distinguish missing matches from top-five competition.
- [x] T219 Combine local statement windows with syntax candidates. Keep the selected line and at most seven alternatives. Compare the first three against both previous approaches.
- [x] T220 Preserve assertion selection, scope, read bounds, exact and quoted behavior. Test sparse discovery without displacing strong matches.
- [x] T221 Keep hybrid maps experimental. Run development, offline package and focused regression tests.
- [x] T222 Repeat paired ordinary and progressive command pilots in all five repositories.
- [x] T223 Record independent native, 1.9, 1.10 and syntax-off results. Compare matched budgets, paired changes, Pronto and remaining misses.
- [ ] T224 Historical 1.10 hold, superseded by the final T231 and T233 decision below. No independent approval recorded here.

[Alpha 1.10 evidence](../docs/context-scout.md#alpha-110--standalone-five-repository-evaluation) records the matched budgets, Pronto results and five pilots. T224 and the earlier review gates remain open.


## 25 · Alpha 1.11 final standalone evaluation

The approved closeout replaces the 50/50 production-file threshold in T224 and preceding iteration gates with **45/50 production files in five**. This is a development milestone. Keep measuring decisive locations independently under the original Spec 028 target. Consolidate earlier review obligations into one peer review of the complete branch. Keep outstanding correctness and authority requirements in force.

- [x] T225 Freeze ten fresh discovery topics per project, 25 retained controls and negative routine checks independently. Use previous rounds only for development.
- [x] T226 Complete T019 with shared deadlines, child cancellation, byte caps and explicit incomplete reasons. Test inventory, history and partial output.
- [ ] T227 Expand narrow routine recognition with risk and explicit-request controls. Implemented, but the independent skip target is unmet (0/5 correct skips, 0/10 unsafe skips). A wider rule was tried and rejected under §35.
- [x] T228 Compare bounded field-weighted file ranking and literal recovery within the existing scan. Consider 20 internally, return five by default and protect verification.
- [x] T229 Evaluate production statement selection separately on fixed files. Keep assertion changes experimental and compare paired losses. Preserve exact, quoted and history behavior.
- [x] T230 Run development, focused regression and offline package checks and five paired ordinary and progressive pilots.
- [ ] T231 Score the frozen arms once. Scored, thresholds unmet. Require 40/40 development, 45/50 production, 40/50 verification and 40/50 file pairs in five, plus improved exact pairs against 1.10 on the same reader.
- [x] T232 Freeze Alpha 1. Retain demonstrated improvements, roll back unsuccessful experiments, document remaining gaps. No further Alpha 1 tuning cycle. Defer briefing-token and engineering-outcome studies to Alpha 2.
- [x] T233 Obtain peer review and decide on Alpha 2 separately. Do not silently relax a missed gate or activate providers, persistence or managed integration.

[Final evidence](../docs/context-scout.md#alpha-111--final-standalone-evaluation) records 45 production files, 38 tests, 35 file pairs and eight exact pairs on 50 cases. The frozen reliability build preserves 1.10 retrieval. T227 and T231 remain release requirements under §26. T233 records local approval. No further Alpha 1 iteration is planned.

## 26 · Phase decision and Alpha 2 stopping rule

The owner approved closing standalone discovery at `60a52ee`. Preserve the frozen 1.11 retrieval baseline. T227 and T231 remain open **release requirements**. Record the 38/50 test files, 35/50 file pairs, eight exact pairs without improvement and 0/5 reasoned routine skips as known shortfalls. They no longer block development of coverage accounting. Keep 40/40 development, file and line measures, 0/10 unsafe skips, independent review and all safety obligations visible. A peer verdict on the preview does not approve deployment, expanded access or a release.

Before starting coverage implementation complete T009 and obtain the T233 peer verdict. Do not restart retrieval tuning. The first Alpha 2 slice covers T036, T039, T040, T047 and T129 only. Exclude saved state, lifecycle operations, external calls, enrollment, new ranking work and automatic verification. Pronto supplies vocabulary and a proposed synthetic example. Btrain owns the criteria, observations, checks and decision.

**Stop after one complete evaluation and at most two focused correction rounds.** Each round may only repair a failing frozen check, a regression or a blocking review finding. Rerun affected checks and regression tests. Stop earlier on success. At the cap record all remaining failures and stop for a decision. No new criteria, larger benchmark, automatic follow-on milestone or release.

- [x] T234 Close the Alpha 1 prerequisites. T009 passed all three schema tests and the 183-test focused suite. Claude approved c37e469 after the full suite and formal review. The owner authorized bounded Alpha 2 development. See [foundation PR](https://github.com/codeslp/btrain/pull/286). Keep the release carryovers visible.
- [x] T235 Freeze the offline Alpha 2 acceptance cases before implementation. Require the mirror → check → dirty input sequence to produce 1/2 → 2/2 → 1/2, with only dependent support invalidated. Require zero stale or unknown-origin proof, zero leads counted as execution, preserved contradictions, deterministic minimum support on small sets and explicit gaps on truncated scans or selection.
- [x] T236 Verify equivalent briefing, sources and audit views with warnings intact, stable references, no automatic checks, no writes and no external calls. Run focused regressions, offline installation and the unchanged 40 development questions. Record results and correction count.
- [x] T237 Stop and submit the bounded slice for peer review. Record pass or remaining gaps against T235–236. Defer additional retrieval, briefing-token optimization, provider work and engineering-outcome studies to separate decisions.


### Alpha 2 evaluation record

Feature work stopped after one successful offline evaluation. The isolated build used c37e469 plus the coverage module, renderer and four coverage tests. All 187 focused tests passed including packed offline installation. All 40 unchanged development questions passed. The host supplies permitted observations, named checks, fingerprints and time. No new CLI operation, automatic execution, persisted state or external service.

Five mirrors selected one document. Adding the host result covered both criteria. Editing the implementation invalidated only the result. Unknown origins, leads, wrong types and checks, missing inputs, expired and future observations earned no execution credit. All three views retained conflict and truncation warnings. The greedy counterexample selected two references. Exhausting the selection budget reported incomplete coverage. The evaluation measures synthetic accounting only. T237 closed with PR #287 at 5a12d11 after independent approval and CI.

**Correction 1 of 2** during [PR #287](https://github.com/codeslp/btrain/pull/287) fixed the stable rank tie break. A failing interleaved-origin case selected the third observation ahead of the second. After limiting groups, restore input rank before enumeration. Both exhaustive and two-attempt variants now select the second observation. All five coverage tests pass. No additional feature work or benchmark expansion.

## 27 · Alpha 3 private continuity

T037–038, T041–046 and T048–049 implement this slice. Freeze one evaluation before code changes. Stop at success or after two corrections for failed controls, regressions or blocking review findings. No new benchmark, ranking work, provider, automatic execution, managed integration or Alpha 4.

- [x] T238 Reconcile Alpha 2 review evidence and document the opt-in local workflow in both skill copies.
- [x] T239 Feed eligible local references into the coverage engine as leads only. Revalidate current working bytes and permission before every display. Never store question prose, source bodies or transcripts.
- [x] T240 Verify process restart with zero discovery, scoped follow-ups, budget continuity, conflicting writers, branch and checkout changes, corruption, revocation, interrupted writes, forget and offline packed commands. Retain 40/40 unchanged development cases.
- [x] T241 Run one read-only pilot per existing repository using both fixed identifiers. Measure fresh discovery, save, three separate reopens, unchanged refresh, follow-up and forget. Compare wall time, discovery reads and JSON bytes for the same initial question. Check tracked metadata before and after. Report misses and overhead without tuning.
- [x] T242 Record the five results, test evidence, remaining gaps and correction count. Stop for review before Alpha 4.

**Stop decision.** The [single offline evaluation](../docs/context-scout.md#alpha-3-offline-continuity-pilot) passed at 69be1e1. All 196 focused tests and 40 development cases passed. The five pilots reused identical references in 15 separate reopens. No correction was needed before review. New questions can still require full discovery. The local CLI has no verified execution or contrary observations to import. It keeps lead warnings and unanswered questions. No automatic advance to Alpha 4.

**Correction 1 of 2.** The full-suite reviewer found a stale bundled skill manifest. The generator's check reproduced it. Regenerating added four entries for the two changed skill surfaces and localized variants. The manifest check, skill parity and 158 skill-refresh and scout tests passed. Pilot code did not change.

**Correction 2 of 2.** [PR #289](https://github.com/codeslp/btrain/pull/289) identified a deadline gap during relocation. A failing test reproduced the missing interruption. The scanner now yields and consults the shared budget every 2,048 lines. The 1.8-million-blank-line reproduction completed in 204 ms wall time including startup, previously 791 ms. A separate 900,000-nonempty-line case stopped during relocation and preserved the saved file byte for byte. All 159 skill-refresh and scout tests passed. The pilot used unchanged refreshes and did not enter the affected loop. Both correction rounds are spent. Stop on any remaining blocker.

## 28 · Alpha 4 reverse impact

The owner authorized Alpha 4 on 2026-12-22 after Alpha 3 merged in [PR #289](https://github.com/codeslp/btrain/pull/289). T050–T061 and T130–T132 implement this slice. The acceptance cases below were frozen before implementation. Stop at success or after two focused correction rounds. No provider, persistence, managed integration, test execution or skill manifest edits.

- [x] T243 Freeze the acceptance cases. An overlooked negative-path test and a cited requirement must appear with an inspectable path from the changed symbol. A caller of a removed symbol must be flagged. An unrelated file sharing a common name must not be reported as direct. Empty, missing-base, ambiguous-base and partial results must stay distinguishable.
- [x] T244 Freeze the co-change comparison before running it. Cases are the latest 20 non-merge btrain commits at `2762056` that change 2–12 eligible paths including at least one source file. The seed is the first changed source file in path order that exists in the parent. The remaining changed paths that exist in the parent are the expected set. Score the first ten distinct targets of each arm at the parent commit. Hints stay off unless recall improves with no loss of precision and at most 500 ms added median time.
- [x] T245 Run one read-only pilot per available repository without tuning on the results. Record misses, partial scans, time and unchanged Git metadata.
- [x] T246 Record results, remaining gaps and correction count, then obtain independent review.

## 29 · Beta managed integration

The owner authorized the remaining slices on 2026-12-22. T062–T084 implement this one. Stop at success or after two focused correction rounds. Managed opt-in only. No provider call, Slack delivery, live model or change to existing review behavior.

- [x] T247 Freeze the acceptance cases as failing tests in `test/context-scout/{attach,managed,sync}.test.mjs` before implementation.
- [x] T248 Try the managed flow once on a full-size clone. Record discovery, attachment and recheck time, provider calls and the effect of one edit.
- [x] T249 Fix the two deferred Alpha 4 review notes. Tracing a changed specification now obeys the time limit. Staged mode no longer charges an edited file twice.
- [x] T250 Record the correction count and obtain independent review.

**Scope note on T071.** Spec 026 has no approved recall policy or production caller. Local review shows no lesson pointer. Connecting one needs its own authorization.

**Results.** See the [Beta evaluation](../docs/context-scout.md#beta-managed-integration-evaluation).

**Review.** Approved at `3bbd5af` by a same-lab reviewer under an owner-confirmed override and merged in [PR #294](https://github.com/codeslp/btrain/pull/294). No correction round was used. No other-lab review or GitHub bot review ran. The five non-blocking notes moved to section 30.

## 30 · Local release qualification

T085–T091, T135 and the applicable parts of T118, T121 and T122 implement this slice. One scored run, then at most two focused correction rounds. No retrieval change, provider call, live model or activation.

- [x] T251 Close the Beta review notes. State the staged read limit and the lane-lock rule for attachment. Withhold a receipt in an unknown format with a gap. Use an explicit check for changed sources. Line formatting in `core.mjs` waits, because other lanes need that file.
- [x] T252 Drop `[scout]` lines on the owner's next review-field update once the feature is off. Nothing refreshes them after a rollback.
- [x] T253 Have an independent curator freeze 25 fresh local cases and their key without reading the scout. Fix the code and digests before one scored run.
- [x] T254 Obtain independent review of the reviewed commit.

**Release decision.** Hold. Discovery found 0/5 production files and trivial edits were skipped 0/3 times. The preview and the managed path stay opt-in. T227 and T231 stay open. See the [results](../docs/context-scout.md#local-qualification).

**Digests.** Cases `525e4e156c313a4d8e89d5682a5565a39ee9fdefc35f4d9a3dc005ad15f617e5`. Key `bc98d96bcb78a672e3f123a62f2aa23c4f8b488fb0899f6734a4a964bcfcdb16`. Scored code `89a3157`.

**Review.** Approved at `2ba11c8` by a same-lab reviewer under an owner-confirmed override and merged in [PR #296](https://github.com/codeslp/btrain/pull/296). No other-lab review or GitHub bot review ran. The seven non-blocking notes moved to section 31. On T087, "cold" is the first launch of each operation. The filesystem cache was not cleared.

## 31 · Optional provider simulation

T092–T103 implement this slice. One evaluation, then at most two focused correction rounds. Scripted providers only. No live provider, paid run or activation.

- [x] T255 Close the slice 9 review notes. Withhold a receipt with no usable expiry or source path. Check that rollback clears every section and leaves other updates alone. Keep measuring after a stopped run or a failed Git search. Explain the withheld counts.
- [x] T256 Close external access when the accounting store is missing, damaged or readable by others. No command creates it, so a live provider stays out of reach until a separate activation decision.
- [x] T257 Obtain independent review of the reviewed commit. Approved at `16d1102` by a same-lab reviewer under an owner-confirmed override.

**Note on T102.** The claim path is routed in `src/brain_train/unblocked/context.mjs`, which `core.mjs` already calls after its duplicate checks. `core.mjs` is unchanged.

**Note on T100.** The path reserves the issue and message pair together. No command or skill sends the pair through it yet. Connecting one belongs to the activation decision.

**Results.** See the [simulation](../docs/context-scout.md#provider-simulation).

**Before any activation.** The accounting store keeps every entry and closes for good at 8 MiB, so it needs a retention rule. The `not-covered`, quota, plan, outage and partial markers are not confirmed, and the shipped helper never emits `not-covered`. A platform without user IDs keeps the store closed.

## 32 · Optional Pronto compatibility and adoption

T104–T111 implement this slice. One evaluation, then at most two focused correction rounds. Recorded inputs only. No Pronto install, service, enrollment or import.

- [x] T258 Close the slice 10 review notes. Show the reviewer the query that the accounted path uses. Record the activation conditions above.
- [x] T259 Obtain independent review of the reviewed commit. Approved at `22e86f7` by a same-lab reviewer under an owner-confirmed override.

**Pinned exercise.** Pronto revision `00615ba`, `specs/008-cross-project-learning/example/context-scout.json`, SHA-256 `67e039bb626cf4dccfc2495f844cb8ae8e7e8eb7ec4e17a3d480999ff6edc51c`. The file is not copied into this repository. The comparison refuses any other content.

**Not connected.** No command adopts, stores or recalls an example, and none exposes a Pronto reference. These modules are rules with tests. Connecting them needs a separate decision.

**Results.** See the [comparison](../docs/context-scout.md#pronto-compatibility).

## 33 · Optional local MCP interface

T112–T117 implement this slice. One evaluation, then at most two focused correction rounds. Local standard input and output only. No provider, model, network listener, new dependency or automatic registration.

- [x] T260 Close the slice 11 review notes. Check free names as plain text, refuse a repeated result, and follow indirect imports in the isolation test.
- [x] T261 Keep a saved investigation closed to a caller whose permitted scope is narrower. The refusal is the same as for an unknown ID.
- [x] T262 Obtain independent review of the reviewed commit. Approved at `6a94c05` by a same-lab reviewer under an owner-confirmed override.

**Mapping.** `find_implementation`, `find_tests` and `trace_history` are searches with one criterion. `explain_evidence` is `show --detail audit`. `check_freshness` is `show`, because the CLI's `refresh` writes. `follow_up` is `ask`.

**Results.** See the [guide](../docs/context-scout.md#optional-mcp-interface).

## 34 · Outcome comparison rehearsal

T119–T120 implement this slice. One evaluation, then at most two focused correction rounds. Scripted outcomes only. No live or paid run, provider or model call.

- [x] T263 Close the slice 12 review notes. Mark read-only operations exactly, answer after an unserializable report, refuse a long complete message, and refuse `forget` for a restricted caller.
- [x] T264 Obtain independent review of the reviewed commit. Approved at `3f490b1` by a same-lab reviewer under an owner-confirmed override.

**Not connected.** The module holds no live runner and no command starts one. A live comparison needs a runner, a frozen case set, a named approver, a spending limit and a separate decision. The runner must use each approval once, also after an interruption, and stop an attempt at its time limit.

**Still open.** T227 and T231 keep the wider release on hold. The earlier Alpha hold tasks keep their recorded state.

**Results.** See the [rehearsal](../docs/context-scout.md#outcome-comparison-rehearsal).

## 35 · Routine recognition

The owner asked for work on T227 after slice 13. Retrieval stays frozen. The owner then chose to drop the automatic rule and let agents mark routine tasks.

- [x] T265 Build a wider automatic rule and score it once on 60 sealed cases from a separate author. 13/20 correct skips and 0/40 unsafe skips at `08514fe`, against a target of 95% and zero.
- [x] T266 Attack the rule with two separate reviewing agents. Both found ordinary requests that it skipped wrongly, also after a stricter rewrite. **Rule rejected and removed.**
- [x] T267 Keep 277 risky controls and 98 requests from the attacks in `test/context-scout/risky-requests.json`. State in the context-scout skill when an agent may pass `--kind routine`.
- [ ] T268 Obtain independent review of the reviewed commit.

T227 stays open because its automatic target is unmet and no work on it is planned. The owner has not changed the requirement, so it still holds the wider release.

**Results.** See [routine task recognition](../docs/context-scout.md#routine-task-recognition).
