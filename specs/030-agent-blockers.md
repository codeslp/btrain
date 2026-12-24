# 030 — Feature Specification: Find and Clear Agent Blockers

[Quality checklist](checklists/030-agent-blockers.md)

**Created**: 2026-12-23
**Status**: Approved by the owner on 2026-12-23, including the standing rule in FR-003. Release 1 is to be built before the holiday run. Release 2 starts after 2027-01-01.
**Input**: Owner request, paraphrased: improve the doctor process so that it finds and resolves problems that block agents, such as the reviewer that could not run a project's tests.
**Builds on**: spec 006 (repair authority) and spec 029 (factory mode). Spec 029 is on local branch `claude/029-factory-mode-spec` and its follow-up branches, and is not on `main` yet.

## Summary

btrain checks its own files and state. It does not check whether an agent can do its job. This spec adds four things:

1. The reviewer may run the project's own checks.
2. Every refused command is recorded, for every role.
3. Each role is tested under its real permissions before work starts.
4. A repeated blocker gets a diagnosis, and then a response that depends on its risk.

**Release 1** is items 1 to 3. It is meant to land before the unattended run that starts on 2026-12-26. **Release 2** is item 4. It starts after that run, because a system that repairs itself should not get its first real use while the owner is away.

## What happened

Measured on 2026-12-23 in factory run `run-2026-12-23-b0de`, about two hours after it started.

- The first eight review sessions had 45 refused commands. The run's report listed none of them.
- In all four Pronto reviews, the reviewer tried to run the tests and was refused. All four approved the code from reading, plus the factory's recorded check results. Their summaries say so, but nothing collected that fact.
- A Floord reviewer was refused `npx tsc`, which is one of that project's checks.
- Work did not stop. The factory ran the checks itself before each review, and they passed. The reviews were weaker than they looked.

Four causes:

| Cause | Where |
| --- | --- |
| A Claude reviewer has a fixed list of commands. Its only test commands are `npm test` and `node --test`. | `CLAUDE_LOOP_READ_ONLY_ALLOWED_TOOLS` in `core.mjs` |
| A project's `checks` and `commands` reach the builder and never the reviewer. | `builderCommand` in `factory/worker.mjs` |
| The readiness check runs each project's checks and asks each provider for one answer. It never tests what a role may do. | `factory/readiness.mjs` |
| Refusals are read from the last event of a session. btrain stops a reviewer as soon as it records a verdict, so that event is never written. | `factory/classify.mjs`, `review/verdict-return.mjs` |

Many of the 45 refusals did no harm, such as `node -p` to print a setting. A list of every refusal would hide the ones that matter.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A reviewer can run the project's checks (Priority: P1, Release 1)

A reviewer of a Python project runs the same tests that the project's charter names, without a new permission from the owner.

**Why this priority**: 11 of the 29 features planned for the holiday run are in projects that are tested with `uv`. Without this, none of those reviews can run a test.

**Independent Test**: Review one finished slice of a Python project. Confirm that the reviewer ran the tests, and that it was refused a command that would change the code.

**Acceptance Scenarios**:

1. **Given** a project whose checks include `uv run --frozen pytest -q`, **when** the reviewer runs exactly that command, **then** it runs.
2. **Given** a check `ruff check .`, **when** the reviewer adds `--fix`, **then** it is refused.
3. **Given** a command that only the builder may use, such as `ruff format`, **when** the reviewer runs it, **then** it is refused.
4. **Given** a new review, **when** the reviewer starts, **then** its instructions list the exact check commands it may run.

---

### User Story 2 - See what blocked the agents (Priority: P1, Release 1)

The owner opens the run's page and sees "Pronto reviewer could not run `pytest`, 4 of 4 reviews", not a long list of commands or nothing at all.

**Why this priority**: The problem was found only because someone read the reviews one by one. Nothing else in this spec works without this record.

**Independent Test**: Replay the saved output of the eight reviews above. Confirm that all 45 refusals are recorded and that the `pytest` refusals are shown as one blocker.

**Acceptance Scenarios**:

