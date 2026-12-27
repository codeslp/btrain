------------------------------ MODULE LaneLock ------------------------------
\* Bounded model of the designated btrain lane/lock contract (spec 014
\* Phase 1). The model encodes INTENDED behavior only: transitions that the
\* designated prose forbids (final-resolve bypass, unaudited release,
\* close-without-merge to repair-needed, repair resolution without a recorded
\* human decision) do not exist here. The FR-6 harness (test/formal/) compares
\* the implementation against the same contract and ledgers the known drift.
\*
\* Actor authority is explicit: every agent-driven action takes the acting
\* agent and guards on the actor the contract designates, so the authority
\* rule is a reviewable predicate rather than an omission. Actions driven by
\* GitHub or the watchdog stay actor-free -- spec 014 abstracts those as
\* external events. peerApproved records that a non-owner reviewer approved,
\* which makes PrFlowNeedsPeerApproval checkable. lastActor records the most
\* recent canonical workflow actor (spec 006 FR-7); RepairEnter copies it
\* into repairOwner, and only that actor may clear the repair (FR-15).
\* Rescoping a repair-needed lane is a guardian or human act (FR-20) that the
\* agent pool cannot perform, so the model has no such action; the FR-6
\* harness transcription rejects it the same way. decision records the human
\* decision spec 006 FR-29 requires before a repair-needed lane may resolve:
\* a disposition (btrain repair dispose, only after the FR-18 escalation) or
\* an audited FR-2c/FR-2d override. Both are records written by humans
\* outside the agent pool, so RepairDispose and RepairOverrideGrant are
\* actor-free and change no status, lock, owner, or reviewer; they are not
\* spec 015 transition rows (FR-1 gates only those four fields).
\*
\* The evidenced reviewer-outage fallback (spec 002) adds two booleans per
\* lane, outage and fallbackAdmitted, which multiplies the reachable space:
\* the 2026-12-02 runs are 222,172,109 to 233,613,197 states generated and
\* 17,981,953 distinct, at depth 31 to 32, in 6 to 14 minutes (the reported
\* depth of the complete search varies with worker interleaving; the distinct
\* count does not). Dropping the duplicate `fallbackAdmitted` members from the
\* UNCHANGED tuples of the actions that assign it (PR #163) raised the
\* generated count by about 11 million without adding a distinct state: the
\* restored steps lead where other paths already led. That is past the
\* tla-run-tlc skill's 5-minute default, so a run of this module needs
\* --timeout 600 or more.
\*
\* Pinned to: specs/014-specula-formal-verification-pilot.md § Normative-source prerequisite
\* Pinned to: specs/002-multi-lane-handoffs.md § Lock Enforcement
\* Pinned to: specs/002-multi-lane-handoffs.md § PR-flow states and actors
\* Pinned to: specs/002-multi-lane-handoffs.md § Local peer review before GitHub bot review
\* Pinned to: specs/002-multi-lane-handoffs.md § The evidenced reviewer-outage fallback
\* Pinned to: specs/002-multi-lane-handoffs.md § `handoff resolve --final`
\* Pinned to: specs/002-multi-lane-handoffs.md § Force-release override
\* Pinned to: specs/002-multi-lane-handoffs.md § CLI Commands
\* Pinned to: specs/005-review-findings-rework-loop.md § Proposed Status Model
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-1: First-class review-return status
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-2: Reviewer findings keep the lane active
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-3: Explicit next actor after failed review
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-4: Reviewer findings are canonical
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-5: Reviewer identity is preserved
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-6: Same-lane rework loop
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-7: Clean re-handoff path
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-8: CLI support for review return
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-10: Active lock treatment
\* Pinned to: specs/005-review-findings-rework-loop.md § FR-11: Loop routing compatibility
\* Spec 005 FR-9 is deliberately NOT pinned: spec 014 excludes it as
\* conflicting prose (spec 002 v1.1.2 supersedes it in PR-flow repos).
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-2c: Explicit audited override path
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-2d: Human-confirmed override authority
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-4: `repair-needed` state
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-5: Lane-local freeze by default
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-7: Responsible actor assignment
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-15: Clearing `repair-needed`
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-18: One retry budget before human escalation
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-20: Lock retention during `repair-needed`
\* Pinned to: specs/006-workflow-resilience-and-guardian.md § FR-29: `repair-needed` transitions
\* Pinned-hash: 10cdb9f7693d7d903fbd4d4e469e2f152af04361fb6d9ea9421f5f0d6256eb75
EXTENDS Naturals, FiniteSets, TLC

\* Pilot bounds live in LaneLock.cfg (tla-author: small by design; widen only
\* after this passes): 2 lanes, 3 agents. Since spec 016 WS4 they are model
\* values so TLC can exploit their symmetry (Symm below); the harness names
\* them alpha/beta/gamma and x/y, which is the same abstraction. Doctor is the
\* spec 006 FR-2 guardian for lock resync (spec 015 row 17 "system"); it is
\* never a lane agent.
CONSTANTS Lanes, Agents, NoAgent, Doctor
ASSUME NoAgent \notin Agents /\ Doctor \notin Agents /\ Doctor # NoAgent
\* Authors(l) below represents the author-history set with one priorOwner
\* slot, which is exact only while a task can have at most two authors, i.e.
\* with three agents (AuthorSeparation keeps the reviewer outside the set).
\* Widening Agents requires a set-valued author history.
ASSUME Cardinality(Agents) <= 3
Symm == Permutations(Lanes) \union Permutations(Agents)

\* Abstract lock paths. "pa" nests under "pnested", so they conflict; "pb"
\* is disjoint (spec 002 Lock Enforcement: prefix overlap conflicts).
Paths == {"pa", "pnested", "pb"}
Conflicts(p, q) == p = q \/ {p, q} = {"pa", "pnested"}

\* Lock sets a claim or rescope may request (non-empty by construction).
FileSets == {{"pa"}, {"pnested"}, {"pb"}, {"pa", "pb"}}

Statuses == {"idle", "in-progress", "needs-review", "changes-requested",
             "fix-confirmation", "ready-for-pr", "pr-review", "ready-to-merge",
             "repair-needed", "resolved"}
ActiveStatuses == Statuses \ {"idle", "resolved"}
\* spec 006 FR-29 human decision on a repair-needed lane (see RepairResolve).
Decisions == {"none", "disposed", "override"}
PrFlowStatuses == {"ready-for-pr", "pr-review", "ready-to-merge"}
TerminalStatuses == {"idle", "resolved"}

\* FR-18 one-attempt budget: 0 = never repaired, 1 = first repair, 2 = a
\* repeat entry that exhausted the budget and escalated to a human.
MaxRepair == 2

VARIABLES
  status,      \* lane -> status string
  owner,       \* lane -> agent or NoAgent
  reviewer,    \* lane -> agent or NoAgent
  locked,      \* lane -> handoff locked-file record (SUBSET Paths)
  registry,    \* lane -> lock-registry entries (SUBSET Paths)
  uncovered,   \* lane -> TRUE after an audited force-release
  prLinked,    \* lane -> TRUE once a PR is linked
  repairCount, \* lane -> 0..MaxRepair repair entries (2 = escalated)
  peerApproved, \* lane -> TRUE after a peer reviewer approved this lane
  lastActor,   \* lane -> most recent canonical workflow actor (FR-7)
  repairOwner, \* lane -> responsible repair actor while repair-needed (FR-7/FR-15)
  approver,    \* lane -> the agent whose PeerResolve admitted the lane to the PR flow
  decision,    \* lane -> FR-29 human decision while repair-needed: none, disposed, override
  priorOwner,  \* lane -> the agent displaced by an owner reassignment this task (spec 005 FR-5 author history)
  outage,      \* lane -> TRUE while an evidenced reviewer outage authorizes the local-review fallback
  fallbackAdmitted, \* lane -> TRUE when the fallback, not a peer, admitted this lane to the PR flow
  fixAuthors   \* lane -> author of the pending fix (bounded to one outstanding range)

vars == <<status, owner, reviewer, locked, registry, uncovered, prLinked,
          repairCount, peerApproved, lastActor, repairOwner, approver, decision,
          priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* spec 005 FR-5 author history: with three agents and a reviewer distinct
\* from every author, a task never has more than two authors, so one prior
\* owner slot represents the set exactly.
Authors(l) == {owner[l], priorOwner[l]} \ {NoAgent}

\* Authority predicates (spec 002 PR-flow actors; spec 006 FR-7 responsible
\* actor). Named once so the authority rule is reviewable in one place
\* instead of being restated inside each action.
IsOwner(l, a) == a = owner[l]
IsReviewer(l, a) == a = reviewer[l]
IsLaneAgent(l, a) == a \in {owner[l], reviewer[l]}
IsRepairOwner(l, a) == a = repairOwner[l]

NoConflictWithOthers(l, fs) ==
  \A m \in Lanes \ {l} : \A p \in fs, q \in registry[m] : ~Conflicts(p, q)

Init ==
  /\ status = [l \in Lanes |-> "idle"]
  /\ owner = [l \in Lanes |-> NoAgent]
  /\ reviewer = [l \in Lanes |-> NoAgent]
  /\ locked = [l \in Lanes |-> {}]
  /\ registry = [l \in Lanes |-> {}]
  /\ uncovered = [l \in Lanes |-> FALSE]
  /\ prLinked = [l \in Lanes |-> FALSE]
  /\ repairCount = [l \in Lanes |-> 0]
  /\ peerApproved = [l \in Lanes |-> FALSE]
  /\ lastActor = [l \in Lanes |-> NoAgent]
  /\ repairOwner = [l \in Lanes |-> NoAgent]
  /\ approver = [l \in Lanes |-> NoAgent]
  /\ decision = [l \in Lanes |-> "none"]
  /\ priorOwner = [l \in Lanes |-> NoAgent]
  /\ outage = [l \in Lanes |-> FALSE]
  /\ fallbackAdmitted = [l \in Lanes |-> FALSE]
  /\ fixAuthors = [l \in Lanes |-> {}]

\* spec 002 CLI Commands: claim requires an idle or resolved lane, files,
\* exclusive locks, and a peer reviewer distinct from the owner.
Claim(l, o, r, fs) ==
  /\ status[l] \in TerminalStatuses
  /\ r # o
  /\ NoConflictWithOthers(l, fs)
  /\ status' = [status EXCEPT ![l] = "in-progress"]
  /\ owner' = [owner EXCEPT ![l] = o]
  /\ reviewer' = [reviewer EXCEPT ![l] = r]
  /\ locked' = [locked EXCEPT ![l] = fs]
  /\ registry' = [registry EXCEPT ![l] = fs]
  /\ uncovered' = [uncovered EXCEPT ![l] = FALSE]
  /\ prLinked' = [prLinked EXCEPT ![l] = FALSE]
  /\ repairCount' = [repairCount EXCEPT ![l] = 0]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ lastActor' = [lastActor EXCEPT ![l] = o]
  /\ repairOwner' = [repairOwner EXCEPT ![l] = NoAgent]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ decision' = [decision EXCEPT ![l] = "none"]
  /\ priorOwner' = [priorOwner EXCEPT ![l] = NoAgent]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {}]

\* spec 005 status model / FR-7: the owner hands off from in-progress or,
\* after rework, from changes-requested. Locks are retained.
ToNeedsReview(l, a) ==
  /\ IsOwner(l, a)
  /\ status[l] \in {"in-progress", "changes-requested"}
  /\ status' = [status EXCEPT ![l] = "needs-review"]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, repairOwner, approver, decision, priorOwner, outage,
                 fallbackAdmitted, fixAuthors>>

\* spec 005 FR-2/FR-3/FR-5/FR-10: the reviewer returns findings; the lane
\* stays active with the same owner, reviewer, and locks.
RequestChanges(l, a) ==
  /\ IsReviewer(l, a)
  /\ status[l] = "needs-review"
  /\ status' = [status EXCEPT ![l] = "changes-requested"]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  \* A reviewer that returned findings ran, so no outage stands.
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, repairOwner, decision, priorOwner, fixAuthors>>

\* spec 002 v1.1.2: peer resolve at needs-review is local approval — the
\* reviewer advances the lane to nonterminal ready-for-pr; locks retained.
PeerResolve(l, a) ==
  /\ IsReviewer(l, a)
  /\ a # owner[l]
  /\ status[l] = "needs-review"
  /\ status' = [status EXCEPT ![l] = "ready-for-pr"]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = TRUE]
  /\ approver' = [approver EXCEPT ![l] = a]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  \* The peer ran: a fallback has nothing left to stand in for.
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, repairOwner, decision, priorOwner, fixAuthors>>

\* spec 023 FR-10 ReviewerFix: a bounded other-lab fix records peer approval
\* of the owner's work at fixBase, adds the reviewer to fixAuthors, and moves
\* the lane to fix-confirmation. The model assumes FR-11 checks passed.
ReviewerFix(l, a) ==
  /\ IsReviewer(l, a)
  /\ a # owner[l]
  /\ status[l] = "needs-review"
  /\ ~uncovered[l]
  /\ status' = [status EXCEPT ![l] = "fix-confirmation"]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = TRUE]
  /\ approver' = [approver EXCEPT ![l] = a]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {a}]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, repairOwner, decision, priorOwner>>

\* spec 023 FR-10 ConfirmFix: the owner confirms fixBase..fixHead and
\* advances the lane. Peer approval and approver from ReviewerFix stay put,
\* so PrFlowNeedsPeerApproval still holds. The fix author cannot confirm.
ConfirmFix(l, a) ==
  /\ IsOwner(l, a)
  /\ status[l] = "fix-confirmation"
  /\ ~uncovered[l]
  /\ a \notin fixAuthors[l]
  /\ peerApproved[l]
  /\ approver[l] = reviewer[l]
  /\ approver[l] # owner[l]
  /\ status' = [status EXCEPT ![l] = "ready-for-pr"]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {}]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, repairOwner, approver, decision,
                 priorOwner, outage, fallbackAdmitted>>

\* spec 023 FR-10 AmendFix: the owner re-handoffs after amending past fixHead.
\* Git-derived guards (review context, diff, commit after fixHead) are
\* abstracted; the model only moves fix-confirmation back to needs-review.
AmendFix(l, a) ==
  /\ IsOwner(l, a)
  /\ status[l] = "fix-confirmation"
  /\ status' = [status EXCEPT ![l] = "needs-review"]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {}]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, repairOwner, decision, priorOwner, outage,
                 fallbackAdmitted>>

\* spec 002 PR-flow actors: the owner creates or links the PR.
LinkPr(l, a) ==
  /\ IsOwner(l, a)
  /\ (peerApproved[l] \/ outage[l])
  /\ status[l] = "ready-for-pr"
  /\ status' = [status EXCEPT ![l] = "pr-review"]
  /\ prLinked' = [prLinked EXCEPT ![l] = TRUE]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, repairCount,
                 peerApproved, repairOwner, approver, decision, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* btrain pr poll --apply outcomes (spec 002 PR-flow states, designated
\* 2026-09-09 for spec 015 rows 8-10): non-terminal outcomes apply to a
\* PR-flow status or to PR-flow changes-requested with a linked PR. clear on
\* a linked changes-requested lane advances it; waiting after ready-to-merge
\* (new head or re-requested review) returns it to pr-review.
\* "PR-flow changes-requested" is the changes-requested entered by PrFeedback,
\* where local approval still stands (peerApproved). A local RequestChanges
\* withdraws it, and the lane then re-enters the PR flow only through a new
\* PeerResolve.
PrClear(l) ==
  /\ prLinked[l]
  /\ (peerApproved[l] \/ outage[l])
  /\ status[l] \in {"pr-review", "changes-requested"}
  /\ status' = [status EXCEPT ![l] = "ready-to-merge"]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, lastActor, repairOwner, approver, decision, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* spec 015 Q1 (Option A, 2026-09-08): local approval survives GitHub
\* feedback, so peerApproved and approver are kept; the owner returns the
\* lane to pr-review directly (ReturnToPr) once the fix is pushed.
PrFeedback(l) ==
  /\ prLinked[l]
  /\ status[l] \in {"pr-review", "ready-to-merge"}
  /\ status' = [status EXCEPT ![l] = "changes-requested"]
  \* Bot feedback withdraws the local decision, fallback included.
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, approver, lastActor, repairOwner,
                 decision, priorOwner, fixAuthors>>

PrRepoll(l) ==
  /\ prLinked[l]
  /\ peerApproved[l]
  /\ status[l] \in {"ready-to-merge", "changes-requested"}
  /\ status' = [status EXCEPT ![l] = "pr-review"]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, approver, lastActor, repairOwner,
                 decision, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* spec 002 PR-flow states (row 12, Q1 Option A): the owner returns a linked
\* changes-requested lane directly to pr-review after pushing the fix.
ReturnToPr(l, a) ==
  /\ IsOwner(l, a)
  /\ prLinked[l]
  /\ peerApproved[l]
  /\ status[l] = "changes-requested"
  /\ status' = [status EXCEPT ![l] = "pr-review"]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, approver, repairOwner, decision,
                 priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* Terminal PR outcomes: merge and close-without-merge are both terminal
\* resolved plus lock release (spec 002 v1.1.2; close is NOT repair-needed).
PrTerminal(l) ==
  /\ prLinked[l]
  /\ status[l] \in PrFlowStatuses \union {"changes-requested"}
  /\ status' = [status EXCEPT ![l] = "resolved"]
  /\ locked' = [locked EXCEPT ![l] = {}]
  /\ registry' = [registry EXCEPT ![l] = {}]
  /\ prLinked' = [prLinked EXCEPT ![l] = FALSE]
  /\ uncovered' = [uncovered EXCEPT ![l] = FALSE]
  /\ repairCount' = [repairCount EXCEPT ![l] = 0]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ repairOwner' = [repairOwner EXCEPT ![l] = NoAgent]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ priorOwner' = [priorOwner EXCEPT ![l] = NoAgent]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {}]
  /\ UNCHANGED <<owner, reviewer, lastActor, decision>>

\* Terminal resolve outside the review/PR flow: the owner or reviewer
\* abandons or supersedes the lane. Terminal resolved releases locks. Once a
\* PR is linked the lane belongs to the PR flow even while GitHub feedback
\* has it in changes-requested; it then terminates only through PrTerminal
\* (spec 002 PR-flow states and actors), never by direct abandonment.
AbandonResolve(l, a) ==
  /\ IsLaneAgent(l, a)
  /\ ~prLinked[l]
  /\ status[l] \in {"in-progress", "changes-requested"}
  /\ status' = [status EXCEPT ![l] = "resolved"]
  /\ locked' = [locked EXCEPT ![l] = {}]
  /\ registry' = [registry EXCEPT ![l] = {}]
  /\ prLinked' = [prLinked EXCEPT ![l] = FALSE]
  /\ uncovered' = [uncovered EXCEPT ![l] = FALSE]
  /\ repairCount' = [repairCount EXCEPT ![l] = 0]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ repairOwner' = [repairOwner EXCEPT ![l] = NoAgent]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ priorOwner' = [priorOwner EXCEPT ![l] = NoAgent]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {}]
  /\ UNCHANGED <<owner, reviewer, decision>>

\* spec 006 FR-4/FR-20 with the spec 014 designation: repair-needed enters
\* only from an active status, for a workflow-integrity failure; locks are
\* retained. FR-18: each entry consumes budget; the second entry for the
\* same unresolved problem escalates to a human (repairCount = MaxRepair).
\* FR-7: repair responsibility goes to the most recent canonical workflow
\* actor recorded BEFORE the repair transition, never to the watchdog.
RepairEnter(l) ==
  /\ status[l] \in ActiveStatuses \ {"repair-needed", "fix-confirmation"}
  /\ lastActor[l] # NoAgent
  /\ status' = [status EXCEPT ![l] = "repair-needed"]
  /\ repairCount' = [repairCount EXCEPT
       ![l] = IF repairCount[l] >= MaxRepair THEN MaxRepair
              ELSE repairCount[l] + 1]
  /\ repairOwner' = [repairOwner EXCEPT ![l] = lastActor[l]]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 peerApproved, lastActor, approver, decision, priorOwner, fixAuthors>>

