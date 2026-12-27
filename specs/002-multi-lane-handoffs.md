# Spec: Multi-Lane Handoffs with File Locking

**Status**: Partially implemented
**Version**: 1.1.2
**Author**: btrain
**Date**: 2026-03-15
**Updated**: 2026-10-07

The multi-lane lock baseline through v1.1.1 is implemented. Version 1.1.2 is the designated contract, including close-without-merge as terminal `resolved` and audited force-release. Both paths, and the `--final` review bypass, were repaired in PR #33 (merged 2026-09-01). The drift notes that remain inside the sections pinned by `specs/tla/LaneLock.tla` are kept verbatim until that model's pin is refreshed; read them as history, not as open drift.

## Summary

Concurrent work lanes allow multiple agents to work simultaneously on separate tasks with file-level isolation enforced by a lock registry and pre-commit hook.

## Configuration

Enabled via `[lanes]` in `.btrain/project.toml`:

```toml
[lanes]
enabled = true

[lanes.a]
handoff_path = ".claude/collab/HANDOFF_A.md"

[lanes.b]
handoff_path = ".claude/collab/HANDOFF_B.md"
```

When `[lanes]` is absent or `enabled = false`, btrain operates in single-handoff mode (backward compatible).

## Architecture

### Lane Files

Each lane has its own independent handoff file with the standard `## Current` section. Lanes are identified by single-letter IDs (`a`, `b`).

### Lock Registry

`.btrain/locks.json` stores file-level locks:

```json
{
  "version": 1,
  "locks": [
    {
      "path": "src/auth/",
      "lane": "a",
      "owner": "Claude",
      "acquired_at": "2026-03-15T21:00:00Z"
    }
  ]
}
```

### Lock Enforcement

1. **On claim**: `btrain handoff claim --files` acquires locks; conflicts with other lanes are rejected
2. **On terminal resolve**: `btrain handoff resolve --lane` auto-releases that lane's locks only when the lane actually becomes `resolved`
3. **Pre-commit hook**: Blocks commits touching files locked by another lane

When `[pr_flow].enabled` is true, peer `handoff resolve` means local review approval and advances the lane to `ready-for-pr`. It does **not** release locks. Locks stay held through `ready-for-pr`, `pr-review`, and `ready-to-merge`, and are released when the PR merges or closes (or via `btrain locks release-lane` after a spec 006 audited override). Close without merge is terminal `resolved` plus lock release; it is not `repair-needed`.

This PR-flow retention contract is the intended behavior for PR-flow-enabled repositories, including this one. Spec 002's original resolve-releases rule still applies only to terminal `resolved` (no PR-flow, or after the PR has merged or closed).

### PR-flow states and actors

These statuses and actors are the designated contract for the spec 014 first model. GitHub is an external event source; btrain's response is what is specified.

| Status | Meaning | Who may enter it | Locks |
|---|---|---|---|
| `ready-for-pr` | Local peer approved, or admitted by the evidenced reviewer-outage fallback; a PR may be opened or relinked | Assigned reviewer via `handoff resolve`. The owner acts next (opens or relinks the PR) after the lane is already in this status. The owner may also enter this status while an evidenced reviewer outage stands (see "Local peer review before GitHub bot review"); that entry records no approval. | retained |
| `pr-review` | A GitHub PR is linked and waiting on GitHub review/CI | Owner via `btrain pr create`, or owner via `handoff update --status pr-review --pr` to relink | retained |
| `ready-to-merge` | GitHub review/CI disposition is mergeable | `btrain pr poll --apply` (PR-flow), not a peer `handoff resolve` | retained |
| `changes-requested` (PR-flow) | GitHub review returned findings | `btrain pr poll --apply` when overall status is feedback; then the writer acts (spec 005). After pushing the fix the owner returns the lane directly to `pr-review` with `btrain pr request-review` or `handoff update --status pr-review`; GitHub review covers the fix and local approval survives GitHub feedback (spec 015 Q1, Option A, decided 2026-09-08) | retained |
| `resolved` after merge | PR merged | `btrain pr poll --apply` on merge | released |
| `resolved` after close without merge | PR closed unmerged; the lane is abandoned or replaced | `btrain pr poll --apply` on close, or, when a human or the owner abandons the work, closing the PR on GitHub and then running `btrain pr poll --apply` (a plain `handoff resolve` from a PR-flow status is rejected; spec 015 Phase B step 3, 2026-09-09) | released |

`fix-confirmation` is an active status, not a PR-flow status (spec 023 FR-10). The reviewer enters it with `handoff fix` from `needs-review`; the owner acts next. Locks stay held through `fix-confirmation` and row 17 resync coverage applies as for any other active status.

