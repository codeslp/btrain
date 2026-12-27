const ACTIVE_STATUSES = [
  "in-progress",
  "needs-review",
  "fix-confirmation",
  "changes-requested",
  "ready-for-pr",
  "pr-review",
  "ready-to-merge",
  "repair-needed",
]
const REPAIRABLE_STATUSES = ACTIVE_STATUSES.filter(status => status !== "fix-confirmation")
const PR_FLOW_STATUSES = ["ready-for-pr", "pr-review", "ready-to-merge"]
const ALL_STATUSES = ["idle", ...ACTIVE_STATUSES, "resolved"]

const PRIMARY_STATUSES_BY_ACTION = Object.freeze({
  Claim: ["idle", "resolved"],
  ToNeedsReview: ["in-progress", "changes-requested"],
  PeerResolve: ["needs-review"],
  ConfirmFix: ["fix-confirmation"],
  LinkPr: ["ready-for-pr"],
  PrRepoll: ["pr-review"],
  PrTerminal: ["ready-to-merge"],
  RepairClear: ["repair-needed"],
})

// `enforced` is the spec 015 FR-5 retirement record of a legacy row: null
// while the whole row is in its advisory window, "$all" once the row is
// retired, or the list of source statuses whose slice is retired while the
// rest of the row stays advisory. The fourth form is a record of slices,
// `{ sources, targets, actor }` (spec 023 WS3): `targets` retires the entry
// into those statuses, and `actor` names the predicate that picks out the
// retired actor violations inside the slices still in advisory mode.
// legacyRowEnforced leaves every other slice unmatched so advisoryRowId
// still records it. applyTransition rejects retired matches.
function row(id, action, event, from, to, actor, guard, locks, owner, state, kind = "contract", enforced = null) {
  const primary = Object.freeze([...(PRIMARY_STATUSES_BY_ACTION[action] || [])])
  return Object.freeze({ id, action, event, from, to, actor, guard, locks, owner, state, kind, primary, enforced })
}