\* spec 006 FR-15 with the spec 014 designation: the responsible repair
\* actor (FR-7) clears the repair and same-lane work continues. The other
\* lane agent may not. The budget count persists so a same-problem re-entry
\* escalates.
RepairClear(l, a) ==
  /\ IsRepairOwner(l, a)
  /\ status[l] = "repair-needed"
  /\ status' = [status EXCEPT ![l] = "in-progress"]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ repairOwner' = [repairOwner EXCEPT ![l] = NoAgent]
  \* A pending FR-29 decision is void once work continues.
  /\ decision' = [decision EXCEPT ![l] = "none"]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, approver, priorOwner, fixAuthors>>

\* spec 006 FR-29 (spec 015 row 15; open questions Q3 decided 2026-09-08):
\* repair exits to resolved only as a terminal disposition backed by a
\* recorded human decision. Either a disposition record written after the
\* FR-18 escalation fired (then a lane agent carries it out) or an audited
\* FR-2c/FR-2d override (then any configured agent may present it). The
\* escalation flag alone is not a decision. Terminal release applies.
RepairDispose(l) ==
  /\ status[l] = "repair-needed"
  /\ repairCount[l] >= MaxRepair
  /\ decision[l] = "none"
  /\ decision' = [decision EXCEPT ![l] = "disposed"]
  /\ UNCHANGED <<status, owner, reviewer, locked, registry, uncovered,
                 prLinked, repairCount, peerApproved, lastActor, repairOwner,
                 approver, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* Bounded on purpose: the grant is admitted only during repair-needed and
