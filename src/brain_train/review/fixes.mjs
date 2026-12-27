import path from "node:path"
import {
  appendWorkflowEvent, detectCurrentAgent, getLaneConfigs, getPrFlowConfig, getRepoPaths,
  readLockRegistry, readProjectConfig, readWorkflowEvents, resolveHandoff, runLoop, updateHandoff, withFileLock,
} from "../core.mjs"
import { singleHandoffPath } from "../repo_mode.mjs"
import { applyTransition } from "../transitions.mjs"
import { branchTip, verifyFixAttempt } from "./continuity.mjs"
import { activeAttempt, foldReviewRecord } from "./record.mjs"
import { getReviewPolicy } from "./review-config.mjs"
import { descends, verifyFixRange } from "./fix-range.mjs"
import { ownerDispatch, pendingFix, terminalConfirmation } from "./fix-proof.mjs"

function identify(config, options) {
  const check = detectCurrentAgent(config)
  const actor = check.agentName
  if (check.status !== "verified" || !actor || (options.actor && options.actor.toLowerCase() !== actor.toLowerCase())) {
    throw new Error("Use the verified lane agent for this command. Check BTRAIN_AGENT.")
  }
  return actor
}

function lanePath(repoRoot, config, laneId) {
  const lanes = getLaneConfigs(config)
  if (!lanes && !laneId) return path.resolve(getRepoPaths(repoRoot).stateRoot, singleHandoffPath(config))
  const lane = lanes?.find(entry => entry.id === laneId)
  if (!lane) throw new Error("Select an active configured lane with --lane.")
  return path.resolve(getRepoPaths(repoRoot).stateRoot, lane.handoffPath)
}

async function requireCoverage(repoRoot, laneId, lane) {
  if (!laneId) return
  const registry = await readLockRegistry(repoRoot)
  const files = registry.locks.filter(lock => lock.lane === laneId).map(lock => lock.path)
  if (!files.length || files.length !== lane.lockedFiles.length || !lane.lockedFiles.every(file => files.includes(file))) {
    throw new Error("Restore the lane's lock coverage before publishing the fix decision.")
  }
}

function locked(repoRoot, laneId, publish) {
  return laneId ? withFileLock(getRepoPaths(repoRoot).locksPath + ".lock", publish) : publish()
}

export async function fixHandoff(repoRoot, options) {
  const config = await readProjectConfig(repoRoot)
  if (typeof options.summary !== "string" || !options.summary.trim()) throw new Error("Provide --summary for the fix decision.")
  const actor = identify(config, options)
  const laneId = options.lane || ""
  const overrideHandoffPath = lanePath(repoRoot, config, laneId)
  const original = foldReviewRecord(await readWorkflowEvents(repoRoot, config, laneId))
  const initial = activeAttempt(original)
  if (!initial || initial.reviewer !== actor) throw new Error("Pick up the assigned review with btrain handoff before applying a fix.")
  const expectedHead = await branchTip(repoRoot, { branch: original.request?.branch })
  const updates = { status: "fix-confirmation" }
  const eventDetails = { summary: options.summary, localReviewApproved: true }
  const current = await locked(repoRoot, laneId, () => updateHandoff(repoRoot, updates, {
    config, laneId, actorLabel: actor, overrideHandoffPath, eventType: "fix-applied", eventDetails,
    reviewResponseSummary: options.summary,
    precondition: async ({ existingCurrent: lane }) => {
      const live = await readProjectConfig(repoRoot)
      const events = await readWorkflowEvents(repoRoot, live, laneId)
      const record = foldReviewRecord(events)
      const attempt = activeAttempt(record)
      if (lane.status !== "needs-review" || actor !== lane.reviewer || attempt?.id !== initial.id ||
          attempt.reviewer !== actor || identify(live, options) !== actor || lanePath(repoRoot, live, laneId) !== overrideHandoffPath) {
        throw new Error("Pick up the assigned review with btrain handoff before applying a fix.")
      }
      await requireCoverage(repoRoot, laneId, lane)
      const policy = getReviewPolicy(live)
      if (policy.errors.length) throw new Error(policy.errors[0].message)
      const fixHead = await branchTip(repoRoot, { branch: lane.headBranch })
      if (fixHead !== expectedHead) throw new Error("The fix head changed before publication.")
      const range = await verifyFixRange(repoRoot, {
        attempt, fixHead, lockedFiles: lane.lockedFiles, limits: policy.fixes, round: record.fixRounds + 1,
      })
      const proof = await verifyFixAttempt({ repoRoot, config: await readProjectConfig(repoRoot), lane, laneId, events, actor }, fixHead)
      applyTransition(lane, "handoff fix", {
        actor, to: updates.status, fixAllowed: true, attemptMatches: proof.attemptId === attempt.id, laneCovered: true,
      })
      Object.assign(eventDetails, proof, range)
      Object.assign(updates, {
        lastUpdated: actor + " " + new Date().toISOString(), reviewHead: fixHead, reviewBase: range.fixBase,
        nextAction: "Review only git diff " + range.fixBase + ".." + fixHead + " and confirm or amend the fix.",
      })
    },
  }))
  const timeout = getReviewPolicy(config).otherLabWindowMs / 1000
  try {
    await ownerDispatch.run(current, () => runLoop({ repoRoot, lane: laneId, maxRounds: 1, timeout, pollInterval: 0.25 }))
  } catch (error) {
    options.onEvent?.("Owner dispatch failed: " + error.message)
  }
  const warning = await checkFixDeadline(repoRoot, laneId, { waitFor: eventDetails.attemptId })
  if (warning) options.onEvent?.(warning)
  return current
}