export const TRANSITION_ROWS = Object.freeze([
  row("1", "Claim", "handoff claim", ["idle", "resolved"], "in-progress", "any-agent", "files; conflicts; distinct reviewer", "acquire", "002 Lock Enforcement and CLI Commands", "designated"),
  row("2", "ToNeedsReview", "handoff update --status", ["in-progress", "changes-requested"], "needs-review", "owner", "review context and diff", "retain", "005 Proposed Status Model and FR-7 (owner-only clause)", "designated"),
  row("3", "RequestChanges", "handoff request-changes", ["needs-review"], "changes-requested", "reviewer", "reason code", "retain", "005 FR-8 and FR-15", "designated"),
  row("4", "PeerResolve", "handoff resolve", ["needs-review"], "ready-for-pr", "reviewer", "PR flow enabled; lane covered", "retain", "002 Lock Enforcement and PR-flow row 1", "designated"),
  row("5", "TerminalResolve", "handoff resolve", ["needs-review"], "resolved", "reviewer", "PR flow disabled", "release", "002 Lock Enforcement item 2", "designated"),
  row("6", "AbandonResolve", "handoff resolve", ["in-progress", "changes-requested"], "resolved", "lane-agent", "no linked PR", "release", "002 CLI Commands, resolve authority (Q5)", "designated"),
  row("7", "LinkPr", ["pr-create", "handoff update --status"], ["ready-for-pr"], "pr-review", "owner", "PR number", "retain", "002 PR-flow row 2", "designated"),
  row("8", "PrRepoll", "pr-poll", ["pr-review", "ready-to-merge", "changes-requested"], "pr-review", "system", "linked PR; PR-flow changes-requested", "retain", "002 PR-flow states (non-terminal outcomes)", "designated"),
  row("9", "PrFeedback", "pr-poll", ["pr-review", "ready-to-merge", "changes-requested"], "changes-requested", "system", "linked PR and feedback reason; PR-flow changes-requested", "retain", "002 PR-flow row 4", "designated"),
  row("10", "PrClear", "pr-poll", ["pr-review", "ready-to-merge", "changes-requested"], "ready-to-merge", "system", "linked PR; PR-flow changes-requested", "retain", "002 PR-flow row 3 (non-terminal outcomes)", "designated"),
  row("11", "PrTerminal", "pr-poll", [...PR_FLOW_STATUSES, "changes-requested"], "resolved", "system", "linked PR", "release", "002 PR-flow rows 5 and 6", "designated"),
  row("12", "ReturnToPr", "handoff update --status", ["changes-requested"], "pr-review", "owner", "linked PR; PR-flow changes-requested", "retain", "002 PR-flow changes-requested row (Q1)", "designated"),
  row("13", "RepairEnter", ["handoff update --status", "watchdog-repair"], REPAIRABLE_STATUSES, "repair-needed", "any-agent or system", "reason and repair accounting", "retain", "006 FR-4, FR-20, and FR-29 entry authority (Q7)", "designated"),
  row("14", "RepairClear", "handoff update --status", ["repair-needed"], "in-progress", "repair-owner, system, or override", "none", "retain", "006 FR-15 and FR-29 exit to in-progress", "designated"),
  row("15", "RepairResolve", "handoff resolve", ["repair-needed"], "resolved", "lane-agent or override", "human disposition or override", "release", "006 FR-29 (Q3)", "designated"),
  row("16", "Rescope", "handoff update --files", ["in-progress", "changes-requested", "repair-needed"], "$same", "owner, system, or override", "non-empty and no conflict", "replace", "014 rescope designation; 006 FR-20", "designated"),
  row("17", "Resync", ["handoff update --files", "doctor repair"], ACTIVE_STATUSES, "$same", "owner or system", "no conflict; set equals record", "restore", "006 FR-2 resync authority; 014 rescope/resync split (Q2)", "designated"),
  row("18", "ForceRelease", ["locks release", "locks release-lane"], ACTIVE_STATUSES, "$same", "override", "consumed override", "suspend", "002 Force-release override", "designated"),
  row("19", "MetadataUpdate", "handoff update --metadata", "$any", "$same", "lane-agent", "none", "unchanged", "002 CLI Commands, update authority", "designated"),
  row("20", "Reassign", "handoff update --reassign", ["in-progress", "needs-review", "changes-requested"], "$same", "reassign authority", "distinct owner and reviewer; no prior author as reviewer; no linked PR", "unchanged", "005 FR-5 reassignment (Q8, swap policy A-i)", "designated"),
  row("21", "FallbackResolve", "handoff update --status", ["needs-review"], "ready-for-pr", "owner", "PR flow enabled; lane covered; current fallback evidence", "retain", "002 The evidenced reviewer-outage fallback; LaneLock FallbackResolve", "designated"),

  row("22", "ReviewerFix", "handoff fix", ["needs-review"], "fix-confirmation", "reviewer", "fixAllowed; attemptMatches; lane covered", "retain", "023 FR-11 reviewer-applied fixes", "designated"),
  row("23", "ConfirmFix", "handoff confirm-fix", ["fix-confirmation"], ["ready-for-pr", "resolved"], "owner", "fixHeadMatches; reviewerApprovalRecorded; actorNotFixAuthor; lane covered", "retain or release", "023 FR-12 fix confirmation by owner", "designated"),
  row("24", "AmendFix", "handoff update --status", ["fix-confirmation"], "needs-review", "owner", "review context and diff; commitAfterFixHead; lane covered", "retain", "023 FR-10 owner amend after fix", "designated"),

  row("L1", "legacy", "handoff resolve", [...PR_FLOW_STATUSES, "changes-requested"], "resolved", "any", "PR flow or linked changes-requested", "release", "forbidden by 002 Lock Enforcement", "advisory", "legacy"),
  // spec 015 FR-5 retirements (2026-10-13; test/formal/README.md ledger entry
  // 13) originally covered L2 and idle L6/L10. Entry 16 extends L10 to all
  // sources and enforces the L3/L4 actor slices. A lane nobody has
  // claimed has no owner, reviewer, or locks, so spec 002 (resolve authority),
  // spec 014 (rescope on an active lane), and spec 005 FR-5 (reassign in
  // in-progress, needs-review, or changes-requested) leave it nothing to act
  // on. The complete registry audit and FR-5 merge bounds are recorded in
  // ledger entry 13. Recheck them before merging this enforcement change.
  // L6 also rejects unauthorized file updates on active lanes.
  row("L2", "legacy", "handoff resolve", ["idle"], "resolved", "any", "none", "none", "forbidden by 002 CLI Commands", "enforced", "legacy", "$all"),
  row("L3", "legacy", "handoff update --status", REPAIRABLE_STATUSES, "needs-review", "any", "actor unchecked", "retain", "forbidden by 005 FR-5 and FR-7", "advisory", "legacy", ["in-progress", "changes-requested", "repair-needed"]),
  // spec 023 WS3 (T013, T015): L4 no longer carries a lane into the PR flow.
  // Rows 4, 7, 12 and 21 are its only entries, and `checkLocalReview`'s
  // explicit `--allow-pr` delegate keeps the initial link it already had.
  // The FR-5 registry audit of 2026-12-20 is ledger entry 18.
  row("L4", "legacy", "handoff update --status", "$any", "$any", "any", "valid status", "per target", "forbidden by 002 and 014", "advisory", "legacy", { sources: ["fix-confirmation"], targets: [...PR_FLOW_STATUSES, "fix-confirmation"], actor: "$update-actor" }),
  row("L5", "legacy", "pr-poll", "$any", "$any", "system", "linked PR or stale locks", "retain", "forbidden by 002 PR-flow states", "advisory", "legacy", ["in-progress", "needs-review", "repair-needed"]),
  row("L6", "legacy", ["handoff update --files", "doctor repair"], "$any", "$same", "any", "current behavior", "replace or release", "forbidden by 014 rescope and resync designations (Q2)", "enforced", "legacy", ["idle", ...ACTIVE_STATUSES]),
  row("L7", "legacy", "handoff resolve", ["repair-needed"], "resolved", "any", "row 15 guard unmet", "release", "forbidden by 006 FR-29", "enforced", "legacy", "$all"),
  row("L8", "legacy", "handoff resolve", ["needs-review"], ["ready-for-pr", "resolved"], "any", "actor is not the recorded reviewer", "retain or release", "forbidden by 002 PR-flow row 1", "enforced", "legacy", "$all"),
  // spec 023 WS3 (T014): L9 and L15 are retired. The FR-5 registry audit of
  // 2026-11-25 found no advisory event for either row in any registered
  // repository (test/formal/README.md, ledger entry 14).
  row("L9", "legacy", "handoff resolve", ["needs-review"], "ready-for-pr", "reviewer", "lane uncovered", "reacquire", "forbidden by 002 Force-release override", "enforced", "legacy", "$all"),
  row("L10", "legacy", "handoff update --reassign", "$any", "$same", "any", "row 20 guard unmet", "unchanged", "forbidden by 005 FR-5 reassignment (Q8)", "enforced", "legacy", "$all"),
  row("L11", "legacy", "handoff resolve", ["in-progress", "changes-requested"], "resolved", "any", "actor unchecked", "release", "forbidden by 002 CLI Commands resolve authority (Q5)", "enforced", "legacy", "$all"),
  row("L12", "legacy", "handoff update --metadata", "$any", "$same", "any", "actor unchecked", "unchanged", "forbidden by 002 CLI Commands update authority", "enforced", "legacy", "$all"),
  row("L13", "legacy", "handoff claim", "$any", "in-progress", "any-agent", "single-handoff overwrite", "none", "forbidden by 002 CLI Commands claim authority", "advisory", "legacy"),
  row("L14", "legacy", "handoff resolve", ["resolved"], "resolved", "any", "repeat resolve", "none", "forbidden by 002 CLI Commands resolve authority", "enforced", "legacy", "$all"),
  row("L15", "legacy", "handoff request-changes", ["needs-review"], "changes-requested", "any", "reviewer absent or unverified", "retain", "forbidden by 002 CLI Commands and 005 FR-8", "enforced", "legacy", "$all"),
  row("L16", "WatchdogLockRelease", "watchdog-lock-release", "$any", "$same", "system", "stale or expired lock", "release", "006 FR-2 safe repair", "designated", "system"),
])