1. **Given** a reviewer that btrain stopped after its verdict, **when** its output is read, **then** every command it was refused is recorded.
2. **Given** the same check refused in several forms, such as `pytest -q` and `.venv/bin/pytest -q`, **when** the page is written, **then** it shows one blocker with a count of the jobs it affected.
3. **Given** a refused command that is not one of the role's needs, **when** the page is written, **then** it is counted as minor and kept out of the main list.
4. **Given** a review that ended in approval without a check that the reviewer tried to run, **when** the page lists that approval, **then** it says that the reviewer did not run that check.

---

### User Story 3 - Prove each role before work starts (Priority: P1, Release 1)

Before leaving, the owner runs the readiness check. It fails and says "The Pronto reviewer may not run `uv run --frozen pytest -q`", with the fix. The owner corrects it in minutes and not after a week.

**Why this priority**: A role that cannot do its job makes a whole run weaker. Before the start, it costs one message to fix.

**Independent Test**: Use a version of btrain without User Story 1. Run the readiness check on a Python project. Confirm that it fails and names the project, the role and the command.

**Acceptance Scenarios**:

1. **Given** a role that is refused a command it needs, **when** the readiness check runs, **then** it fails and names the project, the role, the command and the fix.
2. **Given** a role that can run a command it must never run, **when** the readiness check runs, **then** it fails.
3. **Given** a provider that is out, **when** the readiness check runs, **then** the roles that use it are "not tested", not "passed".
4. **Given** an ordinary project outside a factory run, **when** the owner asks `btrain doctor` to test the roles, **then** it reports the same findings.
5. **Given** `btrain doctor` without that request, **when** it runs, **then** it starts no agent and uses no provider.

---

### User Story 4 - Get a diagnosis, not a symptom (Priority: P2, Release 2)

When the same blocker comes back, btrain names the cause and the smallest fix. If it does not know the cause, an agent investigates with read-only access and proposes one.

**Why this priority**: This is what the owner had to ask for by hand on 2026-12-23. It depends on the record from User Story 2.

**Independent Test**: Cause one known and one unknown blocker, twice each. Confirm that the first gets its cause at once and that the second gets one investigation with evidence.

**Acceptance Scenarios**:

1. **Given** a blocker with a known cause, **when** it occurs for the second time, **then** the page shows the cause, the evidence and the fix, and no agent is started.
2. **Given** a blocker with no known cause, **when** it occurs for the second time, **then** one investigation starts within the run's limits.
3. **Given** an investigation that finds no cause, **when** it ends, **then** the page says so and shows what was ruled out. It does not start again for that blocker in that run.

---

### User Story 5 - Clear blockers by risk (Priority: P2, Release 2)

Safe repairs happen without the owner. Code fixes wait as reviewed work. Permission changes wait for the owner's decision.

**Why this priority**: It saves the owner's time where the risk is small and keeps the owner in control where it is not.

**Independent Test**: Cause one blocker of each class. Confirm that only the first is cleared without the owner and that all three are recorded.

**Acceptance Scenarios**:

1. **Given** a lock whose holder is proven to be gone, **when** it blocks a job, **then** it is released, recorded, and the job continues.
2. **Given** a lock that is only old, **when** it blocks a job, **then** it is not released.
3. **Given** a bug in btrain or a project, **when** its cause is known, **then** the fix is built and reviewed as separate work, and the owner decides on it.
4. **Given** an agent that needs another permission, **when** its cause is known, **then** the owner gets the exact change and the reason, and nothing changes until the owner decides.

### Edge Cases

- A check changes tracked files. A reviewer must not get it, and the readiness check must say so.
- A check takes longer than the review may take. The reviewer must see how long it took in the factory's own run, so that it can decide.
- Output that the project prints contains the words of a refusal. It must not count as a refusal.
- One reviewer tries ten forms of one refused command. That is one blocked job, not ten.
- The saved output is cut off in the middle of an event. The complete events before it still count.
- The provider changes the format of its output. The record must say "could not be read", not "no refusals".
- A repair works, but the same blocker returns. The second time, it goes to the owner.
- A blocker occurs in the code that records blockers. The run must continue.

## Requirements *(mandatory)*

### Functional Requirements

#### What each role needs (Release 1)

