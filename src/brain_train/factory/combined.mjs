// Spec 029: do the finished features of one project still work together? The
// result is only information for the owner. No branch changes.

import fs from "node:fs/promises"
import path from "node:path"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { clonePaths, discardCopy, git, openCheckCopy } from "./clone.mjs"
import { claimJob, jobDir, readJobFile, recordPrograms, stopPrograms } from "./job.mjs"
import { readLedger } from "./ledger.mjs"
import { isAlive } from "./process.mjs"
import { UNCLAIMED_MS } from "./reconcile.mjs"
import { runChecks } from "./worker.mjs"

const EVERY_MS = 20 * 3_600_000
const TIMEOUT_MS = 3_600_000
// No job of a feature can have this name, because an ID has no full stop.
const PREFIX = "combined."
export const combinedPath = (runDir, repo) => path.join(runDir, "combined", `${repo}.json`)
export const readCombined = (runDir, repo) => fs.readFile(combinedPath(runDir, repo), "utf8").then(JSON.parse).catch(() => null)

const finished = (state, repo) => Object.values(state.features).filter((feature) => feature.repo === repo && ["ready", "accepted"].includes(feature.state) && feature.head)

/** The key of the combination to check now, or "". It runs at most once a day. */
export async function dueCombination(runDir, state, repo, now) {
  const features = finished(state, repo)
  if (features.length < 2) return ""
  const heads = features.map((feature) => feature.head).join(" ")
  const last = await readCombined(runDir, repo)
  return last && ((last.heads === heads && last.conflicts) || now - Date.parse(last.at) < EVERY_MS) ? "" : `${PREFIX}${repo}.${new Date(now).toISOString().replace(/\D/g, "").slice(0, 12)}`
}

/** Hold the check place before the program starts, so the next pass cannot give it away. */
export async function reserveCombination(runDir, job, now) {
  await fs.mkdir(jobDir(runDir, job), { recursive: true, mode: 0o700 })
  await writeJsonAtomic(path.join(jobDir(runDir, job), "reserved.json"), { at: new Date(now).toISOString() })
}

/** A program that never came gives its place back, and can then no longer start. */
async function isReserved(runDir, job, now) {
  const { at } = await readJobFile(runDir, job, "reserved.json")
  if (!at) return false
  return Math.abs(now - Date.parse(at)) <= UNCLAIMED_MS || !await claimJob(jobDir(runDir, job))
}

/** A check whose wrapper died gives its place back after its own programs are stopped. */
async function isRunning(runDir, job, claim) {
  if (await isAlive(claim)) return true
  await stopPrograms(runDir, job)
  return false
}

/** The combined checks that run now or are about to. */
export async function runningCombinations(runDir, now = Date.now()) {
  const names = (await fs.readdir(path.join(runDir, "jobs")).catch(() => [])).filter((name) => name.startsWith(PREFIX))
  const running = []
  for (const name of names) {
    if ((await readJobFile(runDir, name, "result.json")).event) continue
    const claim = await readJobFile(runDir, name, "claim.json")
    if (claim.pid ? await isRunning(runDir, name, claim) : await isReserved(runDir, name, now)) running.push(name)
  }
  return running
}

/** A combined check uses a check place (FR-033). */
export const isCombining = async (runDir, now) => (await runningCombinations(runDir, now)).length > 0

export async function runCombined(runDir, { state, charter, repo, job, env }) {
  const dir = path.join(runDir, "jobs", job)
  if (!await claimJob(dir) || (await readLedger(runDir)).status === "ended") return null
  const features = finished(state, repo)
  const found = { at: new Date().toISOString(), heads: features.map((feature) => feature.head).join(" "), features: features.map((feature) => feature.id), conflicts: null, passed: null }
  await fs.mkdir(path.join(runDir, "combined"), { recursive: true, mode: 0o700 })
  // Saved first, so a check that dies is not started again at every tick.
  await writeJsonAtomic(combinedPath(runDir, repo), found)
  const conflicts = []
  let result
  const tree = await openCheckCopy(runDir, repo, `${job}-merge`, features[0].head)
  try {
    for (const { id, head } of features.slice(1)) {
      const merged = await git(tree, ["-c", "user.name=btrain factory", "-c", "user.email=factory@btrain.invalid", "merge", "--quiet", "--no-edit", "--no-verify", "--no-ff", "--no-gpg-sign", head]).then(() => true, () => false)
      if (merged) continue
      const files = (await git(tree, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean)
      if (!files.length) throw new Error(`git could not combine ${id}.`)
      conflicts.push({ feature: id, files })
      await git(tree, ["merge", "--abort"]).catch(() => git(tree, ["reset", "--quiet", "--merge"]))
    }
    const head = await git(tree, ["rev-parse", "HEAD"])
    result = await runChecks({
      runDir, dir, job: { job, head }, feature: { id: "combined", repo }, repo: charter.repos[repo], env, timeoutMs: TIMEOUT_MS,
      ...recordPrograms(dir),
    })
    if (result.event.type === "check-recorded") found.passed = result.event.passed
    found.detail = result.feedback.slice(0, 600)
    found.conflicts = conflicts
  } finally {
    await discardCopy(runDir, repo, tree).catch(() => {})
  }
  await writeJsonAtomic(path.join(dir, "result.json"), result)
  await writeJsonAtomic(combinedPath(runDir, repo), found)
  return found
}