function asArray(value) {
  return Array.isArray(value) ? value : [value]
}

function matchesValue(rule, actual, current) {
  if (rule === "$any") return true
  if (rule === "$same") return actual === current
  return asArray(rule).includes(actual)
}

function matchesEvent(rule, event) {
  return asArray(rule).includes(event)
}

function actorMatches(rowValue, state, actor, input = {}) {
  const normalized = String(actor || "").toLowerCase()
  const owner = String(state.owner || "").toLowerCase()
  const reviewer = String(state.reviewer || "").toLowerCase()
  if (rowValue === "owner") return !!normalized && normalized === owner
  if (rowValue === "reviewer") return !!normalized && normalized === reviewer
  if (rowValue === "lane-agent") return !!normalized && [owner, reviewer].includes(normalized)
  if (rowValue === "lane-agent or override") {
    return (!!normalized && [owner, reviewer].includes(normalized)) || input.override === true
  }
  if (rowValue === "reassign authority") {
    // spec 005 FR-5 (Q8 Option C): the owner reassigns the owner; either lane
    // agent reassigns the reviewer.
    const isOwner = !!normalized && normalized === owner
    const isLaneAgent = !!normalized && [owner, reviewer].includes(normalized)
    // spec 023 FR-7 (T024): a system reassignment may change the reviewer only.
    if (input.systemEvent === true) {
      return state.status === "needs-review" && normalized === "btrain-system" && input.ownerChanged === false
    }
    if (input.ownerChanged === true) return isOwner
    return isLaneAgent
  }
  if (rowValue === "owner, system, or override") {
    // spec 014 rescope designation with spec 006 FR-20: the owner during
    // in-progress and changes-requested; only a system actor or an audited
    // override during repair-needed.
    if (state.status === "repair-needed") return input.systemEvent === true || input.override === true
    return !!normalized && normalized === owner
  }
  if (rowValue === "repair-owner, system, or override") {
    // spec 006 FR-15: the recorded repair owner clears the repair; a system
    // actor or an audited override may clear it when responsibility failed.
    const repairOwner = String(state.repairOwner || "").toLowerCase()
    return (!!normalized && normalized === repairOwner) || input.systemEvent === true || input.override === true
  }
  if (rowValue === "owner or system") {
    // spec 006 FR-2 / spec 014 resync split (Q2 Option B): the owner in any
    // active status; the doctor (an internal system event) only outside
    // review and the PR flow.
    if (input.systemEvent === true) {
      return ["in-progress", "changes-requested", "repair-needed"].includes(state.status)
    }
    return !!normalized && normalized === owner
  }
  return true
}

