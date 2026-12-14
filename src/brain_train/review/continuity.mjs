import { realpathSync } from "node:fs"
import { createHash } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolveStateRoot } from "../worktree.mjs"
import { activeAttempt, foldReviewRecord, eventsSinceLastClaim } from "./record.mjs"
import { authorLabs, resolveAgentLab, tierOf } from "./labs.mjs"
import { runReviewRequest } from "./request.mjs"

const exec = promisify(execFile)
const identity = name => String(name || "").trim().toLowerCase()
export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")

export function reviewRound(value = process.env.BTRAIN_PEER_REVIEW_ROUND) {
  if (!value?.startsWith("{")) return { updated: value }
  try { return JSON.parse(value) } catch { return {} }
}

function bindingFor(repoRoot, config, lane, events, laneId) {
  const claim = events.findLast(e => e.type === "claim")
  const request = eventsSinceLastClaim(events).findLast(e => e.after?.status === "needs-review" && e.before?.status !== "needs-review")
  const fields = {
    schema: 1, repo: digest(realpathSync(resolveStateRoot(repoRoot))), laneId,
    claim: digest(claim || null), round: request?.recordedAt || lane.lastUpdated,
    owner: lane.owner, base: lane.reviewBase || lane.base || "", head: lane.reviewHead || "",
    branch: lane.headBranch || "", scope: digest([...(lane.lockedFiles || [])].sort()),
    policy: digest([config.review, config.agents, config.pr_flow, lane.delegationPacket?.acceptance]),
  }
  return { ...fields, key: digest(fields) }
}

async function checkHead(repoRoot, binding) {
  if (!binding.head) return
  const ref = binding.branch && binding.branch !== "HEAD" ? "refs/heads/" + binding.branch : "HEAD"
  const { stdout } = await exec("git", ["rev-parse", "--verify", "--end-of-options", ref], { cwd: repoRoot })
  if (stdout.trim() !== binding.head) throw new Error("The review head changed. Request review of the current revision.")
}

// Called inside the handoff write lock by both verdict paths, and before
// publishing or reusing evidence. A previous runner may have the same name.
export async function verifyAttempt({ repoRoot, config, lane, laneId, events, actor }) {
  const round = reviewRound()
  const active = activeAttempt(foldReviewRecord(events))
  const attempts = eventsSinceLastClaim(events)
  const attempt = attempts.findLast(e => e.type === "review-attempt")?.details
  const binding = attempts.findLast(e => e.type === "review-request")?.details
  if (process.env.BTRAIN_PEER_REVIEW !== "1" || !round.id || active?.id !== round.id || attempt?.attemptId !== round.id
    || lane.status !== "needs-review" || lane.lastUpdated !== round.updated
    || identity(active.reviewer) !== identity(actor) || identity(lane.reviewer) !== identity(actor)
    || active.requestId !== binding?.requestId || !(Date.parse(attempt.deadline) > Date.now())
    || binding.key !== bindingFor(repoRoot, config, lane, events, laneId).key) {
    throw new Error("This review attempt ended or its inputs changed. Recheck the lane before continuing.")
  }
  await checkHead(repoRoot, binding)
  return { attemptId: active.id, tier: active.tier, requestId: active.requestId, deadline: attempt.deadline }
}

export async function runAssignedReview({
  repoRoot, config, laneId, lane, agentName, runner, timeoutMs, lock, readLane, readEvents,
  underLock, append, launch, onEvent,
}) {
  const events = await readEvents()
  const binding = bindingFor(repoRoot, config, lane, events, laneId)
  const authors = new Set([lane.owner, events.findLast(e => e.type === "claim")?.after?.owner].filter(Boolean))
  for (const event of eventsSinceLastClaim(events)) {
    if (event.before?.owner) authors.add(event.before.owner)
    if (event.after?.owner) authors.add(event.after.owner)
  }
  if ([...authors].some(name => name.toLowerCase() === agentName.toLowerCase())) {
    throw new Error("A review attempt cannot run as a lane author.")
  }
  const tier = tierOf(agentName, { config, authorLabs: authorLabs([...authors], config) })
  const current = async () => {
    const latest = await readLane()
    return { ...latest, head: latest.reviewHead, branch: latest.headBranch }
  }
  const write = event => underLock(async () => {
    const latest = await current()
    const history = await readEvents()
    if (event.type === "review-attempt-ended") {
      if (activeAttempt(foldReviewRecord(history))?.id !== event.details.attemptId) return
    } else {
      if (latest.status !== "needs-review" || latest.lastUpdated !== lane.lastUpdated
        || identity(latest.reviewer) !== identity(agentName) || !await lock.stillHeld()
        || bindingFor(repoRoot, config, latest, history, laneId).key !== binding.key) {
        throw new Error("The assigned peer review changed before dispatch.")
      }
      if (!runner.reviewReport) await checkHead(repoRoot, binding)
    }
    await append({ ...event, laneId })
  })
  const previous = eventsSinceLastClaim(events).findLast(e => e.type === "review-request")?.details
  if (previous?.key === binding.key) onEvent("Resuming review request " + previous.requestId + ". Matching checks will be verified before reuse.")
  const outcome = await runReviewRequest({
    assigned: { reviewer: agentName, tier, binding, reason: "assigned" },
    candidates: { [tier === "same-lab" ? "sameLab" : "otherLab"]: [agentName] },
    lock, now: Date.now, maxAttempts: 1, readLane: current, readEvents, writeEvent: write,
    startAttempt: async details => {
      const deadline = new Date(Date.parse(details.startedAt) + timeoutMs).toISOString()
      await write({ type: "review-attempt", actor: lane.owner, details: {
        ...details, schema: 1, by: "btrain-system", nonce: lock.nonce,
        lab: resolveAgentLab(config, agentName), runner: runner.command, deadline,
      } })
    },
    runAttempt: ({ attemptId }) => ({ exit: launch({ ...lane, attemptId }) }),
  })
  if (!outcome.result) throw new Error("Review dispatch stopped: " + outcome.outcome)
  return outcome.result
}
