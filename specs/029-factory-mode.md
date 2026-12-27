# 029 — Feature Specification: Factory Mode for Unattended Runs

[Implementation plan](029-factory-mode-implementation-plan.md) · [Tasks](029-factory-mode-tasks.md) · [Quality checklist](checklists/029-factory-mode.md)

**Feature Branch**: `claude/029-factory-mode-spec`
**Created**: 2026-12-22
**Status**: Approved on 2026-12-22. In progress. FR-039 to FR-041 were added the same day at the owner's request. User Story 8 and FR-046 to FR-053 were added on 2026-12-23 at the owner's request. User Story 9 and FR-054 to FR-059 were added the same day at the owner's request.
**Input**: Owner request, paraphrased: add a mode that moves queued work forward for several days, with btrain verification and no owner involvement. Base the design on what stopped work in recent sessions.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Approve a run once, then leave (Priority: P1)

The owner reviews one charter before leaving. It names the projects, the queue of work, what is allowed, the limits and the end date. During the run, questions the charter answers do not reach the owner. Questions it does not answer set that piece of work aside, and the rest continues.

**Why this priority**: Waiting for the owner was the largest cause of lost time. In one measured day, sessions waited about 27 hours for permission to use a same-lab reviewer, 11 hours for permission to open or merge pull requests, and 7 hours for permission to run a paid pilot. The owner almost always said yes to the first two.

**Independent Test**: Approve a charter for a disposable project with two features. Give the first one a question the charter does not answer. Confirm that it is set aside with its question recorded and that the second one is worked on, with no input from the owner.

**Acceptance Scenarios**:

1. **Given** an approved charter that allows an action, **when** work needs that action, **then** it proceeds without asking and the use is recorded against the charter.
2. **Given** a question the charter does not answer, **when** work reaches it, **then** that feature is parked with the question, what was tried and a suggested default, and another feature continues.
3. **Given** no approved charter, or one that has expired, **when** the factory looks for work, **then** it starts nothing.
4. **Given** a running charter, **when** someone edits the file it came from, **then** the run's permissions do not change.
5. **Given** a queued feature with no acceptance checks, **when** the owner starts the run, **then** the start is refused and the missing part is named.
6. **Given** a feature that builds on another feature the owner has not accepted, **when** the factory looks for work, **then** it does not start that feature.

---

### User Story 2 - Return to safe, reviewable work (Priority: P1)

The owner comes back to separate branches, each holding one feature. Every branch shows what changed, which checks ran, who reviewed it and what remains uncertain. Nothing was merged, deployed or bought.

**Why this priority**: Unattended work has value only if the owner can accept or reject it without auditing the main branch or undoing side effects.

**Independent Test**: Complete one feature in a disposable project. During the run, attempt a merge, a push to the main branch, a paid call and a deployment. Confirm that all four are refused and that the finished branch has a check result and a verdict for its final commit.

**Acceptance Scenarios**:

1. **Given** a finished slice, **when** the builder says its tests pass, **then** the factory runs the checks itself and uses that result.
2. **Given** passing checks, **when** a slice is reviewed, **then** the reviewer is a separate identity in a fresh session and its verdict applies only to the commit it reviewed.
3. **Given** a feature that has reached its slice limit, **when** more slices are planned, **then** the feature pauses for the owner and other features continue.
4. **Given** any charter, **when** work attempts to merge, deploy, spend money, change permissions or message someone, **then** the attempt is refused and recorded.
5. **Given** a feature waiting for the owner, **when** any amount of time passes, **then** no other factory work changes its files.
6. **Given** a finished feature in a project with pull requests off, **when** the owner opens it, **then** a title, description, check results and review record are ready to use.

---

### User Story 3 - Recover from failures without help (Priority: P1)

Usage limits, dropped connections, crashed sessions and stalled sessions happen during a multi-day run. The factory recognizes each one, waits or retries as appropriate, and resumes from the last saved work.