\* only while no decision is pending, so one decision slot suffices. btrain
\* itself accepts a grant at any time and lets an override coexist with a
\* disposition; that widening is recorded in specs/tla/README.md Known gaps.
RepairOverrideGrant(l) ==
  /\ status[l] = "repair-needed"
  /\ decision[l] = "none"
  /\ decision' = [decision EXCEPT ![l] = "override"]
  /\ UNCHANGED <<status, owner, reviewer, locked, registry, uncovered,
                 prLinked, repairCount, peerApproved, lastActor, repairOwner,
                 approver, priorOwner, outage, fallbackAdmitted, fixAuthors>>

RepairResolve(l, a) ==
  /\ status[l] = "repair-needed"
  /\ \/ (decision[l] = "disposed" /\ IsLaneAgent(l, a))
     \/ (decision[l] = "override" /\ a \in Agents)
  /\ decision' = [decision EXCEPT ![l] = "none"]
  /\ status' = [status EXCEPT ![l] = "resolved"]
  /\ locked' = [locked EXCEPT ![l] = {}]
  /\ registry' = [registry EXCEPT ![l] = {}]
  /\ prLinked' = [prLinked EXCEPT ![l] = FALSE]
  /\ uncovered' = [uncovered EXCEPT ![l] = FALSE]
  /\ repairCount' = [repairCount EXCEPT ![l] = 0]
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ repairOwner' = [repairOwner EXCEPT ![l] = NoAgent]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ priorOwner' = [priorOwner EXCEPT ![l] = NoAgent]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = FALSE]
  /\ fixAuthors' = [fixAuthors EXCEPT ![l] = {}]
  /\ UNCHANGED <<owner, reviewer>>

