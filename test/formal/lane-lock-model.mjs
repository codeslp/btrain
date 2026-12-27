// Executable transcription of the designated lane/lock contract for the
// spec 014 FR-6 validation harness.
//
// Contract sources (spec 014 v0.1.9, Exact normative ranges):
//   - spec 002 v1.1.2: Lock Enforcement, PR-flow states and actors,
//     Force-release override, CLI Commands.
//   - spec 005 v0.1.0: Proposed Status Model, FR-1..FR-8, FR-10, FR-11
//     (FR-9 excluded as conflicting prose; spec 002 supersedes it).
//   - spec 023 FR-10..FR-13: fix-confirmation, ReviewerFix, ConfirmFix,
//     AmendFix, fixAuthors, FixSeparation (LaneLock mirror).
//   - spec 006 v0.1.0: FR-2c, FR-2d, FR-4, FR-5, FR-7, FR-15, FR-18, FR-20,
//     and FR-29 (repair-needed entry authority and the two terminal exits;
//     spec 016 WS3).
//
// The model encodes the CONTRACT, not the implementation. Where the
// implementation is designated as drift, `mode: "implementation"` mirrors the
// drifted behavior instead, so the harness can hunt for undesignated
// divergences without tripping on the known ones.

// The three formerly designated drifts (close-without-merge to
// repair-needed, unaudited release-lane, --final review bypass) were
// repaired in the drift-repair lane: the implementation now matches the
// contract on all three, witnessed by the passing regression tests in the
// harness. No designated drift remains; a reappearance fails as an unknown
// divergence.
export const KNOWN_DRIFTS = Object.freeze({})

const PR_FLOW_STATUSES = new Set(["ready-for-pr", "pr-review", "ready-to-merge"])
const ACTIVE_STATUSES = new Set([
  "in-progress",
  "needs-review",
  "changes-requested",
  "fix-confirmation",
  "ready-for-pr",
  "pr-review",
  "ready-to-merge",
  "repair-needed",
])

function normalizePath(p) {
  return String(p).trim()
}

// spec 002 Lock Enforcement: a lock covers the exact path and everything
// under it; two paths conflict when either is a prefix directory of the other.
export function pathsConflict(a, b) {
  const aDir = a.endsWith("/") ? a : a + "/"
  const bDir = b.endsWith("/") ? b : b + "/"
  return a === b || a.startsWith(bDir) || b.startsWith(aDir)
}

function emptyLane() {
  return {
    status: "idle",
    owner: "",
    reviewer: "",
    lockedFiles: [],
    prNumber: "",
    // Whether a handoff file exists for the lane. patchHandoff crashes on a
    // never-claimed lane, so the implementation mirror needs this.
    fileExists: false,
    // FR-18 tracking: the reasons of the task's repair-needed entries since
    // the last claim (the implementation counts entries per reason) and
    // whether the current repair expects human escalation (a same-reason
    // re-entry).
    repairReasonsSeen: [],
    escalationExpected: false,
    // Canonical reason code carried by the lane (spec 005/006 taxonomies).
    reasonCode: "",
    // spec 006 FR-7: repair responsibility goes to the most recent canonical
    // workflow actor recorded BEFORE the repair transition.
    repairOwner: "",
    lastActor: "",
    // spec 006 FR-29: a human disposition (`btrain repair dispose`) recorded
    // for the current repair after the FR-18 escalation fired. The harness
    // never grants overrides, so the override exit is not modeled here.
    disposition: false,
    // spec 002 PR-flow states: TRUE while the lane sits in the
    // changes-requested that `pr poll --apply` feedback entered (the
    // implementation reads the originating workflow event). A local
    // request-changes or any other status change clears it.
    prFeedbackEntered: false,
    // spec 005 FR-5 author history (spec 015 Q8): every agent that has owned
    // the current task. A fresh claim starts a new history.
    authors: [],
    // spec 002 Force-release override: TRUE while registry coverage for an
    // active lane is suspended (registry emptied outside a claim or rescope).
    // Only the contract coverage invariant reads it; a re-acquire or a
    // rescope to a new set leaves it set, so doctorRepair reads the registry.
    uncovered: false,
    // spec 002 "The evidenced reviewer-outage fallback" (LaneLock
    // fallbackAdmitted): TRUE while the fallback, not a peer, admitted this
    // lane to the PR flow. It is not an approval, so a later peer round or
    // bot feedback clears it.
    fallbackAdmitted: false,
    // spec 002 "Local peer review before a PR": TRUE while a recorded peer
    // approval of this claim stands — the reviewer's own resolve of a
    // needs-review lane into ready-for-pr. It is what authorizes `--pr`, so
    // an owner's advisory resolve never sets it, and anything that withdraws
    // approval in the implementation's decision fold (a claim, a change
    // request, a repair, any non-PR status, a PR-feedback entry, a terminal
    // resolve) clears it.
    localApproved: false,
    // spec 023 FR-13: reviewers who applied a fix on this task (not author history).
    fixAuthors: [],
    fixApprover: "",
  }
}

export class LaneLockModel {
  constructor({ lanes, agents, prFlowEnabled = true, mode = "contract" }) {
    this.mode = mode
    this.agents = [...agents]
    this.prFlowEnabled = prFlowEnabled
    this.lanes = new Map(lanes.map((id) => [id, emptyLane()]))
    // registry: [{ path, lane }] — mirrors .btrain/locks.json
    this.registry = []
  }

  lane(id) {
    return this.lanes.get(id)
  }

  registryPaths(laneId) {
    return this.registry
      .filter((l) => l.lane === laneId)
      .map((l) => l.path)
      .sort()
  }