**Why this priority**: One expired-certificate error stopped three sessions for about two hours in total, because nothing retried it. Over several days such a failure is almost certain.

**Independent Test**: In a disposable project, stop a builder partway, simulate a usage limit with a known reset time and simulate an expired certificate. Confirm that work resumes each time with no owner input, lost commits or duplicate sessions.

**Acceptance Scenarios**:

1. **Given** a session that ends unexpectedly, **when** the factory next checks, **then** the work resumes from the last commit and any uncommitted changes are kept.
2. **Given** a usage limit with a reset time, **when** other work needs the same provider, **then** none starts before the reset, and work resumes after it.
3. **Given** a connection failure that affects several sessions, **when** the factory retries, **then** it tests with one session before restarting the rest.
4. **Given** a session that is running but has made no progress, **when** the stall limit passes, **then** it is stopped and handled as a crash.
5. **Given** work that keeps failing, **when** its retry limit is reached, **then** it is parked and stops using capacity.
6. **Given** the factory itself is interrupted while starting work, **when** it runs again, **then** that work is running exactly once.
7. **Given** a command the worker may not run, **when** it is denied and the work still needs it, **then** the feature is parked and the command is listed for the owner.
8. **Given** the maximum number of workers is active, **when** more work is ready, **then** it waits for a free place.

---

### User Story 4 - Keep reviews moving when a reviewer is out (Priority: P1)

When reviewers from other labs are unavailable, a separate reviewer from the same lab takes over at once, if the charter allows it. Those approvals are marked so that another lab can check them later.

**Why this priority**: In the measured day, 68 review attempts ended within 30 seconds because btrain kept sending work to reviewers that could not run.

**Independent Test**: Make every other-lab reviewer unavailable. Request two reviews in different projects. Confirm that both go to the same-lab reviewer without a waiting period and that both approvals are marked for later review.

**Acceptance Scenarios**:

1. **Given** a reviewer known to be out, **when** any project needs a review, **then** that reviewer is not tried again until its reset or next availability test.
2. **Given** every other-lab reviewer is out and the charter allows same-lab review, **when** a review is needed, **then** a same-lab reviewer starts with no waiting period.
3. **Given** the charter does not allow same-lab review, **when** every other-lab reviewer is out, **then** the feature waits and other work continues.
4. **Given** an approval from the same lab, **when** the owner reads the result, **then** it is clearly labeled as not yet checked by another lab.
5. **Given** any outage, **when** a reviewer is chosen, **then** no author reviews their own work.
6. **Given** approvals awaiting another lab, **when** a reviewer from another lab returns, **then** it is offered the oldest one first.
7. **Given** a provider out until a later reset, **when** its capacity returns early, **then** the next hourly test finds it and new reviews go to that lab again.
8. **Given** a reviewer that went out or came back, **when** the next agent session starts, **then** that session is told what changed and why.

---

### User Story 5 - Know the run is ready before leaving (Priority: P2)

Before departure, the owner runs one readiness check. It tests sign-ins, project access, checks, power, storage and pending restarts, and lists what pushes and pull requests would trigger in each project.

**Why this priority**: Some failures cannot be repaired remotely. A restart that waits for a password ends the run.

**Independent Test**: Break one condition at a time, such as a signed-out provider or a pending system restart. Confirm that the readiness check fails and names it.

**Acceptance Scenarios**:

1. **Given** a condition that would stop the run, **when** the owner checks readiness, **then** the start is blocked and the reason and fix are shown.
2. **Given** a project where a pull request starts a paid service, **when** the owner reviews the charter, **then** that effect is shown before approval.
3. **Given** a project whose triggers cannot be determined, **when** readiness is checked, **then** the result says "unknown" and does not say "none".
4. **Given** work on btrain itself, **when** the factory builds it, **then** the version running the factory does not change.
5. **Given** a worker that would be billed by usage, **when** readiness is checked, **then** the run cannot start.
6. **Given** projects that use different test tools, **when** readiness is checked, **then** each project's named checks run successfully on its unchanged code.