function optionalFlag(input, name) {
  return input[name] === undefined || input[name] === true
}

function guardMatches(rowValue, state, input) {
  const separatePeers = !!state.owner && !!state.reviewer
    && String(state.owner).toLowerCase() !== String(state.reviewer).toLowerCase()
  const guards = {
    "fixAllowed; attemptMatches; lane covered": () =>
      separatePeers && input.fixAllowed === true && input.attemptMatches === true && input.laneCovered === true,
    "fixHeadMatches; reviewerApprovalRecorded; actorNotFixAuthor; lane covered": () =>
      separatePeers && input.fixHeadMatches === true && input.reviewerApprovalRecorded === true
      && input.actorNotFixAuthor === true && input.laneCovered === true
      && (input.to === "resolved" ? input.prFlowEnabled === false : input.prFlowEnabled === true),
    "review context and diff; commitAfterFixHead; lane covered": () =>
      separatePeers && input.reviewContextComplete === true && input.diffPresent === true
      && input.commitAfterFixHead === true && input.laneCovered === true,
    "none": () => true,
    // spec 023 FR-3: `reviewerLabAllowed` is false for an explicit same-lab
    // or lab-less reviewer with no override while an other-lab agent exists.
    "files; conflicts; distinct reviewer": () =>
      optionalFlag(input, "filesNonEmpty")
      && optionalFlag(input, "noConflict")
      && optionalFlag(input, "distinctReviewer")
      && optionalFlag(input, "reviewerLabAllowed"),
    "review context and diff": () =>
      optionalFlag(input, "reviewContextComplete") && optionalFlag(input, "diffPresent"),
    "reason code": () => input.reasonCode === undefined || !!input.reasonCode,
    "PR flow enabled": () => input.prFlowEnabled === true,
    // spec 002 Force-release override: local approval does not re-acquire
    // suspended coverage; an uncovered lane falls to L9 until claim or rescope.
    "PR flow enabled; lane covered": () => input.prFlowEnabled === true && input.laneCovered !== false,
    // spec 002 "The evidenced reviewer-outage fallback": btrain's own
    // observations said no configured reviewer could run, and the window is
    // still open. The caller passes the fold over the lane log
    // (localReviewFallbackState); an absent flag is no evidence, because this
    // row stands in for a peer review.
    "PR flow enabled; lane covered; current fallback evidence": () =>
      input.prFlowEnabled === true
      && input.laneCovered !== false
      && input.localReviewFallbackCurrent === true,
    "PR flow disabled": () => input.prFlowEnabled !== true,
    "no linked PR": () => !input.prLinked,
    "PR number": () => input.prLinked === true,
    "linked PR": () => input.prLinked === true,
    // spec 002 PR-flow states: "PR-flow changes-requested" is the
    // changes-requested entered by pr-poll feedback (reason
    // `pr-review-feedback`) while local approval still stands. Callers pass
    // prFlowChangesRequested from the source lane's reason code; a local
    // request-changes withdraws it.
    "linked PR; PR-flow changes-requested": () =>
      input.prLinked === true
      && (state.status !== "changes-requested" || input.prFlowChangesRequested === true),
    "linked PR and feedback reason": () =>
      input.prLinked === true && (input.feedbackReason === undefined || !!input.feedbackReason),
    "linked PR and feedback reason; PR-flow changes-requested": () =>
      input.prLinked === true
      && (input.feedbackReason === undefined || !!input.feedbackReason)
      && (state.status !== "changes-requested" || input.prFlowChangesRequested === true),
    "reason and repair accounting": () =>
      optionalFlag(input, "reasonPresent") && optionalFlag(input, "repairAccountingValid"),
    "human disposition or override": () => !!(input.humanDisposition || input.override),
    "non-empty and no conflict": () =>
      input.filesChanged !== false
      && optionalFlag(input, "filesNonEmpty")
      && optionalFlag(input, "noConflict"),
    "no conflict": () => optionalFlag(input, "noConflict"),
    // spec 014 rescope/resync split: a resync keeps the recorded set; a
    // different set is a rescope (row 16) or, outside its statuses, L6.
    "no conflict; set equals record": () => input.filesChanged !== true && optionalFlag(input, "noConflict"),
    "PR flow or linked changes-requested": () => state.status !== "changes-requested" || input.prLinked === true,
    "consumed override": () => !!input.override,
    "distinct owner and reviewer": () => optionalFlag(input, "distinctReviewer"),
    "distinct owner and reviewer; no prior author as reviewer; no linked PR": () =>
      optionalFlag(input, "distinctReviewer")
      && input.reviewerIsPriorAuthor !== true
      && !input.prLinked
      && optionalFlag(input, "reviewerLabAllowed"),
    "actor unchecked": () => true,
    // Ordered fallback: row 20 already had first refusal on this event.
    "row 20 guard unmet": () => true,
    // L8 covers approval by anyone other than the recorded reviewer. When the
    // reviewer acts and row 4 still rejected, the cause is suspended coverage,
    // which is L9's case.
    "actor is not the recorded reviewer": () =>
      String(input.actor || "").toLowerCase() !== String(state.reviewer || "").toLowerCase()
      || !input.actor,
    "valid status": () => ALL_STATUSES.includes(input.to ?? state.status),
    "linked PR or stale locks": () =>
      input.prLinked === true
      || input.staleLocks === true
      || (input.prLinked === undefined && input.staleLocks === undefined),
    "current behavior": () => true,
    // L7 is the fallback for every repair-needed resolve that row 15 did not
    // accept: no human decision, or a decision presented by an actor row 15
    // does not authorize (a non-lane agent with a disposition). Rows are
    // evaluated in order, so reaching L7 already means row 15 rejected.
    "row 15 guard unmet": () => true,
    "lane uncovered": () => input.laneCovered !== true,
    "single-handoff overwrite": () => true,
    "repeat resolve": () => state.status === "resolved",
    "reviewer absent or unverified": () =>
      !state.reviewer || !input.actor || input.reviewerVerified === false,
    "stale or expired lock": () =>
      input.staleLocks === true
      || input.expiredLocks === true
      || (input.staleLocks === undefined && input.expiredLocks === undefined),
  }
  return guards[rowValue]?.() ?? false
}