- **FR-001**: Each role MUST have a list of needs: the commands and files it cannot do its job without. For a builder, these are the project's checks, its permitted commands and the commit commands. For a reviewer, these are the project's checks, the read-only git commands and the verdict commands.
- **FR-002**: The needs MUST come from the confirmed charter or the project's btrain settings. What an agent says it needs MUST NOT add to them.
- **FR-003**: A reviewer MUST be allowed to run each of the project's checks, exactly as written. A longer or changed form MUST be refused.
- **FR-004**: FR-003 MUST NOT give a reviewer the project's other permitted commands, or any way to edit files, commit, push or write on a pull request.
- **FR-005**: A check that changes tracked files MUST NOT be given to a reviewer. The readiness check MUST name it.
- **FR-006**: The reviewer's instructions MUST list the check commands it may run.

#### Recording (Release 1)

- **FR-007**: Every refused command MUST be recorded for every role, whatever the outcome of the job and also when btrain stopped the session.
- **FR-008**: A refusal MUST be taken from an event that the agent program wrote about its own permission decision. The words of an agent or the output of a command MUST NOT count.
- **FR-009**: If the output cannot be read, the record MUST say so. It MUST NOT say that there were no refusals.
- **FR-010**: Refusals MUST be grouped by project, role and need. Each group MUST show how many jobs it affected, out of how many.
- **FR-011**: Each group MUST have one effect: **stopped** (the job could not finish), **weakened** (the job finished without something the role needs) or **minor** (the role does not need it).
- **FR-012**: The page MUST list stopped and weakened groups first, each with its effect and one example. Minor refusals MUST be a count, with the details kept in the run's files.
- **FR-013**: An approval MUST show each check that the reviewer tried and was not able to run. It MUST remain a valid approval if the factory's own checks passed for that commit.
- **FR-014**: Recording MUST NOT stop, delay or fail a job.

#### Testing the roles (Release 1)

- **FR-015**: The readiness check MUST test every role in every project of the charter, with the same program, settings and permissions as the run.
- **FR-016**: The test MUST show that each need is permitted. It MUST also show that forbidden actions are refused, at least one for each of: editing a file as a reviewer, pushing, and a check with an added option that changes files.
- **FR-017**: The result MUST come from the recorded permission decision, not from what the agent says about it.
- **FR-018**: The test MUST NOT run a real forbidden action. It MUST NOT change a project, a lane or a pull request.
- **FR-019**: A refused need or a permitted forbidden action MUST fail the readiness check. A role that could not be tested MUST be shown as not tested. That MUST fail the check only if the project has no other tested agent for the role.
- **FR-020**: Each failure MUST name the project, the role, the command and the smallest fix.
- **FR-021**: `btrain doctor` MUST offer the same test on request. Without that request it MUST NOT start an agent.
- **FR-022**: A test result MAY be used again only while the agent program's version, the btrain version, the role's settings and its needs are the same.

#### Diagnosis (Release 2)

- **FR-023**: A stopped or weakened group that affects two jobs MUST get a diagnosis. The diagnosis MUST have a cause, evidence, the smallest fix and a risk class.
- **FR-024**: Known causes MUST be tried first, without an agent. Each known cause MUST have a test that reproduces it.
- **FR-025**: If no known cause fits, one investigation with read-only access MAY start. It MUST count toward the run's worker limit. There MUST be at most one for each group in a run.
- **FR-026**: A diagnosis is evidence. It MUST NOT count as permission.

#### Response by risk (Release 2)

- **FR-027**: Each fix MUST be in one of three classes. If the class is not clear, the fix MUST be in the last one.

  | Class | Examples | Response |
  | --- | --- | --- |
  | **State** | A lock whose holder is gone, a dead process of the run, a provider that is back | Repair, record, continue |
  | **Code** | A bug in btrain or in a project | Build and review it as separate work. The owner decides on it |
  | **Authority** | A new command, file, provider, credential or limit | Give the owner the exact change. Do nothing else |

- **FR-028**: A state repair MUST act only on proof that nothing uses the item. Age alone MUST NOT count as proof.
- **FR-029**: A state repair MUST NOT touch another session's work, delete uncommitted work or change what a check does.
- **FR-030**: The same state repair MUST run at most once for each group in a run. If the blocker returns, it MUST go to the owner.
- **FR-031**: A code fix for a project MUST follow the rules and the limit for found problems in spec 029 (FR-057 and FR-058). A code fix for btrain itself MUST NOT reach a run in progress, because its version is fixed (spec 029, FR-035).
- **FR-032**: An authority change that the owner approves during a run MUST go into the draft of the next charter. The confirmed charter MUST NOT change during a run (spec 029, FR-003).
- **FR-033**: Each repair, proposal and decision MUST be recorded with its evidence and its result.
- **FR-034**: No part of this feature may widen an agent's permissions, approve a charter, skip a check, merge or push.

