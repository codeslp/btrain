// Spec 023 FR-6. Only the dispatched CLI can request this route. A string
// parsed from argv cannot set the symbol. The normal writer gets no marker.
import { join } from "node:path"
import { resolveStateRoot } from "../worktree.mjs"
import { acquireRequestLock, requestLockPath } from "./request-lock.mjs"
import { withRecoveredReviewVerdict } from "./continuity.mjs"

export const idleVerdict = Symbol("idle verdict")

export function createIdleVerdictAdapter({
  getLaneHandoffPath, readLaneState, readWorkflowEvents, readProjectConfig, withFileLock,
  updateHandoff, resolveLoopRunner, authorHistorySinceClaim, getConfiguredAgentNames,
  normalizeAgentName, appendWorkflowEvent, resolveReasonMetadata,
}) {
  return async function recover(repoRoot, config, actor, options, verdict, writeHandoff) {
    const { [idleVerdict]: recovery, ...ordinary } = options
    const laneId = options.lane
    const handoffPath = getLaneHandoffPath(repoRoot, config, laneId)
    if (!actor || actor !== recovery.actor || !handoffPath || handoffPath !== recovery.file) {
      throw new Error("Late review actor or lane changed.")
    }
    if (verdict === "request-changes") {
      resolveReasonMetadata({ status: "needs-review" }, "changes-requested", ordinary, { requireReasonOnTransition: true })
    }
    const file = requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
    const lock = await acquireRequestLock(file, { serialize: withFileLock, guardReviewGroup: true, recoverStale: false })
    if (!lock.acquired) throw new Error("Review dispatch is busy. No verdict was recorded.")
    try {
      const result = await withRecoveredReviewVerdict({
        repoRoot, config, laneId, handoffPath, lock, actor, round: recovery.round, verdict,
        readLane: () => readLaneState(repoRoot, config, laneId),
        readEvents: () => readWorkflowEvents(repoRoot, config, laneId),
        readPolicy: async () => {
          const live = await readProjectConfig(repoRoot)
          if (getLaneHandoffPath(repoRoot, live, laneId) !== handoffPath) throw new Error("Late review lane changed.")
          return live
        },
        underLock: fn => withFileLock(handoffPath + ".lock", fn),
        append: event => appendWorkflowEvent(repoRoot, config, event),
        updateHandoff, authorHistorySinceClaim, getConfiguredAgentNames, normalizeAgentName,
        resolveWorker: (name, policy) => resolveLoopRunner(name, policy, repoRoot, {
          permissionPhase: "read", peerReview: true,
        }),
      }, () => writeHandoff(repoRoot, ordinary))
      if (!result.ok) throw new Error("Late review recovery refused. No verdict was confirmed.")
      return result.publication
    } finally {
      await lock.release()
    }
  }
}
