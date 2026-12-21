import { activeAttempt, eventsSinceLastClaim, foldReviewRecord, unacknowledgedLateReviews } from "./record.mjs"

const identity = name => String(name || "").trim().toLowerCase()

export const LATE_RECOVERY_CANCEL_SCHEMA = 1
const CANCEL_REQUEST_TYPE = "late-recovery-cancel-request"
const CANCEL_DETAIL_KEYS = new Set([
  "schema", "sourceAttemptId", "replacementAttemptId", "requestId", "verdict",
])

function cancelEventSignal(event, history) {
  if (event?.type !== CANCEL_REQUEST_TYPE || event.laneId == null) return null
  const details = event.details
  if (!details || details.schema !== LATE_RECOVERY_CANCEL_SCHEMA) return null
  if (Object.keys(details).some(key => !CANCEL_DETAIL_KEYS.has(key))) return null
  const { sourceAttemptId, replacementAttemptId, requestId, verdict } = details
  if (!sourceAttemptId || !replacementAttemptId || !requestId) return null
  if (!["resolve", "request-changes"].includes(verdict)) return null
  if (typeof event.actor !== "string" || !event.actor) return null
  const source = history.find(e => e.type === "review-attempt" && e.details?.attemptId === sourceAttemptId)
  if (!source || identity(source.details?.reviewer) !== identity(event.actor)) return null
  const nonce = source.details?.nonce
  const updated = source.after?.lastUpdated
  if (typeof nonce !== "string" || !nonce || typeof updated !== "string" || !updated) return null
  return {
    actor: event.actor,
    verdict,
    requestId,
    replacementAttemptId,
    round: { id: sourceAttemptId, nonce, updated },
  }
}

// Coordinator consumption: derive a trusted cancellation signal from staged
// events. Nonce and timestamps come from the verified source dispatch only.
export function readCancellationSignal(events) {
  const claim = events.findLast(e => e.type === "claim")
  const claimLane = claim?.laneId
  if (claimLane == null) return null
  const history = eventsSinceLastClaim(events)
  const requestEvent = history.findLast(e => e.type === "review-request")
  const request = requestEvent?.details
  const active = activeAttempt(foldReviewRecord(events))
  if (!request?.requestId || !active || active.tier !== "same-lab") return null
  const replacement = history.findLast(e =>
    e.type === "review-attempt" && e.details?.attemptId === active.id)
  if (!replacement || replacement.details?.opened !== "dispatch") return null
  if (requestEvent.laneId !== claimLane || replacement.laneId !== claimLane) return null
  const startIdx = history.indexOf(replacement)
  const matches = history.slice(startIdx + 1).filter(e =>
    e.type === CANCEL_REQUEST_TYPE && e.laneId === claimLane &&
    e.details?.replacementAttemptId === active.id && e.details?.requestId === request.requestId)
  return matches.length === 1 ? cancelEventSignal(matches[0], history) : null
}

// A restore dispatch records recoveredFrom once. That consumption survives the
// new attempt ending without a verdict and blocks replay of the same source.
export function lateRecoverySourceConsumed(history, sourceAttemptId) {
  return history.some(event => event.type === "review-attempt" && event.details?.recoveredFrom === sourceAttemptId)
}

export function lateRecoveryCancelRequestEvent({ actor, laneId, sourceAttemptId, replacementAttemptId, requestId, verdict }) {
  if (!actor || !laneId || !sourceAttemptId || !replacementAttemptId || !requestId) return null
  if (!["resolve", "request-changes"].includes(verdict)) return null
  return {
    type: CANCEL_REQUEST_TYPE,
    actor,
    laneId,
    details: {
      schema: LATE_RECOVERY_CANCEL_SCHEMA,
      sourceAttemptId,
      replacementAttemptId,
      requestId,
      verdict,
    },
  }
}