function rowMatches(candidate, state, event, input) {
  const target = input.to ?? state.status
  return matchesEvent(candidate.event, event)
    && matchesValue(candidate.from, state.status, state.status)
    && matchesValue(candidate.to, target, state.status)
    && (input.structuralCompatibility === true && candidate.action === "LinkPr"
      ? true
      : actorMatches(candidate.actor, state, input.actor, input))
    && guardMatches(candidate.guard, state, input)
}

// spec 015 FR-5, second step: "Then it rejects." A retired legacy match is
// refused here, so every caller refuses it before writing anything. The
// message has BtrainError's shape (what, why, fix); the class is separate
// because this module is a leaf that core.mjs imports.
export class TransitionRejection extends Error {
  constructor({ rowId, message, reason, fix }) {
    super([`✖ ${message}`, `  ↳ Why: ${reason}`, `  ✦ Fix: ${fix}`].join("\n"))
    this.name = "TransitionRejection"
    this.rowId = rowId
  }
}

function legacyRowEnforced(row, state = {}, input = {}) {
  if (!row || row.kind !== "legacy" || !row.enforced) return false
  if (row.enforced === "$all") return true
  const status = state.status
  if (Array.isArray(row.enforced)) return row.enforced.includes(status)
  const { sources = [], targets = [], actor = "" } = row.enforced
  if (sources.includes(status)) return true
  if (actor === "$update-actor" && unauthorizedUpdate(state, input)) return true
  // A target slice retires the entry into that status. An identity update
  // leaves the lane where it is and keeps row 19, and the delegated initial
  // link stays the exception spec 015 records for row 7.
  const target = input.to ?? status
  return target !== status && targets.includes(target) && !delegatedInitialLink(state, input)
}

// spec 023 WS3 (T013): one fix for each retired L4 target slice, naming the
// designated row that owns the entry.
const PR_FLOW_ENTRY_FIXES = Object.freeze({
  "ready-for-pr": "Ask the lane's recorded reviewer to approve it: btrain handoff resolve --lane <id>. Only a current evidenced reviewer outage admits the owner (spec 015 row 21).",
  "pr-review": "Link the PR as the lane owner from ready-for-pr: btrain pr create --lane <id>. After PR feedback the owner returns the lane with btrain handoff update --lane <id> --status pr-review.",
  "ready-to-merge": "Complete peer review, link the PR and use btrain pr poll --apply.",
})