// A process can stop after the owner receipt but before publishing the
// lane. Recheck the entire approval, excluding only that exact receipt.
function publicationProof(events, lane, laneId, how, amendHead) {
  const receipt = events.findLast(e => e.type === "fix-confirmed")
  if (!receipt || events.indexOf(receipt) < events.findLastIndex(e => e.type === "fix-applied")) {
    return pendingFix(events, lane, laneId)
  }
  const proof = pendingFix(events.filter(e => e !== receipt), lane, laneId)
  const { fix } = proof
  const details = receipt.details
  if (receipt.after?.status || receipt.actor !== lane.owner || receipt.laneId !== laneId ||
      details?.how !== how || details.amendHead !== amendHead ||
      details.attemptId !== fix.attemptId || details.fixHead !== fix.head ||
      JSON.stringify(details.confirmedCommits) !== JSON.stringify(fix.commits) ||
      events.slice(events.indexOf(receipt) + 1).some(e => e.after?.status && e.after.status !== "fix-confirmation")) {
    throw new Error("The previous owner decision does not match this publication.")
  }
  return { ...proof, recorded: true }
}

export async function confirmFixHandoff(repoRoot, options) {
  const config = await readProjectConfig(repoRoot)
  if (typeof options.summary !== "string" || !options.summary.trim()) throw new Error("Provide --summary for the fix decision.")
  const actor = identify(config, options)
  const laneId = options.lane || ""
  const overrideHandoffPath = lanePath(repoRoot, config, laneId)
  const initial = foldReviewRecord(await readWorkflowEvents(repoRoot, config, laneId)).fix
  if (!initial) throw new Error("There is no outstanding reviewer fix.")
  const prFlowEnabled = getPrFlowConfig(config).enabled
  let recorded = false
  const to = prFlowEnabled ? "ready-for-pr" : "resolved"
  const eventDetails = { summary: options.summary, how: "confirm-fix" }
  const verify = async lane => {
    const live = await readProjectConfig(repoRoot)
    if (actor !== lane.owner || identify(live, options) !== actor || getPrFlowConfig(live).enabled !== prFlowEnabled) {
      throw new Error("Only the current owner can confirm a reviewer fix under the current PR policy.")
    }
    const events = await readWorkflowEvents(repoRoot, live, laneId)
    const proof = prFlowEnabled ? pendingFix(events, lane, laneId) : publicationProof(events, lane, laneId, "confirm-fix")
    const { fix, actorNotFixAuthor } = proof
    recorded = proof.recorded
    if (initial.attemptId !== fix.attemptId || initial.head !== fix.head || lanePath(repoRoot, live, laneId) !== overrideHandoffPath) {
      throw new Error("The pending fix changed during confirmation.")
    }
    if (!actorNotFixAuthor) throw new Error("A fix author cannot confirm a fix on this lane.")
    const tip = await branchTip(repoRoot, { branch: lane.headBranch })
    if (tip !== fix.head) throw new Error("The lane head changed after fixHead. Hand off the amendment for review.")
    Object.assign(eventDetails, { attemptId: fix.attemptId, fixHead: fix.head, confirmedCommits: fix.commits })
    return { actor, to, prFlowEnabled, laneCovered: true, actorNotFixAuthor, reviewerApprovalRecorded: true, fixHeadMatches: true }
  }
  if (!prFlowEnabled) {
    return resolveHandoff(repoRoot, {
      actor, lane: laneId, summary: options.summary, transitionEvent: "handoff confirm-fix",
      fixConfirmation: {
        [terminalConfirmation]: true,
        checkCoverage: lane => requireCoverage(repoRoot, laneId, lane), verify,
        record: () => !recorded && appendWorkflowEvent(repoRoot, config, { type: "fix-confirmed", laneId, actor, details: eventDetails }),
      },
    })
  }
  return locked(repoRoot, laneId, () => updateHandoff(repoRoot, {
    status: to, nextAction: "Owner confirmed the fix. Create or relink the PR.", lastUpdated: actor + " " + new Date().toISOString(),
  }, {
    config, laneId, actorLabel: actor, overrideHandoffPath, eventType: "fix-confirmed", eventDetails,
    reviewResponseSummary: options.summary,
    precondition: async ({ existingCurrent: lane }) => {
      await requireCoverage(repoRoot, laneId, lane)
      applyTransition(lane, "handoff confirm-fix", await verify(lane))
    },
  }))
}

