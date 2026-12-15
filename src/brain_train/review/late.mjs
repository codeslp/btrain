import { foldReviewRecord, unacknowledgedLateReviews } from "./record.mjs"

// FR-6. Recovery is a decision for the locked transition writer, never a
// permission to impersonate a current reviewer or bypass the attempt check.
export function lateDecision({ events, actor, attemptId, verdict, head, lane }) {
  if (!actor || !attemptId || !["resolve", "request-changes"].includes(verdict)) return null
  const record = foldReviewRecord(events)
  const attempt = record.attempts.find(a => a.id === attemptId)
  if (attempt?.outcome !== "unresponsive" || attempt.tier !== "other-lab"
    || attempt.reviewer.toLowerCase() !== actor.toLowerCase()) return null
  if (record.lateReviews.some(r => r.attemptId === attemptId)) return "duplicate"
  return lane.status === "needs-review" && head && head === attempt.head
    && record.request?.id === attempt.requestId && record.request.head === head ? "recover" : "record"
}

function pending(events) {
  return unacknowledgedLateReviews(foldReviewRecord(events))
}

export function lateWarnings(events, laneId) {
  return pending(events).map(r =>
    `Lane ${laneId}: unacknowledged late review (${r.verdict}) by ${r.reviewer} at ${r.head.slice(0, 12)}. Owner: btrain handoff update --lane ${laneId} --ack-late-review`)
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
