// Spec 029: the `btrain factory` commands.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import readline from "node:readline/promises"
import { setTimeout as delay } from "node:timers/promises"
import { describeCharter, readCharter, readConfirmedCharter } from "./charter.mjs"
import { runCombined } from "./combined.mjs"
import { runDashboard } from "./dashboard.mjs"
import { collectIntake, renderIntake } from "./intake.mjs"
import { installEntry, labelFor, launchEnv, logFor, pinRuntime, readExitCode, removeEntry } from "./launchd.mjs"
import { readLedger } from "./ledger.mjs"
import { checkProvider } from "./probe.mjs"
import { defaultFactoryRoot } from "./providers.mjs"
import { charterDigest, readinessPath, renderReadiness, runReadiness, saveReadiness, startProblem } from "./readiness.mjs"
import { readStatus, renderReport } from "./report.mjs"
import { amendRun, createRun, currentRun, decideFeature, pauseRun, readAmendment, recoverRun, resumeRun, scheduleRun, stopRun } from "./run.mjs"
import { runSlackLink } from "./slack.mjs"
import { runTick, runnerFor } from "./tick.mjs"
import { runJob } from "./worker.mjs"

const CHECK_WAIT_MS = 90 * 60_000
const DECISIONS = { accept: "accepted", changed: "changed", reject: "rejected", continue: "continue" }
// These are set in sessions of agents, never in the owner's own terminal.
const AGENT_SIGNS = ["BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_PEER_REVIEW", "BTRAIN_LANE_LOCKED", "CLAUDECODE", "CODEX_SANDBOX", "CODEX_THREAD_ID", "CURSOR_AGENT"]

export const HELP = `btrain factory: unattended work under a charter that you confirm.

  intake [--days <n>] [--charter <file>] [--json] [--offline]
                             Show recent work before a run. Changes nothing.
  dashboard [--also <folders>]
                             Show what is blocked, runs and waits in all projects.
    --post --channel <id>    Put it in one pinned Slack message, or update that message.
    --install --channel <id>, --remove
                             Start or stop an update every 5 minutes.
  check --charter <file>     Test everything the run needs. Changes nothing in your projects.
  start --charter <file>     Show the charter, ask you to confirm it, and start.
  amend --charter <file>     Show what changes in the current run, ask you to confirm it,
                             and go on with it and with this version of btrain.
  status [--json]            Show what is ready, what waits for you and what runs.
  pause, resume              Stop or allow new work. Running work continues.
  stop                       End the run and its programs. Work is kept.
  decide <feature> --accept, --changed, --reject or --continue "<answer>"
  recover                    Restart the factory if it stopped.

Guide: docs/factory-mode.md`

