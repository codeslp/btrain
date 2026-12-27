// Reconstruct authority from the current claim, never from a caller's status.
import { AsyncLocalStorage } from "node:async_hooks"
import { eventsSinceLastClaim, foldReviewRecord } from "./record.mjs"

export const ownerDispatch = new AsyncLocalStorage()
export const terminalConfirmation = Symbol("verified owner confirmation")

export function pendingFix(events, lane, laneId) {
  const history = eventsSinceLastClaim(events)
  const applied = history.findLast(event => event.type === "fix-applied")
  const record = foldReviewRecord(history)
  const fix = record.fix
  const attempt = record.attempts.find(item => item.id === fix?.attemptId)
  if (lane.status !== "fix-confirmation" || !fix || fix.confirmed || !attempt ||
      !lane.owner || !lane.reviewer || lane.owner.toLowerCase() === lane.reviewer.toLowerCase() ||
      applied.laneId !== laneId || applied.before?.status !== "needs-review" ||
      applied.after?.status !== "fix-confirmation" || applied.before.owner !== lane.owner ||
      applied.before.reviewHead !== fix.base || applied.after.reviewHead !== fix.head ||
      applied.after.owner !== lane.owner || applied.after.reviewer !== lane.reviewer ||
      applied.after.headBranch !== lane.headBranch ||
      applied.before.reviewer !== lane.reviewer || applied.actor !== lane.reviewer ||
      applied.details?.localReviewApproved !== true || applied.details.attemptId !== attempt.id ||
      attempt.tier !== "other-lab" || attempt.verdict !== "fix" || attempt.reviewer !== lane.reviewer ||
      !fix.base || attempt.head !== fix.base || !fix.head || fix.head !== lane.reviewHead ||
      fix.commits.at(-1) !== fix.head || fix.author !== lane.reviewer) {
    throw new Error("The pending fix has no matching reviewer approval. Check the lane and its review history.")
  }
  return { fix, applied, actorNotFixAuthor: !record.fixAuthors.some(name => name.toLowerCase() === lane.owner.toLowerCase()) }
}

export function confirmedApproval(events, confirmation, lane, laneId) {
  const details = confirmation.details
  if (confirmation.laneId !== laneId || confirmation.before?.status !== "fix-confirmation" ||
      confirmation.after?.reviewHead !== details?.fixHead || lane.reviewHead !== details?.fixHead ||
      confirmation.actor !== lane.owner || confirmation.before.owner !== lane.owner ||
      confirmation.before.reviewer !== lane.reviewer || details?.how !== "confirm-fix" ||
      !Array.isArray(details.confirmedCommits)) return false
  try {
    const { fix, actorNotFixAuthor } = pendingFix(events.slice(0, events.indexOf(confirmation)), confirmation.before, laneId)
    return actorNotFixAuthor && fix.head === details.fixHead && fix.attemptId === details.attemptId
      && details.confirmedCommits.length === fix.commits.length
      && fix.commits.every((commit, i) => commit === details.confirmedCommits[i])
  } catch {
    return false
  }
}
