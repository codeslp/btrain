// Accounting for optional provider calls. One private store per user holds
// every project, so a provider account paused in one project stays paused in
// the others. It keeps digests, counts and reusable leads, never a query or a
// credential. No btrain command creates the store, and a missing or damaged one
// closes external access.
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { withFileLock } from "../core.mjs"
import { ScoutError } from "../../context_scout/contract.mjs"
import { digest } from "../../context_scout/identity.mjs"
import { newId } from "../../context_scout/store.mjs"

const schema = 1
// The ledger is never written larger than it may be read.
export const ledgerBytes = 8 * 1024 * 1024
// A reservation leaves the rest free, so an open call can always be settled.
const reservableShare = 0.9
const callTimeoutMs = 15_000
// Room to record an answer before others treat the call as lost.
const graceMs = 5000
export const reuseMs = 24 * 60 * 60 * 1000

// Spec 028 FR-02. A round is a group of calls chosen before seeing results.
export const tiers = Object.freeze({
  none: { rounds: 0, calls: 0, waitMs: 0 },
  targeted: { rounds: 1, calls: 2, waitMs: 15_000 },
  deep: { rounds: 3, calls: 6, waitMs: 60_000 },
})

// Unset is null. Anything but a plain number is NaN, which turns the provider off.
function amount(value) {
  if (value === undefined) return null
  return /^\d+(\.\d+)?$/.test(String(value)) ? Number(value) : NaN
}
// Whole millionths, so many small charges add up exactly.
const micros = value => value === null ? null : Math.ceil(Number((value * 1e6).toFixed(3)))
function textList(value, fallback) {
  if (value === undefined) return fallback
  return Array.isArray(value) && value.every(item => typeof item === "string") ? value : null
}

// Read `[context_provider]`. Anything unclear leaves the provider off.
export function providerPolicy(config) {
  const table = config.context_provider ?? {}
  const limits = [table.monthly_calls ?? 0, table.max_charge, table.monthly_spend, table.investigation_spend, table.cooldown_minutes ?? 60].map(amount)
  const [monthlyCalls, maxCharge, monthlySpend, investigationSpend, cooldown] = limits
  const operations = textList(table.operations, ["research"]), withhold = textList(table.withhold, [])
  const tier = table.tier ?? "targeted"
  const valid = limits.every(value => !Number.isNaN(value)) && Object.hasOwn(tiers, tier) && Boolean(operations && withhold) && cooldown > 0
  return {
    connected: valid && table.mode === "connected", provider: "unblocked", account: String(table.account ?? "default"),
    tier, operations, withhold, sharePaths: table.share_paths === true, monthlyCalls, maxCharge: micros(maxCharge),
    monthlySpend: micros(monthlySpend), investigationSpend: micros(investigationSpend), cooldownMs: cooldown * 60_000,
    // Any edit to the table, such as a withdrawn permission, is a new policy.
    revision: digest(JSON.stringify(table)),
  }
}

const monthOf = at => new Date(at).toISOString().slice(0, 7)
const sum = (entries, key) => entries.reduce((total, entry) => total + entry[key], 0)

function usage(state, { project, investigation }, now) {
  const own = state.entries.filter(entry => entry.project === project)
  const mine = own.filter(entry => entry.investigation === investigation)
  const waits = new Map()
  // Calls in one batch wait at the same time, so a batch costs its slowest call.
  for (const { batch, waitMs } of mine) waits.set(batch, Math.max(waits.get(batch) ?? 0, waitMs))
  return { mine, rounds: new Set(mine.map(entry => entry.round)).size, waitMs: [...waits.values()].reduce((a, b) => a + b, 0),
    // A clock set back must not free a later month's calls.
    month: own.filter(entry => entry.month >= monthOf(now)) }
}

export function allowance(state, scope, policy, now) {
  const { mine, rounds, waitMs, month } = usage(state, scope, now), tier = tiers[policy.tier]
  const left = (limit, used) => Math.max(0, limit - used)
  return { calls: left(tier.calls, mine.length), rounds: left(tier.rounds, rounds), waitMs: left(tier.waitMs, waitMs), monthlyCalls: left(policy.monthlyCalls, month.length) }
}

function overspent(entries, ceiling, maxCharge, count) {
  if (ceiling === null) return ""
  // An unknown price is never free, whether it is this call's or an earlier one's.
  if (maxCharge === null || entries.some(entry => entry.charge === null)) return "cost cannot be bounded"
  return sum(entries, "charge") + maxCharge * count > ceiling ? "spending limit" : ""
}

// The first limit this group would pass, or an empty string.
function limitReached({ left, retry, mine, month, policy, count }) {
  if (left.calls < count) return "call limit"
  if (!retry && left.rounds < 1) return "round limit"
  if (left.waitMs < 1) return "wait limit"
  if (left.monthlyCalls < count) return "monthly call limit"
  return overspent(month, policy.monthlySpend, policy.maxCharge, count) || overspent(mine, policy.investigationSpend, policy.maxCharge, count)
}

