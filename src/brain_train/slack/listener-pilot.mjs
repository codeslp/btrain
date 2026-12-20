// Spec 025 WS7. Local diagnostics only, independent of command authorization.
import path from "node:path"
import { appendListenerRows, distribution, readListenerJournal } from "./pilot.mjs"
import { VERB_NAMES } from "./verbs.mjs"

const proposalStates = ["posted", "approved", "expired", "malformed", "rejected"]
const reasons = ["limit", "permission", "invalid", "stale", "busy", "unavailable", "other"]
const daily = { conversation: "conversations", run: "runs", limited: "limited" }

// Rebuild each observation from closed fields. Never spread caller data.
function observation(kind, at, data) {
  if (!Number.isSafeInteger(at) || at < 0 || at > 8640000000000000 || typeof kind !== "string") return null
  if (Object.hasOwn(daily, kind) || kind === "read" || kind === "429") return { kind, at }
  if (kind === "proposal" && proposalStates.includes(data.state)) return { kind, at, state: data.state }
  if (kind === "reply" && Number.isSafeInteger(data.ms) && data.ms >= 0) return { kind, at, ms: data.ms }
  if (kind === "command" && VERB_NAMES.includes(data.verb)) {
    const { verb, outcome, reason } = data
    if (outcome === "refused" && reasons.includes(reason)) return { kind, at, verb, outcome, reason }
    if (outcome === "ok" || outcome === "failed") return { kind, at, verb, outcome }
  }
  return null
}

export function listenerPilot(dir, root, now = Date.now) {
  if (typeof root !== "string" || !path.isAbsolute(root) || path.join(root, ".btrain", "slack") !== dir) return null
  const rows = []
  function add(row) {
    if (row && rows.length < 4096) rows.push(row)
  }
  return {
    read: (at, limited) => add(observation(limited ? "429" : "read", at)),
    record: (kind, data) => add(observation(kind, now(), data ?? {})),
    flush: () => appendListenerRows(dir, rows.splice(0)),
  }
}

function peakPerMinute(times) {
  times.sort((a, b) => a - b)
  let left = 0
  let peak = 0
  for (let right = 0; right < times.length; right++) {
    while (times[right] - times[left] >= 60000) left++
    peak = Math.max(peak, right - left + 1)
  }
  return peak
}

export async function readListenerPilot(dir) {
  const log = await readListenerJournal(dir)
  const days = {}
  const commands = {}
  const proposals = Object.fromEntries(proposalStates.map(state => [state, 0]))
  const reads = []
  const replies = []
  let rateLimited = 0
  let first = Infinity, last = -Infinity
  for (const [line] of log.matchAll(/[^\n]+/g)) {
    const raw = JSON.parse(line)
    const row = observation(raw.kind, raw.at, raw)
    if (!row || Object.keys(row).length !== Object.keys(raw).length) throw Error("Invalid listener observation")
    first = Math.min(first, row.at)
    last = Math.max(last, row.at)
    if (row.kind === "read" || row.kind === "429") {
      reads.push(row.at)
      if (row.kind === "429") rateLimited++
    } else if (row.kind === "reply") replies.push(row.ms)
    else if (row.kind === "proposal") proposals[row.state]++
    else if (row.kind === "command") {
      const counts = commands[row.verb] ??= { ok: 0, failed: 0, refused: {} }
      if (row.outcome === "refused") counts.refused[row.reason] = (counts.refused[row.reason] ?? 0) + 1
      else counts[row.outcome]++
    } else {
      const day = new Date(row.at).toISOString().split("T")[0]
      const counts = days[day] ??= { conversations: 0, runs: 0, limited: 0 }
      counts[daily[row.kind]]++
    }
  }
  return {
    first: Number.isFinite(first) ? new Date(first).toISOString() : null,
    last: Number.isFinite(last) ? new Date(last).toISOString() : null,
    days, commands, proposals, replyMs: distribution(replies),
    reads: { attempts: reads.length, peakPerMinute: peakPerMinute(reads), rateLimited },
    nonOperatorActions: null, duplicateCommands: null, unsafeReplies: null, operatorAssessment: null,
  }
}
