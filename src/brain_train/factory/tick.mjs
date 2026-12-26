// Spec 029 FR-021, FR-026, FR-033: one short pass over the active run.
//
// launchd starts a tick every five minutes, and a worker starts one when it
// ends. A tick never waits for a worker. Every step can be repeated, so a tick
// that dies anywhere loses nothing and starts nothing twice.

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, openSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { listLocks, readProjectConfig, withFileLock } from "../core.mjs"
import { listConfiguredAgents, runnerValueOf } from "../review/labs.mjs"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { namedNeeds } from "./checks.mjs"
import { readConfirmedCharter } from "./charter.mjs"
import { clonePaths, discardClone, git } from "./clone.mjs"
import { dueCombination, isCombining, reserveCombination } from "./combined.mjs"
import { askToStop, claimJob, failed, jobDir, readJobFile, stopPrograms } from "./job.mjs"
import { labelFor, removeEntry } from "./launchd.mjs"
import { appendEvent, hasPlace, readLedger } from "./ledger.mjs"
import { endGroup, isAlive, startedAfter } from "./process.mjs"
import { claimChecks, providerOfAgent, readProviders, reportFailure, reportSuccess } from "./providers.mjs"
import { isFix } from "./problems.mjs"
import { jobRefusals, roleOf } from "./refusals.mjs"
import { hasWork, jobLimit, judgeJob, nextStep, STALL_MS } from "./reconcile.mjs"
import { writePullRequest, writeReport } from "./report.mjs"
import { needsSlackLink } from "./slack.mjs"
import { debtClone, stopReviewers } from "./review.mjs"

const CLI = fileURLToPath(new URL("../cli.mjs", import.meta.url))
const MIN_FREE_BYTES = 5 * 1024 ** 3
const MAX_STEPS = 100
// Longer than any job. It applies only when the charter cannot be read.
const UNKNOWN_LIMIT_MS = 12 * 3_600_000

const readJson = async (file) => {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }
}

/** The folder of the current or last run, or "". */
export async function activeRun(root) {
  const active = await readJson(path.join(root, "active.json"))
  return active ? path.join(root, "runs", path.basename(active.run)) : ""
}

/** Start a factory command that outlives this process. */
export function launchDetached(root, args, { env }) {
  const log = openSync(path.join(root, "workers.log"), "a", 0o600)
  try {
    const child = spawn(process.execPath, [CLI, "factory", ...args], { cwd: root, env: { ...env, BTRAIN_FACTORY_ROOT: root }, detached: true, stdio: ["ignore", log, log] })
    child.on("error", () => {})
    child.unref()
  } finally {
    closeSync(log)
  }
}

export async function freeBytes(root) {
  const disks = await Promise.all([root, "/"].map((place) => fs.statfs(place)))
  return Math.min(...disks.map(({ bavail, bsize }) => bavail * bsize))
}

