# 029 — Factory mode tasks

[Requirements](029-factory-mode.md) · [Implementation plan](029-factory-mode-implementation-plan.md) · [Quality checklist](checklists/029-factory-mode.md)

**Order.** A and C can run at the same time. B needs A. D needs B and C. E needs
A to D. F needs E. G is the rehearsal. H can follow the first run. Each part is
one reviewed change. Write each test first and see it fail. `[P]` marks work on
separate files that can run together. `[US#]` names the user story in the spec.

| Part | Tasks | Stories | Independent test |
| --- | --- | --- | --- |
| A | T001–T013 | US1 | Invalid charters are refused. State rebuilds after a cut-off write |
| B | T014–T022 | US2 | One fake slice is built and checked in a clone |
| C | T023–T032, T072, T076 | US3, US4 | Captured provider samples classify. Agent text does not |
| D | T033–T040, T073–T074 | US4 | Known outages lead to a same-lab review in one tick |
| E | T041–T050, T071, T075 | US1, US3 | Killing the tick at any step gives one job |
| F | T051–T060 | US5, US6 | Each broken condition is named. A stopped tick is restored |
| G | T061–T065 | All | All twelve rehearsal checks pass |
| H | T066–T070 | US4, US7 | A hidden failure is found |
| I | T077–T085 | US8 | Each lane is in the right group and nothing changed |

**First run**: A to G. Do not start one if any rehearsal check fails.

## A · Charter and ledger

- [X] T001 [P] [US1] Test strict charter syntax, including nested arrays, tables, comments, escapes and duplicate keys, in `test/factory-charter.test.mjs`
- [X] T002 [US1] Implement the strict charter parser in `src/brain_train/factory/charter-syntax.mjs`
- [X] T003 [US1] Test unknown keys, missing fields, limits and end dates in `test/factory-charter.test.mjs`
- [X] T004 [US1] Implement charter validation in `src/brain_train/factory/charter.mjs`
- [X] T005 [US1] Test that forbidden permissions, unsafe commands, escaping paths and overlapping features are refused in `test/factory-charter.test.mjs`
- [X] T006 [US1] Implement authority, path and overlap rules in `src/brain_train/factory/charter.mjs`
- [X] T007 [US1] Test and implement the confirmed copy, its digest and later tampering in `src/brain_train/factory/charter.mjs`
- [X] T008 [P] [US1] Test ledger append, rebuild, cut-off final line and damaged middle line in `test/factory-ledger.test.mjs`
- [X] T009 [US1] Implement the append-only event log in `src/brain_train/factory/ledger.mjs`
- [X] T010 [US1] Test feature states, retry counts and illegal transitions in `test/factory-ledger.test.mjs`
- [X] T011 [US1] Implement the event fold in `src/brain_train/factory/ledger.mjs`
- [X] T012 [US2] Test and implement file reservations that end only on an owner decision in `src/brain_train/factory/ledger.mjs`
- [X] T013 [US1] Test and implement the plain-language charter summary in `src/brain_train/factory/charter.mjs`

## B · Clone, build and check

- [X] T014 [P] [US2] Test that a factory clone has its own lanes and leaves the owner's checkout unchanged in `test/factory-clone.test.mjs`
- [X] T015 [US2] Implement clones and feature worktrees in `src/brain_train/factory/clone.mjs`
- [X] T016 [US2] Implement the factory project configuration and marker in `src/brain_train/factory/clone.mjs`
- [X] T017 [US3] Test and implement patches of uncommitted work in `src/brain_train/factory/clone.mjs`
- [X] T018 [US3] Test the exclusive job claim and process identity in `test/factory-worker.test.mjs`
- [X] T019 [US3] Implement the wrapper's claim, process record and atomic result in `src/brain_train/factory/worker.mjs`
- [X] T020 [US2] Implement builder arguments, prompt and environment in `src/brain_train/factory/worker.mjs`
- [X] T021 [US2] Test and implement refusal of changes outside a feature's files or to protected files in `src/brain_train/factory/worker.mjs`
- [X] T022 [US2] Test and implement check runs bound to one unchanged head in `src/brain_train/factory/worker.mjs`

## C · Failures and provider availability