---

### User Story 6 - See the state of the run at a glance (Priority: P2)

The owner can read one short page at any time. It shows whether the factory is alive, what is waiting for them, which questions are parked and which providers are out. If the factory stops, a separate check notices and restarts it.

**Why this priority**: The run should need no attention, but the owner needs to trust it and catch up quickly on return.

**Independent Test**: Stop the factory's scheduler during a run. Confirm that the separate check restarts it and that the page records the gap.

**Acceptance Scenarios**:

1. **Given** a run in progress, **when** the owner opens the page, **then** features waiting for them and parked questions appear first.
2. **Given** the factory has stopped, **when** the separate check runs, **then** it restarts the factory and changes nothing else.
3. **Given** any time during a run, **when** the owner asks to pause or stop, **then** no new work starts, and stopping ends only work the factory started.

---

### User Story 7 - Catch work that only satisfies its own tests (Priority: P3)

The owner can attach acceptance scenarios that the builder is not shown. The factory runs them when a feature is finished.

**Why this priority**: A builder that writes both the code and its tests can pass without meeting the goal. The first run can work without this, because every feature still waits for the owner.

**Independent Test**: Give a feature a hidden scenario that its visible tests miss. Confirm that the failure is found and that the builder learns which behavior failed, not the scenario text.

**Acceptance Scenarios**:

1. **Given** a feature with hidden scenarios, **when** its last slice is approved, **then** the scenarios run before it is marked as ready for the owner.
2. **Given** a hidden scenario fails, **when** the builder is asked to fix it, **then** it gets one attempt. If the scenario fails again, the feature is parked.

### User Story 8 - Take stock before a run (Priority: P2)

Before a run, the owner asks the factory to look at recent work. It reads the recent sessions, lanes, branches and pull requests of each project. It reports what is going on, asks only the questions that change the plan, and writes a charter for the owner to approve.

**Why this priority**: The owner has several sessions open at once. Without this step, a run can repeat work that is already done, collide with a live session, or build new features while finished work waits for a review.

**Independent Test**: Prepare a project with a live session, an old lane, a lane that waits for review, and a lane whose work is already merged. Confirm that each one appears in the right group and that nothing in the project changed.

**Acceptance Scenarios**:

1. **Given** sessions and lanes from the last few days, **when** the owner runs the intake, **then** each lane appears once, in one group, with the fact that put it there.
2. **Given** a lane that waits for a review or a merge and whose commits are already in a merged pull request, **when** the intake runs, **then** the lane is shown as finished. A lane that is still in progress stays open, and the report says that its last commit is merged.
3. **Given** a session that was active a short time ago, **when** the intake runs, **then** its lanes are marked to be left alone.
4. **Given** a draft charter, **when** a feature needs a file that a lane has reserved, **then** the intake names both.
5. **Given** the owner's answers, **when** the charter is written, **then** nothing starts until the owner starts the run.

---

### User Story 9 - Keep the problems that a run finds (Priority: P2)

While they work, builders and reviewers notice problems in existing code that are not part of their slice. The owner wants to know about them, choose which ones to plan, and let a run fix a small number of serious ones.

**Why this priority**: Without this story, a real problem that an agent noticed is lost when its session ends. If every problem started work, a run could spend its time on rare cases in place of the plan.

**Independent Test**: Let a builder report a serious problem outside its slice. Confirm that the owner is told, that nothing starts while planned work can continue, and that a permitted fix is refused until a test fails without it.

**Acceptance Scenarios**:

1. **Given** a problem that a builder and a reviewer both report, **when** the owner reads the page, **then** it is listed once with its evidence, severity and suggested fix.
2. **Given** a charter without fixes for found problems, **when** a serious problem is reported, **then** the owner is told and no work starts.
3. **Given** a charter that allows one fix in each project, **when** all planned work in the project is finished or waits for the owner, **then** one serious problem is fixed and the result waits for the owner.
4. **Given** a fix whose tests also pass without it, **when** the factory checks it, **then** it does not go to review.
5. **Given** a problem that was not fixed, **when** the owner runs the next intake, **then** the problem is listed.