const text = (value, name) => {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Use --${name} <value>.`)
  return value
}

/** FR-001, FR-007: a decision that only the owner may make. */
function ownerOnly(action, env) {
  const sign = AGENT_SIGNS.find((name) => env[name])
  if (sign || !process.stdin.isTTY) throw new Error(`Only the owner can ${action}, in a terminal of their own.${sign ? ` This session belongs to an agent (${sign}).` : ""}`)
}

async function readCharterFile(options) {
  const file = path.resolve(text(options.charter, "charter"))
  return { file, body: await fs.readFile(file, "utf8") }
}

const commitOf = (cli) => path.basename(path.resolve(path.dirname(cli), "..", ".."))

/** Run the readiness checks from launchd, as the run itself will be. */
export async function checkCharter(root, { file, body, env = process.env, waitMs = CHECK_WAIT_MS }) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  readCharter(body, { startedAt: Date.now() })
  const cli = await pinRuntime(root)
  const id = randomUUID().slice(0, 8)
  const dir = path.join(root, "readiness", id)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  await fs.writeFile(path.join(dir, "charter.toml"), body, { mode: 0o600 })
  const label = `${labelFor(root)}.check`
  const answer = path.join(dir, "result.json")
  const log = logFor(`${label}-${id}`)
  const cancel = () => removeEntry(label).finally(() => process.exit(130))
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, cancel)
  await installEntry({ label, env: launchEnv(root, env), log, args: [process.execPath, cli, "factory", "check-here", "--id", id, "--folder", path.dirname(file)] })
  try {
    let code = ""
    for (const end = Date.now() + waitMs; Date.now() < end; await delay(1000)) {
      // Read the code first: a job writes its answer before it ends.
      code = await readExitCode(label)
      const found = await fs.readFile(answer, "utf8").catch(() => "")
      if (found) return JSON.parse(found)
      if (/BTRAIN-CHECK-FAILED/.test(await fs.readFile(log, "utf8").catch(() => ""))) break
      if (code) break
    }
    throw new Error(`The readiness check gave no result${code ? ` and ended with code ${code}` : ""}. Read ${log}.`)
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, cancel)
    await removeEntry(label)
  }
}

async function checkHere(root, options, env) {
  const dir = path.join(root, "readiness", path.basename(text(options.id, "id")))
  const cli = process.argv[1]
  const runtime = { dir: path.resolve(path.dirname(cli), "..", ".."), commit: commitOf(cli) }
  try {
    const body = await fs.readFile(path.join(dir, "charter.toml"), "utf8")
    const result = await runReadiness(root, { text: body, charterFolder: text(options.folder, "folder"), runtime, env })
    await saveReadiness(root, result)
    await fs.writeFile(path.join(dir, "result.json.new"), JSON.stringify(result))
    await fs.rename(path.join(dir, "result.json.new"), path.join(dir, "result.json"))
  } catch (error) {
    console.error(`BTRAIN-CHECK-FAILED ${error.stack}`)
  }
}

/** The charter's text, and the fixed copy of btrain that its readiness check used. */
async function readyCharter(root, options) {
  const { file, body } = await readCharterFile(options)
  readCharter(body, { startedAt: Date.now() })
  const cli = await pinRuntime(root)
  const last = await fs.readFile(readinessPath(root), "utf8").then(JSON.parse).catch(() => null)
  const problem = startProblem(last, { digest: charterDigest(body), commit: commitOf(cli), now: Date.now() })
  if (problem) throw new Error(`${problem} Run: btrain factory check --charter ${file}`)
  return { file, body, cli, last }
}

/** Ask for the run's name, which nobody types by accident. */
async function confirmed(question, run) {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout })
  const answer = await prompt.question(`${question}, type its name (${run}): `).finally(() => prompt.close())
  return answer.trim() === run
}

async function amend(root, options, env) {
  ownerOnly("amend a run", env)
  const { file, body, cli, last } = await readyCharter(root, options)
  const { runDir, state, changes, added } = await readAmendment(root, body)
  const run = path.basename(runDir)
  const lines = [...changes, ...added.map(({ id, repo, goal, files }) => `new feature ${id} in ${repo}: ${goal} Files: ${files.join(", ")}`), `btrain ${commitOf(cli).slice(0, 10)} runs the factory from now on`]
  console.log(`Changes in ${run}:\n${lines.map((line) => `- ${line}`).join("\n")}\n\n${renderReadiness(last)}\n`)
  if (!await confirmed("To change this run", run)) { console.log("Nothing was changed."); return 1 }
  await amendRun(root, { text: body, shown: { run, digest: state.digest }, schedule: () => scheduleRun(root, { cli, env }), folder: path.dirname(file) })
  console.log(`${run} goes on with the new charter. Work that runs now finishes first.`)
  return 0
}

async function start(root, options, env) {
  ownerOnly("start a run", env)
  const { file, body, cli, last } = await readyCharter(root, options)
  const charter = readCharter(body, { startedAt: Date.now() })
  const run = `run-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 4)}`
  console.log(`${describeCharter(charter)}\n\n${renderReadiness(last)}\n`)
  if (!await confirmed("To start this run", run)) { console.log("Nothing was started."); return 1 }
  await createRun(root, { run, text: body, folder: path.dirname(file) })
  await scheduleRun(root, { cli, env })
  console.log(`Started ${run}. The page is ${path.join(root, "report.md")}.`)
  return 0
}

export async function runFactoryCommand(command, options, { env = process.env } = {}) {
  const root = path.resolve(typeof options.root === "string" ? options.root : defaultFactoryRoot(env))
  const say = (message) => { console.log(message); return 0 }
  if (options.help || options.h) return say(HELP)
  switch (command) {
    case "intake": {
      const days = options.days === undefined ? 4 : Number(options.days)
      if (!(days > 0 && days <= 30)) throw new Error("Use --days with a number from 1 to 30.")
      const charter = options.charter === undefined ? null : readCharter((await readCharterFile(options)).body, { startedAt: Date.now() })
      const self = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || ""
      const report = await collectIntake({ root, home: env.HOME || os.homedir(), days, charter, offline: Boolean(options.offline), self })
      return say(options.json ? JSON.stringify(report, null, 2) : renderIntake(report))
    }
    case "dashboard": return say(await runDashboard(root, options, { env }))
    case "check": {
      const { file, body } = await readCharterFile(options)
      const result = await checkCharter(root, { file, body, env })
      console.log(renderReadiness(result))
      return result.ready ? 0 : 1
    }
    case "start": return start(root, options, env)
    case "amend": return amend(root, options, env)
    case "status": {
      const runDir = await currentRun(root)
      const status = await readStatus(root, runDir, { now: Date.now() })
      return say(options.json ? JSON.stringify(status, null, 2) : renderReport(status, runDir))
    }
    case "pause": await pauseRun(root, "The owner paused it."); return say("Paused. Running work continues.")
    case "resume": ownerOnly("resume a run", env); await resumeRun(root); return say("Resumed.")
    case "stop": {
      const { saved } = await stopRun(root)
      return say(["Stopped. Branches and clones are kept.", ...saved.map((file) => `Unsaved work: ${file}`)].join("\n"))
    }
    case "decide": {
      ownerOnly("decide on a feature", env)
      const chosen = Object.keys(DECISIONS).filter((name) => options[name] !== undefined)
      if (chosen.length !== 1 || !options._[0]) throw new Error("Use one feature and one of --accept, --changed, --reject or --continue.")
      const note = [options[chosen[0]], options.note].find((value) => typeof value === "string") ?? ""
      await decideFeature(root, { feature: options._[0], decision: DECISIONS[chosen[0]], note })
      return say(`Recorded: ${options._[0]} ${DECISIONS[chosen[0]]}.`)
    }
    case "recover": return say(await recoverRun(root))

    // The factory starts these itself.
    case "tick": await runTick(root, { env }); return 0
    case "slack": await runSlackLink(root, path.join(root, "runs", path.basename(text(options.run, "run"))), { env }); return 0
    case "check-here": await checkHere(root, options, env); return 0
    case "probe": {
      const runDir = path.join(root, "runs", path.basename(text(options.run, "run")))
      await checkProvider(root, { provider: options.provider, check: options.check, runner: await runnerFor(runDir, options.provider), env })
      await runTick(root, { env, waitMs: 60_000 })
      return 0
    }
    case "work": {
      await runJob(path.join(root, "runs", path.basename(text(options.run, "run"))), text(options.job, "job"), { env })
      // The next step need not wait for launchd.
      await runTick(root, { env, waitMs: 60_000 })
      return 0
    }
    case "combine": {
      const runDir = path.join(root, "runs", path.basename(text(options.run, "run")))
      const state = await readLedger(runDir)
      const { charter } = await readConfirmedCharter(runDir, { digest: state.digest, startedAt: Date.parse(state.startedAt), now: Date.now() })
      await runCombined(runDir, { state, charter, repo: options["repo-name"], job: path.basename(text(options.job, "job")), env })
      await runTick(root, { env, waitMs: 60_000 })
      return 0
    }
    case "": case "help": return say(HELP)
    default: throw new Error(`Unknown factory command "${command}".\n\n${HELP}`)
  }
}
