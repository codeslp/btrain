// Spec 029 FR-001, FR-021, FR-037, FR-038: what the owner can do with a run.

import fs from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { withFileLock } from "../core.mjs"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { compareCharters, confirmCharter, readCharter, readConfirmedCharter, saveAmendment } from "./charter.mjs"
import { clonePaths, prepareClone, saveUncommitted } from "./clone.mjs"
import { runningCombinations } from "./combined.mjs"
import { hiddenPath, readHidden } from "./hidden.mjs"
import { askToStop, jobDir, readJobFile, stopPrograms } from "./job.mjs"
import { installEntry, isLoaded, labelFor, recoveryEntry, removeRunEntries, tickEntry } from "./launchd.mjs"
import { appendEvent, charterAmended, readLedger, runStarted } from "./ledger.mjs"
import { endGroup } from "./process.mjs"
import { SILENT_MS } from "./report.mjs"
import { stopReviewers } from "./review.mjs"
import { activeRun, runTick } from "./tick.mjs"

const RUN = /^[a-z0-9][a-z0-9-]{0,31}$/
const openJobs = (state) => Object.values(state.jobs).filter((job) => !job.endedAt)

export async function currentRun(root) {
  const runDir = await activeRun(root)
  if (!runDir) throw new Error(`There is no factory run in ${root}.`)
  return runDir
}

async function copyHidden(runDir, features, folder) {
  for (const { id, hidden } of features) {
    if (!hidden) continue
    // Copy it now, so a later edit does not change the run.
    const scenarios = await readHidden(path.join(folder, hidden))
    await fs.mkdir(path.dirname(hiddenPath(runDir, id)), { recursive: true, mode: 0o700 })
    await fs.rm(hiddenPath(runDir, id), { force: true })
    await fs.writeFile(hiddenPath(runDir, id), JSON.stringify({ scenarios }), { mode: 0o400 })
  }
}

/** Save the confirmed charter, copy the projects and make the run active. */
export async function createRun(root, { run, text, folder = "", now = Date.now() }) {
  if (!RUN.test(run)) throw new Error("A run name needs lowercase letters, digits and hyphens.")
  const previous = await activeRun(root)
  if (previous && (await readLedger(previous)).status !== "ended") throw new Error(`Run ${path.basename(previous)} has not ended. Stop it first.`)
  const runDir = path.join(root, "runs", run)
  const { charter, digest } = await confirmCharter(runDir, text, { startedAt: now })
  for (const [name, repo] of Object.entries(charter.repos)) await prepareClone(runDir, name, repo)
  await copyHidden(runDir, charter.features, folder)
  await appendEvent(runDir, runStarted(charter, { digest, startedAt: now }))
  await writeJsonAtomic(path.join(root, "active.json"), { run })
  return runDir
}

/** What `text` would change in the current run: `{ runDir, state, charter, changes, added }`. Changes nothing. */
export async function readAmendment(root, text, { now = Date.now() } = {}) {
  const runDir = await currentRun(root)
  const state = await readLedger(runDir)
  if (!["running", "paused"].includes(state.status)) throw new Error(`The run is ${state.status}, so it cannot be amended.`)
  const startedAt = Date.parse(state.startedAt)
  const { charter: before } = await readConfirmedCharter(runDir, { digest: state.digest, startedAt, now })
  const charter = readCharter(text, { startedAt })
  if (Date.parse(charter.expires) <= now) throw new Error("The new end date has passed.")
  return { runDir, state, charter, ...compareCharters(before, charter) }
}

/**
 * FR-060: use the charter that the owner confirmed from the next pass on. Running
 * jobs finish under the old one. `shown` is the run and digest that the owner saw.
 * `schedule` moves the run to this version of btrain. It comes before the event,
 * because an older version may not know that event. After an interruption the
 * owner can give the same command again.
 */