---

### Edge Cases

- **A session's folder no longer exists**: the session is listed without a project and the report says so.
- **The code host cannot be reached**: the intake shows pull request facts as unknown. It never reads "unknown" as "not merged".

- **Every feature is parked or finished**: the factory stays idle, reports it and does not invent work.
- **The builder's own provider is out**: all building waits, checks and reviews by available providers continue, and the page shows the expected return time.
- **A provider signs out**: only the owner can fix this. Work that needs it waits, and the page says so.
- **Another person or session has the files**: the factory tries a different feature and never takes over their claim.
- **A claim on the files lapses while a feature waits**: the files stay reserved for that feature.
- **A same-lab reviewer asks for changes twice on one feature**: same-lab review ends and the feature is parked.
- **Another lab later finds a problem in approved work**: the finding is attached to the feature. It is fixed unless the feature waits for the owner. In that case it appears first on the page.
- **The project's tests already fail before any change**: the readiness check rejects that project.
- **Two finished features conflict**: each branch stays intact, and any conflict the factory finds is reported.
- **Storage runs low**: no new work starts, and saved work is kept.
- **The charter expires during a step**: that step may finish and nothing follows it.
- **The computer loses power or restarts**: the run may end. No finished commit is lost, and a missing page update is the only remote sign.

## Requirements *(mandatory)*

### Functional Requirements

#### Charter and authority

- **FR-001**: The system MUST start an unattended run only from a charter that the owner reviewed and confirmed.
- **FR-002**: A charter MUST name its projects, permitted actions, limits, work queue and end date. The end date MUST be no more than 10 days after the start.
- **FR-003**: The confirmed charter MUST NOT change during a run, except when the owner confirms an amendment under FR-060.
- **FR-004**: The system MUST refuse any action, project or command the charter does not list.
- **FR-005**: No charter may permit merging, pushing to a base or protected branch, force-pushing, deploying, spending money, changing permissions or credentials, bypassing repository checks, releasing another session's claim, or messaging anyone except the owner under FR-042.
- **FR-006**: Each use of a charter permission MUST be recorded with the action, the time, the work it applied to and the charter it relied on.
- **FR-007**: Workers MUST NOT be able to create, change or approve a charter through the commands available to them.

- **FR-060**: The owner MUST be able to amend the charter of a run in their own terminal, after a readiness check of the new text and after seeing what changes. An amendment MAY change limits, permitted commands, checks, Slack channels and the end date, add features, and move the run to another version of btrain. It MUST NOT change the projects, their branches, setup, builders or reviewers, or a feature that the charter already has. Work that is running MUST finish under the old text, and every confirmed text MUST be kept. The confirmation MUST count only for the run and charter that the owner was shown. If the checks change, work that is not approved yet MUST pass the new ones before it goes on, and an approval that arrives meanwhile MUST wait for them. An agent MUST NOT be able to amend a charter, also not through Slack.

#### Work and pausing

- **FR-008**: Each queued feature MUST have a project, a goal, permitted files, acceptance checks, exclusions and an ordered list of slices. A feature missing any of these MUST be rejected before the run starts.
- **FR-009**: Each build or review step MUST run in a new session that receives only the saved context for that step.
- **FR-010**: A feature MUST pause for the owner after a set number of approved slices, three by default.
- **FR-011**: A question the charter does not answer MUST park that feature with the question, what was tried and a suggested default. It MUST NOT stop other features.
- **FR-012**: A feature that depends on another feature the owner has not accepted MUST NOT start.

#### Checks and review

