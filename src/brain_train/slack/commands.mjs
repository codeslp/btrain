// Spec 025 WS5. The listener has already persisted the timestamp, approval
// decision and command counters. Resolve canonical input again at dispatch.
import { execFile, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, open } from "node:fs/promises"
import path from "node:path"
import { parseModelCommand } from "./grammar.mjs"
import { VERBS, buildChildArgs } from "./verbs.mjs"

export function childEnvironment(env = process.env) {
  const clean = { ...env }
  for (const key of [
    "BTRAIN_SLACK_BOT_TOKEN", // btrain-allow: env-var-required
    "BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LANE",
    "BTRAIN_LANE_LOCKED", "BTRAIN_REPO", "BTRAIN_LOOP_ACTIVE", "BTRAIN_PEER_REVIEW", "BTRAIN_PEER_REVIEW_ROUND"]) delete clean[key]
  return clean
}

function short(argv, { cli, cwd, env }) {
  return new Promise(resolve => {
    execFile(process.execPath, [cli, ...argv], { cwd, env, timeout: 60_000 }, (error, stdout) => {
      resolve({ code: error ? Number.isInteger(error.code) ? error.code : 1 : 0, stdout })
    })
  })
}

async function detach(argv, { cli, cwd, env, slackDir }) {
  const dir = path.join(slackDir, "runs")
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const log = path.join(dir, randomUUID() + ".log")
  const file = await open(log, "wx", 0o600)
  try {
    const child = spawn(process.execPath, [cli, ...argv], { cwd, env, detached: true, stdio: ["ignore", file.fd, file.fd] })
    await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("spawn", resolve)
    })
    child.unref()
    return { pid: child.pid, log }
  } finally {
    await file.close()
  }
}

async function check(action, deps) {
  const state = await deps.read(action)
  const command = parseModelCommand(action.canonical, state)
  if (!command.ok || command.canonical !== action.canonical || command.verb !== action.verb ||
      command.repo.path !== action.repo || !["operator", "orchestrator"].includes(action.source)) {
    throw new Error("Command or repository changed")
  }
  const { verb, values } = command
  if (!["status", "flush", "poll-pr", "retry-review"].includes(verb)) {
    throw new Error("Command requires its dedicated approval or pause handler")
  }
  for (const rule of VERBS[verb].preChecks) {
    if (rule.feature && state.features[rule.feature] !== true) throw new Error("Feature disabled")
    if (rule.statuses) {
      const lane = await deps.readLane(action.repo, values.lane)
      if (!lane || lane.laneId !== values.lane) throw new Error("Unknown command lane")
      if (!rule.statuses.includes(lane.status) && !(rule.orChangesRequestedEnteredByPrPoll &&
        lane.status === "changes-requested" && await deps.enteredByPrPoll(action.repo, values.lane))) {
        throw new Error("Lane status changed")
      }
    }
    if (rule.limit === "max_active" && !(state.loops.filter(l => l.repo === action.repo).length < state.maxActive)) {
      throw new Error("Repository loop limit reached")
    }
  }
  return values
}

const accepted = new WeakMap()

export async function acceptCommand(action, deps) {
  const copy = Object.freeze({ ...action })
  await check(copy, deps)
  accepted.set(copy, true)
  return copy
}

export async function runCommand(input, deps) {
  const action = accepted.has(input) ? input : await acceptCommand(input, deps)
  if (!accepted.get(action)) throw new Error("Command already consumed")
  accepted.set(action, false)
  const options = { cli: deps.cli, cwd: action.repo, env: childEnvironment(deps.env), slackDir: deps.slackDir }
  const values = await check(action, deps)
  const [{ argv, detached }] = buildChildArgs(action.verb, values)
  const result = { verb: action.verb, repo: action.repo, lane: values.lane || "" }
  if (detached) {
    const child = await (deps.detach || detach)(argv, options)
    return { loop: { ...result, ...child, startedAt: new Date().toISOString(), channel: action.channel, thread: action.thread } }
  }
  const { code, stdout } = await (deps.short || short)(argv, options)
  const status = action.verb === "poll-pr" && /^handoff updated:\s*(ready-to-merge|pr-review|changes-requested|resolved)\s*$/m.exec(stdout)?.[1]
  return { ...result, code, ...(status ? { status } : {}) }
}