\* spec 014 rescope designation: the owner replaces the lock set during
\* in-progress or changes-requested. During repair-needed only a guardian
\* or human may rescope (spec 006 FR-20); the agent pool has no such actor,
\* so no repair rescope exists in the model, matching the FR-6 transcription
\* (lane-lock-model.mjs rescope() rejects repair-rescope-requires-guardian).
\* The new set is non-empty, exclusive, and both records reflect it; a
\* rescope also restores coverage after a force-release.
Rescope(l, a, fs) ==
  /\ IsOwner(l, a)
  /\ status[l] \in {"in-progress", "changes-requested"}
  /\ NoConflictWithOthers(l, fs)
  /\ locked' = [locked EXCEPT ![l] = fs]
  /\ registry' = [registry EXCEPT ![l] = fs]
  /\ uncovered' = [uncovered EXCEPT ![l] = FALSE]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ UNCHANGED <<status, owner, reviewer, prLinked, repairCount,
                 peerApproved, repairOwner, approver, decision, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* spec 005 FR-5 reassignment (spec 015 row 20; Q8 Option C with swap policy
\* A-i, 2026-09-08): only the owner reassigns the owner, either lane agent
\* reassigns the reviewer, the two stay distinct, and no author of the current
\* task may become its reviewer. Available outside the PR flow and repair,
\* where the approver and repair owner are recorded identities. Ownership
\* transfer makes the new owner the responsible actor (FR-7).
Reassign(l, a, o2, r2) ==
  /\ status[l] \in {"in-progress", "needs-review", "changes-requested"}
  /\ ~prLinked[l]
  /\ <<o2, r2>> # <<owner[l], reviewer[l]>>
  /\ o2 # r2
  /\ (o2 = owner[l] \/ IsOwner(l, a))
  /\ (r2 = reviewer[l] \/ IsLaneAgent(l, a))
  /\ r2 \notin Authors(l) \union {o2}
  /\ owner' = [owner EXCEPT ![l] = o2]
  /\ reviewer' = [reviewer EXCEPT ![l] = r2]
  /\ priorOwner' = [priorOwner EXCEPT ![l] = IF o2 = owner[l] THEN priorOwner[l] ELSE owner[l]]
  \* The responsible actor stays a lane agent (LastActorIsLaneAgent): the
  \* acting agent if it still holds a role afterwards, else the new owner.
  /\ lastActor' = [lastActor EXCEPT ![l] = IF a \in {o2, r2} THEN a ELSE o2]
  /\ UNCHANGED <<status, locked, registry, uncovered, prLinked, repairCount,
                 peerApproved, repairOwner, approver, decision, outage, fallbackAdmitted, fixAuthors>>