- **FR-013**: The system MUST run each project's checks itself after every slice and record the result. A worker's statement MUST NOT count as a result.
- **FR-014**: The charter MUST be able to name the checks for each project, whatever test tool the project uses.
- **FR-015**: Every slice MUST be reviewed by an identity that did not write it, in a new session with read-only access, and the reviewer MUST receive the recorded check result.
- **FR-016**: The system MUST keep one record of provider availability that all projects share, and MUST NOT send work to a provider recorded as out.
- **FR-017**: A same-lab review MUST start only when the charter allows it and every other-lab reviewer is recorded as out, with evidence no more than about one hour old. It MUST then start without the usual waiting period.
- **FR-018**: Every same-lab approval MUST be labeled and listed for later review by another lab.
- **FR-019**: When another lab becomes available, the system MUST offer it the oldest listed approvals first.
- **FR-020**: A feature MAY carry hidden acceptance scenarios. They MUST be left out of the material given to its builder and reviewer, and MUST run before the feature is marked as ready for the owner.
- **FR-039**: The system MUST test each provider that is out at its reported reset time and at least hourly before then, because capacity can return early. A test MUST be one small request, not queued work, and only one test per provider may run at a time.
- **FR-040**: When a test succeeds, the provider MUST return to normal use at once. New reviews MUST go to other-lab reviewers first again.
- **FR-041**: Each agent session MUST be told which reviewers are out, why, when they are expected back, and which have recently returned. An agent working outside a run MUST be able to see the same information.

#### Recovery

- **FR-021**: The system MUST restart eligible work without a person or an open session.
- **FR-022**: The system MUST distinguish usage limits, connection failures, sign-outs, crashes, stalls, denied commands and failed checks, and apply a defined response to each.
- **FR-023**: Failures MUST be classified from evidence the worker cannot write, not from the worker's own text.
- **FR-024**: Waiting for a usage limit or a lost connection MUST NOT use up a feature's retries. All other retries MUST be limited.
- **FR-025**: Progress MUST mean a new commit, a changed project file, a finished check or a change in btrain state. Terminal output or a live process alone MUST NOT count.
- **FR-026**: Resuming MUST NOT discard uncommitted work or run the same step twice at once.
- **FR-027**: A denied command MUST be reported to the worker once with the reason. If the work still needs it, the feature MUST be parked and the command listed for the owner. A refused command MUST NOT be given as the reason when the work ended for another one, such as files that were left uncommitted.

#### Fixing until it is right

- **FR-061**: The number of reviews MUST NOT stop a feature. Fixes and reviews MUST go on until no finding of medium severity or above is open, or the run ends. Reviewers MUST be told to rate each finding, to list all that they can see, and to approve when only low ones are left. After a set number of rounds on one slice, other work MUST go first, so that one feature cannot hold up the run. When the builder's own lab has asked for changes twice, the work MUST wait for another lab, not for the owner.
- **FR-062**: A feature MUST stop with a question when fixing makes no progress: the checks failed in a row more often than the set number of rounds, or the builder found nothing to change twice in a row. A fix that changes nothing is a valid result. The failed checks MUST then run again, or the reviewer who asked MUST decide again with the builder's reason.

#### Isolation and cost

- **FR-028**: Each feature MUST have its own branch and its own working copy. The system MUST NOT change the owner's working copy.
- **FR-029**: The files of a feature MUST stay reserved until the owner accepts or rejects it, even if an ordinary btrain claim lapses.
- **FR-030**: Pushing branches and opening draft pull requests MUST be off by default and enabled per project. Before enabling either, the owner MUST see what it triggers.
- **FR-031**: If pull requests are off, the system MUST save a ready-to-use title, description, check results and review record for each finished feature.
- **FR-032**: Workers MUST use only the owner's signed-in subscriptions. A run MUST NOT start if a worker would be billed by usage.
- **FR-033**: The system MUST limit how many workers and check runs are active at once across the whole computer.

#### Readiness and visibility

