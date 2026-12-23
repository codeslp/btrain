// Spec 029: do the finished features of one project still work together? The
// result is only information for the owner. No branch changes.

import fs from "node:fs/promises"
import path from "node:path"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { clonePaths, discardCopy, git, openCheckCopy } from "./clone.mjs"
import { claimJob, readJobFile } from "./job.mjs"
import { isAlive, processIdentity } from "./process.mjs"
import { runChecks } from "./worker.mjs"

const EVERY_MS = 20 * 3_600_000
const TIMEOUT_MS = 3_600_000
export const combinedPath = (runDir, repo) => path.join(runDir, "combined", `${repo}.json`)
export const readCombined = (runDir, repo) => fs.readFile(combinedPath(runDir, repo), "utf8").then(JSON.parse).catch(() => null)

const finished = (state, repo) => Object.values(state.features).filter((feature) => feature.repo === repo && ["ready", "accepted"].includes(feature.state) && feature.head)

/** The key of the combination to check now, or "". It runs at most once a day. */
export async function dueCombination(runDir, state, repo, now) {
  const features = finished(state, repo)
  if (features.length < 2) return ""
  const heads = features.map((feature) => feature.head).join(" ")
  const last = await readCombined(runDir, repo)
  return last && (last.heads === heads || now - Date.parse(last.at) < EVERY_MS) ? "" : `combined-${repo}-${new Date(now).toISOString().replace(/\D/g, "").slice(0, 12)}`
}

/** True while a combined check runs. It uses a check place (FR-033). */
export async function isCombining(runDir) {
  const names = (await fs.readdir(path.join(runDir, "jobs")).catch(() => [])).filter((name) => name.startsWith("combined-"))
  for (const name of names) {
    if ((await readJobFile(runDir, name, "result.json")).event) continue
    if (await isAlive(await readJobFile(runDir, name, "claim.json"))) return true
  }
  return false
}

export async function runCombined(runDir, { state, charter, repo, job, env }) {
  const dir = path.join(runDir, "jobs", job)
  if (!await claimJob(dir)) return null
  const features = finished(state, repo)
  const found = { at: new Date().toISOString(), heads: features.map((feature) => feature.head).join(" "), features: features.map((feature) => feature.id), conflicts: [], passed: null }
  await fs.mkdir(path.join(runDir, "combined"), { recursive: true, mode: 0o700 })
  // Saved first, so a check that dies is not started again at every tick.
  await writeJsonAtomic(combinedPath(runDir, repo), found)
  const tree = await openCheckCopy(runDir, repo, `${job}-merge`, features[0].head)
  try {
    for (const { id, head } of features.slice(1)) {
      const merged = await git(tree, ["-c", "user.name=btrain factory", "-c", "user.email=factory@btrain.invalid", "merge", "--quiet", "--no-edit", "--no-verify", head]).then(() => true, () => false)
      if (merged) continue
      const files = (await git(tree, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean)
      found.conflicts.push({ feature: id, files })
      await git(tree, ["merge", "--abort"]).catch(() => git(tree, ["reset", "--quiet", "--merge"]))
    }
    const head = await git(tree, ["rev-parse", "HEAD"])
    const result = await runChecks({
      runDir, dir, job: { job, head }, feature: { id: "combined", repo }, repo: charter.repos[repo], env, timeoutMs: TIMEOUT_MS,
      onStart: async (pid) => writeJsonAtomic(path.join(dir, "process.json"), await processIdentity(pid)),
    })
    if (result.event.type === "check-recorded") found.passed = result.event.passed
    found.detail = result.feedback.slice(0, 600)
    await writeJsonAtomic(path.join(dir, "result.json"), result)
  } finally {
    await discardCopy(runDir, repo, tree).catch(() => {})
  }
  await writeJsonAtomic(combinedPath(runDir, repo), found)
  return found
}
