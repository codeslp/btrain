import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { appendWorkflowEvent, getLaneConfigs, readWorkflowEvents, withFileLock } from "../core.mjs"
import { resolveStateRoot } from "../worktree.mjs"
import { ScoutError } from "../../context_scout/contract.mjs"
import { continuity } from "../../context_scout/continuity.mjs"
import { digest } from "../../context_scout/identity.mjs"
import { scopePath } from "../../context_scout/policy.mjs"
import { resolveLane } from "./adapter.mjs"
import { ATTACHED, FAILED, buildReceipt, claimOf, receiptsFor, sameAgent } from "./receipt.mjs"

const exec = promisify(execFile)

async function checkWorktree(repoRoot, lane) {
  if (!lane.headBranch) return
  const { stdout } = await exec("git", ["branch", "--show-current"], { cwd: repoRoot })
  if (stdout.trim() !== lane.headBranch) throw new ScoutError("Attach from the lane's own worktree and branch.")
}

export async function attach(repoRoot, { laneId, id, question = "" }) {
  const before = await resolveLane(repoRoot, laneId, { write: true })
  const claim = claimOf(before.events)
  await checkWorktree(repoRoot, before.lane)
  // Revalidate the private record outside the workflow locks.
  const report = await continuity("show", { repo: repoRoot, id, detail: "audit", ...(question && { expectedTask: question }) })
  const investigation = digest("btrain-lane-receipt\0" + id)
  const receipt = buildReceipt(report, { claim, investigation, question, owner: before.lane.owner, files: before.lane.lockedFiles ?? [] })

  // One repository-wide lock, so two lanes cannot both take an investigation.
  const lock = path.join(resolveStateRoot(repoRoot), ".btrain", "context-attach.lock")
  return withFileLock(lock, () => withFileLock(before.handoffPath + ".lock", async () => {
    const { config, lane, events } = await resolveLane(repoRoot, laneId, { write: true })
    if (!claim || claimOf(events) !== claim || !sameAgent(lane.owner, receipt.owner)) throw new ScoutError("The claim changed. Attach again.", 1)
    for (const other of getLaneConfigs(config)) {
      const log = other.id === laneId ? events : await readWorkflowEvents(repoRoot, config, other.id)
      if (log.some(event => event.type === ATTACHED && event.details?.receipt?.investigation === investigation &&
          event.details.receipt.claim !== claim)) {
        throw new ScoutError("This investigation belongs to another claim. Start a new one.")
      }
    }
    const current = receiptsFor(events, claim).find(item => item.investigation === investigation)
    if (current && current.revision > receipt.revision) throw new ScoutError("A newer revision is attached.", 1)
    if (current?.revision === receipt.revision) return { status: "unchanged", receipt: current }
    receipt.question ||= current?.question ?? ""
    await appendWorkflowEvent(repoRoot, config, { type: ATTACHED, laneId, actor: lane.owner, details: { receipt } })
    return { status: "attached", receipt }
  }))
}

export async function reportFailure(repoRoot, { laneId, paths }) {
  const failed = paths.map(scopePath)
  if (!failed.length) throw new ScoutError("Name the failing file with --failed.")
  const { handoffPath } = await resolveLane(repoRoot, laneId, { write: true })
  await withFileLock(handoffPath + ".lock", async () => {
    const { config, lane, events } = await resolveLane(repoRoot, laneId, { write: true })
    const claim = claimOf(events)
    if (!receiptsFor(events, claim).length) throw new ScoutError("No receipt is attached to this claim.")
    await appendWorkflowEvent(repoRoot, config, { type: FAILED, laneId, actor: lane.owner, details: { claim, paths: failed } })
  })
}