| Status | Meaning | Who may enter it | Locks |
|---|---|---|---|
| `fix-confirmation` | A reviewer from another lab applied a bounded fix. The owner must confirm or amend before review continues | Reviewer via `btrain handoff fix` from `needs-review` (records `fixBase` and `fixHead`, retains peer approval of the owner's work at `fixBase`) | retained |
| (from `fix-confirmation`) `ready-for-pr` | Owner confirmed the fix range | Owner via `btrain handoff confirm-fix` when PR flow is enabled; local approval already recorded by the fix step | retained |
| (from `fix-confirmation`) `resolved` | Owner confirmed the fix and the lane completes without PR flow | Owner via `btrain handoff confirm-fix` when PR flow is disabled; locks release on entry | released |
| (from `fix-confirmation`) `needs-review` | Owner amended or extended work after the fix | Owner via `handoff update --status needs-review` after a commit past `fixHead` (records confirmation of fix commits still in the head; a new review attempt covers commits after `fixHead`) | retained |

No `handoff update --status` may enter or leave `fix-confirmation` except the owner's re-handoff to `needs-review` (spec 015 `AmendFix`). A lane in `fix-confirmation` does not enter `repair-needed`; integrity problems there escalate to a person (spec 024 FR-15).

Non-terminal `btrain pr poll --apply` outcomes (`waiting`, `feedback`, `clear`) apply only to a lane in `pr-review` or `ready-to-merge`, or in PR-flow `changes-requested` with a linked PR (`ready-for-pr` has no linked PR yet); an explicit `--pr` on a lane in any other status is rejected. PR-flow `changes-requested` means the lane entered `changes-requested` through `pr poll --apply` feedback (reason code `pr-review-feedback`) and local approval still stands. If the owner instead re-hands off locally and the reviewer requests changes, that approval is withdrawn and the lane re-enters the PR flow only through a new local approval (`ready-for-pr`). `waiting` observed after `ready-to-merge` (a new head, or a re-requested review) returns the lane to `pr-review`; `clear` observed on PR-flow `changes-requested` advances it to `ready-to-merge`. Designated 2026-09-09 for spec 015 rows 8, 9, 10, 12 (ledger finding 9).

Close without merge is a **terminal lock-release** event. It is not `repair-needed`. Spec 006 `repair-needed` is for workflow-integrity failures and retains locks; GitHub close is an external completion event. The lane becomes `resolved` and locks release.

Current `applyPrStatusToHandoff` sending `overall === "closed"` to `repair-needed` (`src/brain_train/pr-flow.mjs`) is implementation drift and a candidate counterexample. The model must pin this designated contract, not the current branch.

### Local peer review before GitHub bot review

This gate supersedes the earlier `changes-requested` row and paragraph where
they say local approval survives GitHub feedback. Bot feedback withdraws the
decision for this gate. Direct relinking does not restore it. The CLI also
rejects direct relinking from `needs-review` before this gate runs.

The PR workflow reads the lane's current status and workflow log. PR creation,
bot review requests, and application of bot clearance require a current
recorded peer approval in a PR-flow state. The approval comes from a resolve
by the assigned reviewer, on a lane in `needs-review` under its current claim.
An advisory resolve or approval by the owner does not count.
Peer approval applies only to `reviewHead`, the commit recorded at the
`needs-review` handoff. PR creation, bot review requests, and bot clearance
require that head. A missing or different head requires another peer review.
The audited `local-review` override is not bound to a head. It applies to one
uninterrupted PR cycle, subject to the withdrawal rules below.

A new claim, a request for changes, or a move out of the PR flow withdraws the
approval. A bookkeeping event without a status snapshot leaves the approval
in place. After bot feedback, the owner commits the fix and sends the lane
back to `needs-review`. The reviewer resolves it to `ready-for-pr`. The owner
then pushes, relinks the existing PR, and requests another bot review.

The gate fails closed without peer approval. A human-confirmed override can
replace approval for one lane and PR cycle:
`btrain override grant --action local-review --lane <id> --requested-by <agent> --confirmed-by <human> --reason "..."`.

All override actions are audited, not authenticated. The CLI records the names
supplied with `--requested-by` and `--confirmed-by` without verifying who ran
the command. Any agent with CLI access can record a grant that names a human.
The event log makes such a grant visible afterwards but does not prevent it.
Authenticated confirmation is a planned follow-up.

The first gated stage consumes the override and records the audit event in
the lane log. Consumption counts only while the lane is already in a PR
status (`ready-for-pr`, `pr-review`, or `ready-to-merge`) in the current cycle.
An override consumed in any other status never counts after a later transition.
Later stages use that decision without another grant. A new
claim, request for changes, watchdog repair, or status outside the PR flow
withdraws either decision. Repo-scoped overrides do not apply to lanes.
A pending grant must have a matching `override-granted` event in the lane log.
The event records `overrideId`, `action`, and `scope` in `details`, and the lane
in `laneId`. Single-lane repositories use `repo.jsonl` and repo scope.
The gate uses log order, not timestamps. A later claim, request for changes,
watchdog repair, or any non-PR status snapshot after the grant invalidates it.
This includes metadata-only updates that keep the same non-PR status.
This also rejects grants issued while idle before a later claim.
Grant after the lane enters a PR status. Owner or reviewer reassignment within
the same claim preserves the grant only while the lane stays in a PR status.
Closing a PR through the workflow resolves the lane. Reopening requires a fresh
claim and approval or grant.

Both the gate and `btrain override consume --action local-review --lane <id>`
retire stale grants. Retirement records `override-retired`, never
`override-consumed`, and refuses authorization. It frees the pending slot.
After retirement, obtain a new human confirmation and run
`btrain override grant --action local-review --lane <id> --requested-by <agent> --confirmed-by <human> --reason "..."`.
Omit `--lane <id>` in single-lane repositories. Only one pending grant per
action and lane is allowed. Manual consumption outside a PR status does not
authorize a later PR cycle.

The repository, head, and base checks still run.

The request itself is the owner's step. The bot-review request path refuses the
agent the lane names as its reviewer, by runtime-detected identity, before it
reads or posts anything on GitHub. Approving does not end that: the lane keeps
naming the reviewer through `ready-for-pr`, `pr-review`, and `ready-to-merge`,
and a dispatched reviewer runs in the owner's repository with `btrain pr`
available to it. The refusal covers `btrain pr request-review`,
`btrain pr poll --request-review`, and the request `btrain pr create` makes.
A reviewer's turn ends at `handoff resolve` or `handoff request-changes`; the
owner asks the bots. This is the same rule the dispatch prompt and the
reviewer's runner permissions carry, enforced where the request is made.

#### The evidenced reviewer-outage fallback

A second authorization exists for the case where no reviewer can run at all.
It is not a second kind of approval and adds no lane status: the lane goes
from `needs-review` to `ready-for-pr` as it always does.

btrain activates it only from its own observations. Each configured reviewer
must have a terminal provider quota error of its own, observed by btrain from
that runner's exit, inside the fallback window
(`[review].local_review_fallback_window`, 30 minutes by default). One reviewer
out of usage is not an outage; the request loop tries the next one.

The chain is the assigned peer first, then the rest.
`[review].reviewer_order` decides the rest when it is configured. When it is
not — the common deployment — the chain is derived from the roster: every
configured agent with a `cli` runner that could review the lane, other-lab
first, then same-lab (spec 023 FR-2 order), excluding the owner, prior
authors, and `notify` runners. Reading an absent order as "the assigned peer
alone" made that peer's own quota error a repository-wide outage while another
lab's configured reviewer was able to run, so it is not read that way.

The fallback needs a backup. A chain with only the assigned peer in it is
refused (`no-configured-backup`): one provider's quota error is that provider
being out, not every reviewer being out. A repository that configures no
second reviewer gets the refusal, with the configuration that would give it a
chain, and the audited human override for the lane in hand.

A backup is tried as a reviewer, not as a fallback step. The lane is asked to
name it through the ordinary reassignment (`handoff update --reviewer`), with
all of that command's guards: author separation (spec 005 FR-5), the same-lab
rule and its audited override (spec 023 FR-3), and the transition gate. A
backup the lane can name reviews as the assigned peer, and its verdict ends
the round with no fallback at all. A backup the reassignment refuses stays
unnamed: the need is recorded (`reviewer-reassignment-needed`, with the
refusal), the dispatch still runs because its exit is the evidence the
fallback needs, and the owner may reassign by hand. A dispatch never hands the
reviewer role to an agent the ordinary command would refuse, and a
non-assigned actor's resolve never counts as peer approval for this gate.

Observation is scoped to one review attempt of the current claim. An
observation older than the window is not current evidence, and it does not
excuse the attempt from observing that reviewer again: the next attempt
dispatches every reviewer whose proof has expired, so an activation always
rests on proof of the outage now. A withdrawal, a verdict, and a retired
fallback each clear the attempt's observations.

The proof reaches btrain on the channel the provider itself writes: the
runner's own standard error, or its structured event stream, with a failing
exit of that same process. A report by an agent, a lane note, a handoff
summary, and the runner's stdout transcript are all text an agent can write,
so none of them is evidence. A timed-out dispatch, a killed runner, a generic
crash, and a network error are failures, not outages. Nothing an agent writes
can authorize a PR step.

The activation records the window and the evidence of every reviewer it
covers. Each gated stage reads it again, so an activation authorizes the stage
in hand and nothing later, and each use is audited with the stage it
authorized. When the window closes, or any reviewer runs, authorization
returns to normal peer review and the gate refuses the next stage with its
usual message. A new claim, a request for changes, a watchdog repair, and bot
feedback all withdraw it, as they withdraw a peer approval.

A dispatched reviewer whose provider answered retires the fallback at once,
and the retirement is recorded (`local-review-fallback-revoked`) so the log
names the dispatch that ended the outage. Every shape of a reviewer that ran
counts: one that submitted the verdict, a Cursor review report that exits 0
and leaves the verdict to the peer, and a dispatch that simply exited 0
without changing the lane. A runner that failed generically neither grants the
fallback nor retires one.

A backup that ran is the same reviewer the loop would have started directly,
so it ends the round the same way: its findings are printed, a review-report
runner ends the round as a review report with the lane still in
`needs-review`, and any other completed dispatch ends it as a completed
dispatch. A backup whose provider answered is never reported as a runner
failure, and never as an outage.

The fallback does not cover a head the peer did not review: that refusal
stands on its own. It is not a substitute for GitHub bot review either. Bot
review is requested after the gate, as always, and peer approval remains the
normal path.

### `handoff resolve --final`

`--final` marks a resolve as terminal: the lane becomes `resolved` and locks release. It does not enter `ready-for-pr`.

In a PR-flow-enabled repository this is not a reviewer bypass of local approval. From `needs-review`, the assigned reviewer uses plain `handoff resolve` (no `--final`) to enter `ready-for-pr` with locks retained. `--final` from `needs-review` or from any PR-flow status (`ready-for-pr`, `pr-review`, `ready-to-merge`) is rejected. Earlier CLI versions honored it; that was implementation drift, repaired in PR #33.

`--final` is valid only when terminal `resolved` is already the designated next status: in repositories without PR-flow, where resolve is terminal, or as the explicit terminal disposition after merge or close handling. The actor is the same as for that terminal resolve.

`resolveHandoff` (`src/brain_train/core.mjs`) enforces this since PR #33: with `[pr_flow].enabled`, `--final` from `needs-review` or a PR-flow status fails unless the resolve is the internal PR-outcome path. The `test/formal/` harness carries a regression witness for it.

### Force-release override

`btrain locks release --path` and `btrain locks release-lane` may drop lock-registry coverage without resolving the lane, but only as a spec 006 FR-2c/FR-2d audited override:

- an agent or guardian requests the override
- a reason is recorded
- a human confirms before execution
- the override is granted and consumed in canonical workflow history

Matching lock coverage is suspended **only after** that verified override event. The model must record an uncovered/override flag; the handoff locked-file list is stale until the next claim or rescope.

A CLI call that releases locks from `--path` or `--lane` alone, without grant/consume and human confirmation, is implementation drift and a candidate counterexample. The conformance harness must not treat that unaudited path as a valid uncovered trace.

The default invariant "every active lane has exclusive, matching lock coverage" holds on every trace that has not completed a verified spec 006 override.

## CLI Commands

All `handoff` subcommands accept `--lane <id>`:

| Command | Behavior |
|---|---|
| `btrain handoff` | Shows all lanes' status and guidance |
| `btrain handoff claim --lane a` | Claims a task on lane A |
| `btrain handoff update --lane a` | Updates lane A's state |
| `btrain handoff resolve --lane a` | Local approval or terminal resolve. Releases locks only when the lane becomes `resolved`; in PR-flow, local approval keeps locks through merge or close. `--final` is not a reviewer bypass; see `handoff resolve --final`. |
| `btrain handoff fix --lane a --summary "..." --actor <reviewer>` | When spec 023 FR-11 permits, records `fix-applied`, peer-approves the owner's work at the reviewed head, records the fix range and fix authors, moves `needs-review` to `fix-confirmation`, and dispatches the owner (spec 023 FR-10, FR-11, FR-13). |
| `btrain handoff confirm-fix --lane a --summary "..." --actor <owner>` | Owner confirms `fixBase..fixHead`. Moves `fix-confirmation` to `ready-for-pr` when PR flow is enabled, else to `resolved` and releases locks. Rejected while lock coverage is suspended (same rule as row 4). Only an owner outside the task’s fix authors may confirm (spec 023 FR-10, FR-12). |
| `btrain locks` | Lists all active file locks |
| `btrain locks release --path <p>` | Force-releases a specific lock after a spec 006 audited override |
| `btrain locks release-lane --lane <id>` | Releases all locks for a lane after a spec 006 audited override |
| `btrain status` | Shows per-lane breakdown when lanes enabled |
| `btrain doctor` | Checks lane files, locks.json validity, stale locks, lock overlaps |

Omit `--lane` on `claim` to use a clean idle or resolved lane. If none is available, btrain creates an overflow lane in the shared handoff directory. Existing review, repair, and file locks stay in effect. Claims reject an active match by task key or, when a key is absent, by normalized task title.

### Resolve, update, and claim authority

Designated 2026-09-09 (spec 015 Phase B steps 3 and 4; open questions Q5 and Q8 decided 2026-09-08):

- `handoff resolve` requires an active lane. Resolving an `idle` lane, or resolving a `resolved` lane again, is rejected (ledger findings 5 and L14).
- A plain `handoff resolve` from `ready-for-pr`, `pr-review`, `ready-to-merge`, or from `changes-requested` with a linked PR is rejected. A PR-flow lane terminates only through its PR outcome, `btrain pr poll --apply` after the PR merges or is closed (ledger finding 4).
- Either the owner or the reviewer may resolve an active lane that has not entered review or the PR flow and has no linked PR: `in-progress`, or `changes-requested` without a linked PR (spec 015 row 6; Q5, Option A).
- `handoff update` that changes only metadata (no `--status`, `--files`, `--owner`, or `--reviewer`) is a lane-agent action: the owner or the reviewer (spec 015 row 19). A `--status` equal to the lane's current status, without `--files`, `--owner`, or `--reviewer`, is the same metadata update (designated 2026-10-06): the lane keeps its status, locks, and repair assignment, and `--status repair-needed` on a `repair-needed` lane is not a new repair entry. `--status resolved` stays rejected on every lane; only `handoff resolve` enters `resolved`.
- `handoff claim` requires an `idle` or `resolved` lane in single-handoff mode as well as in lane mode; a claim over an active handoff is rejected (spec 015 L13).
- `handoff request-changes` is the recorded reviewer's action (spec 005 FR-8). An actor verified as someone other than the recorded reviewer is rejected, as today. With no recorded reviewer, or with no verifiable actor at all, the request is accepted with a `transition-advisory` (spec 015 L15) during the advisory window and rejected after it.
- `handoff fix` is the assigned reviewer's action from `needs-review` only, subject to spec 023 FR-11. `handoff confirm-fix` is the owner's action from `fix-confirmation` only. The owner's `handoff update --status needs-review` from `fix-confirmation` is the amend exit (spec 023 FR-10). A plain `handoff resolve` does not leave `fix-confirmation`; `handoff update --status` must not set `fix-confirmation` or move a lane to `in-progress` from it.

These rules enter spec 015 FR-5 advisory mode when the designating change merges and are enforced after the advisory window.

## Health Checks (`btrain doctor`)

When lanes are enabled, doctor validates:

- Lane handoff files exist
- `locks.json` exists and is valid JSON
- No stale locks (locks on resolved/idle lanes)
- No cross-lane lock overlaps

## Backward Compatibility

- Repos without `[lanes]` in `project.toml` work identically to before
- The original `HANDOFF.md` is preserved and still used for single-lane mode
- All existing tests (29) pass unchanged

## Proposed isolated peer decisions (026 FR-5)

**Inactive proposal.** Existing review commands and report-only runners retain
their behavior. Activation requires the matching 015 contract, executable
guards, formal checks and independently adjudicated observation trial in 026.

A configured read-only reviewer such as Cursor may return one explicit
decision over a dedicated channel for its assigned attempt. The host supplies
the reviewer identity and scope. The reviewer has no checkout, handoff or
GitHub write access. A report on stdout, a successful exit or a missing
decision leaves the lane pending. The [decision protocol](023-cross-lab-review-and-reviewer-fixes.md#proposed-isolated-decision-protocol)
defines the checks before recording a verdict.

Only an accepted approval through the ordinary peer command advances a PR
lane to `ready-for-pr`. The owner must still publish the reviewed head,
relink an existing PR when applicable and obtain the required bot reviews.
The recorded approver is the reviewer who actually decided that revision.
A transfer alone provides no approval, outage exception or merge authority.
