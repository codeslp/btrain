// Spec 023 FR-6. Only the dispatched CLI can request this route. A string
// parsed from argv cannot set the symbol. The normal writer gets no marker.
import { setTimeout as delay } from "node:timers/promises"
import { join } from "node:path"
import { resolveStateRoot } from "../worktree.mjs"
import { acquireRequestLock, requestLockPath } from "./request-lock.mjs"
import { stageLateCancellationRequest, withRecoveredReviewVerdict } from "./continuity.mjs"
import { replacementStoppedFor } from "./late.mjs"
import { activeAttempt, foldReviewRecord } from "./record.mjs"

export const idleVerdict = Symbol("idle verdict")

const LATE_RECOVERY_SHUTDOWN_WAIT_MS = 60_000

export function createIdleVerdictAdapter({
  getLaneHandoffPath, readLaneState, readWorkflowEvents, readProjectConfig, withFileLock,
  updateHandoff, resolveLoopRunner, authorHistorySinceClaim, getConfiguredAgentNames,
  normalizeAgentName, appendWorkflowEvent, resolveReasonMetadata,
}) {
  return async function recover(repoRoot, config, actor, options, verdict, publish) {
    const recovery = options[idleVerdict]
    const laneId = options.lane
    const handoffPath = getLaneHandoffPath(repoRoot, config, laneId)
    if (!actor || actor !== recovery.actor || !handoffPath || handoffPath !== recovery.file) {
      throw new Error("Late review actor or lane changed.")
    }
    if (verdict === "request-changes") {
      resolveReasonMetadata({ status: "needs-review" }, "changes-requested", options, { requireReasonOnTransition: true })
    }
    const readLane = () => readLaneState(repoRoot, config, laneId)
    const readEvents = () => readWorkflowEvents(repoRoot, config, laneId)
    const readPolicy = async () => {
      const live = await readProjectConfig(repoRoot)
      if (getLaneHandoffPath(repoRoot, live, laneId) !== handoffPath) throw new Error("Late review lane changed.")
      return live
    }
    const underLock = fn => withFileLock(handoffPath + ".lock", fn)
    const append = event => appendWorkflowEvent(repoRoot, config, event)
    const recoveryOptions = {
      repoRoot, config, laneId, handoffPath, actor, round: recovery.round, verdict,
      readLane, readEvents, readPolicy, underLock, append,
      updateHandoff, authorHistorySinceClaim, getConfiguredAgentNames, normalizeAgentName,
      resolveWorker: (name, policy) => resolveLoopRunner(name, policy, repoRoot, {
        permissionPhase: "read", peerReview: true,
      }),
    }
    const replacementAttemptId = recovery.replacementAttemptId
    if (replacementAttemptId) {
      const staged = await stageLateCancellationRequest({ ...recoveryOptions, replacementAttemptId })
      if (!staged) throw new Error("Late review recovery refused. No verdict was confirmed.")
    }
    const file = requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
    const deadline = Date.now() + LATE_RECOVERY_SHUTDOWN_WAIT_MS
    let lock
    do {
      if (replacementAttemptId) {
        const events = await readEvents()
        if (activeAttempt(foldReviewRecord(events))?.id === replacementAttemptId) {
          await delay(100)
          continue
        }
        if (!replacementStoppedFor(events, replacementAttemptId, recovery.round.id, verdict)) {
          throw new Error("Replacement shutdown was not confirmed.")
        }
      }
      lock = await acquireRequestLock(file, { serialize: withFileLock, guardReviewGroup: true, recoverStale: false })
      if (lock.acquired || !replacementAttemptId) break
      await delay(100)
    } while (Date.now() < deadline)
    if (!lock?.acquired) throw new Error("Review dispatch is busy. No verdict was recorded.")
    try {
      const result = await withRecoveredReviewVerdict({ ...recoveryOptions, lock, replacementAttemptId }, publish)
      if (!result.ok) throw new Error("Late review recovery refused. No verdict was confirmed.")
      return result.publication
    } finally {
      await lock.release()
    }
  }
}