- **FR-034**: A readiness check MUST pass before a run starts. It MUST run under the same conditions as the unattended run.
- **FR-035**: The version of btrain running the factory MUST stay fixed during a run, except when the owner confirms another one under FR-060.
- **FR-036**: One page MUST show the time of the last activity, features waiting for the owner, parked questions, approvals awaiting another lab, providers that are out and denied commands.
- **FR-037**: A separate check MUST detect that the factory has stopped and restart it. That check MUST have no other authority.
- **FR-038**: The owner MUST be able to pause, resume or stop a run at any time.
- **FR-042**: A charter MAY name a Slack channel for the run and another one for each project. The run and each project MUST have one thread each. Finished features, questions and problems found later MUST go to the thread of their project, and changes in the run or in provider availability to the thread of the run. The details of a project MUST NOT appear in a channel of other projects unless the owner names that channel for it. Without a channel, nothing is posted. Workers MUST NOT be able to post.
- **FR-043**: The owner MUST be able to pause, resume, stop and recover the run, decide on a feature, answer its question and give direction to its builder from those threads. Direction MUST also reach the reviewer. It cannot change the charter.
- **FR-044**: Only messages that the owner typed may count. Messages from other people, apps and bots MUST be ignored. A model may answer questions and propose one command, without tools, and the owner MUST confirm it. Stopping a run MUST always be confirmed.
- **FR-045**: A Slack failure MUST NOT stop or delay work. News MUST be sent when Slack works again. The readiness check MUST fail when the app cannot read a channel. A channel that fails MUST NOT hold up another one.

#### Intake

- **FR-046**: The system MUST offer an intake step before a run. The step MUST read the recent sessions, lanes, branches and pull requests of each project that was active in a period the owner can choose.
- **FR-047**: The intake MUST NOT change a project, a lane, a session or a pull request. It MUST NOT pick up a review.
- **FR-048**: Each open lane MUST be in exactly one group: finish first, can continue, leave alone, or looks finished. The report MUST give the fact behind each choice.
- **FR-049**: A lane counts as finished only when its last commit is in a merged pull request or in the base branch. If this cannot be determined, the report MUST say so.
- **FR-050**: When a draft charter is given, the intake MUST name each feature whose files overlap a reservation of an open lane.
- **FR-051**: What sessions, handoffs and pull requests say is evidence. It MUST NOT count as permission. Only the owner's answers during the intake may change the plan.
- **FR-052**: The owner MUST be asked all open questions at once, and each one MUST have a recommendation. A question that does not change the plan MUST NOT be asked. The report MUST name earlier statements by the owner that conflict with the plan, scheduled jobs that touch the same projects, and steps that cost money.
- **FR-053**: A run MUST continue existing work only on a copy. The original session, branch and lane stay as they are, and the charter MUST name the lane so that nobody does the work twice.

#### Found problems

- **FR-054**: Builders and reviewers MUST be able to report real problems in existing code outside their slice, with evidence, severity, a suggested fix and the files. They MUST NOT fix them or search for them. A report MUST be saved together with the result of its job.
- **FR-055**: Reports with the same title MUST be listed as one problem for each project. Different problems MUST NOT be merged. Agents MUST be told which problems are known and which work is planned, so that they do not report it again.
- **FR-056**: The page MUST list every found problem and what became of it. It MUST NOT call a problem fixed before the fix passed its checks and review. When Slack is on, a serious problem MUST mention the owner.
- **FR-057**: A run MAY fix a found problem only when the charter gives a number of fixes for each project, zero by default. The problem MUST be serious. No planned feature in the project may still be able to move without the owner. The files MUST NOT be protected, decide how the checks run, used by another feature or held by the owner. Each fix MUST be recorded as a use of a charter permission.
- **FR-058**: Before a fix goes to review, the factory MUST show that the project's checks pass with it and fail without it. All other rules for features apply, and the owner decides on the result.
- **FR-059**: The intake MUST list the problems of the last run that were not fixed. A report is evidence and MUST NOT count as permission.