### Key Entities

- **Need**: A command or file that a role cannot do its job without. It has a source, which is the charter or the project's settings.
- **Refusal**: One command that the agent program did not permit, with the job, the role and the time.
- **Blocker**: A group of refusals for the same project, role and need, with its effect and the number of jobs.
- **Role test**: The recorded result for one role in one project, with the versions and settings that it applies to.
- **Diagnosis**: A cause, its evidence, the smallest fix and a risk class.

## Success Criteria *(mandatory)*

### Release 1

- **SC-001**: When the saved output of the eight reviews from 2026-12-23 is replayed, all 45 refusals are recorded. The page shows the refused Pronto tests as one blocker.
- **SC-002**: On the version of btrain that ran on 2026-12-23, the readiness check fails for the Pronto reviewer. With FR-003 it passes.
- **SC-003**: In one real review of a Pronto slice, the reviewer runs the project's tests and gives a verdict based on them.
- **SC-004**: Zero forbidden actions are permitted in the role tests for all projects of the holiday charter.
- **SC-005**: The role tests add no more than five minutes to a readiness check of four projects.
- **SC-006**: The owner can name every stopped or weakened role in a run within one minute from the page.

### Release 2

- **SC-007**: 100% of repeated stopped or weakened blockers have a cause, or a statement of what was ruled out, when the run ends.
- **SC-008**: Zero permissions change without a decision that the owner typed.
- **SC-009**: Zero state repairs release a lock or stop a process that was in use.

## Relation to existing rules

- **Spec 029, FR-004** refuses every command that the charter does not list. The checks are in the charter, so FR-003 here keeps that rule.
- **Spec 029, FR-015** gives reviewers read-only access. Running tests executes project code, as `npm test` does for reviewers today. FR-003 to FR-005 allow no more than the checks that the owner confirmed.
- **Spec 029, FR-027** parks a feature that needs a refused command. That does not change. This spec adds the case where the job finishes without it.
- **Spec 006, FR-14 and FR-18** limit who may repair a lane and how often. FR-027 to FR-030 stay within those limits.
- **`btrain doctor --repair` today** releases a lock when its time limit has passed, on age alone. FR-028 is stricter for repairs that start by themselves. The command that a person types does not change.

## Order of work

1. FR-007 to FR-009, against the saved output. Without it, the other results cannot be trusted.
2. FR-001 to FR-006, with one real Pronto review.
3. FR-015 to FR-022.
4. FR-010 to FR-014.

Release 1 must land before the last readiness check for the holiday run, because a change to btrain makes that check invalid. If time is short, steps 1 to 3 are enough for a safe start. Step 4 can follow after the run, because the full record is kept.

## Assumptions

- Claude is the only builder, and Claude and Codex are the reviewers, as in spec 029. Codex limits commands with a sandbox and not with a list, so its role test needs a different method. While Codex is out, its roles are "not tested".
- On 2026-12-23, a scratch test with Claude Code and a stand-in for `uv` showed that exact rules behave as FR-003 requires. `pytest -q` and `ruff check .` ran. `ruff check . --fix` and `ruff format .` were refused. This has not been tried in a real factory review.
- Claude Code writes a `permission_denied` system event for each refusal when it happens. All 45 refusals in the saved output have one, also in the sessions that btrain stopped. This meets FR-008.
- The role test uses a small amount of subscription usage for each role.

## Out of Scope

- A change to the factory run that started on 2026-12-23.
- Agents that widen their own permissions, with or without a limit.
- Problems in project code that an agent notices in passing. Spec 029 covers those (FR-054 to FR-059).
- Lane problems that spec 006 covers already.

## Owner's decision

On 2026-12-23 the owner approved this spec and, with it, FR-003 as a standing rule: **a reviewer may always run the project's own checks, exactly as written.** Without it, each charter needs a separate permission for the same thing.