- [X] T023 [P] [US3] Add captured weekly limit samples under `test/fixtures/runner-signals/`
- [X] T024 [US3] Test both weekly forms, quoted text and exit codes in `test/review-runner-table.test.mjs`
- [X] T025 [US3] Add the weekly limit signal in `src/brain_train/review/runner-table.mjs`
- [X] T026 [US3] Test reset times with dates, year ends and clock changes in `test/review-provider-routing.test.mjs`
- [X] T027 [US3] Read dated resets in `src/brain_train/review/provider-routing.mjs`
- [X] T028 [P] [US3] Test each failure class, and the same words in agent messages, in `test/factory-classify.test.mjs`
- [X] T029 [US3] Implement classification from final and system events in `src/brain_train/factory/classify.mjs`
- [X] T030 [P] [US4] Test provider holds, check times, early return, late results and concurrent updates in `test/factory-providers.test.mjs`
- [X] T031 [US4] Implement the provider record in `src/brain_train/factory/providers.mjs`
- [X] T032 [US3] Test and implement the shared connection hold with one check at a time in `src/brain_train/factory/providers.mjs`
- [X] T072 [US4] Test and implement the reviewer out and back notice in `src/brain_train/factory/providers.mjs`
- [ ] T076 [US3] Capture Codex and Cursor sign-out and connection failures, then classify them, in `src/brain_train/factory/classify.mjs`

## D · Review

- [X] T033 [US4] Add the approved paragraph to `specs/023-cross-lab-review-and-reviewer-fixes.md` FR-4
- [X] T034 [P] [US4] Test the unavailable filter with Cursor, Codex and Claude reviewers in `test/review-labs.test.mjs`
- [X] T035 [US4] Filter unavailable reviewers in `src/brain_train/review/labs.mjs`
- [X] T036 [US4] Refuse the setting outside a factory clone in `src/brain_train/review/review-config.mjs`
- [X] T037 [US4] Record the `known-outage` reason in `src/brain_train/review/request.mjs`
- [X] T038 [US2] Claim a lane and submit a checked slice for review in `src/brain_train/factory/review.mjs`
- [X] T039 [US2] Read the verdict from lane events and require the current head in `src/brain_train/factory/review.mjs`
- [X] T040 [US4] Log charter use and open review debt for a same-lab approval in `src/brain_train/factory/ledger.mjs`
- [X] T073 [US4] Add the notice to builder and reviewer prompts in `src/brain_train/factory/worker.mjs`
- [X] T074 [US4] Show the notice in `btrain handoff` for agents outside a run in `src/brain_train/cli.mjs`

## E · Tick and recovery