export async function amendRun(root, { text, shown, schedule = async () => {}, folder = "", now = Date.now() }) {
  // One amendment at a time, from the look at the digest to the last write.
  return withFileLock(path.join(root, "amend.lock"), async () => {
    const { runDir, state, charter, added, rechecked } = await readAmendment(root, text, { now })
    if (path.basename(runDir) !== shown.run || state.digest !== shown.digest) throw new Error("The run changed after its changes were shown. Nothing was amended. Give the command again.")
    await copyHidden(runDir, added, folder)
    const digest = await saveAmendment(runDir, text)
    await schedule()
    await appendEvent(runDir, charterAmended(charter, { digest, from: shown.digest, added, rechecked }))
    // It still has the old charter and version. The next pass starts it again.
    const link = await fs.readFile(path.join(runDir, "slack-process.json"), "utf8").then(JSON.parse).catch(() => null)
    if (link) await endGroup(link)
    return runDir
  })
}

/** Let launchd run the ticks and the check that restarts them, with `cli` from the fixed copy of btrain. */
export async function scheduleRun(root, { cli, env = process.env, now = Date.now() }) {
  await writeJsonAtomic(path.join(root, "schedule.json"), { cli, env: tickEntry(root, cli, env).env, at: new Date(now).toISOString() })
  await installEntry(tickEntry(root, cli, env))
  await installEntry(recoveryEntry(root, cli, env))
}

/** FR-037: restart ticks that stopped. This has no other authority. */
export async function recoverRun(root, { now = Date.now(), force = false } = {}) {
  const state = await readLedger(await currentRun(root))
  // The passes also finish and record the work that was open at the end.
  if (state.status === "ended" && !openJobs(state).length) return "The run has ended, so there is nothing to restart."
  const { cli, env, at } = JSON.parse(await fs.readFile(path.join(root, "schedule.json"), "utf8"))
  const beat = await fs.readFile(path.join(root, "heartbeat.json"), "utf8").then(JSON.parse).catch(() => null)
  // A new schedule has had no time for a first pass.
  const seen = Math.max(...[beat?.at, at].map((time) => Date.parse(time) || 0))
  if (!force && now - seen <= SILENT_MS && await isLoaded(labelFor(root))) return "The factory is working."
  await installEntry(tickEntry(root, cli, env))
  return "The factory was restarted."
}

export const pauseRun = async (root, reason) => appendEvent(await currentRun(root), { type: "run-paused", reason })
export const resumeRun = async (root) => appendEvent(await currentRun(root), { type: "run-resumed" })

export async function decideFeature(root, { feature, decision, note = "", shown }) {
  return appendEvent(await currentRun(root), { type: "owner-decision", feature, decision, note, ...(shown ? { shown } : {}) })
}

/** End the run and only the programs that it started. Unsaved work is kept. */
export async function stopRun(root, { reason = "The owner stopped it.", waitMs = 30_000 } = {}) {
  const runDir = await currentRun(root)
  let state = await readLedger(runDir)
  if (state.status !== "ended") state = await appendEvent(runDir, { type: "run-ended", reason })
  await removeRunEntries(root)
  await Promise.all([...openJobs(state).map(({ job }) => job), ...await runningCombinations(runDir)].map(async (job) => {
    await fs.mkdir(jobDir(runDir, job), { recursive: true, mode: 0o700 })
    await askToStop(runDir, job, "stopped")
    const claim = await readJobFile(runDir, job, "claim.json")
    // Its wrapper can start one more program before it sees the request.
    for (const end = Date.now() + waitMs; Date.now() < end && claim.pid && !(await readJobFile(runDir, job, "result.json")).event;) {
      await stopPrograms(runDir, job, { ask: true })
      await stopReviewers(jobDir(runDir, job))
      await delay(250)
    }
    if (claim.pid) await endGroup(claim)
  }))
  await runTick(root, { waitMs: 30_000 })
  const saved = []
  for (const { id, repo } of Object.values(state.features)) {
    const tree = path.join(clonePaths(runDir, repo).features, id)
    if (!await fs.access(path.join(tree, ".git")).then(() => true, () => false)) continue
    const file = path.join(runDir, "features", id, `unsaved-${Date.now()}.patch`)
    if (await saveUncommitted(tree, file)) saved.push(file)
  }
  return { saved }
}