\* Spec 005 FR-5, 023 FR-7. Policy narrows the set of eligible agents at
\* runtime. Check every structurally eligible replacement here. No agent
\* parameter or owner change is available through the system action.
SystemReassign(l, r2) ==
  /\ status[l] = "needs-review"
  /\ ~prLinked[l]
  /\ r2 # reviewer[l]
  /\ r2 \notin Authors(l) \union {owner[l]}
  /\ reviewer' = [reviewer EXCEPT ![l] = r2]
  /\ lastActor' = [lastActor EXCEPT ![l] = owner[l]]
  /\ UNCHANGED <<status, owner, priorOwner, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, repairOwner, approver, decision, outage, fallbackAdmitted, fixAuthors>>

\* spec 006 FR-2 lock/status resync with the spec 014 rescope/resync split
\* (spec 015 row 17; Q2 Option B, 2026-09-08): restore registry coverage for
\* the handoff's recorded set without changing scope. The owner may resync in
\* any active status; btrain doctor (Doctor, a system actor) only while the
\* lane is in-progress, changes-requested, or repair-needed, so a reviewer's
\* lock view stays fixed during review and the PR flow. A resync is not a
\* canonical workflow action for Doctor, so lastActor is unchanged then.
Resync(l, a) ==
  /\ status[l] \in ActiveStatuses
  /\ uncovered[l]
  /\ \/ (a = Doctor /\ status[l] \in {"in-progress", "changes-requested", "repair-needed"})
     \/ IsOwner(l, a)
  /\ NoConflictWithOthers(l, locked[l])
  /\ registry' = [registry EXCEPT ![l] = locked[l]]
  /\ uncovered' = [uncovered EXCEPT ![l] = FALSE]
  /\ lastActor' = [lastActor EXCEPT ![l] = IF a = Doctor THEN lastActor[l] ELSE a]
  /\ UNCHANGED <<status, owner, reviewer, locked, prLinked, repairCount,
                 peerApproved, repairOwner, approver, decision, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* spec 002 Force-release override + spec 006 FR-2c/FR-2d: an audited,