- [X] T041 [P] [US3] Test every reconcile decision with plain data in `test/factory-reconcile.test.mjs`
- [X] T042 [US1] Implement feature selection, parking and slice limits in `src/brain_train/factory/reconcile.mjs`
- [X] T043 [US3] Implement crash, stall, overtime and retry decisions in `src/brain_train/factory/reconcile.mjs`
- [X] T044 [US3] Implement observation of processes, heads and lanes in `src/brain_train/factory/tick.mjs`
- [X] T045 [US3] Implement the tick lock, actions and heartbeat in `src/brain_train/factory/tick.mjs`
- [X] T046 [US3] Test a tick killed at each step in `test/factory-tick.test.mjs`
- [X] T047 [US3] Implement process-group stop with a grace period in `src/brain_train/factory/process.mjs`
- [X] T048 [US1] Skip features whose files are locked in the owner's checkout in `src/brain_train/factory/tick.mjs`
- [X] T049 [US3] Implement launchd install, reload and removal in `src/brain_train/factory/launchd.mjs`
- [X] T050 [US6] Add start, pause, resume, stop and decide to `src/brain_train/cli.mjs`
- [X] T071 [US3] Recover a file lock after the host name changes in `src/brain_train/core.mjs` (merged separately in codeslp/btrain#309)
- [X] T075 [US4] Send one small request to each provider that is due for a check in `src/brain_train/factory/tick.mjs`

## F · Readiness and report

- [X] T051 [P] [US5] Test each failing readiness condition in `test/factory-readiness.test.mjs`
- [X] T052 [US5] Implement runner, billing and identity checks in `src/brain_train/factory/readiness.mjs`
- [X] T053 [US5] Implement project (including real, non-nested paths), power, storage and runtime checks in `src/brain_train/factory/readiness.mjs`
- [X] T054 [US5] Implement the trigger survey with an "unknown" result in `src/brain_train/factory/readiness.mjs`
- [X] T055 [US5] Run readiness from a temporary launchd job in `src/brain_train/factory/launchd.mjs`
- [X] T056 [US5] Pin and verify the runtime copy in `src/brain_train/factory/launchd.mjs`
- [X] T057 [P] [US6] Test report order and content in `test/factory-report.test.mjs`
- [X] T058 [US6] Implement the owner's page and PR text in `src/brain_train/factory/report.mjs`
- [X] T059 [US6] Implement recover, check and status in `src/brain_train/cli.mjs`
- [X] T060 [US6] Document operation and rollback in `docs/factory-mode.md`

## G · Rehearsal

- [X] T061 Run rehearsal checks 2 to 11 with fake providers in `test/factory-rehearsal.test.mjs`
- [X] T062 Run check 1 with real runners in a disposable repository and record it in `docs/factory-mode.md`
- [X] T063 Confirm external volume access, project instructions and real failure events, and record them in `docs/factory-mode.md`
- [ ] T064 Adjust the 20 and 60 minute limits from measured slices in `src/brain_train/factory/reconcile.mjs`
- [ ] T065 Run check 12 overnight and record the go or no-go decision in `docs/factory-mode.md`

## H · After the first run

- [X] T066 [P] [US7] Test that hidden scenarios stay out of prompts in `test/factory-rehearsal.test.mjs`
- [X] T067 [US7] Run hidden scenarios after the last slice in `src/brain_train/factory/worker.mjs`
- [X] T068 [US4] Offer the oldest review debt first in `src/brain_train/factory/reconcile.mjs`
- [X] T069 [US2] Implement the nightly combined check in `src/brain_train/factory/combined.mjs`
- [X] T070 [US6] Record accepted, changed and rejected counts in `src/brain_train/factory/report.mjs`

## I · Intake

- [X] T077 [P] [US8] Test session collection, groups, landed work, overlap and "nothing changed" in `test/factory-intake.test.mjs`
- [X] T078 [US8] Collect Claude Code and Codex sessions in `src/brain_train/factory/intake.mjs`
- [X] T079 [US8] Collect lanes, unsaved files, open and merged pull requests in `src/brain_train/factory/intake.mjs`
- [X] T080 [US8] Group lanes, find charter overlaps and render the report in `src/brain_train/factory/intake.mjs`
- [X] T081 [US8] Add `btrain factory intake` in `src/brain_train/factory/command.mjs`
- [X] T082 [US8] Write the owner conversation as a skill in `.claude/skills/factory-intake/SKILL.md`
- [X] T083 [US8] Document the step in `docs/factory-mode.md`
- [X] T084 [US8] Run the intake on at least five real projects and compare it with a manual one
- [x] T085 [US8] Regenerate `src/brain_train/bundled-skill-hashes.json` with `node scripts/generate-skill-manifest.mjs` when no other lane holds it

## J · Found problems

- [X] T086 [P] [US9] Test reports, duplicates, limits, order and the proof in `test/factory-problems.test.mjs`
- [X] T087 [US9] Read, clean and list reported problems in `src/brain_train/factory/problems.mjs`
- [X] T088 [US9] Save them with the job's result in `src/brain_train/factory/ledger.mjs`
- [X] T089 [US9] Ask builders and reviewers for them in `src/brain_train/factory/worker.mjs` and `src/brain_train/factory/review.mjs`
- [X] T090 [US9] Show them in `src/brain_train/factory/report.mjs`, `src/brain_train/factory/slack.mjs` and `src/brain_train/factory/intake.mjs`
- [X] T091 [US9] Permit limited fixes in `src/brain_train/factory/charter.mjs` and `src/brain_train/factory/reconcile.mjs`
- [X] T092 [US9] Prove each fix with the checks in `src/brain_train/factory/worker.mjs`
- [X] T093 [US9] Document it in `docs/factory-mode.md`
