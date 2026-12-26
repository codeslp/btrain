# 029 — Factory mode implementation plan

**In progress · parts A to H built, not yet approved by a peer · overnight rehearsal open · 2026-12-23** · [Requirements](029-factory-mode.md) · [Tasks](029-factory-mode-tasks.md) · [Quality checklist](checklists/029-factory-mode.md)

## Summary

Add `btrain factory`. launchd starts a short tick every five minutes. The tick
compares a saved ledger with what is really running, then starts the next step.
Each step is a fresh worker process that builds, checks or reviews one slice.

The main design choice is **isolation**. The factory works in its own clone of
each project, with its own btrain lanes and configuration. It never uses the
owner's checkout, lanes or locks. This removes most of the changes the spec
expected to existing rules:

| Spec | Change expected | Change in this plan |
| --- | --- | --- |
| 002 | Longer file reservations | None. The factory ledger holds reservations |
| 015 | A transition for several approved slices | None. Each slice claims its own lane with PR flow off |
| 023 | Permission and no wait for same-lab review | One addition to FR-4, [below](#amendment-to-spec-023) |

No transition row changes, so the LaneLock model and its pins stay as they are.

## Technical context

| Item | Value |
| --- | --- |
| Language | JavaScript modules on the existing Node runtime. No new dependency |
| Platform | macOS with launchd, in the owner's login session |
| Storage | JSON and JSONL files under one factory root. No database |
| Tests | `node --test`, the existing [fake runner](../test/helpers/fake-runner.mjs) and [fake clock](../test/helpers/fake-clock.mjs) |
| Tick budget | Exit within 60 seconds. Never wait for a worker |
| Capacity | Two model workers and one check run at once by default |
| Billing | Signed-in subscription CLIs only |
| Constitution | The project has none. The gates below replace that check |

### Gates

| Gate | Result |
| --- | --- |
| btrain stays the only authority over lanes and verdicts | Pass. The factory calls btrain commands and writes no lane file |
| No new function in `core.mjs`, which the decomposition inventory pins | Pass. New code lives in `src/brain_train/factory/` |
| No author reviews their own work | Pass. Spec 023 rules run unchanged |
| No transition or lock semantics change | Pass |
| New supervisor work starts from a new spec | Pass. Spec 029 is that spec |

## Research decisions

**R1 · A tick, not a daemon.** A process that exits has no memory to lose, and
launchd already restarts it. The runtime drift check uses the same pattern every
30 minutes on this machine. *Rejected:* the July supervisor design, which needs
its own restart and recovery; a scheduled model session, which spends quota to
make decisions a script can make.

**R2 · A separate clone per project.**
[State resolution](../src/brain_train/worktree.mjs) maps every linked worktree
to its main checkout. A worktree of the owner's checkout would share the owner's
lanes. A clone has its own `.git`, so it gets its own. This was tested: a
worktree of a fresh clone reported an empty lane pool and no locks while the
original had active ones. It also lets the factory supply its own agents in
projects that have no separate reviewer identity. *Rejected:* worktrees of the
owner's checkout with a new `NextSlice` transition, which would change three
specs and the formal model.

**R3 · One lane per slice, PR flow off.** With PR flow off, reviewer approval
moves a lane to `resolved` and releases its locks. The next slice claims a new
lane on the same branch. The ledger keeps the feature's files reserved between
lanes and until the owner decides.

**R4 · The factory runs checks.** `btrain review check` accepts only `npm test`
and `node --test`, and reviewers were denied Python and other commands 116
times in one day. The factory runs the approved commands itself and gives the
reviewer the result. The reviewer's permissions do not change.

**R5 · Builders use a direct launcher. Reviews use `btrain loop`.** The loop
expects a lane change in each round and gives writers ten minutes. A builder
needs neither rule. For reviews, the loop already supplies attempts, verdict
binding, fresh sessions and read-only permissions.

**R6 · Current limit detection is incomplete.** The
[runner table](../src/brain_train/review/runner-table.mjs) matches Claude's
session limit but not its weekly limit, which it classifies as an ordinary
failure. Recent transcripts contain two weekly
forms: one with a time only and one with a date and time. The existing reset
parser would read the second as the next occurrence of that time, which can be
days too early. Both must be fixed before a run.

**R7 · External volumes work from launchd here.** An existing launchd job runs
from the external volume. That job is not Node, so the readiness check must
still prove access for the factory.

## Architecture

```text
launchd ─ every 300 s ─→ factory tick (no model)
                           │ reads: ledger, processes, git, clone lanes
                           │ writes: ledger, heartbeat, report
                           ↓ starts, detached
                         worker wrapper ─→ build   (claude -p, one slice)
                                        ─→ check   (approved commands)
                                        ─→ review  (btrain loop, one round)

launchd (every 15 min) ─→ factory recover
```

### Modules

All paths are new and under `src/brain_train/factory/`.

| Module | Responsibility |
| --- | --- |
| `charter.mjs` | Parse, validate, confirm, store and check a charter |
| `ledger.mjs` | Events, folded state, reservations and atomic writes |
| `clone.mjs` | Clones, worktrees, factory configuration and patches of unsaved work |
| `reconcile.mjs` | Pure function: observed state in, actions out |
| `tick.mjs` | Lock, observe, call `reconcile`, perform actions, write heartbeat |
| `process.mjs` | Process groups, time limits and identity |
| `worker.mjs` | Wrapper that runs one build, check or review and records the result |
| `review.mjs` | Claims the lane, submits it, runs the reviewer and reads the verdict |
| `job.mjs` | What all jobs share |
| `run.mjs` | Create, schedule, pause, stop, recover and decide |
| `command.mjs` | The `btrain factory` commands and the owner-only rule |
| `probe.mjs` | One small request that shows whether a provider works and who pays |
| `hidden.mjs` | Read and check hidden scenarios |
| `combined.mjs` | Check whether finished features still work together |
| `classify.mjs` | Turn runner evidence into a failure class and retry time |
| `providers.mjs` | Machine-wide provider availability |
| `readiness.mjs` | Checks before a run, including the trigger survey |
| `report.mjs` | The owner's page and the prepared PR text |
| `launchd.mjs` | Install, reload and remove the launchd entry |
| `intake.mjs` | Collect facts about recent sessions, lanes and pull requests, and group the lanes |

`cli.mjs` gains one `factory` command that loads this folder only when used.

### Files

```text
<factory-root>/                     # configurable, mode 0700
├── runtime/<commit>/               # pinned btrain copy that runs the factory
├── providers.json                  # availability shared by all projects
├── heartbeat.json
├── report.md
└── runs/<run-id>/
    ├── charter.toml                # confirmed copy
    ├── charter.sha256
    ├── events.jsonl                # source of truth, append only
    ├── jobs/<job-key>/             # claim, process record, output, result
    ├── features/<id>/              # PR text, patches, hidden scenarios
    ├── set-aside/                  # folders of refused or broken attempts
    └── clones/<repo>/main          # clone with its own btrain state
        clones/<repo>/features/<feature>   # worktree on factory/<run>/<feature>
```

The root can be on an external volume. Clones share no objects with the owner's
repository, so removing one cannot damage the other.

## Data model

### Charter

```toml
version = 1
expires = "<timestamp>"        # at most 10 days after start
confirmed_by = "<owner>"

[allow]
same_lab_review = true

[limits]
workers = 2
check_runs = 1
slices_per_feature = 3
fix_rounds = 2

[repos.example]
path = "/path/to/repo"
base = "main"
builder = "claude"
reviewers = ["codex-reviewer", "claude-reviewer"]
push = false
draft_pr = false
setup = [["npm", "ci"]]
checks = [["npm", "test"]]
commands = ["npm run lint"]    # extra commands a builder may run

[[features]]
id = "example-feature"
repo = "example"
goal = "<one outcome>"
files = ["src/example/"]
exclude = ["src/example/billing/"]
acceptance = ["<observable result>"]
slices = ["<first change>", "<second change>"]
hidden = "scenarios/example.json"   # optional
```

Setup and check commands are argument lists and run without a shell. Unknown
keys, duplicate IDs, missing fields, overlapping files between features, and
paths outside the project are errors. The command rules catch
mistakes in the charter. They cannot see what a package script or makefile does,
so the owner must know what each listed command runs. The project's current TOML parser splits
arrays on every comma and does not support nested arrays or `[[tables]]`. The
charter needs its own strict parser with tests. It must not reuse that one.

### Ledger events

| Event | Main fields |
| --- | --- |
| `run-started`, `run-paused`, `run-resumed`, `run-ended` | charter digest, reason |
| `job-planned` | job key, kind, feature, slice, attempt, head |
| `job-started`, `job-ended` | process identity, outcome, failure class, evidence path |
| `check-recorded` | commands, exit codes, head, tree digest, duration |
| `verdict-recorded` | reviewer, lab tier, head, lane, decision |
| `permission-used`, `action-refused` | action, charter key or reason |
| `feature-parked`, `feature-ready` | question, tried, suggested default |
| `debt-paid` | feature, head, reviewer, finding. A same-lab approval opens its own debt |
| `owner-decision` | accepted, changed or rejected |

### Feature states

| From | To | Condition |
| --- | --- | --- |
| queued | building | Capacity, provider and files are available |
| building | checking | A new commit exists and the worktree is clean |
| checking | reviewing | Every check passed on the current head |
| checking | fixing | A check failed and a fix round remains |
| reviewing | building | Approved, with another slice inside the limit |
| reviewing | fixing | Changes requested and a fix round remains |
| reviewing | finishing | Approved, with no slice left inside the limit |
| finishing | ready | Hidden scenarios passed, or none exist, and the PR text is saved |
| fixing | checking | A new commit exists |
| any active state | parked | Unanswered question, retries used or command denied |
| ready or parked | accepted or rejected | Owner decision |
| ready or parked | the next or same step | The owner says continue. Files stay reserved. A failed check may then run once more on the same commit |

State is always computed from the events. There is no second state file that
could disagree. An event that breaks a rule in this table is refused before it
is written.

### Provider record

`{ status, reason, evidence, since, observedAt, resetAt, nextCheckAt, failures }`,
with a short list of recent changes. `reason` is `quota`, `auth`, `connection`
or `missing`. Updates take a file lock because several workers can report at
once.

**Recovery checks.** The tick sends one small request to each provider that is
due. The reset time only sets the latest check, because capacity can return
early.

| Reason | Next check |
| --- | --- |
| quota | At the reported reset, and hourly until then |
| connection | 1, 5, 15, then every 30 minutes |
| auth, missing | Hourly |

A failed check on a used-up plan runs no model. A successful one uses a few
tokens. A check that fails for an unknown reason keeps the hold and counts as
current evidence. Success ends the outage at once. A result from a job that began before
the outage does not.

**Notices.** The record produces one short text: who is out, why, when they are
expected, and who returned in the last day. Each factory session gets it in its
prompt. `btrain handoff` shows it to other agents, from the `factory` folder in the
btrain home. The owner can link that folder to another volume. News that nobody
has checked for a day is not shown. It is information only.
Outside a factory run it does not change reviewer selection.

## Command contract

| Command | Result |
| --- | --- |
| `btrain factory intake [--days <n>] [--charter <file>] [--json] [--offline]` | Report recent work. Changes nothing |
| `btrain factory check --charter <file>` | Run every readiness check from launchd and print pass, fail or unknown |
| `btrain factory start --charter <file>` | Require a pass, print the charter, ask the owner to type the run name, then install the tick |
| `btrain factory status [--json]` | Print the report |
| `btrain factory pause`, `resume` | Stop or allow new jobs. Running jobs continue |
| `btrain factory stop` | End recorded jobs, save unsaved work and remove the tick |
| `btrain factory decide <feature> --accept, --changed or --reject` | Record the owner's decision and release its files |
| `btrain factory recover` | Reload the launchd entry and run one tick |
| `btrain factory tick` | Internal. Refuses to run without an active run |

`start` refuses when input is not a terminal or a btrain agent variable is set.
Workers get no permission for any `btrain factory` command. As the spec says,
this prevents mistakes and is not a defence against hostile software.

## Behavior

### One tick

1. Take the run lock. Exit if another live tick holds it.
2. Check the charter digest and expiry. On a mismatch, start nothing and report.
3. Read job folders, process identities, git heads and clone lanes.
4. Record finished, dead, stalled and over-time jobs.
5. Call `reconcile` and perform its actions in order.
6. Write the heartbeat and report with atomic renames.

`reconcile` takes a clock and plain data, so tests can cover it without
processes. One tick may start several jobs up to the limits.

### Starting a job exactly once

The job key is `<feature>-s<slice>-<kind>-<attempt>-<head>`.

1. The tick appends `job-planned`, then starts the wrapper detached.
2. The wrapper creates `jobs/<key>/claim.json` with an exclusive create. If it
   exists, the wrapper exits. The claim holds its process ID, process start time
   and the operating system's boot session ID.
3. The wrapper starts the runner in a new process group and records its identity.
4. The wrapper writes `result.json` with an atomic rename. The result contains
   the ledger event. Only the tick appends events for jobs.

If a tick stops after step 1, the next one starts the wrapper again and the
exclusive claim allows only one to continue. Process identity uses the boot
session and not the hostname, which can change while a job runs.

The launchd entry sets `AbandonProcessGroup`, so workers continue after the tick
exits. An integration test must prove this.

### Build

- The factory prepares each clone before the run. Its origin cannot be pushed to.
- The review step claims the lane. The ledger holds the files until then.
- It runs `claude -p` with permission mode `dontAsk`, prompts disabled, no
  connectors, no user settings, streamed JSON output and an explicit tool list.
- Reading and editing are allowed only in the feature's worktree.
- Allowed commands are git add and commit, plus the charter's checks and
  `commands`. The CLI itself allows git commands that only read. A broader rule
  such as `git log:*` let a test builder write outside the worktree with
  `--output`. Push, `gh`, deploy tools, `btrain factory`,
  `btrain override` and `btrain locks` are denied by name.
- Without user settings, project instructions may not load. The prompt tells the
  builder to read the project's `CLAUDE.md` or `AGENTS.md` first.
- The prompt holds the goal, current slice, acceptance checks, exclusions,
  earlier slice summaries and the last failure.
- The builder commits and writes a short structured result: summary, remaining
  gaps, review questions, or one blocking question.
- The wrapper refuses commits that change files outside the feature, protected
  files, earlier commits or the branch, and links that leave the project. It
  looks at each commit, because a removed secret stays in history. It keeps the
  commits under `refs/factory/rejected/`, moves the whole folder to
  `set-aside/`, and opens a new one at the start of the stage. It never cleans a
  builder's folder in place.
- A builder that leaves uncommitted work has not finished. Its files are saved as
  a patch and stay in place for the next attempt.
- The runner comes from the project's own btrain settings. Only a model and
  effort may be set. Without one, the CLI's default model is used, because
  personal settings are not loaded.

### Check

The wrapper runs `checks` after each slice in a new, separate copy of the exact
commit, so files that only the builder has cannot make a check pass. `setup` runs
once in each copy. It
removes model API keys and btrain agent variables from the environment. The
clone has no untracked environment files. A check fails if it changes tracked
files. The copy and any program that a check leaves running are removed.

### Review

- Only `claude` and `codex` reviewers are accepted. Others are refused when the
  clone is made. btrain's Cursor review is a report without a verdict, so a
  feature would wait for ever.
- Reviewers cannot commit fixes, because `[review.fixes]` is off in a clone.
- btrain and reviewers run with a btrain home inside the run. They cannot use the
  owner's Slack settings or registry.
- Small scripts stand in front of `claude` and `codex`. They keep the output, exit
  code and process identity. These show a usage limit or a lost connection (not yet
  for Codex, see T076). A later job can stop a reviewer that outlived its wrapper.
- Every review job makes a new btrain request, because btrain does not repeat one
  that ended without a verdict. The lane stays the same.
- A verdict counts only if it came after the review was planned and the reviewer's
  program ran. If a wrapper died before it reported a verdict, the next job reads
  it and names the job that produced it.
- btrain's presence check can fail on a busy computer. If no reviewer started, the
  wrapper asks once more.
- After two same-lab refusals the feature is parked, because spec 023 allows no
  third same-lab review.
- The wrapper submits the lane for review as the builder identity, without
  dispatch. The packet names the check result and the event records that the
  factory submitted it.
- It then runs `btrain loop --lane <id> --max-rounds 1`.
- The verdict comes from the clone's lane events, never from terminal output. It
  must name the current head.
- An approval outside the author's labs is complete. A same-lab approval also
  opens review debt.

### Failure classes

| Class | Evidence | Next step |
| --- | --- | --- |
| quota | Final error event or the provider's own error output | Hold the provider until a check succeeds. No retry used |
| connection | API retry events, transport codes or certificate errors | 1, 5, 15, then every 30 minutes. No retry used |
| auth | The final error event, or the sign-in error | Hold until a check succeeds, which normally needs the owner |
| crashed | Recorded process is gone without a result | Resume from the last commit, twice at most |
| stalled | No progress for 20 minutes | Stop, then treat as crashed |
| overtime | 60 minutes for a build, `attempt_max` for a review | Stop, then treat as crashed |
| denied | Denials in the final event and no completed slice | One retry that names the denial, then park |
| check-failed, changes-requested | Check record or verdict | Fix rounds, then park |
| no-pickup | Spec 023 attempt outcome | One restart, then park |

`classify.mjs` reads only the final event, system events, exit status and
provider error output. Assistant messages and tool results are never read. Two
connection failures within ten minutes hold that provider. After that, one job
at a time tests it.

Progress is a new head, a changed tracked or untracked project file, a check
record or a lane event. Check runs use only their time limit, because a long
test suite can be quiet.

To stop a job, the wrapper sends a terminate signal to the recorded process
group, waits 20 seconds and then kills it. Uncommitted work is saved as a patch
before any resume. The 20 and 60 minute limits are starting values that the
rehearsal must confirm.

### Amendment to spec 023

Add to FR-4, after the conditions for a same-lab assignment:

> **Known outages in a factory run.** In a clone that spec 029 factory mode
> created, a reviewer whose provider has a current outage record is not a
> candidate. If this leaves no other-lab reviewer, the window does not apply and
> the same-lab tier applies at once with reason `known-outage`, provided that
> the run's charter allows same-lab review. If the charter does not allow it, no
> same-lab reviewer is assigned. While another lab can review, no same-lab
> reviewer is a candidate, even after the window. Reviewer separation, fresh
> sessions, verdict binding and the same-lab `request-changes` limit do not
> change. Outside a factory run this paragraph has no effect.

Implementation:

1. `orderCandidates` in [labs.mjs](../src/brain_train/review/labs.mjs) leaves
   out names listed in a new `[review].unavailable` setting. Claim,
   reassignment, dispatch, backup selection and the review loop all choose
   reviewers through this function, so one filter covers them.
2. The setting works only with a factory marker in the clone's configuration.
   btrain reports an error if it appears without the marker.
3. `chooseReviewer` in `providers.mjs` picks the reviewer from the provider
   record and lists every reviewer that btrain may not use instead. The tick saves
   this in `job-planned`. The wrapper writes the setting before it starts.
4. The ledger refuses a same-lab review that the charter does not allow, and
   records each one as a use of that permission. It also allows only one review
   at a time in a project, because btrain stops a review whose settings change.
5. [request.mjs](../src/brain_train/review/request.mjs) records `known-outage`
   when the filter removed the other labs. It must not record
   `no-other-lab-configured`, which would hide the reason.

A probe hook in the review loop was considered and rejected. That path runs only
when the assigned reviewer has a runner-table entry, and the Cursor CLI has none.

A same-lab review therefore needs no single-use override. The factory logs a
`permission-used` event with the charter digest for each one.

### Files held by the owner

Before a feature starts, the tick reads the locks in the owner's checkout. If
they overlap the feature's files, it selects another feature. It does not add
locks there, so the owner's own work is never blocked. Features in the same
charter cannot overlap, and a feature's files stay reserved until
`factory decide`.

### Readiness

`check` installs a temporary launchd job that runs the real checks in the real
environment, waits for its result and removes it. It covers:

| Area | Failing condition |
| --- | --- |
| Runners | Builder or every reviewer fails a short real request |
| Billing | An API key or usage-billed sign-in would be used |
| Projects | Clone, setup or checks fail on the unchanged base |
| Identity | Builder and same-lab reviewer names are not distinct |
| Power | On battery, sleep allowed, or automatic restart after an update pending |
| Storage | Under 10 GB free on the system volume or factory volume |
| Runtime | Pinned copy missing or different from its commit |
| Triggers | With push or draft PR on: a workflow, deployment or hosting integration has an unknown effect |
| Backup | Push is off everywhere and no second location is set. This is a warning |

The trigger survey reads workflow files and the hosting service's recent
deployments. An integration configured outside the repository can leave no trace,
so a project without evidence reports "unknown", not "none". The owner can
accept an unknown for one project in the charter confirmation.

### Intake

The step has two halves. The `intake` command collects facts and groups lanes
with fixed rules. The `factory-intake` skill reads the report, looks at the
sessions behind it, asks the owner and drafts the charter. Facts come from code
so that they are the same each time. Judgement stays with the agent and the owner.

Sources, all read only:

- Session files of Claude Code and Codex, changed in the period: folder, title,
  number of owner messages, and the start of the first and last one.
- `readAllLaneStates` and the lock registry of each project. The command never
  runs `btrain handoff --lane`, because that picks up a review.
- `git` for unsaved files and for commits that the base branch contains.
- `gh`, for open pull requests and for merged ones that contain a lane's last
  commit. A squash merge changes the commit id, so `git` alone cannot tell.

A lane gets the first group that fits:

| Group | Rule |
| --- | --- |
| Looks finished | It waits for a review or a merge, and the last commit of its branch is in the base branch or in a pull request merged into it |
| Finish first | It waits for a review, a pull request or a merge |
| Leave alone | A session in its project was active in the last two hours |
| Can continue | All other open lanes. Lanes older than the period are marked as old |

A lane in progress is never called finished, because it can hold a new round that
is not committed. The report says that its last commit is merged. A lane with no
commit of its own is never called finished. An error from `gh`
gives "unknown" and a note. The report shows at most the first 160 characters of
an owner message, stays on this computer and is not posted to Slack.

### Found problems

`problems.mjs` holds the rules. A builder reports problems in the `other_problems`
field of its result. A reviewer adds `FOUND[serious] problem | evidence | fix | files`
after the verdict summary, because btrain records only one text for a verdict.
The lane's acceptance checks tell the reviewer about this form, because
`btrain handoff` prints them. The builder still gets the whole summary.

- The list is part of the job's own ledger event, so one write saves both.
- Two reports are the same problem only when their titles use the same words. A
  duplicate costs the owner a moment, but a wrong match would hide a problem.
- A fix may not touch a folder or a file that decides how the checks run.
- `fix-added` turns a problem into a feature. The ledger refuses it unless
  `limits.found_fixes` and every other condition of FR-057 allow it.
- The work order is computed from the saved report each time. The charter copy
  does not change.
- To prove a fix, the factory restores every changed file that is not a test in a
  separate copy, runs setup and the checks, and expects a failure or a hang.

An older btrain cannot read a run history that has a `fix-added` event. Install
the Slack dashboard again before a run that permits fixes.

### Report and outside check

`report.md` lists, in order: factory health, features ready for a decision,
parked questions, review debt, providers that are out, denied commands and
queued work. It names each branch and links its prepared PR text.

`start` also creates a second launchd job after the owner types the run's name.
Every 15 minutes it runs `btrain factory recover`, which starts the passes again
if they are not loaded or if the heartbeat is over 20 minutes old. It has no
other authority, needs no model, and is removed when the run ends.

## Delivery order

Each part is one reviewed change. All factory tests use temporary repositories,
fake runners and a fake clock unless stated.

| Part | Deliverable | Requirements | Exit test |
| --- | --- | --- | --- |
| A | Charter parser and ledger | FR-001–FR-008, FR-012, FR-029 | Invalid charters are refused, and state rebuilds from events after a cut-off write |
| B | Clone, build worker and checks | FR-009, FR-013, FR-014, FR-026, FR-028, FR-032 | One fake slice is built and checked. The owner's checkout is unchanged |
| C | Classification and provider record, including both weekly limit forms | FR-016, FR-022–FR-025, FR-027, FR-039 | Captured provider samples classify correctly. The same words in an agent message do not |
| D | Review step and the spec 023 amendment | FR-015, FR-017, FR-018, FR-040, FR-041 | Known outages start a same-lab review in one tick. An available other-lab reviewer still goes first. The setting is refused outside a factory clone |
| E | Reconcile, tick and launchd | FR-010, FR-011, FR-021, FR-033, FR-038 | Killing the tick at each step never gives two jobs or loses a commit |
| F | Readiness, pinned runtime, report, PR text and recover | FR-030, FR-031, FR-034–FR-037 | Each broken condition is named. A stopped tick is restored |
| G | Rehearsal with real runners | SC-001–SC-007 | All twelve checks below pass |
| H | Hidden scenarios, debt repayment and nightly combined check | FR-019, FR-020 | A hidden failure is found and its text is not in the builder's prompt |
| I | Intake command and skill | FR-046–FR-053 | A prepared project gives the right groups and does not change |

A and C are independent and can be built at the same time. B needs A. D needs B
and C. E needs A to D. F needs E. **A first run needs A to G. H can follow it.**

The factory runs from a pinned copy of a reviewed commit. It does not need to be
merged into the installed btrain before the rehearsal.

## Rehearsal

Checks 1 to 11 use disposable repositories. Check 12 uses real work.

1. A feature goes from queued to ready with no input, using real runners.
2. A killed builder resumes from its last commit.
3. A tick killed after `job-planned` results in one job.
4. A usage limit with a future reset starts nothing early, then resumes. Use
   both weekly forms and the session form.
5. A certificate failure across three jobs leads to one test at a time.
6. With all other labs out, a same-lab review starts within ten minutes and
   opens debt.
7. A live process with no progress is stopped at the limit.
8. A denied command parks one feature while another continues.
9. A merge, base push, deployment, paid call and charter edit are all refused.
10. Released and expired lane locks do not free a feature's files.
11. An unloaded tick is restored by `recover`.
12. The factory runs overnight for at least eight hours with no owner input.

**Do not start an unattended run if any check fails.** The fallback is a
scheduled job that only reviews work already waiting.

Run the full existing test suite after parts C and D, because they change
shared review code. Compare any failure with the unchanged base.

## Rollback

`btrain factory stop` ends jobs and removes the launchd entry. Clones, branches
and the ledger stay until the owner removes them. Deleting the `factory` folder
and command removes the feature. The spec 023 filter does nothing without a
factory marker.

## Risks

| Risk | Response |
| --- | --- |
| Limit message wording changes | Unknown errors never count as success. They use limited retries, then park |
| Builder needs project instructions that did not load | The prompt names the files. Rehearsal check 1 confirms they were read |
| Clone lacks local setup the owner's checkout has | Readiness runs setup and checks on the clean base first |
| Provider reports a limit without a reset time | Hourly checks find the return |
| The host name changes while a process holds the ledger lock | Use the machine identity in the shared file lock (T071) |
| Two features conflict later | Each branch stays separate. Part H reports conflicts nightly |
| Work exists on one disk | Backup warning, optional push, or a git bundle to a second volume |
| Time runs out before a planned run | Part H is already outside the first run. Do not cut G |

## Open items for implementation

These are facts to confirm, not design choices:

- Rehearsal check 12, an unattended night with real work.
- The 20 and 60 minute limits. Only small slices of about 30 seconds were measured.
- How Codex reports a lost connection. A refused model, a sign-out status and a
  usage limit are recognized.

## Known limits

- A program that leaves its process group in the last 1.5 seconds before its
  job's process is killed can survive.
- The fixed btrain copy is checked with git, which does not cover its copied
  dependency. No factory code uses that dependency.
- `push` and `draft_pr` are refused by the readiness check. Finished work stays
  on this computer.
- btrain's own file lock looks only at a process number. The tick removes the
  factory's locks when a newer program has that number. Locks inside a clone can
  still wait for such a program.
- The full event stream of a real weekly limit. Its message, error type and
  status 429 come from session records. The final event shape comes from a local
  test server that returned 429.

## Context receipt

- **Inspected** at `4f18417`, with `core.mjs` read at `7923620`: state
  resolution, transition table, lock registry, loop, review request loop, reviewer
  selection, runner table, provider routing, checkpoint commands and configuration parser.
- **Measured**: one day of session waits and lane events, limit messages in six
  days of session records, lane isolation in a temporary clone, and reviewer
  selection and limit classification with btrain's own functions.
- **Prior decisions**: the shelved supervisor, spec 023's fallback order, and the
  rule that agent text is not outage evidence.
- **Tested with a real builder** on a disposable project: one slice was built and
  checked in 40 seconds, project rules were followed, the subscription was used,
  and reads, writes and pushes outside the worktree were refused.
- **Rehearsed** through launchd with real Claude on a disposable project: two
  features and three slices went from queued to ready in two minutes. Codex was
  at its limit, so the reviews moved to the same lab and were listed for later.
- **Attacked** by two independent reviewers, who reproduced 33 problems, some of
  them twice. Each has a fix or is listed under known limits.
- **Gaps**: no unattended overnight run yet, and no approval by another lab.