\* human-confirmed override suspends matching lock coverage. The handoff
\* record keeps its paths; the registry empties; the lane is flagged.
ForceRelease(l, a) ==
  /\ a \in Agents
  /\ status[l] \in ActiveStatuses
  /\ ~uncovered[l]
  /\ registry' = [registry EXCEPT ![l] = {}]
  /\ uncovered' = [uncovered EXCEPT ![l] = TRUE]
  \* An audited override is not a canonical workflow action (FR-7), so the
  \* requester does not become the responsible actor.
  /\ UNCHANGED <<status, owner, reviewer, locked, prLinked, repairCount,
                 peerApproved, lastActor, repairOwner, approver, decision, priorOwner, outage, fallbackAdmitted, fixAuthors>>

\* Agent-driven actions quantify over the acting agent; the action's own
\* guard decides whether that agent is authorized. GitHub and watchdog
\* events (PrClear, PrFeedback, PrTerminal, RepairEnter) carry no actor, and
\* neither do the FR-29 human records (RepairDispose, RepairOverrideGrant).
\* spec 002 "Local peer review before GitHub bot review", evidenced fallback:
\* btrain observed a terminal provider quota error from every configured
\* reviewer while the lane waited for review. The observation is a machine
\* record of runner exits, not an agent's claim, so the action is actor-free
\* like the GitHub and watchdog events, and it changes no status, lock, owner
\* or reviewer: it is not a spec 015 transition row.
ReviewerOutageObserved(l) ==
  /\ status[l] = "needs-review"
  /\ ~uncovered[l]
  /\ ~outage[l]
  /\ outage' = [outage EXCEPT ![l] = TRUE]
  /\ UNCHANGED <<status, owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, lastActor, repairOwner, approver,
                 decision, priorOwner, fallbackAdmitted, fixAuthors>>

\* The window closes, or a reviewer runs again. Authorization returns to
\* normal peer review: a lane already in the PR flow on the fallback alone
\* can take no further gated step (LinkPr, PrClear).
OutageExpire(l) ==
  /\ outage[l]
  /\ outage' = [outage EXCEPT ![l] = FALSE]
  /\ UNCHANGED <<status, owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, peerApproved, lastActor, repairOwner, approver,
                 decision, priorOwner, fallbackAdmitted, fixAuthors>>

\* The evidenced fallback entry into the PR flow. The owner takes the step,
\* and only while the observed outage stands: no peer approval is recorded,
\* so approver stays NoAgent and every later gated step reads the outage
\* again. A lane uncovered by a force-release is excluded, as in PeerResolve.
FallbackResolve(l, a) ==
  /\ IsOwner(l, a)
  /\ status[l] = "needs-review"
  /\ outage[l]
  /\ ~uncovered[l]
  /\ status' = [status EXCEPT ![l] = "ready-for-pr"]
  /\ lastActor' = [lastActor EXCEPT ![l] = a]
  /\ fallbackAdmitted' = [fallbackAdmitted EXCEPT ![l] = TRUE]
  \* The fallback is the whole authorization. An approval recorded before an
  \* earlier round left the PR flow is not revived by it, which is how the
  \* implementation's decision fold reads the log (local_review.mjs:
  \* any non-PR status snapshot withdraws the decision).
  /\ peerApproved' = [peerApproved EXCEPT ![l] = FALSE]
  /\ approver' = [approver EXCEPT ![l] = NoAgent]
  /\ UNCHANGED <<owner, reviewer, locked, registry, uncovered, prLinked,
                 repairCount, repairOwner, decision, priorOwner, outage, fixAuthors>>

Next ==
  \/ \E l \in Lanes : \E o \in Agents, r \in Agents, fs \in FileSets : Claim(l, o, r, fs)
  \/ \E l \in Lanes : \E a \in Agents : ToNeedsReview(l, a)
  \/ \E l \in Lanes : \E a \in Agents : RequestChanges(l, a)
  \/ \E l \in Lanes : \E a \in Agents : PeerResolve(l, a)
  \/ \E l \in Lanes : \E a \in Agents : ReviewerFix(l, a)
  \/ \E l \in Lanes : \E a \in Agents : ConfirmFix(l, a)
  \/ \E l \in Lanes : \E a \in Agents : AmendFix(l, a)
  \/ \E l \in Lanes : ReviewerOutageObserved(l)
  \/ \E l \in Lanes : OutageExpire(l)
  \/ \E l \in Lanes : \E a \in Agents : FallbackResolve(l, a)
  \/ \E l \in Lanes : \E a \in Agents : LinkPr(l, a)
  \/ \E l \in Lanes : PrClear(l)
  \/ \E l \in Lanes : PrFeedback(l)
  \/ \E l \in Lanes : PrRepoll(l)
  \/ \E l \in Lanes : \E a \in Agents : ReturnToPr(l, a)
  \/ \E l \in Lanes : PrTerminal(l)
  \/ \E l \in Lanes : \E a \in Agents : AbandonResolve(l, a)
  \/ \E l \in Lanes : RepairEnter(l)
  \/ \E l \in Lanes : \E a \in Agents : RepairClear(l, a)
  \/ \E l \in Lanes : RepairDispose(l)
  \/ \E l \in Lanes : RepairOverrideGrant(l)
  \/ \E l \in Lanes : \E a \in Agents : RepairResolve(l, a)
  \/ \E l \in Lanes : \E a \in Agents, fs \in FileSets : Rescope(l, a, fs)
  \/ \E l \in Lanes : \E a \in Agents, o2 \in Agents, r2 \in Agents : Reassign(l, a, o2, r2)
  \/ \E l \in Lanes : \E r2 \in Agents : SystemReassign(l, r2)
  \/ \E l \in Lanes : \E a \in Agents \union {Doctor} : Resync(l, a)
  \/ \E l \in Lanes : \E a \in Agents : ForceRelease(l, a)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Invariants. Each name maps to designated prose (see the mapping table in
\* specs/tla/README.md).