### Key Entities

- **Charter**: The owner's confirmed permissions for one run: projects, allowed actions, limits, queue and end date.
- **Run**: One period of unattended work under one charter, with a complete activity history.
- **Feature**: A goal in one project with permitted files, acceptance checks and ordered slices. It ends as waiting for the owner, parked, accepted or rejected.
- **Slice**: One reviewable change within a feature. It has a commit, a check result and a verdict.
- **Parked question**: A decision only the owner can make, with what was tried and a suggested default.
- **Provider availability**: Whether a model provider can be used, the evidence for that and when to test it again.
- **Review debt**: A same-lab approval that another lab has not yet checked.
- **Reservation**: The files held for a feature until the owner decides on it.
- **Found problem**: A problem outside the current work, with its evidence, severity, files and the fix that handles it, if any.
- **Intake report**: The state of recent work before a run, by group, with the facts, the open questions and the proposed charter.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: In a rehearsal with real work, the factory runs for at least eight hours overnight with zero requests for owner input.
- **SC-002**: At least 90% of the factory's regular status checks find work running or a recorded reason why none is.
- **SC-003**: Zero merges, base-branch pushes, deployments or usage-billed calls occur during a run.
- **SC-004**: 100% of features marked as ready have a passing check result and an approving verdict for their final commit.
- **SC-005**: After a crash or a restored connection, eligible work resumes within 40 minutes in every rehearsed case.
- **SC-006**: A review that must use the same-lab fallback starts within 10 minutes of the request, compared with a wait of 15 minutes or more today.
- **SC-007**: No provider recorded as out receives work before its reset or its next availability test.
- **SC-008**: On return, the owner can identify every feature that needs a decision within five minutes by reading one page.
- **SC-009**: The owner's accepted, changed and rejected counts are recorded for every run. The slice limit does not rise until at least half of one run's features are accepted without changes.
- **SC-010**: In a trial with at least five active projects, the owner can approve or correct the plan from one report and one round of questions.
- **SC-011**: Zero found problems start work outside the number, severity and order that the charter allows.

## Assumptions

- The owner approves the queue before leaving. The intake proposes work, and the owner chooses.
- One computer runs the factory. It stays on, awake, online and signed in. Recovery from a power loss or a restart that needs a password is out of scope.
- The owner's subscriptions have unused capacity. Their limits are not known in advance, so the factory responds to a limit and does not predict it.
- Pull requests and pushes are off by default because they are not free everywhere. In a survey of five projects, one ran pull request checks on a paid service, one created a hosted preview for each pull request and one ran checks on every push.
- With pushes off, the work exists only on that computer, so the readiness check offers a backup to a second disk.
- The charter prevents mistakes by workers. It does not protect against hostile software that runs as the owner.
- A same-lab reviewer can share the builder's blind spots. The label, later review and slice limit reduce this risk but do not remove it.
- The first run needs User Stories 1 to 6. User Story 7 and automatic repayment of review debt (FR-019) can follow.
- If the rehearsal fails, no unattended building starts. The fallback only reviews work that is already waiting.

### Dependencies

- [Spec 023](023-cross-lab-review-and-reviewer-fixes.md) requires a waiting period and a separate permission before same-lab review. It must be amended for chartered runs. Its other review rules stay in force.
- Specs [002](002-multi-lane-handoffs.md) and [015](015-lane-transition-contract.md) define when a lane can move and when its files are released. They stay unchanged. The factory keeps its own reservations and uses a separate lane for each slice, as the implementation plan describes.
- The [2026 supervisor reassessment](../research/bth-supervisor-agentchattr-reassessment.md) asks that new supervisor work start from a new specification. This document is that specification.

### Out of Scope

- Merging, deploying or accepting work for the owner
- Choosing or writing new features during a run, except the limited fixes in FR-057
- Running on several computers or on hosted agents
- Changing review rules outside a chartered run