  #reject(reason) {
    return { ok: false, reason }
  }

  #accept() {
    return { ok: true }
  }

  #conflicts(laneId, files) {
    return this.registry.some(
      (lock) => lock.lane !== laneId && files.some((f) => pathsConflict(f, lock.path)),
    )
  }

  #setRegistry(laneId, files) {
    this.registry = this.registry.filter((l) => l.lane !== laneId)
    for (const f of files) this.registry.push({ path: f, lane: laneId })
  }

  #releaseRegistry(laneId) {
    this.registry = this.registry.filter((l) => l.lane !== laneId)
  }

  // In implementation mode the handoff locked-file record and the registry
  // can drift apart (unaudited release). patchHandoff rejects active-status
  // updates while they disagree; requestChanges and peer resolve re-acquire.
  // doctorRepair reads the same disagreement in both modes.
  #coverageMismatch(laneId) {
    const s = this.lane(laneId)
    const expected = JSON.stringify([...s.lockedFiles].sort())
    return ACTIVE_STATUSES.has(s.status) && expected !== JSON.stringify(this.registryPaths(laneId))
  }

  #reacquireFromHandoff(laneId) {
    const s = this.lane(laneId)
    if (this.#conflicts(laneId, s.lockedFiles)) return false
    this.#setRegistry(laneId, s.lockedFiles)
    return true
  }

  // Shared effects of an accepted status update: reason-code taxonomy
  // (cleared on non-reason statuses), FR-7 repair-owner assignment (the most
  // recent canonical actor BEFORE the repair transition), and the canonical
  // actor record itself.
  #applyUpdateEffects(s, status, actor, reason) {
    if (status === "repair-needed") {
      s.reasonCode = reason || "invalid-handoff"
      // A reason-only rewrite preserves the actor assigned at entry.
      s.repairOwner ||= s.lastActor || s.owner || actor
    } else {
      s.reasonCode = ""
      s.repairOwner = ""
      if (status === "in-progress") s.escalationExpected = false
      // A pending FR-29 disposition is void once the repair is cleared.
      s.disposition = false
    }
    s.prFeedbackEntered = false
    s.fallbackAdmitted = false
    // A status snapshot outside the PR flow withdraws an approval in the
    // implementation's decision fold; a move inside it does not.
    if (!PR_FLOW_STATUSES.has(status)) {
      s.localApproved = false
      s.fixApprover = ""
    }
    s.lastActor = actor
  }

  // spec 006 FR-18 (spec 015 Q4, Option A): one repair-needed entry against
  // the task's reason memory, as resolveRepairAssignment counts entries since
  // the last claim (countRepairEntries). The entry escalates to a human when
  // an earlier entry of the task had the same reason; the first entry for a
  // reason starts its count. The entry also starts a new repair, so an
  // earlier repair's FR-29 disposition no longer counts (hasRepairDisposition
  // reads only dispositions recorded after the latest entry). `update` in
  // both modes and `doctorRepair` record their entries here; a same-status
  // write is no entry in either mode.
  #recordRepairEntry(s, reason) {
    s.disposition = false
    s.escalationExpected = s.repairReasonsSeen.includes(reason)
    if (!s.escalationExpected) s.repairReasonsSeen = [...s.repairReasonsSeen, reason]
  }

  // Mirrors inferPeerReviewer after spec 015 FR-9 (spec 016 WS3): a current
  // reviewer distinct from the owner is kept regardless of who acts; only a
  // missing reviewer, or one equal to the owner, is re-inferred as the first
  // configured agent that differs from the owner.
  #reassignReviewer(s, actor) {
    const owner = s.owner || actor
    if (s.reviewer && s.reviewer !== owner) return
    s.reviewer = this.agents.find((a) => a && a !== owner) || ""
  }

  // spec 002 CLI Commands: claim requires an idle or resolved lane, files,
  // and exclusive locks. A reviewer equal to the owner is not designated as
  // invalid: btrain resolves a distinct peer (inferPeerReviewer), so the
  // model mirrors that reassignment in both modes.
  claim({ lane, owner, reviewer, files }) {
    const s = this.lane(lane)
    if (!["idle", "resolved"].includes(s.status)) return this.#reject("lane-not-claimable")
    const normalized = files.map(normalizePath).filter(Boolean)
    if (normalized.length === 0) return this.#reject("files-required")
    if (this.#conflicts(lane, normalized)) return this.#reject("lock-conflict")
    const effectiveReviewer =
      reviewer && reviewer !== owner ? reviewer : this.agents.find((a) => a !== owner) || ""
    if (!effectiveReviewer) return this.#reject("no-distinct-reviewer")
    Object.assign(s, {
      status: "in-progress",
      owner,
      reviewer: effectiveReviewer,
      lockedFiles: [...normalized].sort(),
      prNumber: "",
      fileExists: true,
      // spec 006 FR-18 (spec 015 Q4, Option A, designated 2026-09-09): the
      // budget belongs to the task, so a fresh claim starts a new reason
      // memory; the implementation counts entries after the last claim.
      repairReasonsSeen: [],
      escalationExpected: false,
      reasonCode: "",
      repairOwner: "",
      lastActor: owner,
      disposition: false,
      prFeedbackEntered: false,
      authors: [owner],
      uncovered: false,
      fallbackAdmitted: false,
      localApproved: false,
      fixAuthors: [],
      fixApprover: "",
    })
    this.#setRegistry(lane, normalized)
    return this.#accept()
  }

  // spec 005 FR-5 reassignment (spec 015 row 20; Q8 Option C with swap policy
  // A-i, designated 2026-09-09). Contract: only in in-progress, needs-review,
  // or changes-requested without a linked PR; the owner reassigns the owner;
  // either lane agent reassigns the reviewer; roles stay distinct; no author
  // of the task becomes its reviewer. Ownership transfer makes the new owner
  // the responsible actor. Both modes enforce the same reassignment guards.
  reassign({ lane, actor, owner, reviewer }) {
    const s = this.lane(lane)
    if (this.mode === "implementation" && !s.fileExists) return this.#reject("no-handoff-file")
    // Both modes enforce all of L10 (ledger entries 13 and 16).
    // Idle and resolved lanes need a new claim before reassignment.
    if (s.status === "idle") return this.#reject("reassign-from-idle")
    if (s.status === "resolved") return this.#reject("resolved-via-update-forbidden")
    const newOwner = owner ?? s.owner
    const newReviewer = reviewer ?? s.reviewer
    const ownerChanged = newOwner !== s.owner
    const reviewerChanged = newReviewer !== s.reviewer
    if (!["in-progress", "needs-review", "changes-requested"].includes(s.status) || s.prNumber) {
      return this.#reject("reassign-from-invalid-status")
    }
    if (ownerChanged && actor !== s.owner) return this.#reject("reassign-owner-requires-owner")
    if (!ownerChanged && ![s.owner, s.reviewer].includes(actor)) return this.#reject("reassign-requires-lane-agent")
    if (reviewerChanged && ![s.owner, s.reviewer].includes(actor)) return this.#reject("reassign-requires-lane-agent")
    if (newOwner === newReviewer) return this.#reject("reassign-roles-not-distinct")
    if (reviewerChanged && [...s.authors, newOwner].includes(newReviewer)) return this.#reject("reassign-reviewer-is-author")
    s.owner = newOwner
    s.reviewer = newReviewer
    if (ownerChanged && !s.authors.includes(newOwner)) s.authors = [...s.authors, newOwner]
    s.lastActor = ownerChanged ? newOwner : [newOwner, newReviewer].includes(actor) ? actor : newOwner
    s.fileExists = true
    return this.#accept()
  }

  // SystemReassign has no caller-supplied actor or replacement owner.
  // Its guards apply even while legacy human reassignment is advisory.
  systemReassign({ lane, reviewer }) {
    const s = this.lane(lane)
    if (s.status !== "needs-review" || s.prNumber) return this.#reject("reassign-from-invalid-status")
    if (!this.agents.includes(reviewer) || reviewer === s.reviewer) return this.#reject("invalid-replacement")
    if (reviewer === s.owner || s.authors.includes(reviewer)) return this.#reject("reassign-reviewer-is-author")
    s.reviewer = reviewer
    s.lastActor = s.owner
    return this.#accept()
  }

  // spec 015 row 19 (spec 002 update authority, designated 2026-09-09): an
  // update with none of --status, --files, --owner, or --reviewer changes only
  // metadata, in any status, `resolved` included. Contract: a lane agent acts;
  // L12 requires a lane agent even for a note on an idle lane. Status, locks, reason, repair records, and PR
  // provenance are unchanged, but the update is a recorded workflow event, so
  // its actor becomes the spec 006 FR-7 canonical actor. Implementation
  // mirror: patchHandoff keeps the current status and reruns its lock guards,
  // so an active lane must still be covered and hold its locked files
  // (re-acquired), and an inactive lane drops both lock records.
  metadata({ lane, actor }) {
    const s = this.lane(lane)
    if (actor !== s.owner && actor !== s.reviewer) return this.#reject("metadata-update-requires-lane-agent")
    if (this.mode === "implementation") {
      if (!s.fileExists) return this.#reject("no-handoff-file")
      if (ACTIVE_STATUSES.has(s.status)) {
        if (this.#coverageMismatch(lane)) return this.#reject("lock-state-mismatch")
        if (s.lockedFiles.length === 0) return this.#reject("active-status-needs-locks")
        if (this.#conflicts(lane, s.lockedFiles)) return this.#reject("lock-conflict")
        this.#setRegistry(lane, s.lockedFiles)
      } else {
        s.lockedFiles = []
        this.#releaseRegistry(lane)
      }
    }
    s.lastActor = actor
    return this.#accept()
  }

  // Registry loss outside btrain (or an audited force-release): the handoff
  // keeps its paths, the registry entry disappears, coverage is suspended.
  dropRegistry({ lane }) {
    const s = this.lane(lane)
    this.#releaseRegistry(lane)
    if (ACTIVE_STATUSES.has(s.status) && s.lockedFiles.length > 0) s.uncovered = true
    return this.#accept()
  }

  // A status an older btrain left in a handoff file, with no command behind
  // it: spec 023 WS3 retired L4's PR-flow target slices, so a witness that
  // needs such a lane states it instead of building it. Fixtures only; the
  // generator never draws this.
  seedStatus({ lane, status }) {
    this.lane(lane).status = status
    return this.#accept()
  }

  // spec 006 FR-2 lock/status resync with the spec 014 rescope/resync split
  // (spec 015 row 17; Q2 Option B): `btrain doctor --repair` restores
  // coverage for the handoff's recorded set only while the lane is
  // in-progress, changes-requested, or repair-needed, and only when no other
  // lane holds a lock that overlaps the set (row 17's guard; the doctor catches
  // the acquireLocks conflict error). In needs-review and the PR flow it leaves
  // coverage to the owner. A lane left without locks fails the
  // active-without-locks integrity check, and the doctor writes repair-needed
  // (spec 015 row 13 via watchdog-repair, spec 006 FR-4, FR-7, FR-18, reason
  // lock-mismatch). Like the real doctor (buildLaneLockState and
  // analyzeLaneIntegrity's lockCount check), it reads coverage from the
  // registry, not from the `uncovered` flag: a re-acquire or a rescope to a
  // new set restores coverage without clearing the flag.
  doctorRepair() {
    for (const [lane, s] of this.lanes) {
      if (!ACTIVE_STATUSES.has(s.status)) continue
      // spec 006 FR-29 / spec 023: fix-confirmation does not enter repair-needed.
      if (s.status === "fix-confirmation") continue
      const resyncPermitted = ["in-progress", "changes-requested", "repair-needed"].includes(s.status)
      if (
        this.#coverageMismatch(lane)
        && resyncPermitted
        && s.lockedFiles.length > 0
        && !this.#conflicts(lane, s.lockedFiles)
      ) {
        this.#setRegistry(lane, s.lockedFiles)
        s.uncovered = false
        continue
      }
      // The integrity check repairs only an active lane that holds no
      // registry entry.
      if (this.registryPaths(lane).length > 0) continue
      const reason = "lock-mismatch"
      if (s.status !== "repair-needed") {
        this.#recordRepairEntry(s, reason)
        s.status = "repair-needed"
        s.repairOwner = s.lastActor || s.owner
        s.prFeedbackEntered = false
      } else if (this.mode === "contract") {
        // A failed resync of a lane already repair-needed is guardian
        // intervention that still cannot restore a healthy state, so spec
        // 006 FR-18 escalates to a human (spec 015 row 13: the watchdog
        // re-write computes the escalation; designated 2026-10-07). It is
        // still no entry (FR-29), so the repair owner and disposition stay.
        s.escalationExpected = true
      }
      // Implementation mirror: the doctor's re-write keeps the recorded
      // repair owner, escalation, and disposition (core.mjs repairMetadata).
      s.reasonCode = reason
    }
    return this.#accept()
  }

  // spec 006 FR-29: `btrain repair dispose --lane <id> --confirmed-by <human>`
  // records the terminal disposition of an escalated repair. It is a record,
  // not a transition: no status, lock, owner, or reviewer changes. Both modes
  // share the guard because the command was written to the contract in the
  // same lane (spec 016 WS3); a divergence here is a regression.
  dispose({ lane }) {
    const s = this.lane(lane)
    if (s.status !== "repair-needed") return this.#reject("dispose-requires-repair-needed")
    if (!s.escalationExpected) return this.#reject("dispose-requires-escalation")
    if (s.disposition) return this.#reject("dispose-already-recorded")
    s.disposition = true
    return this.#accept()
  }

  // spec 002 PR-flow states and actors + spec 005 FR-7 / FR-11.
  update({ lane, actor, status, pr, reason, repeatRoles, commitAfterFixHead }) {
    const s = this.lane(lane)
    // Linked re-review witness only. A genuine reassignment is forbidden.
    if (repeatRoles) {
      const identities = [s.owner, s.reviewer, ...s.authors]
      if (!identities.every(name => typeof name === "string" && name.trim() && name === name.trim())
          || typeof s.prNumber !== "string" || !/^[1-9][0-9]*$/.test(s.prNumber)
          || !["in-progress", "changes-requested"].includes(s.status)
          || status !== "needs-review" || actor !== s.owner
          || !s.authors.some(name => name.toLowerCase() === s.owner.toLowerCase())
          || s.authors.some(name => name.toLowerCase() === s.reviewer.toLowerCase())
          || (repeatRoles.owner !== undefined && repeatRoles.owner !== s.owner)
          || (repeatRoles.reviewer !== undefined && repeatRoles.reviewer !== s.reviewer)) {
        return this.#reject("invalid-linked-review-repeat")
      }
    }
    if (status === "resolved") return this.#reject("resolved-via-update-forbidden")
    if (status === "fix-confirmation") return this.#reject("use-reviewer-fix")
    if (s.status === "fix-confirmation") {
      if (status !== "needs-review" || pr) return this.#reject("fix-confirmation-transition-forbidden")
      if (commitAfterFixHead !== true) return this.#reject("amend-fix-requires-commit-after-fix-head")
      const rejection = this.#pendingFixError(lane, actor)
      if (rejection) return rejection
      s.status = status
      this.#applyUpdateEffects(s, status, actor, reason)
      return this.#accept()
    }
    // spec 002 "Local peer review before a PR": a hand-run `--pr` is a PR
    // acquisition, so it needs the lane's own recorded authorization — a peer
    // approval of this claim or a current evidenced fallback. It is a
    // precondition on the input, checked before the transition, exactly as
    // the implementation checks it before (and again at) publication.
    if (this.prFlowEnabled && pr && !s.localApproved && !s.fallbackAdmitted) {
      return this.#reject("pr-link-needs-local-review")
    }
    if (this.mode === "implementation" && this.#coverageMismatch(lane)) {
      return this.#reject("lock-state-mismatch")
    }

    // Row 19 treats same-status updates as metadata. Active implementation
    // updates still need their PR, repair and lock checks below.
    // An explicit idle rewrite has no active lock requirement (row 19).
    if (status === s.status && (status === "idle" || this.mode === "contract")) {
      const result = this.metadata({ lane, actor })
      if (result.ok) {
        if (reason) s.reasonCode = reason
        if (pr) s.prNumber = String(pr)
      }
      return result
    }
    if (s.status === status && actor !== s.owner && actor !== s.reviewer) return this.#reject("metadata-update-requires-lane-agent")

    // patchHandoff reads the lane's handoff file before it runs the gate.
    if (this.mode === "implementation" && !s.fileExists) return this.#reject("no-handoff-file")

    // FR-29 requires a repair clear before row 2 can request review.
    if (s.status === "repair-needed" && status === "needs-review") {
      return this.#reject("review-before-repair-clear")
    }

    // spec 023 WS3 (spec 015 L4's PR-flow target slices retired, README
    // ledger entry 18): no `handoff update --status` enters the PR flow
    // outside rows 7 and 12. Row 4 (the reviewer's approval) and row 21 (the
    // evidenced fallback) have their own operations, so both modes share
    // these rules and they sit ahead of the implementation mirror.
    if (status !== s.status && PR_FLOW_STATUSES.has(status)) {
      if (status === "ready-for-pr") return this.#reject("ready-for-pr-entry-requires-reviewer")
      // spec 002: ready-to-merge is entered when required bot feedback is
      // clear, applied by `btrain pr poll --apply`, never by a manual update.
      if (status === "ready-to-merge") return this.#reject("ready-to-merge-requires-clear-bots")
      // Row 7 links the PR from ready-for-pr; row 12 returns a linked lane to
      // pr-review after pr-poll feedback while local approval stands (a local
      // request-changes withdraws it). Both are the owner's, with the number.
      const returnToPr = s.status === "changes-requested" && Boolean(s.prNumber || pr) && s.prFeedbackEntered
      if (s.status !== "ready-for-pr" && !returnToPr) return this.#reject("pr-review-from-invalid-status")
      if (actor !== s.owner) return this.#reject("pr-review-requires-owner")
      if (!pr && !s.prNumber) return this.#reject("pr-review-requires-linked-pr")
    }
    // The implementation mirror enforces the owner and repair-owner checks.
    // Other legacy updates keep their advisory behavior and lock checks.
    if (this.mode === "implementation") {
      if (this.#coverageMismatch(lane)) return this.#reject("lock-state-mismatch")
      if (["in-progress", "changes-requested"].includes(s.status) && status === "needs-review" && actor !== s.owner) {
        return this.#reject("needs-review-requires-owner")
      }
      if (status === "in-progress" && ["changes-requested", "needs-review"].includes(s.status) && actor !== s.owner)
        return this.#reject("in-progress-requires-owner")
      if (status === "in-progress" && s.status === "repair-needed" && actor !== s.repairOwner)
        return this.#reject("repair-clear-requires-repair-owner")
      // Every remaining modeled update target is an active status: patchHandoff
      // requires locked files and re-acquires them from the handoff record.
      if (s.lockedFiles.length === 0) return this.#reject("active-status-needs-locks")
      if (this.#conflicts(lane, s.lockedFiles)) return this.#reject("lock-conflict")
      this.#setRegistry(lane, s.lockedFiles)
      // spec 006 FR-18 as patchHandoff applies it: only an entry from another
      // status consults the reason memory; a write while the lane is already
      // repair-needed keeps the recorded escalation.
      const repairEntry = status === "repair-needed" && s.status !== "repair-needed"
      s.status = status
      if (status === "needs-review") this.#reassignReviewer(s, actor)
      this.#applyUpdateEffects(s, status, actor, reason)
      if (repairEntry) this.#recordRepairEntry(s, s.reasonCode)
      if (pr) s.prNumber = String(pr)
      return this.#accept()
    }

    if (status === "needs-review") {
      // Writer hands off: from in-progress (spec 005 status model), from
      // changes-requested (FR-7).
      if (!["in-progress", "changes-requested"].includes(s.status)) {
        return this.#reject("needs-review-from-invalid-status")
      }
      if (actor !== s.owner) return this.#reject("needs-review-requires-owner")
      s.status = "needs-review"
      this.#applyUpdateEffects(s, status, actor, reason)
      return this.#accept()
    }

    if (status === "pr-review") {
      // The owner's link (row 12, Q1 Option A, designated 2026-09-09) or the
      // initial one (row 7). The shared PR-flow block above holds the guards.
      s.status = "pr-review"
      this.#applyUpdateEffects(s, status, actor, reason)
      if (pr) s.prNumber = String(pr)
      return this.#accept()
    }

    if (status === "repair-needed") {
      // spec 006 FR-4: workflow-integrity failures move an active lane to
      // repair-needed. FR-20: locks are retained. FR-18 with the spec 014
      // designation: re-entering for the same unresolved reason exhausts the
      // one-attempt budget, so the contract expects human escalation.
      if (!ACTIVE_STATUSES.has(s.status)) return this.#reject("repair-from-inactive")
      s.status = "repair-needed"
      this.#applyUpdateEffects(s, status, actor, reason)
      this.#recordRepairEntry(s, s.reasonCode)
      return this.#accept()
    }

    if (status === "in-progress") {
      // spec 006 FR-15: the responsible actor clears repair-needed.
      if (!["repair-needed", "changes-requested"].includes(s.status)) {
        return this.#reject("in-progress-from-invalid-status")
      }
      if (s.status === "repair-needed") {
        // spec 006 FR-15: the responsible repair actor clears the repair.
        const responsible = s.repairOwner
        if (actor !== responsible) return this.#reject("repair-clear-requires-repair-owner")
      } else if (actor !== s.owner) {
        return this.#reject("in-progress-requires-owner")
      }
      s.status = "in-progress"
      // The FR-18 expectation is checked at the escalating re-entry itself;
      // clearing the repair resets it (the reason memory persists).
      this.#applyUpdateEffects(s, status, actor, reason)
      return this.#accept()
    }

    return this.#reject("status-not-modeled")
  }

  // spec 005 FR-2/FR-3/FR-5/FR-10: reviewer returns findings; lane stays
  // active with the same owner, reviewer, and locks; writer acts next.
  requestChanges({ lane, actor }) {
    const s = this.lane(lane)
    if (s.status !== "needs-review") return this.#reject("request-changes-requires-needs-review")
    if (actor !== s.reviewer) return this.#reject("request-changes-requires-reviewer")
    if (this.mode === "implementation" && this.#coverageMismatch(lane)) {
      if (!this.#reacquireFromHandoff(lane)) return this.#reject("reacquire-conflict")
    }
    s.status = "changes-requested"
    // spec 005 FR-4/FR-15: the reviewer's findings and reason code persist
    // in the canonical record. The harness submits a fixed reason.
    s.reasonCode = "spec-mismatch"
    s.prFeedbackEntered = false
    s.fallbackAdmitted = false
    s.localApproved = false
    s.fixApprover = ""
    s.lastActor = actor
    return this.#accept()
  }

  // spec 023 ReviewerFix (LaneLock ReviewerFix): reviewer applies a bounded
  // fix, records peer approval at fixBase, and moves to fix-confirmation.
  reviewerFix({ lane, actor, fixAllowed }) {
    // The caller supplies the result of the FR-11 checks.
    if (fixAllowed !== true) return this.#reject("reviewer-fix-not-allowed")
    const s = this.lane(lane)
    if (s.status !== "needs-review") return this.#reject("reviewer-fix-requires-needs-review")
    if (actor !== s.reviewer) return this.#reject("reviewer-fix-requires-reviewer")
    if (actor === s.owner) return this.#reject("reviewer-fix-requires-distinct-reviewer")
    if (s.uncovered || this.#coverageMismatch(lane)) return this.#reject("reviewer-fix-uncovered-lane")
    s.status = "fix-confirmation"
    s.fixApprover = actor
    s.localApproved = true
    s.fallbackAdmitted = false
    if (!s.fixAuthors.includes(actor)) s.fixAuthors = [...s.fixAuthors, actor]
    s.lastActor = actor
    return this.#accept()
  }

  #pendingFixError(lane, actor) {
    const s = this.lane(lane)
    if (s.status !== "fix-confirmation") return this.#reject("confirm-fix-requires-fix-confirmation")
    if (actor !== s.owner) return this.#reject("confirm-fix-requires-owner")
    if (actor === s.fixApprover || !s.localApproved || s.fixApprover !== s.reviewer || !s.fixAuthors.includes(s.reviewer)) {
      return this.#reject("confirm-fix-needs-recorded-approval")
    }
    if (s.uncovered || this.#coverageMismatch(lane)) return this.#reject("confirm-fix-uncovered-lane")
    return null
  }

  // spec 023 ConfirmFix: owner confirms the fix range, peer approval stands.
  confirmFix({ lane, actor }) {
    const rejection = this.#pendingFixError(lane, actor)
    if (rejection) return rejection
    const s = this.lane(lane)
    if (s.fixAuthors.includes(actor)) return this.#reject("confirm-fix-refuses-fix-author")
    if (this.prFlowEnabled) {
      s.status = "ready-for-pr"
      s.lastActor = actor
      return this.#accept()
    }
    s.status = "resolved"
    s.lockedFiles = []
    s.localApproved = false
    s.fixApprover = ""
    s.fixAuthors = []
    s.lastActor = actor
    this.#releaseRegistry(lane)
    return this.#accept()
  }

  // spec 023 AmendFix: owner re-handoffs after a commit past fixHead.
  amendFix({ lane, actor, commitAfterFixHead }) {
    if (this.lane(lane).status !== "fix-confirmation") return this.#reject("no-pending-fix")
    return this.update({ lane, actor, status: "needs-review", commitAfterFixHead })
  }

  // spec 002 v1.1.2: with PR flow enabled, peer resolve at needs-review is
  // local approval — the reviewer advances the lane to nonterminal
  // ready-for-pr and locks are retained. Terminal resolved releases locks.
  resolve({ lane, actor, final }) {
    const s = this.lane(lane)
    if (s.status === "fix-confirmation") return this.#reject("fix-confirmation-required")
    // spec 002 CLI Commands resolve authority: resolving an idle lane is
    // rejected. The implementation enforced it on 2026-10-13 (spec 015 L2
    // retired; the transition gate rejects it), so both modes reject it. The
    // implementation still resolves from other statuses outside the
    // designated review path. Both modes enforce reviewer-only approval.
    if (s.status === "idle") {
      return this.#reject("resolve-from-idle")
    }
    // spec 002 CLI Commands resolve authority (designated 2026-09-09):
    // resolving a `resolved` lane again is rejected for every actor, and
    // LaneLock.tla has no resolve action from `resolved`.
    if (s.status === "resolved") {
      return this.#reject("resolve-from-resolved")
    }

    // spec 002 v1.1.2: `--final` is the merge path, not a review bypass —
    // and the implementation now enforces this (drift repaired).
    const prFlowHeld = s.status === "needs-review" || PR_FLOW_STATUSES.has(s.status)
    if (this.prFlowEnabled && final && prFlowHeld) {
      return this.#reject("final-from-review-flow")
    }

    if (s.status === "needs-review" && actor !== s.reviewer) {
      return this.#reject("ready-for-pr-entry-requires-reviewer")
    }

    // spec 002 v1.1.2 PR-flow retention: a PR-flow lane terminates through
    // merge or closure, not through a direct plain resolve that would
    // release retained locks early.
    if (
      this.mode === "contract"
      && (PR_FLOW_STATUSES.has(s.status) || (s.status === "changes-requested" && s.prNumber))
    ) {
      // spec 002 CLI Commands resolve authority (designated 2026-09-09, the
      // line 77 reconciliation): a linked lane, including PR-flow
      // changes-requested, terminates only through its PR outcome.
      return this.#reject("resolve-from-pr-flow-status")
    }

    // resolveHandoff checks requirePrOwner before a ready-to-merge
    // resolve, even without a linked PR. Generated calls never delegate.
    if (this.mode === "implementation" && this.prFlowEnabled && s.status === "ready-to-merge" && actor !== s.owner) {
      return this.#reject("merge-requires-owner")
    }

    if (this.prFlowEnabled && s.status === "needs-review" && !final) {
      // spec 002 Force-release override, enforced by spec 023 WS3 (spec 015
      // L9 retired): the reviewer's approval of a lane whose registry
      // coverage differs from its record is refused until the owner's
      // resync, and the gate rejects it in the implementation, so both modes
      // do. Only the reviewer can reach this point.
      if (this.#coverageMismatch(lane)) return this.#reject("approve-uncovered-lane")
      s.status = "ready-for-pr"
      s.fileExists = true
      s.reasonCode = ""
      // The peer ran: a fallback has nothing left to stand in for
      // (LaneLock PeerResolve).
      s.fallbackAdmitted = false
      s.localApproved = true
      s.lastActor = actor
      return this.#accept()
    }

    const abandon = s.status === "repair-needed" || s.status === "in-progress" || (s.status === "changes-requested" && !s.prNumber)
    if ((abandon || this.mode === "contract") && actor !== s.owner && actor !== s.reviewer) {
      return this.#reject("resolve-requires-lane-actor")
    }
    // spec 006 FR-29 (row 15): repair-needed exits to resolved only with a
    // recorded human decision: a disposition written after the FR-18
    // escalation (the harness path) or an audited override (never granted in
    // throwaway repos). The escalation flag alone is not a decision.
    if (s.status === "repair-needed" && !s.disposition) {
      return this.#reject("repair-resolve-before-escalation")
    }
    s.status = "resolved"
    s.lockedFiles = []
    s.fileExists = true
    s.escalationExpected = false
    s.disposition = false
    s.prFeedbackEntered = false
    s.fallbackAdmitted = false
    s.localApproved = false
    s.fixApprover = ""
    s.fixAuthors = []
    s.reasonCode = ""
    s.repairOwner = ""
    s.lastActor = actor
    this.#releaseRegistry(lane)
    return this.#accept()
  }

  // spec 002 "The evidenced reviewer-outage fallback" (contract row 21,
  // LaneLock FallbackResolve): with every configured reviewer's own current
  // provider quota evidence on the lane log, the owner admits the lane to
  // ready-for-pr without a peer approval. Locks are retained, and the entry
  // is not an approval: it records the fallback instead, so a later round
  // reads no stale approval (the implementation's decision fold withdraws
  // one at any non-PR status snapshot).
  //
  // `evidenceCurrent` is the caller's fold over the lane log
  // (localReviewFallbackState). An absent fold is no evidence.
  //
  // Implementation mirror: core.mjs now folds the lane log and passes
  // `localReviewFallbackCurrent` into the transition gate, so row 21 matches
  // the real `handoff update --status ready-for-pr` under the same guards.
  // Both modes therefore share this one, and the production witness in
  // lane-lock-harness.test.mjs drives the real command.
  fallbackResolve({ lane, actor, evidenceCurrent = false }) {
    const s = this.lane(lane)
    if (s.status !== "needs-review") return this.#reject("fallback-from-invalid-status")
    if (actor !== s.owner) return this.#reject("fallback-requires-owner")
    if (!this.prFlowEnabled) return this.#reject("fallback-requires-pr-flow")
    if (s.uncovered || this.#coverageMismatch(lane)) return this.#reject("fallback-requires-covered-lane")
    if (evidenceCurrent !== true) return this.#reject("fallback-requires-current-evidence")
    s.status = "ready-for-pr"
    s.reasonCode = ""
    s.fallbackAdmitted = true
    s.lastActor = actor
    return this.#accept()
  }

  // spec 002 PR-flow states and actors: outcomes applied from GitHub state.
  prOutcome({ lane, outcome, pr }) {
    const s = this.lane(lane)
    if (s.status === "fix-confirmation") return this.#reject("fix-confirmation-required")
    // An explicitly supplied PR (`--pr`) satisfies the linked precondition —
    // the real entry point accepts it. Only the outcomes that route through
    // patchHandoff carrying the PR (feedback, clear, waiting) persist the
    // supplied number on the lane; merged and closed leave the stored link
    // unchanged.
    const suppliedPr = pr ? String(pr) : ""
    if (this.mode === "contract") {
      if (!s.prNumber && !suppliedPr) return this.#reject("no-linked-pr")
      const terminal = outcome === "merged" || outcome === "closed"
      // Terminal outcomes (PrTerminal, spec 015 row 11) apply to any linked
      // PR-flow or changes-requested lane. Non-terminal outcomes (rows 8-10,
      // spec 002 as designated 2026-09-09) apply only from pr-review,
      // ready-to-merge, or PR-flow changes-requested: entered by pr-poll
      // feedback while local approval stands. ready-for-pr has no linked PR
      // yet in the contract, so it takes no outcome.
      const prFlowChangesRequested = s.status === "changes-requested" && s.prFeedbackEntered
      if (terminal) {
        if (!PR_FLOW_STATUSES.has(s.status) && s.status !== "changes-requested") {
          return this.#reject("pr-outcome-from-invalid-status")
        }
      } else if (!["pr-review", "ready-to-merge"].includes(s.status) && !prFlowChangesRequested) {
        return this.#reject("pr-outcome-from-invalid-status")
      }
    }

    // Terminal outcomes route through resolveHandoff (final, viaPrOutcome):
    // merge and close-without-merge are both terminal resolved plus lock
    // release (spec 002 v1.1.2; the close drift is repaired). Since PR #33
    // the implementation also refuses a terminal outcome unless the lane is
    // in a PR-flow status or PR-flow changes-requested, so the mirror must
    // refuse too; a mirror that accepted it reported a false regression.
    if (outcome === "merged" || outcome === "closed") {
      if (
        this.mode === "implementation" &&
        !PR_FLOW_STATUSES.has(s.status) &&
        s.status !== "changes-requested"
      ) {
        return this.#reject("pr-outcome-from-invalid-status")
      }
      s.status = "resolved"
      s.lockedFiles = []
      s.fileExists = true
      s.reasonCode = ""
      s.repairOwner = ""
      s.disposition = false
      s.prFeedbackEntered = false
      s.fallbackAdmitted = false
      s.localApproved = false
      s.fixApprover = ""
      s.fixAuthors = []
      s.lastActor = s.owner || s.lastActor
      this.#releaseRegistry(lane)
      return this.#accept()
    }

    if (this.mode === "implementation") {
      if (["in-progress", "needs-review", "repair-needed"].includes(s.status)) return this.#reject("pr-outcome-from-invalid-status")
      // Non-terminal outcomes route through patchHandoff and inherit its
      // guards: crash on a missing handoff file, rejection while the handoff
      // record and registry disagree, locked files required for every active
      // target, and re-acquisition of the lane's locks.
      if (!s.fileExists) return this.#reject("no-handoff-file")
      if (this.#coverageMismatch(lane)) return this.#reject("lock-state-mismatch")
      if (s.lockedFiles.length === 0) return this.#reject("active-status-needs-locks")
      if (this.#conflicts(lane, s.lockedFiles)) return this.#reject("lock-conflict")
      this.#setRegistry(lane, s.lockedFiles)
    }

    if (outcome === "feedback") {
      s.status = "changes-requested"
      s.prFeedbackEntered = true
      // Bot feedback withdraws the local decision, fallback and peer approval
      // included (LaneLock PrFeedback): changes-requested is not a PR status,
      // so the implementation's fold reads no approval after it.
      s.fallbackAdmitted = false
      s.localApproved = false
      s.fixApprover = ""
      s.reasonCode = "pr-review-feedback"
      s.lastActor = s.owner || s.lastActor
      if (suppliedPr && !s.prNumber) s.prNumber = suppliedPr
      return this.#accept()
    }
    if (outcome === "clear") {
      s.status = "ready-to-merge"
      s.prFeedbackEntered = false
      s.reasonCode = ""
      s.lastActor = s.owner || s.lastActor
      if (suppliedPr && !s.prNumber) s.prNumber = suppliedPr
      return this.#accept()
    }
    // waiting
    s.status = "pr-review"
    s.prFeedbackEntered = false
    s.reasonCode = ""
    s.lastActor = s.owner || s.lastActor
    if (suppliedPr && !s.prNumber) s.prNumber = suppliedPr
    return this.#accept()
  }

  // spec 014 rescope designation: `handoff update --files` replaces the
  // lock set. Contract: owner only, during in-progress or changes-requested
  // (guardian or human during repair per spec 006 FR-20 — the agent pool has
  // no guardian, so generated repair rescopes are contract-rejected).
  // Implementation mirror: patchHandoff with --files skips the lock-mismatch
  // guard, requires a non-empty set for active lanes, re-acquires with a
  // conflict check, and updates both records regardless of the actor.
  rescope({ lane, actor, files }) {
    const s = this.lane(lane)
    const normalized = files.map(normalizePath).filter(Boolean)
    if (this.mode === "implementation" && !s.fileExists) return this.#reject("no-handoff-file")
    // spec 015 FR-5 enforcement (2026-10-13): the idle source of L6 is
    // retired. A rescope is an update on an active lane (spec 014), and the
    // transition gate rejects an idle one before patchHandoff's inactive
    // branch can release records, so both modes reject it.
    if (s.status === "idle") return this.#reject("rescope-from-idle")
    if (s.status === "resolved") return this.#reject("resolved-via-update-forbidden")
    // spec 014 rescope/resync split (spec 015 row 17; Q2 Option B, designated
    // 2026-09-09): the same set is a resync, which restores registry coverage
    // without changing scope. The owner may resync in any active status.
    const sameSet =
      JSON.stringify([...normalized].sort()) === JSON.stringify([...s.lockedFiles].sort())
    if (sameSet && ACTIVE_STATUSES.has(s.status)) {
      if (actor !== s.owner) return this.#reject("resync-requires-owner")
      if (this.#conflicts(lane, normalized)) return this.#reject("lock-conflict")
      this.#setRegistry(lane, normalized)
      s.uncovered = false
      s.lastActor = actor
      return this.#accept()
    }
    if (s.status === "repair-needed") return this.#reject("repair-rescope-requires-guardian")
    if (!["in-progress", "changes-requested"].includes(s.status)) {
      return this.#reject("rescope-from-invalid-status")
    }
    if (actor !== s.owner) return this.#reject("rescope-requires-owner")
    if (normalized.length === 0) return this.#reject("files-required")
    if (this.#conflicts(lane, normalized)) return this.#reject("lock-conflict")
    s.lockedFiles = [...normalized].sort()
    s.lastActor = actor
    this.#setRegistry(lane, normalized)
    return this.#accept()
  }

  // `btrain locks release-lane` without an override grant/consume.
  // Contract: invalid for active lanes (spec 002 Force-release override,
  // spec 006 FR-2c/FR-2d). Implementation: succeeds and leaves the handoff
  // locked-file record behind (KNOWN_DRIFTS.unauditedRelease).
  releaseLane({ lane }) {
    // Drift repaired: releaseLaneLocksAudited rejects unaudited releases of
    // ACTIVE lanes in the implementation, matching the contract in both
    // modes. Inactive (stale) cleanup stays free.
    const s = this.lane(lane)
    if (ACTIVE_STATUSES.has(s.status)) return this.#reject("unaudited-release-forbidden")
    this.#releaseRegistry(lane)
    return this.#accept()
  }

  // Adopt the real system's observed state for one lane after a known,
  // ledgered divergence, so a contract run can keep hunting for unknown
  // divergences on the other lanes (harness tainting).
  adoptReal(laneId, real) {
    const s = this.lane(laneId)
    s.status = real.status
    s.owner = real.owner
    s.reviewer = real.reviewer
    s.lockedFiles = [...real.lockedFiles]
    s.fileExists = true
    s.uncovered = false
    if (!s.authors.includes(real.owner) && real.owner) s.authors = [...s.authors, real.owner]
    this.#setRegistry(laneId, real.registry)
  }

  // Invariants from the designated contract, checked over model state.
  // Lanes in `skip` carry adopted drift and are excluded.
  invariantViolations(skip = new Set()) {
    const violations = []
    for (let i = 0; i < this.registry.length; i++) {
      for (let j = i + 1; j < this.registry.length; j++) {
        const a = this.registry[i]
        const b = this.registry[j]
        if (skip.has(a.lane) || skip.has(b.lane)) continue
        if (a.lane !== b.lane && pathsConflict(a.path, b.path)) {
          violations.push(`exclusivity: ${a.lane}:${a.path} overlaps ${b.lane}:${b.path}`)
        }
      }
    }
    for (const [id, s] of this.lanes) {
      if (skip.has(id)) continue
      const registryPaths = this.registryPaths(id)
      if (ACTIVE_STATUSES.has(s.status) && this.mode === "contract" && !s.uncovered) {
        const expected = JSON.stringify([...s.lockedFiles].sort())
        if (expected !== JSON.stringify(registryPaths)) {
          violations.push(`coverage: lane ${id} ${s.status} lockedFiles != registry`)
        }
      }
      if (["idle", "resolved"].includes(s.status) && registryPaths.length > 0) {
        violations.push(`terminal-clean: lane ${id} ${s.status} still holds registry locks`)
      }
      if (ACTIVE_STATUSES.has(s.status) && (!s.reviewer || s.reviewer === s.owner)) {
        violations.push(`reviewer-separation: lane ${id} reviewer invalid`)
      }
      if (s.status === "fix-confirmation" && (!s.localApproved || s.fixApprover !== s.reviewer || !s.fixAuthors.includes(s.reviewer))) {
        violations.push(`fix-separation: lane ${id} missing reviewer approval`)
      }
    }
    return violations
  }

  snapshot() {
    const lanes = {}
    for (const [id, s] of this.lanes) {
      lanes[id] = {
        status: s.status,
        owner: s.owner,
        reviewer: s.reviewer,
        reasonCode: s.reasonCode,
        prLinked: Boolean(s.prNumber),
        lockedFiles: [...s.lockedFiles].sort(),
        registry: this.registryPaths(id),
      }
    }
    return lanes
  }
}