TypeOK ==
  /\ status \in [Lanes -> Statuses]
  /\ owner \in [Lanes -> Agents \union {NoAgent}]
  /\ reviewer \in [Lanes -> Agents \union {NoAgent}]
  /\ locked \in [Lanes -> SUBSET Paths]
  /\ registry \in [Lanes -> SUBSET Paths]
  /\ uncovered \in [Lanes -> BOOLEAN]
  /\ prLinked \in [Lanes -> BOOLEAN]
  /\ repairCount \in [Lanes -> 0..MaxRepair]
  /\ peerApproved \in [Lanes -> BOOLEAN]
  /\ lastActor \in [Lanes -> Agents \union {NoAgent}]
  /\ repairOwner \in [Lanes -> Agents \union {NoAgent}]
  /\ approver \in [Lanes -> Agents \union {NoAgent}]
  /\ decision \in [Lanes -> Decisions]
  /\ priorOwner \in [Lanes -> Agents \union {NoAgent}]
  /\ outage \in [Lanes -> BOOLEAN]
  /\ fallbackAdmitted \in [Lanes -> BOOLEAN]
  /\ fixAuthors \in [Lanes -> SUBSET Agents]

\* spec 002 Lock Enforcement: no two lanes hold conflicting paths.
Exclusivity ==
  \A l1 \in Lanes : \A l2 \in Lanes \ {l1} :
    \A p \in registry[l1], q \in registry[l2] : ~Conflicts(p, q)

\* spec 002/014: an active lane's registry matches its handoff record,
\* except after a verified audited force-release.
CoverageForActive ==
  \A l \in Lanes :
    (status[l] \in ActiveStatuses /\ ~uncovered[l]) => registry[l] = locked[l]

\* spec 002 v1.1.2: terminal resolved (and idle) hold no registry locks.
TerminalClean ==
  \A l \in Lanes : status[l] \in TerminalStatuses => registry[l] = {}