function enforcedRejection(row, state, event, input) {
  const from = state.status || "idle"
  const target = input.to ?? from
  const move = target !== from ? `\`${from} -> ${target}\`` : `\`${from}\``
  const actor = input.actor || "unknown"
  const idle = from === "idle"
  const repairFix = state.repairOwner
    ? `Ask the recorded repair owner (${state.repairOwner}) to run btrain handoff update --status in-progress on this lane.`
    : "No repair owner is recorded. A lane agent can repeat handoff update --status repair-needed to record the existing owner, then check btrain handoff before resuming. For closure only, seek human approval for btrain override grant --action repair-resolve followed by btrain handoff resolve. This cannot resume work."
  const fixes = {
    L6: "Have the owner resync the recorded paths. Change scope only in progress or after changes are requested.",
    L7: "Ask the responsible actor to resume work. For closure, a lane agent needs a recorded human disposition or an audited repair-resolve override.",
    L8: "Ask the configured, recorded reviewer to resolve this review.",
    L11: "Have the owner or reviewer close the unlinked lane.",
    L12: state.status === "idle" ? "Claim the lane before updating its metadata." : "Ask the owner or reviewer to update the lane metadata.",
    L3: from === "repair-needed" ? repairFix : "Have the lane owner request peer review.",
    L4: PR_FLOW_ENTRY_FIXES[target !== from ? target : ""]
      || (from === "repair-needed" ? repairFix : "Ask the owner to update the lane."),
    L10: from === "resolved"
      ? "A resolved lane cannot be reassigned. Start a new claim with btrain handoff claim."
      : "Reassign only before PR linkage. Only the owner may transfer ownership. Choose a distinct reviewer who has not authored this claim. Clear any repair first through the repair owner, system or audited override.",
    L5: "Complete peer review and link the PR from ready-for-pr before polling.",
    L9: "A force-release suspended this lane's coverage. Have the owner resync it first (`btrain handoff update --lane <id> --files \"<the lane's locked files>\"`), then approve again.",
    L14: "This lane is already resolved. Use btrain handoff update for notes or btrain handoff claim for new work.",
    L15: "Only the lane's recorded reviewer can request changes, as a verified actor: set BTRAIN_AGENT to that reviewer (or pass --actor), and assign a reviewer first if the lane has none.",
  }
  return {
    rowId: row.id,
    message: `${idle ? "Lane is idle: " : ""}${event} ${move} by \`${actor}\` is outside the designated contract (spec 015 ${row.id}, enforced).`,
    reason: `${idle ? "An idle lane has no owner, reviewer, task, or locks; " : ""}${row.owner}.`,
    fix: idle
      ? 'Claim the lane first: btrain handoff claim --lane <id> --task "..." --owner <agent> --reviewer <agent> --files "..."'
      : fixes[row.id] || "Use the designated command for this transition (`btrain transitions` lists the rows).",
  }
}

// checkLocalReview passes the explicit --allow-pr decision for an initial link.
function delegatedInitialLink(state, input) {
  return state.status === "ready-for-pr" && input.to === "pr-review"
    && !!input.prFlowEnabled && !!input.prLinked && input.prDelegate === true
}

// Retire only actor violations. Other L4 legacy transitions keep their
// independent advisory window. An identity update still belongs to row 19.
function unauthorizedUpdate(state, input) {
  if (input.to === "in-progress" && state.status === "repair-needed") {
    return !actorMatches("repair-owner, system, or override", state, input.actor, input)
  }
  if (delegatedInitialLink(state, input)) return false
  const resume = ["changes-requested", "needs-review"].includes(state.status) && input.to === "in-progress"
  const link = input.to === "pr-review" && (state.status === "ready-for-pr"
    || (state.status === "changes-requested" && input.prLinked && input.prFlowChangesRequested))
  return (resume || link) && !actorMatches("owner", state, input.actor)
}

const identity = name => typeof name === "string" && name.length > 0 && name.trim() === name

// A linked owner's review request can restate the current roles. Keep this
// check identical for live writes and historical evidence. Missing evidence
// must never convert a reassignment into a status-only update.
export function repeatsLinkedReviewRoles(before, after, actor, authors) {
  return before?.prNumber !== "" && repeatsReviewRoles(before, after, actor, authors)
}

function repeatsReviewRoles(before, after, actor, authors) {
  if (!["in-progress", "changes-requested"].includes(before?.status) || after?.status !== "needs-review") return false
  const { owner, reviewer, prNumber } = before
  if (!identity(owner) || !identity(reviewer) || actor !== owner) return false
  if (typeof prNumber !== "string" || !/^(?:[1-9][0-9]*)?$/.test(prNumber)) return false
  if (owner !== after.owner || reviewer !== after.reviewer || prNumber !== after.prNumber) return false
  if (!Array.isArray(authors) || !authors.length || !authors.every(identity)) return false
  const keys = authors.map(name => name.toLowerCase())
  return keys.includes(owner.toLowerCase()) && !keys.includes(reviewer.toLowerCase())
}

