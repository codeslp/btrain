// Spec 029 FR-030, FR-032, FR-034: prove, before the owner leaves, that a run
// can work. launchd starts these checks, so they meet the same conditions as
// the run. Each finding is "pass", "fail", "warning" or "unknown". Only a
// "fail" stops the start.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { readProjectConfig } from "../core.mjs"
import { runnerValueOf } from "../review/labs.mjs"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { pathContains, pathsOverlap, readCharter } from "./charter.mjs"
import { clonePaths, git, prepareClone } from "./clone.mjs"
import { runtimeProblem } from "./launchd.mjs"
import { readLedger } from "./ledger.mjs"
import { probeRunner } from "./probe.mjs"
import { processIdentity } from "./process.mjs"
import { chooseReviewer, reportFailure, reportSuccess } from "./providers.mjs"
import { readHidden } from "./hidden.mjs"
import { channelOf, slackProblem } from "./slack.mjs"
import { activeRun } from "./tick.mjs"
import { describeRole, inTurn, testRole } from "./roles.mjs"
import { builderCommand, runChecks } from "./worker.mjs"

const exec = promisify(execFile)
const GB = 1024 ** 3
const NEED_BYTES = 10 * GB
export const VALID_MS = 12 * 3_600_000
const CHECK_MS = 30 * 60_000
const ROLES_AT_ONCE = 4
const REASONS = { quota: "its usage limit is reached", auth: "it is signed out", connection: "the connection failed", missing: "it is not installed", model: "its model is not available", overtime: "it did not answer in time" }
const AUTO_START = /^\s*(?:-\s*)?(?:push|pull_request|pull_request_target)\s*:?|on:\s*\[?[^#\n]*\b(?:push|pull_request)/m

export const charterDigest = (text) => createHash("sha256").update(text).digest("hex")
const tell = (area, status, detail, fix = "") => ({ area, status, detail, fix })
const run = async (command, args, options = {}) => (await exec(command, args, { timeout: 20_000, ...options })).stdout

export function powerFindings({ battery, settings, updates }) {
  const findings = []
  const value = (name) => Number(new RegExp(`^\\s*${name}\\s+(\\d+)`, "m").exec(settings)?.[1] ?? NaN)
  findings.push(/AC Power/.test(battery) ? tell("Power", "pass", "On AC power.") : tell("Power", "fail", "The computer runs on its battery.", "Connect the power adapter."))
  findings.push(value("SleepDisabled") === 1 || value("sleep") === 0 ? tell("Sleep", "pass", "The computer does not sleep.")
    : tell("Sleep", "fail", "The computer can go to sleep.", "Turn on \"Prevent automatic sleeping\" in System Settings, Energy."))
  if (!updates || updates.automatic === null) findings.push(tell("Updates", "unknown", "The macOS update settings cannot be read.", "Turn off automatic macOS updates."))
  else {
    findings.push(updates.automatic
      ? tell("Updates", "fail", `macOS can restart to install an update${updates.waiting ? " and one is waiting" : ""}. The run ends at the login window.`,
        "Install the update now, then turn off \"Install macOS updates\" in System Settings, General, Software Update, until you are back.")
      : tell("Updates", "pass", "macOS does not install updates by itself."))
  }
  return findings
}

async function readPower() {
  if (process.platform !== "darwin") return [tell("Power", "unknown", "Only macOS power settings can be checked.")]
  const settings = await run("defaults", ["export", "/Library/Preferences/com.apple.SoftwareUpdate", "-"]).catch(() => null)
  const choice = /<key>AutomaticallyInstallMacOSUpdates<\/key>\s*<(true|false|integer>[01])/.exec(settings ?? "")?.[1]
  // Without the key, macOS uses a default that differs between versions.
  const automatic = choice ? ["true", "integer>1"].includes(choice) : null
  const waiting = settings && /<key>AutoInstallProductKeys<\/key>\s*<array>[^/]*<string>MSU_UPDATE/.test(settings.replace(/<string>(?!MSU_UPDATE)[^<]*<\/string>/g, ""))
  return powerFindings({
    battery: await run("pmset", ["-g", "batt"]), settings: await run("pmset", ["-g"]), updates: settings === null ? null : { automatic, waiting: Boolean(waiting) },
  })
}

export function storageFindings(disks) {
  return disks.map(({ name, free }) => (free >= NEED_BYTES ? tell("Storage", "pass", `${name} has ${Math.floor(free / GB)} GB free.`)
    : tell("Storage", "fail", `${name} has only ${Math.floor(free / GB)} GB free.`, "Free at least 10 GB.")))
}

async function readStorage(root) {
  const free = async (place) => { const { bavail, bsize } = await fs.statfs(place); return bavail * bsize }
  return storageFindings([{ name: "The system disk", free: await free("/") }, { name: "The factory's disk", free: await free(root) }])
}

/** What a push or pull request would start in this project (FR-030). */
export async function triggerFindings(name, tree) {
  const found = []
  const folder = path.join(tree, ".github", "workflows")
  for (const file of await fs.readdir(folder).catch(() => [])) {
    if (/\.ya?ml$/.test(file) && AUTO_START.test(await fs.readFile(path.join(folder, file), "utf8"))) found.push(`the workflow ${file}`)
  }
  for (const [file, service] of [["vercel.json", "Vercel"], ["netlify.toml", "Netlify"], ["railway.json", "Railway"], ["railway.toml", "Railway"], ["fly.toml", "Fly"], [".gitlab-ci.yml", "GitLab CI"], [".circleci/config.yml", "CircleCI"]]) {
    if (await fs.access(path.join(tree, file)).then(() => true, () => false)) found.push(`${service} (${file})`)
  }
  // A service that was connected on a website leaves nothing in the project.
  return found.length ? tell(`${name}: triggers`, "unknown", `A push or pull request can start ${found.join(", ")}. Other services can be connected outside the project.`)
    : tell(`${name}: triggers`, "unknown", "The project names no service that a push starts. One can still be connected outside the project.")
}

/** SC-009: more slices without a pause must be earned in the run before. */
async function limitFinding(charter, previous) {
  const asked = charter.limits.slices_per_feature
  if (asked <= 3) return []
  const { limits = {}, features = {} } = previous ? await readLedger(previous) : {}
  const decided = Object.values(features).filter((feature) => feature.decision && feature.decision !== "continue")
  const accepted = decided.filter((feature) => feature.decision === "accepted").length
  const allowed = asked <= (limits.slices_per_feature ?? 3) || (decided.length > 0 && accepted * 2 >= decided.length)
  return allowed ? tell("Limits", "pass", `${accepted} of ${decided.length} features of the last run were accepted unchanged.`)
    : tell("Limits", "fail", "The slice limit may rise above 3 only after a run where you accepted at least half of the features unchanged.", "Use 3.")
}

/** Real folders, because two spellings or a link can lead to one place. */
async function placeFindings(root, charter) {
  const findings = []
  const places = [["the factory folder", await fs.realpath(root)]]
  for (const [name, repo] of Object.entries(charter.repos)) {
    const real = await fs.realpath(repo.path).catch(() => "")
    if (!real) { findings.push(tell(name, "fail", `${repo.path} cannot be opened.`, "Correct the path, or give access to that disk.")); continue }
    for (const [other, place] of places) if (pathsOverlap(place, real)) findings.push(tell(name, "fail", `It shares a folder with ${other}.`, "Use separate folders."))
    places.push([name, real])
  }
  return findings
}

async function projectFindings(root, work, name, repo, env) {
  const findings = []
  const say = (...finding) => findings.push(tell(name, ...finding))
  if (repo.push || repo.draft_pr) say("fail", "This version cannot push or open pull requests.", "Set push and draft_pr to false. The text for each pull request is saved.")
  let main
  try {
    main = await prepareClone(work, name, repo)
  } catch (error) {
    say("fail", error.message, "Correct the charter or the project's btrain settings.")
    return { findings, config: null }
  }
  const config = await readProjectConfig(main)
  const head = await git(main, ["rev-parse", "HEAD"])
  const dir = path.join(work, "jobs", `base-${name}`)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const result = await runChecks({
    runDir: work, dir, job: { job: `base-${name}`, head }, feature: { id: "base", repo: name }, repo, env, timeoutMs: CHECK_MS, onStart: async (pid) => { await processIdentity(pid) },
  })
  if (result.event.passed) say("pass", `Setup and checks pass on ${repo.base} at ${head.slice(0, 10)}.`)
  else say("fail", `Checks fail before any change. ${result.feedback.slice(0, 600)}`, `Read ${dir}, then fix the project or its setup commands.`)
  findings.push(await triggerFindings(name, main))
  return { findings, config }
}

async function runnerFindings(root, work, charter, configs, env) {
  const outcomes = new Map()
  const ask = (agent, config) => {
    const runner = runnerValueOf(config, agent)
    if (!outcomes.has(runner)) outcomes.set(runner, probeRunner(runner, { dir: path.join(work, "runners", String(outcomes.size + 1)), env }))
    return outcomes.get(runner)
  }
  const findings = []
  const tests = []
  const startedAt = Date.now()
  for (const [name, repo] of Object.entries(charter.repos)) {
    const config = configs[name]
    if (!config) continue
    try {
      builderCommand({ runner: runnerValueOf(config, repo.builder), worktree: "/", checks: repo.checks, commands: repo.commands })
    } catch (error) {
      findings.push(tell(`${name}: ${repo.builder}`, "fail", error.message, "Correct the runner in the project's .btrain/project.toml."))
      continue
    }
    const record = { providers: {}, changes: [] }
    for (const agent of [repo.builder, ...repo.reviewers]) {
      const { failure, provider, evidence, resetAt, billing } = await ask(agent, config)
      const now = Date.now()
      if (!failure) await reportSuccess(root, provider, { now, startedAt })
      else if (Object.hasOwn(REASONS, failure) && failure !== "overtime") await reportFailure(root, { provider, reason: failure, evidence, resetAt }, { now, startedAt })
      if (billing || failure) record.providers[provider] = { status: "out", observedAt: now }
      if (billing) findings.push(tell(`${name}: ${agent}`, "fail", billing, "Sign in with your subscription and turn paid extra usage off."))
      else if (!failure) {
        findings.push(tell(`${name}: ${agent}`, "pass", "It answered on your subscription."))
        const role = agent === repo.builder ? "builder" : "reviewer"
        tests.push(async () => ({ name, ...await testRole({ role, agent, runner: runnerValueOf(config, agent), repo, dir: path.join(work, "roles", `${name}-${role}-${agent}`), env }) }))
      }
      else {
        const detail = `It did not work, because ${REASONS[failure] ?? "it stopped with an error"}. ${evidence}`
        findings.push(tell(`${name}: ${agent}`, agent === repo.builder ? "fail" : "warning", detail, failure === "auth" ? "Sign in again." : ""))
      }
    }
    if (!chooseReviewer(config, record, { owner: repo.builder, sameLabAllowed: charter.allow.same_lab_review, now: Date.now() })) {
      findings.push(tell(`${name}: reviewers`, "fail", "No reviewer works that the charter permits.", "Sign in to one of them, or allow same_lab_review."))
    }
  }
  // Spec 030 FR-015: each role, with the permissions that it has in the run.
  const results = await inTurn(tests, ROLES_AT_ONCE)
  for (const result of results) {
    const { status, detail, fix } = describeRole(result)
    findings.push(tell(`${result.name}: ${result.role}`, status, detail, fix))
  }
  for (const [name, role] of [...new Set(results.map(({ name, role }) => `${name}\n${role}`))].map((key) => key.split("\n"))) {
    if (results.filter((result) => result.name === name && result.role === role).every(({ status }) => status === "untested")) {
      findings.push(tell(`${name}: ${role}`, "fail", `No ${role} could be tested, so it is not known whether one can do its job.`, "If the reason above can pass, run the check again. btrain can test only Claude, so each role needs one Claude agent."))
    }
  }
  return findings
}

/** Every check. Call it only from the job that `check` installs. */
export async function runReadiness(root, { text, charterFolder, runtime, env, now = Date.now() }) {
  const findings = []
  const gather = async (area, action) => {
    try {
      findings.push(...[await action()].flat())
    } catch (error) {
      findings.push(tell(area, "fail", `This check could not run. ${error.message}`))
    }
  }
  const result = () => ({ digest: charterDigest(text), runtime: runtime.commit, at: new Date().toISOString(), ready: !findings.some(({ status }) => status === "fail"), findings })
  let charter
  try {
    charter = readCharter(text, { startedAt: now })
  } catch (error) {
    findings.push(tell("Charter", "fail", error.message))
    return result()
  }
  const work = path.join(root, "readiness", String(now))
  await fs.mkdir(work, { recursive: true, mode: 0o700 })
  await gather("Runtime", async () => {
    const problem = await runtimeProblem(runtime.dir, runtime.commit)
    return problem ? tell("Runtime", "fail", problem, "Run the check again.") : tell("Runtime", "pass", `The run uses btrain ${runtime.commit.slice(0, 10)}.`)
  })
  await gather("Power", readPower)
  await gather("Storage", () => readStorage(root))
  await gather("Projects", () => placeFindings(root, charter))
  await gather("Limits", async () => limitFinding(charter, await activeRun(root)))
  await gather("Hidden scenarios", async () => {
    const found = []
    for (const { id, hidden } of charter.features) {
      if (!hidden) continue
      const file = path.join(charterFolder, hidden)
      await readHidden(file)
      const real = await fs.realpath(file)
      for (const repo of Object.values(charter.repos)) {
        const project = await fs.realpath(repo.path).catch(() => "")
        if (project && pathContains(project, real)) found.push(tell("Hidden scenarios", "fail", `The file for ${id} is inside a project, where the builder can read it.`, "Move the charter and its scenarios out of the project."))
      }
    }
    return found
  })
  if (charter.slack) {
    for (const channel of new Set([charter.slack.channel, ...Object.values(charter.slack.channels)])) {
      const area = `Slack: ${[...channel === charter.slack.channel ? ["the run"] : [], ...Object.keys(charter.repos).filter((name) => channelOf(charter.slack, name) === channel)].join(", ")}`
      await gather(area, async () => {
        const problem = await slackProblem(channel, { env })
        return problem ? tell(area, "fail", problem, `Add the btrain app to channel ${channel}, or correct [slack] in the charter.`) : tell(area, "pass", "The app can read the channel. The first message proves that it can post.")
      })
    }
  }
  const configs = {}
  for (const [name, repo] of Object.entries(charter.repos)) {
    await gather(name, async () => {
      const project = await projectFindings(root, work, name, repo, env)
      configs[name] = project.config
      return project.findings
    })
  }
  await gather("Runners", () => runnerFindings(root, work, charter, configs, env))
  findings.push(tell("Backup", "warning", "Finished work stays only on this computer, because nothing is pushed.", "Back up the factory folder if you need a second copy."))
  await fs.rm(path.join(work, "clones"), { recursive: true, force: true })
  return result()
}

export const readinessPath = (root) => path.join(root, "readiness.json")
export const saveReadiness = (root, result) => writeJsonAtomic(readinessPath(root), result)

/** Why the last check does not allow this charter to start, or "". */
export function startProblem(result, { digest, commit, now }) {
  if (!result) return "No readiness check was run."
  if (result.digest !== digest) return "The charter changed after the readiness check."
  if (result.runtime !== commit) return "btrain changed after the readiness check."
  if (now - Date.parse(result.at) > VALID_MS) return "The readiness check is more than 12 hours old."
  return result.ready ? "" : "The readiness check found a problem."
}

export function renderReadiness(result) {
  const sign = { pass: "PASS   ", fail: "FAIL   ", warning: "WARNING", unknown: "UNKNOWN" }
  const lines = result.findings.map(({ area, status, detail, fix }) => `${sign[status]}  ${area}: ${detail}${fix && status !== "pass" ? `\n         ${fix}` : ""}`)
  return `${lines.join("\n")}\n\n${result.ready ? "Ready to start." : "Not ready."}`
}