// Checked before consuming any override and again under the handoff lock.
// An owner who fixed an earlier range may still amend another peer's work.
export async function amendment(repoRoot, config, laneId, lane, actor, updates) {
  if (actor !== lane.owner || actor === lane.reviewer || identify(config, { actor }) !== actor) {
    throw new Error("Only the lane owner may hand off a fix amendment.")
  }
  const events = await readWorkflowEvents(repoRoot, config, laneId)
  const { fix, recorded } = publicationProof(events, lane, laneId, "amend", updates.reviewHead)
  const tip = await branchTip(repoRoot, { branch: lane.headBranch })
  if (tip !== updates.reviewHead || (updates.headBranch && updates.headBranch !== lane.headBranch) ||
      !await descends(repoRoot, fix.head, tip)) {
    throw new Error("Commit an amendment after fixHead on the lane branch before requesting review.")
  }
  await requireCoverage(repoRoot, laneId, lane)
  return { recorded, fixHead: fix.head, details: { attemptId: fix.attemptId, fixHead: fix.head, confirmedCommits: fix.commits, how: "amend", amendHead: tip } }
}

// Serialize the final deadline check with owner pickup. Never authorize
// another reviewer, release locks, or treat elapsed time as confirmation.
export async function checkFixDeadline(repoRoot, laneId = "", { waitFor = "" } = {}) {
  const config = await readProjectConfig(repoRoot)
  if (getLaneConfigs(config) && !laneId) return
  const windowMs = getReviewPolicy(config).otherLabWindowMs
  const read = async () => {
    const events = await readWorkflowEvents(repoRoot, config, laneId)
    const applied = events.findLast(e => e.type === "fix-applied")
    if (!applied || (waitFor && applied.details?.attemptId !== waitFor)) return null
    const fix = foldReviewRecord(events).fix
    if (!fix || fix.confirmed || fix.pickedUpAt || fix.attemptId !== applied.details.attemptId ||
        events.findLast(e => e.after?.status)?.after.status !== "fix-confirmation" ||
        events.some(e => e.type === "review-escalation" && e.details?.reason === "fix-unconfirmed"
          && e.details.attemptId === fix.attemptId)) return null
    const remaining = Date.parse(applied.recordedAt) + windowMs - Date.now()
    if (!Number.isFinite(remaining)) throw new Error("The fix has no valid confirmation deadline.")
    return { remaining, fix, owner: applied.before.owner }
  }
  for (;;) {
    const pending = await read()
    if (!pending) return
    if (pending.remaining > 0) {
      if (!waitFor) return
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, pending.remaining)))
      continue
    }
    const file = lanePath(repoRoot, config, laneId)
    return withFileLock(file + ".lock", async () => {
      const current = await read()
      if (!current || current.remaining > 0) return
      await appendWorkflowEvent(repoRoot, config, {
        type: "review-escalation", laneId, actor: current.owner,
        details: { by: "btrain-system", reason: "fix-unconfirmed", attemptId: current.fix.attemptId, fixHead: current.fix.head },
      })
      return "The owner has not picked up the fix. Human attention is required. The lane remains in fix-confirmation."
    })
  }
}