// A moved verdict can block publication. Verify the historical dispatch
// against its own snapshot, never the replacement reviewer or today's pin.
function matchesDispatch(history, laneId, round, attempt) {
  const requests = history.filter(e => e.type === "review-request" && e.details?.requestId === attempt.requestId)
  const starts = history.filter(e => e.type === "review-attempt" && e.details?.attemptId === attempt.id)
  const ends = history.filter(e => e.type === "review-attempt-ended" && e.details?.attemptId === attempt.id)
  if (requests.length !== 1 || starts.length !== 1 || ends.length !== 1) return false
  const [request] = requests
  const [start] = starts
  const [end] = ends
  const binding = request.details
  const dispatch = start.details
  const snapshot = start.after
  return history.slice(0, history.indexOf(start)).findLast(e => e.type === "review-request") === request
    && history.indexOf(start) < history.indexOf(end)
    && binding.owner && binding.laneId === laneId && binding.schema === 1 && dispatch.schema === 1
    && [request, start, end].every(e => e.laneId === laneId && e.actor === binding.owner && e.details.by === "btrain-system")
    && attempt.requestId && dispatch.requestId === binding.requestId && binding.head === attempt.head
    && typeof binding.head === "string" && dispatch.head === binding.head
    && Array.isArray(binding.otherLab) && binding.otherLab.includes(attempt.reviewer)
    && dispatch.opened === "dispatch" && typeof round.nonce === "string" && round.nonce && dispatch.nonce === round.nonce
    && snapshot?.status === "needs-review" && snapshot.owner === binding.owner && snapshot.reviewer === attempt.reviewer
    && snapshot.reviewHead === binding.head && typeof round.updated === "string"
    && round.updated && snapshot.lastUpdated === round.updated
    && end.details.outcome === "unresponsive" && (!end.details.requestId || end.details.requestId === binding.requestId)
}

// FR-6. Recovery is a decision for the locked transition writer, never a
// permission to impersonate a current reviewer or bypass the attempt check.
export function lateDecision({ events, actor, laneId, round, verdict, head, lane }) {
  const attemptId = round?.id
  if (!actor || !attemptId || !["resolve", "request-changes"].includes(verdict)) return null
  const record = foldReviewRecord(events)
  const attempt = record.attempts.find(a => a.id === attemptId)
  if (attempt?.outcome !== "unresponsive" || attempt.tier !== "other-lab"
    || attempt.reviewer.toLowerCase() !== actor.toLowerCase()) return null
  if (!matchesDispatch(eventsSinceLastClaim(events), laneId, round, attempt)) {
    throw new Error("Late verdict does not match the original review dispatch.")
  }
  if (record.lateReviews.some(r => r.attemptId === attemptId) ||
      lateRecoverySourceConsumed(eventsSinceLastClaim(events), attemptId)) return "duplicate"
  const replacement = activeAttempt(record)
  return lane?.status === "needs-review" && !lane.prNumber && head && lane.reviewHead === head && head === attempt.head
    && (!replacement || replacement.tier === "same-lab")
    && record.request?.id === attempt.requestId && record.request.head === head ? "recover" : "record"
}

function pending(events) {
  return unacknowledgedLateReviews(foldReviewRecord(events))
}

export function lateWarnings(events, laneId) {
  return pending(events).map(r => {
    // Review text is untrusted. Keep it on one terminal line, separate from
    // the command, and leave long findings intact in the local event log.
    const summary = r.summary.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()
    const excerpt = summary.length > 500 ? summary.slice(0, 499) + "…" : summary
    const detail = excerpt ? " · " + JSON.stringify(excerpt) : ""
    return `Lane ${laneId}: unacknowledged late review (${r.verdict}) by ${r.reviewer} at ${r.head.slice(0, 12)}${detail}. Owner: btrain handoff update --lane ${laneId} --ack-late-review`
  })
}

export function guardLateReviews(events, lane, laneId) {
  if (!lane.prNumber && pending(events).some(r => r.verdict === "request-changes")) {
    throw new Error(lateWarnings(events, laneId).join("\n"))
  }
}

export function acknowledge(events, actor, owner) {
  if (!owner || !actor || actor.toLowerCase() !== owner.toLowerCase()) {
    throw new Error("Only the verified lane owner can acknowledge a late review.")
  }
  const attemptIds = pending(events).map(r => r.attemptId)
  return attemptIds.length ? { type: "late-review-ack", actor, details: { attemptIds } } : null
}
