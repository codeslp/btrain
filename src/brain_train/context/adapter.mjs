// Resolve a lane through btrain's own gates before any receipt is read or
// written. Everything here is read-only.
import path from "node:path"
import { detectCurrentAgent, getLaneConfigs, readAllLaneStates, readProjectConfig, readWorkflowEvents } from "../core.mjs"
import { featureDisabledMessage, isFeatureEnabled } from "../repo_mode.mjs"
import { resolveStateRoot } from "../worktree.mjs"
import { ScoutError } from "../../context_scout/contract.mjs"
import { sameAgent } from "./receipt.mjs"

export const FEATURE = "context_scout"
const active = new Set(["in-progress", "changes-requested", "repair-needed"])

export async function resolveLane(repoRoot, laneId, { write = false } = {}) {
  const config = await readProjectConfig(repoRoot)
  if (!isFeatureEnabled(config, FEATURE)) throw new ScoutError(featureDisabledMessage(FEATURE, "local context"))
  const laneConfig = (getLaneConfigs(config) ?? []).find(lane => lane.id === laneId)
  if (!laneConfig) throw new ScoutError("Name a configured lane with --lane.")
  const lane = (await readAllLaneStates(repoRoot, config)).find(state => state._laneId === laneId)
  const { status, agentName } = detectCurrentAgent(config)
  if (status !== "verified" || ![lane.owner, ...(write ? [] : [lane.reviewer])].some(name => sameAgent(name, agentName))) {
    throw new ScoutError(write ? "Only the verified lane owner can change its context." : "Only the lane owner or assigned reviewer can read its context.")
  }
  if (write && !active.has(lane.status)) throw new ScoutError("The lane needs an active claim.")
  return { config, lane, events: await readWorkflowEvents(repoRoot, config, laneId),
    handoffPath: path.resolve(resolveStateRoot(repoRoot), laneConfig.handoffPath) }
}