// Reserve the whole group at its maximum charge, or nothing.
export function reserve(state, keys, { policy, scope, now }) {
  const left = allowance(state, scope, policy, now), { mine, month } = usage(state, scope, now)
  // A retry of a known question stays in its round. Anything else opens one.
  const earlier = keys.map(key => mine.findLast(entry => entry.key === key)?.round)
  const retry = earlier.every(round => round !== undefined)
  const refused = limitReached({ left, retry, mine, month, policy, count: keys.length })
  if (refused) return { refused }
  const round = retry ? Math.max(...earlier) : Math.max(0, ...mine.map(entry => entry.round)) + 1
  const batch = newId(), waitMs = Math.min(callTimeoutMs, left.waitMs)
  const entries = keys.map(key => ({ id: newId(), key, ...scope, round, batch, month: monthOf(now), at: now, deadline: now + waitMs + graceMs, waitMs, charge: policy.maxCharge, state: "reserved" }))
  state.entries.push(...entries)
  return { entries }
}

// Record what happened. When completion is uncertain the full charge stays.
export function settle(entry, { charge, waitMs, certain, outcome, result }) {
  entry.state = certain ? "settled" : "uncertain"
  if (certain && Number.isFinite(charge) && charge >= 0) entry.charge = micros(charge)
  entry.waitMs = Math.max(0, waitMs)
  entry.outcome = outcome
  if (result) entry.result = result
}

export function release(state, id) {
  state.entries = state.entries.filter(entry => entry.id !== id)
}

const bytesOf = value => Buffer.byteLength(JSON.stringify(value))
const serialize = state => JSON.stringify({ state, checksum: digest(JSON.stringify(state)) })

// The text to write, at most `maxBytes` long. Saved results are dropped to make
// space, the oldest first and those not in `before` last. A dropped result is
// one that expired early. Records are never dropped: usage() counts an entry
// for its investigation in every later month.
function fitted(state, before, maxBytes) {
  const text = serialize(state), size = Buffer.byteLength(text), target = maxBytes * reservableShare
  if (size <= target) return text
  const saved = state.entries.filter(entry => entry.result).map(entry => ({ entry, bytes: bytesOf({ result: entry.result }) - 1 }))
  const records = size - sum(saved, "bytes")
  if (records > target && state.entries.some(entry => !before.has(entry.id))) closed()
  if (size <= maxBytes) return text
  if (records > maxBytes) closed()
  saved.sort((a, b) => a.entry.at - b.entry.at)
  const isOld = ({ entry }) => before.get(entry.id) === true
  let left = size
  for (const { entry, bytes } of [...saved.filter(isOld), ...saved.filter(item => !isOld(item))]) {
    if (left <= target) break
    delete entry.result
    left -= bytes
  }
  return serialize(state)
}

function closed() { throw new ScoutError("Provider accounting is unavailable.", 1) }

export function ledger(dir, { maxBytes = ledgerBytes } = {}) {
  const file = path.join(dir, "ledger.json")
  function trusted(stat, kind) {
    if (!stat || !stat[kind]() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) closed()
  }
  function read() {
    let fd
    try {
      trusted(lstatSync(dir), "isDirectory")
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      const stat = fstatSync(fd)
      trusted(stat, "isFile")
      if (stat.size > maxBytes) closed()
      const { state, checksum } = JSON.parse(readFileSync(fd, "utf8"))
      if (state.schema !== schema || digest(JSON.stringify(state)) !== checksum) closed()
      return state
    } catch { return closed() }
    finally { if (fd !== undefined) closeSync(fd) }
  }
  function write(text) {
    const temporary = file + "." + newId()
    const fd = openSync(temporary, "wx", 0o600)
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
      renameSync(temporary, file)
    } finally { closeSync(fd); rmSync(temporary, { force: true }) }
  }
  const locked = action => withFileLock(path.join(dir, "ledger.lock"), action)
  return {
    read,
    // Never hold this lock during a provider call.
    async transact(action) {
      read()
      return locked(() => {
        const state = read(), before = new Map(state.entries.map(entry => [entry.id, Boolean(entry.result)]))
        const result = action(state)
        write(fitted(state, before, maxBytes))
        return result
      })
    },
    // Only an authorized setup calls this. It never replaces an existing store.
    async create() {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      trusted(lstatSync(dir), "isDirectory")
      await locked(() => {
        if (lstatSync(file, { throwIfNoEntry: false })) closed()
        write(serialize({ schema, entries: [], health: {}, coverage: {} }))
      })
    },
  }
}

export function expire(state, now) {
  for (const entry of state.entries) {
    // The caller died, or its answer never came. The charge stays.
    if (entry.state === "reserved" && now >= entry.deadline) Object.assign(entry, { state: "uncertain", outcome: "interrupted" })
    if (entry.result && now - entry.at >= reuseMs) delete entry.result
  }
}