\* Pilot scope: owner and reviewer separation on active lanes.
ReviewerSeparation ==
  \A l \in Lanes :
    status[l] \in ActiveStatuses =>
      (owner[l] \in Agents /\ reviewer[l] \in Agents /\ reviewer[l] # owner[l])

\* spec 002 v1.1.2 review routing with the evidenced fallback: a lane sits in
\* the PR flow on one of exactly two authorizations. Either the assigned
\* reviewer approved it (PeerResolve, reviewer distinct from the owner), or an
\* observed reviewer outage authorized the owner's FallbackResolve, which
\* records no approval at all. Nothing else admits a lane to the PR flow.
PrFlowNeedsPeerApproval ==
  \A l \in Lanes :
    status[l] \in PrFlowStatuses =>
      \/ /\ peerApproved[l]
         /\ approver[l] = reviewer[l]
         /\ approver[l] # owner[l]
      \/ /\ fallbackAdmitted[l]
         /\ ~peerApproved[l]
         /\ approver[l] = NoAgent

\* The fallback exists only where its evidence applies: a lane waiting for
\* review, or one it admitted to the PR flow. Every other step clears it.
OutageOnlyWhileAuthorized ==
  \A l \in Lanes :
    /\ outage[l] => status[l] \in PrFlowStatuses \union {"needs-review"}
    /\ fallbackAdmitted[l] => status[l] \in PrFlowStatuses

\* A peer approval and a fallback admission are never both recorded: the
\* fallback exists only where no reviewer could run.
FallbackIsNotPeerApproval ==
  \A l \in Lanes : ~(fallbackAdmitted[l] /\ peerApproved[l])

\* GitHub feedback reaches a fallback-admitted lane. PR #163: PrFeedback
\* assigned fallbackAdmitted' = FALSE and *also* listed fallbackAdmitted in its
\* UNCHANGED tuple, which left the action enabled only where the fallback was
\* already clear -- so the one lane that most needs its authorization withdrawn,
\* the lane the fallback itself admitted to the PR flow, was the one the bots
\* could not send work back on. The reduced witness failed immediately after
\* FallbackResolve and LinkPr. This invariant pins the repair: wherever the
\* fallback holds a linked lane in the PR flow, the feedback step is available.
FeedbackEnabledOnFallbackPr ==
  \A l \in Lanes :
    (fallbackAdmitted[l] /\ prLinked[l] /\ status[l] \in {"pr-review", "ready-to-merge"})
      => ENABLED PrFeedback(l)

\* Active lanes require file locks (patchHandoff guard, designated).
ActiveHasLocks ==
  \A l \in Lanes : status[l] \in ActiveStatuses => locked[l] # {}

\* spec 002 v1.1.2 PR-flow retention: locks held through the PR states.
PrFlowRetention ==
  \A l \in Lanes :
    status[l] \in PrFlowStatuses =>
      (locked[l] # {} /\ (~uncovered[l] => registry[l] = locked[l]))

\* spec 006 FR-18 via FR-29: the MaxRepair guard sits on RepairDispose (a
\* disposition needs the exhausted budget; the override exit does not).
\* Every terminal transition resets the count, so every reachable terminal
\* lane has repairCount 0; this invariant pins the count's bounds after
\* resets, while DispositionAfterEscalation pins the guard itself.
RepairBudgetBounded ==
  \A l \in Lanes : status[l] \in TerminalStatuses => repairCount[l] = 0

\* spec 006 FR-7: a repair-needed lane always has a responsible actor, and
\* that actor is one of the lane's agents (the canonical actors are the
\* owner and reviewer; GitHub, the watchdog, and override requesters never
\* become responsible). Outside repair no actor is assigned.
RepairOwnerAssigned ==
  \A l \in Lanes :
    IF status[l] = "repair-needed"
      THEN repairOwner[l] \in {owner[l], reviewer[l]}
      ELSE repairOwner[l] = NoAgent

\* spec 002 PR-flow states and actors: once a PR is linked, the lane stays
\* active until a GitHub outcome (PrTerminal) or a decision-backed repair
\* exit (RepairResolve) terminates it and clears the link. No plain
\* agent resolve may abandon a linked lane, so a linked lane is never found in
\* a terminal status. (A linked lane may pass through repair-needed and back:
\* workflow-integrity repair does not unlink the PR.)
LinkedLaneStaysActive ==
  \A l \in Lanes : prLinked[l] => status[l] \in ActiveStatuses

\* spec 006 FR-29: a human decision exists only while the lane is in
\* repair-needed; clearing or resolving the repair voids it.
DecisionOnlyDuringRepair ==
  \A l \in Lanes : decision[l] # "none" => status[l] = "repair-needed"

\* spec 006 FR-29: a disposition is recorded only after the FR-18 escalation
\* fired. The override path carries its own human confirmation and needs no
\* escalation.
DispositionAfterEscalation ==
  \A l \in Lanes : decision[l] = "disposed" => repairCount[l] >= MaxRepair

\* spec 005 FR-5 with swap policy A-i (Q8): no author of the current task is
\* its reviewer, in one step or through a sequence of reassignments.
AuthorSeparation ==
  \A l \in Lanes :
    status[l] \in ActiveStatuses => reviewer[l] \notin Authors(l)

\* The confirming actor must be the owner and cannot be a fix author.
\* A subsequent owner change is not itself a confirmation.
FixSeparation ==
  \A l \in Lanes :
    IF status[l] = "fix-confirmation"
      THEN /\ fixAuthors[l] = {reviewer[l]}
           /\ owner[l] \notin fixAuthors[l]
      ELSE fixAuthors[l] = {}

ConfirmationByOwner ==
  [][\A l \in Lanes :
       (status[l] = "fix-confirmation" /\ status'[l] = "ready-for-pr")
         => /\ lastActor'[l] = owner[l]
            /\ lastActor'[l] \notin fixAuthors[l]]_vars

\* spec 002 PR-flow states: pr-review and ready-to-merge always carry a
\* linked PR (ReturnToPr, PrRepoll, and PrClear require it).
PrReviewIsLinked ==
  \A l \in Lanes :
    status[l] \in {"pr-review", "ready-to-merge"} => prLinked[l]

-----------------------------------------------------------------------------
\* Action properties (checked as PROPERTY in LaneLock.cfg). State invariants
\* cannot see a guard that was removed when every terminal action also resets
\* the fields it reads, so these constrain the transitions themselves.

\* spec 006 FR-29: a repair-needed lane may only become resolved when a human
\* decision was recorded before the step, and a disposition (as opposed to an
\* override) only after the FR-18 escalation budget was exhausted.
RepairResolveNeedsDecision ==
  [][\A l \in Lanes :
       (status[l] = "repair-needed" /\ status'[l] = "resolved")
         => /\ decision[l] # "none"
            /\ (decision[l] = "disposed" => repairCount[l] >= MaxRepair)]_vars

\* spec 006 FR-15: only the responsible repair actor clears repair-needed;
\* the actor who cleared is the recorded lastActor after the step.
RepairClearByResponsibleActor ==
  [][\A l \in Lanes :
       (status[l] = "repair-needed" /\ status'[l] = "in-progress")
         => lastActor'[l] = repairOwner[l]]_vars

\* spec 006 FR-7: entering repair assigns the most recent canonical actor.
RepairEnterAssignsLastActor ==
  [][\A l \in Lanes :
       (status[l] # "repair-needed" /\ status'[l] = "repair-needed")
         => repairOwner'[l] = lastActor[l]]_vars

\* spec 002 v1.1.2 with the evidenced fallback and spec 023 ConfirmFix:
\* entry into ready-for-pr happens from needs-review (PeerResolve or
\* FallbackResolve) or from fix-confirmation after ReviewerFix recorded the
\* reviewer as approver. ConfirmFix leaves peerApproved and approver alone.
PrFlowEntryByReviewer ==
  [][\A l \in Lanes :
       (status[l] # "ready-for-pr" /\ status'[l] = "ready-for-pr")
         => \/ /\ status[l] = "needs-review"
               /\ \/ /\ approver'[l] = reviewer[l]
                     /\ approver'[l] # owner[l]
                  \/ /\ outage[l]
                     /\ approver'[l] = NoAgent
                     /\ lastActor'[l] = owner[l]
            \/ /\ status[l] = "fix-confirmation"
               /\ peerApproved[l]
               /\ approver[l] = reviewer[l]
               /\ approver[l] # owner[l]
               /\ approver'[l] = approver[l]]_vars

\* The fallback is rechecked at the step, not carried from the entry: linking
\* a PR needs a live authorization at the moment it happens.
LinkNeedsLiveAuthorization ==
  [][\A l \in Lanes :
       (status[l] = "ready-for-pr" /\ status'[l] = "pr-review")
         => (peerApproved[l] \/ outage[l])]_vars

\* spec 005 FR-5: an owner change on an active lane happens only in
\* in-progress, needs-review, or unlinked changes-requested (Reassign); the
\* PR flow and repair keep their recorded identities.
\* (the unlinked requirement applies to all three statuses).
OwnerChangesOnlyByReassign ==
  [][\A l \in Lanes :
       (status[l] \in ActiveStatuses /\ owner'[l] # owner[l])
         => /\ status[l] \in {"in-progress", "needs-review", "changes-requested"}
            /\ ~prLinked[l]
            /\ status'[l] = status[l]]_vars

\* Every active lane records a canonical actor, and it is a lane agent.
LastActorIsLaneAgent ==
  \A l \in Lanes :
    status[l] \in ActiveStatuses => lastActor[l] \in {owner[l], reviewer[l]}

=============================================================================
