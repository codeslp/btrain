// The one path to an optional provider. It is closed unless the project has a
// `[context_provider]` table in connected mode and an accounting store exists.
// Permission is checked before the reservation, again before sending and again
// before an answer is returned, so a withdrawal stops queued work.
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { detectCurrentAgent, getBrainTrainHome, readAllLaneStates, readProjectConfig } from "../core.mjs"
import { isFeatureEnabled } from "../repo_mode.mjs"
import { SECRET_PATTERNS } from "../review/secret-patterns.mjs"
import { normalizeEffort, normalizeLimit, runUnblockedHelper } from "../unblocked/context.mjs"
import { resolveStateRoot } from "../worktree.mjs"
import { digest } from "../../context_scout/identity.mjs"
import { allowance, expire, ledger, providerPolicy, release, reserve, settle } from "./budget.mjs"
import { sameAgent } from "./receipt.mjs"
import { admit, observe, pause, scopesOf, withdraw } from "./recovery.mjs"

const maxQuery = 2000, maxSources = 20, pollMs = 100
const gap = (reason, next) => ({ status: "gap", reason, ...(next && { next }) })

// Protected file names, credentials, addresses and home folders. A match is
// withheld for a person to review. The refusal never repeats the text.
const protectedText = [
  /(?:^|[\s/"'`(])\.env\b/i, /\b(?:secrets?|credentials?)[./][\w.]/i, /\bid_(?:rsa|ed25519)\b/i, /\.(?:key|pem|p12|pfx|jks|env)\b/i,
  /\b(?:password|passwd|token|secret|api[_-]?key)\b\s*[=:]\s*\S/i, /\S+@\S+\.\w/, /(?:\/Users|\/home|[A-Z]:\\Users)[/\\]\S/,
  ...SECRET_PATTERNS.map(({ regex }) => regex),
]

export function refusal(policy, { operation, query }) {
  if (!policy.operations.includes(operation)) return "operation not permitted"
  if (!query || query.length > maxQuery || /\p{Cc}/u.test(query)) return "request withheld for review"
  const text = query.toLowerCase()
  const listed = policy.withhold.some(term => term && text.includes(term.toLowerCase()))
  return listed || protectedText.some(pattern => pattern.test(query)) ? "request withheld for review" : ""
}

// Reuse only for the same account, policy, project, investigation and payload.
const keyOf = (policy, scope, { operation, query, effort = "low", limit = 5 }) =>
  digest(JSON.stringify([policy.provider, policy.account, policy.revision, scope.project, scope.investigation, operation, query, effort, limit]))

const permitted = ({ summary = "", sources = [] }) => ({ summary: String(summary).slice(0, 4000),
  sources: sources.filter(Boolean).slice(0, maxSources).map(({ title, url, sourceType }) => ({ title, url, sourceType })) })

// Issue and message searches are chosen together, so they share one round.
export const feedbackPair = query => ["query-issues", "search-messages"].map(operation => ({ operation, query }))

export async function dispatch(requests, { store, scope, readPolicy, authorize, send, now = Date.now, wait = sleep }) {
  const policy = await readPolicy()
  if (!policy.connected) return requests.map(() => gap("disabled"))
  const scopes = request => scopesOf({ ...policy, ...scope, operation: request.operation })
  const allowed = async request => {
    const current = await readPolicy()
    if (!current.connected) return "disabled"
    if (current.revision !== policy.revision) return "settings changed"
    return refusal(current, request) || (await authorize() ? "" : "permission withdrawn")
  }

  const wanted = new Map(), outcomes = new Map()
  for (const request of requests) {
    const key = keyOf(policy, scope, request), refused = await allowed(request)
    if (refused) outcomes.set(key, gap(refused))
    else wanted.set(key, request)
  }
  if (wanted.size) await store.transact(state => {
    const at = now(), health = structuredClone(state.health), fresh = []
    expire(state, at)
    for (const [key, request] of wanted) {
      const prior = state.entries.findLast(entry => entry.key === key)
      if (prior?.result || prior?.state === "reserved") {
        outcomes.set(key, { shared: prior.id, deadline: prior.deadline })
        continue
      }
      const paused = pause(health, scopes(request), at)
      if (paused) outcomes.set(key, gap(paused.reason, paused.next))
      else fresh.push({ key, trial: admit(health, scopes(request), at) })
    }
    if (!fresh.length) return
    const { refused, entries } = reserve(state, fresh.map(({ key }) => key), { policy, scope, now: at })
    for (const [i, { key, trial }] of fresh.entries()) outcomes.set(key, refused ? gap(refused) : { entry: entries[i], trial })
    if (!refused) state.health = health
  })

  async function call(request, { entry, trial }) {
    const cancel = () => store.transact(state => {
      release(state, entry.id)
      withdraw(state.health, trial)
    })
    const refused = await allowed(request)
    if (refused) {
      await cancel()
      return gap(refused)
    }
    const started = now(), controller = new AbortController()
    let answer
    try {
      answer = await Promise.race([send(request, { timeoutMs: entry.waitMs, signal: controller.signal }),
        sleep(entry.waitMs, { availability: "timeout" }, { signal: controller.signal })])
    } catch { answer = { availability: "unknown" } }
    controller.abort()
    const { availability = "unknown", coverage = "unknown", charge, resetAt } = answer ?? {}
    // No program ran, so no request left this computer.
    if (availability === "missing-tool") {
      await cancel()
      return gap(availability)
    }
    const answered = availability === "available", at = now()
    const result = answered ? permitted(answer) : undefined
    await store.transact(state => {
      const recorded = state.entries.find(item => item.id === entry.id)
      if (recorded) settle(recorded, { charge, waitMs: at - started, outcome: answered ? coverage : availability, result,
        certain: !["timeout", "unknown", "malformed"].includes(availability) })
      const useful = coverage === "answered" || coverage === "partial"
      observe(state.health, scopes(request), { availability, resetAt, useful }, { now: at, sentAt: entry.at, cooldownMs: policy.cooldownMs })
      if (answered) state.coverage[scopes(request).project] = { coverage, at }
    })
    return answered ? { status: "ok", coverage, ...result, shared: false } : gap(availability)
  }

  async function join({ shared, deadline }) {
    for (;;) {
      const prior = store.read().entries.find(entry => entry.id === shared)
      if (!prior) return gap("the shared request was not sent")
      if (prior.result) return { status: "ok", coverage: prior.outcome, ...prior.result, shared: true }
      if (prior.state !== "reserved") return gap(prior.outcome)
      if (now() >= deadline) return gap("interrupted")
      await wait(pollMs)
    }
  }

  // Two equal requests in one group share one call.
  const running = new Map()
  function start(key, request) {
    const planned = outcomes.get(key)
    if (planned.entry) return call(request, planned)
    return planned.shared ? join(planned) : planned
  }
  return Promise.all(requests.map(async request => {
    const key = keyOf(policy, scope, request)
    if (!running.has(key)) running.set(key, start(key, request))
    const outcome = await running.get(key)
    if (outcome.status !== "ok") return outcome
    const refused = await allowed(request)
    return refused ? gap(refused) : outcome
  }))
}

// What a person needs to know about the provider, without its raw errors.
export function providerStatus(state, { policy, scope, operation, now }) {
  const scopes = scopesOf({ ...policy, ...scope, operation }), paused = pause(state.health, scopes, now)
  const records = Object.values(scopes).map(key => state.health[key]).filter(Boolean)
  const latest = key => Math.max(0, ...records.map(record => record[key] ?? 0))
  const date = at => at ? new Date(at).toISOString() : "unknown"
  return { service: paused?.reason ?? (latest("lastAttempt") ? "available" : "unknown"), coverage: state.coverage[scopes.project]?.coverage ?? "unknown",
    lastAttempt: date(latest("lastAttempt")), lastUseful: date(latest("lastUseful")), nextEligible: paused?.next ?? "now", remaining: allowance(state, scope, policy, now) }
}

const normalize = text => String(text ?? "").trim().replace(/\s+/g, " ")
const isFeedback = ({ task, files }) => /\bfeedback\b|\bFB-\d+/i.test(task) || files.some(file => path.basename(file) === "FEEDBACK_LOG.md")

// Entry point for claim and review research. Returns null when the project has
// no `[context_provider]` table, which leaves the earlier direct helper alone.
// `query` is the text this path uses, so a reader never sees a different one.
export async function connectedResearch(repoRoot, { kind, owner, task, files = [], laneId = "", query, helperPath, ...options }) {
  const config = await readProjectConfig(repoRoot)
  if (!config?.context_provider) return null
  const skipped = reason => ({ status: "skipped", summary: "", sources: [], skippedReason: "provider not used · " + reason, args: [], helperPath: "" })
  // A feedback lane needs its one round for the issue and message pair.
  if (kind === "claim" && isFeedback({ task, files })) return skipped("the round is kept for the issue and message searches")

  const readPolicy = async () => {
    const current = await readProjectConfig(repoRoot), policy = providerPolicy(current)
    return { ...policy, connected: policy.connected && isFeatureEnabled(current, "context_scout") && isFeatureEnabled(current, "unblocked") }
  }
  const authorize = async () => {
    const current = await readProjectConfig(repoRoot), { status, agentName } = detectCurrentAgent(current)
    if (status !== "verified") return false
    if (kind === "claim") return sameAgent(agentName, owner)
    const lane = (await readAllLaneStates(repoRoot, current)).find(state => state._laneId === laneId)
    return Boolean(lane) && lane.task === task && sameAgent(lane.owner, owner) && [lane.owner, lane.reviewer].some(name => sameAgent(name, agentName))
  }
  const effort = normalizeEffort(options.effort), limit = normalizeLimit(options.limit)
  // Claim and review share one allowance, and so does a repeat of the task.
  const project = digest(resolveStateRoot(repoRoot))
  const scope = { project, investigation: digest(JSON.stringify([project, String(owner).toLowerCase(), normalize(task).toLowerCase()])) }
  const policy = await readPolicy(), store = ledger(path.join(getBrainTrainHome(), "context-provider")), operation = "research"
  const text = normalize(query || [task, ...(policy.sharePaths ? files : [])].join(" "))
  const send = ({ query: approved }, { timeoutMs }) => runUnblockedHelper(repoRoot, [operation, approved, "--effort", effort, "--limit", String(limit)], { helperPath, timeoutMs })
  try {
    const [outcome] = await dispatch([{ operation, query: text, effort, limit }], { store, scope, readPolicy, authorize, send })
    const provider = policy.connected ? providerStatus(store.read(), { policy, scope, operation, now: Date.now() }) : undefined
    if (outcome.status === "ok") return { ...outcome, args: [], helperPath: "", provider, query: text }
    return { ...skipped(outcome.reason + (outcome.next ? " · next attempt " + outcome.next : "")), provider, query: text }
  } catch {
    return { ...skipped("accounting is unavailable"), query: text }
  }
}