/** FR-025: a value that changes when the builder commits or changes a file. */
async function workMark(tree) {
  if (!await fs.access(path.join(tree, ".git")).then(() => true, () => false)) return "none"
  const head = await git(tree, ["rev-parse", "HEAD"]).catch(() => "")
  // Without optional locks, or this could make the builder's own git fail.
  const status = await git(tree, ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"], { trim: false })
  const stats = await Promise.all(status.split("\0").filter(Boolean).map(async (entry) => {
    const stat = await fs.stat(path.join(tree, entry.slice(3))).catch(() => null)
    return `${entry} ${stat?.size} ${stat?.mtimeMs}`
  }))
  return createHash("sha256").update([head, ...stats].join("\n")).digest("hex")
}

async function progressAt({ runDir, state, now, slept }, job) {
  const file = path.join(jobDir(runDir, job.job), "progress.json")
  const mark = await workMark(path.join(clonePaths(runDir, state.features[job.feature].repo).features, job.feature))
  const seen = await readJson(file)
  // Nothing works while the computer sleeps, so that time does not count.
  if (seen?.mark === mark && !slept) return seen.at
  await writeJsonAtomic(file, { mark, at: now })
  return now
}

async function observeJob(context, job) {
  const { runDir, now } = context
  const claim = await readJobFile(runDir, job.job, "claim.json")
  // Look at the process first. It can write its result and end in between.
  const alive = claim.pid ? await isAlive(claim) : false
  const found = await readJobFile(runDir, job.job, "result.json")
  // While its wrapper runs, a result can come from the project's own code.
  const result = alive && claim.pid !== process.pid ? {} : found
  const stop = await fs.stat(path.join(jobDir(runDir, job.job), "stop")).catch(() => null)
  const builds = alive && !result.event && ["build", "fix"].includes(job.kind)
  return {
    claim: alive ? "alive" : claim.pid || claim.damaged ? "dead" : "none", identity: claim, result: result.event ? result : null, stopAskedAt: stop?.mtimeMs ?? 0,
    progressAt: builds ? await progressAt(context, job) : now,
  }
}

const needsOf = (charter, feature, kind) => namedNeeds(roleOf(kind), charter?.repos[feature.repo] ?? {})

/** Save what a finished job learned about its provider, then its event. */
async function recordResult({ root, runDir, state, charter, configs, now }, job, result) {
  const feature = state.features[job.feature]
  const startedAt = Date.parse(job.plannedAt)
  for (const report of result.providers ?? []) await reportFailure(root, report, { now, startedAt })
  const { event } = result
  const worked = ["verdict-recorded", "debt-paid"].includes(event.type) && !event.recoveredFrom ? event.reviewer : event.outcome === "completed" ? feature.builder : ""
  const provider = worked && configs[feature.repo] ? providerOfAgent(configs[feature.repo], worked) : ""
  if (provider) await reportSuccess(root, provider, { now, startedAt })
  const refusals = await jobRefusals(runDir, job.job, needsOf(charter, feature, job.kind))
  try {
    if (event.job !== job.job) throw new Error("The result names another job.")
    await appendEvent(runDir, { ...event, ...refusals })
  } catch (error) {
    // A full disk or a busy lock says nothing about the result. Try it again later.
    if (error.code || /Timed out/.test(error.message)) throw error
    // The job must end, or the feature would wait for ever.
    await appendEvent(runDir, { ...failed(job.job, "crashed", `The result was refused. ${error.message}`).event, ...refusals })
  }
  if (event.type === "debt-paid" && feature.state === "ready" && charter) await writePullRequest(runDir, { state: await readLedger(runDir), charter, feature: feature.id })
  const denied = result.denied ?? []
  for (const action of [...denied.slice(0, 20), ...(denied.length > 20 ? [`and ${denied.length - 20} more`] : [])]) {
    await appendEvent(runDir, { type: "action-refused", action, reason: "The charter does not allow it.", feature: feature.id })
  }
}

async function endLostJob({ runDir, state, charter }, job, evidence) {
  await stopPrograms(runDir, job.job)
  if (["review", "debt"].includes(job.kind)) await stopReviewers(jobDir(runDir, job.job))
  if (job.kind === "debt") await discardClone(runDir, debtClone(job.job))
  await appendEvent(runDir, { ...failed(job.job, "crashed", evidence).event, ...await jobRefusals(runDir, job.job, needsOf(charter, state.features[job.feature], job.kind)) })
}

async function settleJob(context, job) {
  const { runDir, state, charter, now, launch, step } = context
  const limitMs = charter ? jobLimit(job.kind, charter.repos[state.features[job.feature].repo], { proof: isFix(state.features[job.feature]) }) : UNKNOWN_LIMIT_MS
  let seen = await observeJob(context, job)
  let action = judgeJob(job, seen, { now, limitMs, ended: state.status === "ended" })
  if (action === "start") launch(["work", "--run", path.basename(runDir), "--job", job.job])
  if (action === "stop") {
    await askToStop(runDir, job.job, "stalled")
    await stopPrograms(runDir, job.job, { ask: true })
  }
  if (action === "abandon" && await claimJob(jobDir(runDir, job.job))) await endLostJob(context, job, "The job could not start.")
  if (action === "kill") {
    await endGroup(seen.identity)
    seen = await observeJob(context, job)
    action = seen.result ? "record" : "lost"
  }
  if (action === "record") await recordResult(context, job, seen.result)
  if (action === "lost") await endLostJob(context, job, "The job ended without a result.")
  if (action) await step(`job-${action}`)
}

/** Paths that sessions hold in the owner's checkout, or null when unknown. */
async function ownerLocks(repo) {
  try {
    // A pattern such as `src/*.js` holds its folder.
    return (await listLocks(repo.path)).map((lock) => {
      const parts = path.posix.normalize(lock.path).split("/").filter((part) => part && part !== ".")
      const pattern = parts.findIndex((part) => /[*?[{]/.test(part))
      return (pattern < 0 ? parts : parts.slice(0, pattern)).join("/")
    })
  } catch {
    return null
  }
}

async function readResults(runDir, state) {
  const jobs = Object.values(state.features).map((feature) => feature.lastFailure?.job).filter(Boolean)
  return Object.fromEntries(await Promise.all(jobs.map(async (job) => [job, await readJobFile(runDir, job, "result.json")])))
}

async function checkProviders({ root, runDir, configs, now, launch }) {
  const known = Object.values(configs).flatMap((config) => listConfiguredAgents(config).map((agent) => providerOfAgent(config, agent)))
  for (const { provider, check } of await claimChecks(root, { now, only: known })) {
    launch(["probe", "--run", path.basename(runDir), "--provider", provider, "--check", check])
  }
}

/** A runner of this run that uses `provider`. */
export async function runnerFor(runDir, provider) {
  for (const repo of new Set(Object.values((await readLedger(runDir)).features).map((feature) => feature.repo))) {
    const config = await readProjectConfig(clonePaths(runDir, repo).main)
    const agent = listConfiguredAgents(config).find((name) => providerOfAgent(config, name) === provider)
    if (agent) return runnerValueOf(config, agent)
  }
  throw new Error(`No agent of this run uses ${provider}.`)
}

async function removeSchedule(root) {
  if (await readJson(path.join(root, "schedule.json"))) await removeEntry(labelFor(root))
}

async function pass(root, runDir, { env, now: clock, launch, step, free, unschedule }) {
  const now = clock()
  const errors = []
  const attempt = async (label, action) => {
    try {
      return await action()
    } catch (error) {
      if (error.dies) throw error
      errors.push(`${label}: ${error.message}`)
      return null
    }
  }
  let state = await readLedger(runDir)
  const confirmed = await attempt("Charter", () => readConfirmedCharter(runDir, { digest: state.digest, startedAt: Date.parse(state.startedAt), now }))
  const charter = confirmed?.charter ?? null
  const repos = [...new Set(Object.values(state.features).map((feature) => feature.repo))]
  const configs = {}
  const heads = {}
  for (const repo of repos) {
    await attempt(repo, async () => {
      const { main } = clonePaths(runDir, repo)
      ;[configs[repo], heads[repo]] = [await readProjectConfig(main), await git(main, ["rev-parse", "HEAD"])]
    })
  }
  const lastBeat = await readJson(path.join(root, "heartbeat.json")).catch(() => null)
  const slept = lastBeat !== null && now - Date.parse(lastBeat.at) > STALL_MS
  const context = { slept, root, runDir, state, charter, configs, now, step, launch: (args) => launch(root, args, { env }) }

  await Promise.all(Object.values(state.jobs).filter((job) => !job.endedAt).map((job) => attempt(job.job, () => settleJob(context, job))))
  state = await readLedger(runDir)
  const open = () => Object.values(state.jobs).filter((job) => !job.endedAt)
  if (state.status === "running" && confirmed?.expired && !open().length) state = await appendEvent(runDir, { type: "run-ended", reason: "The charter's end date passed." }, { now: clock })

  let blocked = ""
  if (state.status !== "running") blocked = `The run is ${state.status}.${state.reason ? ` ${state.reason}` : ""}`
  else if (!charter) blocked = "The charter cannot be used."
  else if (confirmed.expired) blocked = "The charter's end date passed."
  else if (Object.keys(configs).length < repos.length) blocked = "A project's clone cannot be read."
  else if (await free(root) < MIN_FREE_BYTES) blocked = "Less than 5 GB of storage is free."
  if (state.status !== "ended") await attempt("Provider checks", () => checkProviders(context))

  let waits = {}
  if (!blocked) {
    const locks = Object.fromEntries(await Promise.all(repos.map(async (repo) => [repo, await ownerLocks(charter.repos[repo])])))
    const combining = await isCombining(runDir, now)
    const skip = new Set()
    await attempt("Next step", async () => {
      for (let count = 0; count < MAX_STEPS; count += 1) {
        const next = nextStep({ state, configs, record: await readProviders(root), heads, ownerLocks: locks, results: await readResults(runDir, state), combining, skip, now })
        waits = next.waits
        if (!next.event) return
        const { feature } = next.event
        const saved = await attempt(feature, async () => {
          if (next.event.type === "feature-ready") await writePullRequest(runDir, { state, charter, feature })
          return appendEvent(runDir, next.event, { now: clock })
        })
        // One feature that cannot go on must not stop the others.
        if (!saved) { skip.add(feature); continue }
        state = saved
        await step(`after-${next.event.type}`)
        if (next.event.type === "job-planned") context.launch(["work", "--run", path.basename(runDir), "--job", next.event.job])
        await step("after-start")
      }
      throw new Error("The factory took too many steps in one pass.")
    })
    if (!combining && hasPlace(state, "check")) await attempt("Combined check", async () => {
      for (const repo of repos) {
        const job = await dueCombination(runDir, state, repo, now)
        if (!job) continue
        await reserveCombination(runDir, job, now)
        await step("after-reserve")
        context.launch(["combine", "--run", path.basename(runDir), "--repo-name", repo, "--job", job])
        return
      }
    })
  }

  const beat = { at: new Date(now).toISOString(), run: path.basename(runDir), status: state.status, running: open().map((job) => job.job), blocked, waits, errors, done: !hasWork(state) }
  await fs.appendFile(path.join(runDir, "ticks.jsonl"), `${JSON.stringify(beat)}\n`, { mode: 0o600 })
  await writeJsonAtomic(path.join(root, "heartbeat.json"), beat)
  await step("after-heartbeat")
  await writeReport(root, runDir, { now })
  if (await needsSlackLink(runDir, charter)) launch(root, ["slack", "--run", path.basename(runDir)], { env })
  // Last, because launchd ends this process with its entry.
  if (state.status === "ended" && !open().length) await unschedule(root)
  return beat
}

/**
 * Remove locks whose process number belongs to a newer program. btrain's lock
 * looks only at the number, so it would wait for that program.
 */
async function clearOldLocks(places) {
  for (const place of places) {
    for (const name of await fs.readdir(place).catch(() => [])) {
      const file = path.join(place, name)
      const stat = await fs.stat(file).catch(() => null)
      const pid = Number(/^owner-[0-9a-f]+-(\d+)-/.exec(name)?.[1])
      // Start times are in whole seconds.
      if (stat && pid && await startedAfter(pid, stat.mtimeMs + 2000)) await fs.unlink(file).catch(() => {})
    }
  }
}

/**
 * Run one pass. Returns null when there is no run or another pass is active.
 * `launch`, `step`, `now`, `free` and `unschedule` are replaced only in tests.
 */
export async function runTick(root, { env = process.env, now = Date.now, launch = launchDetached, step = async () => {}, free = freeBytes, unschedule = removeSchedule, waitMs = 2000 } = {}) {
  const runDir = await activeRun(root)
  if (!runDir) return null
  await clearOldLocks([path.join(root, "tick.lock"), path.join(root, "providers.json.lock"), path.join(runDir, "events.jsonl.lock"), path.join(runDir, "slack-process.json.lock")])
  let entered = false
  try {
    return await withFileLock(path.join(root, "tick.lock"), () => {
      entered = true
      return pass(root, runDir, { env, now, launch, step, free, unschedule })
    }, { timeoutMs: waitMs })
  } catch (error) {
    if (entered || !/Timed out waiting for file lock/.test(error.message)) throw error
    return null
  }
}
