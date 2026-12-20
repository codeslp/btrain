// Spec 025 WS5. The listener has already persisted the timestamp, approval
// decision and command counters. Resolve canonical input again at dispatch.
import { execFile } from "node:child_process"
import { compareTs } from "./decide.mjs"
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

function short(argv, { cli, cwd, env, signal }) {
  return new Promise(resolve => {
    // AbortSignal on execFile can call back with AbortError before exit.
    // Kill explicitly and wait for the normal close callback before release.
    const kill = () => child.kill("SIGKILL")
    const child = execFile(process.execPath, [cli, ...argv], { cwd, env, timeout: 60_000, killSignal: "SIGKILL" }, (error, stdout) => {
      signal?.removeEventListener("abort", kill)
      resolve({ code: error ? Number.isInteger(error.code) ? error.code : 1 : 0, stdout })
    })
    signal?.addEventListener("abort", kill, { once: true })
  })
}

// read(action) supplies the selected repository's settings and the listener's
// active loop list. The listener persists returned loop records and reaps them.
async function check(action, deps) {
  const state = await deps.read(action)
  const command = parseModelCommand(action.canonical, state)
  if (!command.ok || command.canonical !== action.canonical || command.verb !== action.verb ||
      command.repo.path !== action.repo || !["operator", "orchestrator"].includes(action.source)) {
    throw new Error("Command or repository changed")
  }
  const { verb, values } = command
  if (!["status", "flush", "poll-pr", "retry-review", "start"].includes(verb)) {
    throw new Error("Command requires its dedicated approval or pause handler")
  }
  // The current loop CLI silently ignores --expect-status. There is no
  // production launcher until the child can enforce it inside the loop.
  if (verb === "retry-review" && typeof deps.detachWithStatusGuard !== "function") {
    throw new Error("Retry requires a child status guard")
  }
  for (const rule of VERBS[verb].preChecks) {
    if (rule.feature && state.features?.[rule.feature] !== true) throw new Error("Feature disabled")
    if (rule.statuses) {
      const lane = await deps.readLane(action.repo, values.lane)
      if (!lane || lane.laneId !== values.lane) throw new Error("Unknown command lane")
      if (!rule.statuses.includes(lane.status) && !(rule.orChangesRequestedEnteredByPrPoll &&
        lane.status === "changes-requested" && await deps.enteredByPrPoll(action.repo, values.lane))) {
        throw new Error("Lane status changed")
      }
    }
    if (rule.limit === "max_active" && !(Array.isArray(state.loops) && Number.isSafeInteger(state.maxActive) &&
      state.loops.filter(l => l.repo === action.repo).length < state.maxActive)) {
      throw new Error("Repository loop limit reached")
    }
  }
  return verb === "start" ? startValues(action, command, state, deps.start) : values
}

// The host opts in only with an attribution-aware CLI. Its approved reader
// must match the persisted approval to this channel, thread, post and text.
// Its loop authorization must verify the claim still belongs to this owner.
async function startValues(action, command, state, host) {
  const { channel, ts, proposalTs, source } = action
  const stamp = value => typeof value === "string" && /^[1-9]\d{0,15}\.\d{6}$/.test(value)
  if (host?.supportsRequestedVia !== true || typeof host.authorize !== "function" ||
      typeof host.detach !== "function" || typeof state.lanesEnabled !== "boolean" ||
      !Number.isSafeInteger(state.maxRounds) || state.maxRounds < 1 ||
      !/^[A-Z][A-Z0-9]+$/.test(channel) || !stamp(ts)) throw new Error("Start unavailable")
  if (source === "orchestrator" && (!stamp(proposalTs) || compareTs(proposalTs, ts) >= 0 ||
      await host.approved?.(action) !== true)) throw new Error("Missing start approval")
  let lane = ""
  if (state.lanesEnabled) {
    lane = host.findAvailableLane(await host.readAllLaneStates(action.repo))
    if (!lane || !command.repo.laneIds?.includes(lane)) throw new Error("No free lane")
  }
  const requested = source === "orchestrator" ? proposalTs : ts
  return { ...command.values, lane, "max-rounds": state.maxRounds,
    "requested-via": `slack ${channel} ${requested} ${source}` }
}

async function runStart(action, values, options, deps) {
  const [claim, loop] = buildChildArgs("start", values)
  const result = { verb: action.verb, repo: action.repo, lane: values.lane }
  const allowed = async phase => {
    if (await deps.authorize?.(action) === false) return false
    if (await deps.start.authorize(action, phase, values.lane) !== true) return false
    return (!deps.canStart || deps.canStart()) && !deps.signal?.aborted
  }
  if (!await allowed("claim")) throw new Error("Start refused")
  const { code } = await (deps.short || short)(claim.argv, { ...options, signal: deps.signal })
  if (code !== 0) return { ...result, code: 1, claimed: false }
  // A failed launch leaves a real claim. Never retry the claim or silently
  // substitute another lane when reporting that partial outcome.
  try {
    if (await allowed("loop")) {
      const child = await deps.start.detach(loop.argv, options)
      return { ...result, claimed: true, code: 0, loop: { ...child, ...result, source: action.source,
        startedAt: new Date().toISOString(), channel: action.channel, thread: action.thread } }
    }
  } catch {
    // Suppress child diagnostics and report the durable claim below.
  }
  return { ...result, code: 1, claimed: true }
}

const accepted = new WeakMap()

export async function acceptCommand(action, deps) {
  // Reserve before the first await, including when acceptance fails.
  if (accepted.has(action)) throw new Error("Command already consumed")
  accepted.set(action, false)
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
  if (action.verb === "start") return runStart(action, values, options, deps)
  const children = buildChildArgs(action.verb, values)
  if (children.length !== 1) throw new Error("Expected one command")
  const [{ argv, detached }] = children
  const result = { verb: action.verb, repo: action.repo, lane: values.lane || "" }
  if (deps.authorize) await deps.authorize(action)
  if (deps.canStart && !deps.canStart()) throw new Error("Listener no longer active")
  if (deps.signal?.aborted) throw new Error("Listener stopped")
  if (detached) {
    const child = await deps.detachWithStatusGuard(argv, options)
    return { loop: { ...result, ...child, startedAt: new Date().toISOString(), channel: action.channel, thread: action.thread } }
  }
  const { code, stdout } = await (deps.short || short)(argv, { ...options, signal: deps.signal })
  const status = action.verb === "poll-pr" && /^handoff updated:\s*(ready-to-merge|pr-review|changes-requested|resolved)\s*$/m.exec(stdout)?.[1]
  return { ...result, code, ...(status ? { status } : {}) }
}