// Historical records distinguish the person issuing the command from the
// responsible actor recorded after a transfer or reviewer self-replacement.
function authorizedReassignment({ before, after, actor, details }) {
  if (details.transitionEvent !== "handoff update --reassign" || details["transition-advisory"] !== "L10"
    || details["role-advisory"] !== undefined || details.requestedStatus !== undefined
    || before?.prNumber !== "" || after?.prNumber !== "" || before.status !== after.status) return false
  const { actingAgent, authorHistory } = details
  if (!Array.isArray(authorHistory) || !authorHistory.every(identity)
    || ![before.owner, before.reviewer, after.owner, after.reviewer, actingAgent, actor].every(identity)) return false
  const authors = authorHistory.map(name => name.toLowerCase())
  const ownerChanged = before.owner.toLowerCase() !== after.owner.toLowerCase()
  const reviewerChanged = before.reviewer.toLowerCase() !== after.reviewer.toLowerCase()
  if (details.ownerChanged !== ownerChanged || !authors.includes(before.owner.toLowerCase())
    || !authors.includes(after.owner.toLowerCase()) || (reviewerChanged && details.reviewerLabAllowed !== true)) return false
  const selfReplacement = reviewerChanged && actingAgent.toLowerCase() === before.reviewer.toLowerCase()
  if (actor !== (ownerChanged || selfReplacement ? after.owner : actingAgent)) return false
  return rowMatches(TRANSITION_ROWS.find(row => row.id === "20"), before, details.transitionEvent, {
    actor: actingAgent, ownerChanged, prLinked: false,
    distinctReviewer: after.owner.toLowerCase() !== after.reviewer.toLowerCase(),
    reviewerIsPriorAuthor: authors.includes(after.reviewer.toLowerCase()),
    reviewerLabAllowed: details.reviewerLabAllowed,
  })
}

function authorizedReviewRequest({ before, after, actor, type, details }) {
  return type === "update" && details?.["transition-advisory"] === "L3"
    && details.transitionEvent === "handoff update --status" && details.requestedStatus === "needs-review"
    && (details.actingAgent === undefined || details.actingAgent === actor)
    && (details.ownerChanged === undefined || details.ownerChanged === false)
    && identity(actor) && actor === before.owner && before.owner === after.owner
    && identity(before.reviewer) && before.reviewer === after.reviewer
    && actor.toLowerCase() !== before.reviewer.toLowerCase()
    && typeof before.prNumber === "string" && before.prNumber === after.prNumber
    && /^(?:[1-9][0-9]*)?$/.test(before.prNumber)
}

// Spec 015 FR-5, ledger entry 16. Classify historical advisories for
// this rollout only. Never infer delegation, override or the absence of
// PR feedback from a snapshot that cannot establish those facts.
export function blocksAuthorityRollout(id, event) {
  if (id === "L10") {
    const details = event?.details
    if (event?.type === "update" && details && authorizedReassignment(event)) return false
    return event?.type !== "update" || details?.["role-advisory"] !== "L10"
      || details.transitionEvent !== "handoff update --status" || details.requestedStatus !== "needs-review"
      || details.ownerChanged !== false || details.actingAgent !== event.actor
      || !repeatsLinkedReviewRoles(event.before, event.after, event.actor, details.authorHistory)
  }
  if (id !== "L3" && id !== "L4") return true
  const { before, after, actor } = event
  if (!ALL_STATUSES.includes(before?.status) || !ALL_STATUSES.includes(after?.status)) return true
  if (![actor, before.owner].every(value => typeof value === "string" && value.trim())) return true
  if (event.details?.requestedStatus && event.details.requestedStatus !== after.status) return true
  if (id === "L3") {
    return after.status !== "needs-review" || (legacyRowEnforced(TRANSITION_ROWS.find(row => row.id === id), before, { to: after.status })
      && !authorizedReviewRequest(event))
  }
  // FR-29 repair exits were logged as L4 even when L3 matched first.
  if (before.status === "repair-needed" && after.status === "needs-review") return true
  if (before.status === "repair-needed" && typeof before.repairOwner !== "string") return true
  return unauthorizedUpdate(before, { actor, to: after.status, prLinked: true, prFlowChangesRequested: true })
}

export function applyTransition(state, event, input = {}) {
  const current = state && typeof state === "object" ? state : {}
  const target = input.to ?? current.status
  // Status has priority in classifyTransitionEvent. A simultaneous change
  // to the file set still needs authority in the source state (row 16).
  if (event === "handoff update --status" && input.filesChanged === true) {
    applyTransition(current, "handoff update --files", { ...input, to: current.status })
  }
  const candidate = TRANSITION_ROWS.find((entry) => rowMatches(entry, current, event, input))
  // Legacy PR polling and single-handoff replacement must never bypass
  // the confirmation boundary, even with an existing PR or stale locks.
  if (candidate?.kind === "legacy" && (current.status === "fix-confirmation" || target === "fix-confirmation")) {
    throw new TransitionRejection({
      rowId: candidate.id,
      message: "Cannot use a legacy transition for a reviewer fix.",
      reason: "Reviewer fixes require separate owner confirmation or amendment.",
      fix: current.status === "fix-confirmation"
        ? "Have the owner confirm the pending fix or commit an amendment and hand off again."
        : "Use the assigned reviewer's fix path from needs-review.",
    })
  }
  if (!candidate) {
    throw new Error(`No transition row matches ${event}: ${current.status || "(unknown)"} -> ${target || "(unknown)"}`)
  }
  // Check the selected row so a failed attempt never falls through to a
  // different transition. Formal replay can omit facts it does not model.
  if (["3", "4", "5"].includes(candidate.id) && !optionalFlag(input, "attemptMatches")) {
    throw new TransitionRejection({
      rowId: candidate.id,
      message: "Cannot publish a verdict for an unmatched review attempt.",
      reason: "The open attempt must match the reviewer and the lane head.",
      fix: `Run \`btrain handoff${input.laneId ? " --lane " + input.laneId : ""}\` to pick up the current review first.`,
    })
  }
  if (legacyRowEnforced(candidate, current, input)) {
    throw new TransitionRejection(enforcedRejection(candidate, current, event, input))
  }
  return {
    row: candidate,
    next: {
      ...current,
      ...(input.changes || {}),
      status: target,
    },
  }
}

// spec 015 FR-5: a legacy row in advisory mode is still accepted, but the
// caller records `transition-advisory: <row id>` on the workflow event and
// warns. Since spec 016 WS4 every legacy row entered advisory (L8 was first,
// WS3 added L3 and L7); the first retirements landed on 2026-10-13 (L2, and
// the idle source of L6 and L10), which applyTransition rejects outright.
export function advisoryRowId(row, state = {}, input = {}) {
  if (!row || row.kind !== "legacy") return ""
  // A retired slice never reaches a caller (applyTransition rejects it).
  if (legacyRowEnforced(row, state, input)) return ""
  const target = input.to ?? state.status
  // spec 006 FR-29: the only exits from repair-needed are RepairClear (row
  // 14) and RepairResolve (row 15). Any legacy status change leaving
  // repair-needed is the L4 exit case, even when an earlier legacy row (L3)
  // matched first.
  if (state.status === "repair-needed" && target !== state.status && row.event === "handoff update --status") return "L4"
  if (row.state === "advisory") return row.id
  return ""
}

// spec 015 FR-5: one warning shape for every advisory legacy row without a
// bespoke message. `detail` names the designated rule the request missed.
export function formatAdvisoryWarning(rowId, { event, from, to, actor, detail }) {
  const move = to && to !== from ? `\`${from} -> ${to}\`` : `\`${from}\``
  return `warning: transition-advisory ${rowId}: ${event} ${move} by \`${actor || "unknown"}\` is outside the designated contract${detail ? ` (${detail})` : ""}. Enforcement lands after the spec 015 FR-5 advisory window.`
}

export function getPrimaryTransition(status) {
  return TRANSITION_ROWS.find((entry) => entry.primary.includes(status)) || null
}

// options.transitionEvent comes only from btrain's own callers (pr-flow passes
// "pr-poll" and "pr-create"). The CLI refuses it (internal_options.mjs), so a
// caller cannot choose the row that gates its own change.
export function classifyTransitionEvent(options, currentStatus, nextStatus) {
  if (options.transitionEvent) return options.transitionEvent
  if (options.status !== undefined && (nextStatus !== currentStatus || nextStatus === "fix-confirmation")) return "handoff update --status"
  if (options.files !== undefined) return "handoff update --files"
  if (options.owner !== undefined || options.reviewer !== undefined) return "handoff update --reassign"
  return "handoff update --metadata"
}

function expandedSources(from) {
  if (from === "$any") return ALL_STATUSES
  return asArray(from)
}

function expandedTargets(to, source) {
  if (to === "$any") return ALL_STATUSES
  if (to === "$same") return [source]
  return asArray(to)
}

export function formatTransitionsMermaid(rows = TRANSITION_ROWS) {
  const lines = ["stateDiagram-v2"]
  for (const entry of rows) {
    for (const source of expandedSources(entry.from)) {
      for (const target of expandedTargets(entry.to, source)) {
        lines.push(`  ${source} --> ${target}: ${entry.id} ${entry.action}`)
      }
    }
  }
  return `${lines.join("\n")}\n`
}

export function mergeNextAction(owner, prNumber, laneId) {
  const laneArg = laneId ? ` --lane ${laneId}` : ""
  const pr = prNumber ? `PR #${prNumber}` : "the PR"
  return `${owner || "Lane owner"}: if this repo uses a merge train, wait for the coordinator to give you the turn. `
    + `When authorized, merge ${pr} and run \`btrain pr poll${laneArg} --apply\` to resolve the lane.`
}
