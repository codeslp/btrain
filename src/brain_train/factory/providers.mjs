// Spec 029 FR-016, FR-017, FR-039-FR-041: one record, shared by every project,
// of which model providers can be used.
//
// A provider that is out stays out until one small check succeeds. The reported
// reset only sets the latest time for that check, because capacity can return
// early.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { getBrainTrainHome, withFileLock } from "../core.mjs"
import { listConfiguredAgents, orderCandidates, runnerValueOf } from "../review/labs.mjs"
import { runnerExecutable } from "../review/runner-table.mjs"
import { writeJsonAtomic } from "../slack/outbox.mjs"
import { providerOf } from "./classify.mjs"

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const REASONS = { quota: "usage limit reached", auth: "signed out", connection: "connection lost", missing: "not installed", model: "its model is not available", billing: "it would use paid usage or an API key" }
const CONNECTION_WAITS = [1, 5, 15, 30].map((minutes) => minutes * MINUTE)
// One lost connection can be chance. A second one this soon is an outage.
const CONNECTION_PAIR_MS = 10 * MINUTE
// A check that has not reported by then has crashed.
const CHECK_LEASE_MS = 10 * MINUTE
const MAX_RESET_MS = 8 * 24 * HOUR
// An hourly check plus time for it to start and finish.
const RECENT_MS = 75 * MINUTE
const NOTICE_MS = 24 * HOUR
const MAX_CHANGES = 50

const recordPath = (root) => path.join(root, "providers.json")

export async function readProviders(root) {
  let text
  try {
    text = await fs.readFile(recordPath(root), "utf8")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    return { version: 1, providers: {}, changes: [] }
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${recordPath(root)} is damaged.`, { cause: error })
  }
}

async function update(root, change) {
  return withFileLock(`${recordPath(root)}.lock`, async () => {
    const record = await readProviders(root)
    const result = change(record)
    await writeJsonAtomic(recordPath(root), record)
    return result
  })
}

const entryOf = (record, provider) => (Object.hasOwn(record.providers, provider) ? record.providers[provider] : null)
const isOut = (entry) => entry?.status === "out"

function noteChange(record, change) {
  record.changes = [...record.changes, change].slice(-MAX_CHANGES)
}

export function isAvailable(record, provider) {
  return !isOut(entryOf(record, provider))
}

const reopenedAt = (record, provider) =>
  record.changes.findLast((change) => change.provider === provider && change.to === "back")?.at ?? 0

/**
 * Record a quota, auth, connection or missing failure from `classifyRun`.
 * `startedAt` is when the failed job began. `check` is the token from
 * `claimChecks` when the job was that check.
 */
export async function reportFailure(root, { provider, reason, evidence = "", resetAt = null }, { now, startedAt = now, check = null }) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(provider ?? "")) throw new Error(`Invalid provider "${provider}".`)
  if (!Object.hasOwn(REASONS, reason)) throw new Error(`"${reason}" is not a provider failure.`)
  await update(root, (record) => {
    const previous = entryOf(record, provider)
    const wasOut = isOut(previous)
    // Another check took over, or a job proved that the provider works.
    if (check !== null && check !== previous?.check) return
    // The provider has worked since this job began, so its failure is old news.
    if (!wasOut && startedAt < reopenedAt(record, provider)) return
    if (reason === "connection" && !wasOut) {
      const paired = previous && now - previous.lostAt < CONNECTION_PAIR_MS
      if (!paired) { record.providers[provider] = { status: "available", lostAt: now }; return }
    }
    // Other jobs can fail after the hold began. They must not end a running
    // check or delay the next one, and a lost connection says nothing new.
    const fromCheck = wasOut && check !== null && check === previous.check
    if (wasOut && !fromCheck && reason === "connection") return

    const sameReason = wasOut && previous.reason === reason
    const reset = resetAt > now && resetAt - now <= MAX_RESET_MS ? resetAt : sameReason && previous.resetAt > now ? previous.resetAt : null
    const failures = fromCheck && sameReason ? previous.failures + 1 : 0
    const wait = reason === "connection" ? CONNECTION_WAITS[Math.min(failures, CONNECTION_WAITS.length - 1)] : HOUR
    const next = Math.min(now + wait, reset ?? Infinity)
    const stray = wasOut && !fromCheck
    record.providers[provider] = {
      status: "out", reason, evidence: String(evidence).slice(0, 300), since: wasOut ? previous.since : now, observedAt: now,
      resetAt: reset, failures, nextCheckAt: stray ? Math.min(previous.nextCheckAt, next) : next,
      check: stray ? previous.check : null, checkingSince: stray ? previous.checkingSince : null, checkBegun: stray && previous.checkBegun === true,
    }
    if (!wasOut) noteChange(record, { provider, to: "out", reason, at: now })
  })
}

/**
 * Record a check that failed for a reason btrain does not recognize. The
 * provider still did not work, so the hold stays and its evidence is current.
 */
export async function reportInconclusive(root, provider, { now, check }) {
  await update(root, (record) => {
    const entry = entryOf(record, provider)
    if (!isOut(entry) || !check || entry.check !== check) return
    const reset = entry.resetAt > now ? entry.resetAt : null
    Object.assign(entry, { observedAt: now, nextCheckAt: Math.min(now + HOUR, reset ?? Infinity), check: null, checkingSince: null })
  })
}

/** Record a successful call. Returns false when it began before the outage. */
export async function reportSuccess(root, provider, { now, startedAt, check = null }) {
  return update(root, (record) => {
    const entry = entryOf(record, provider)
    if (check !== null && check !== entry?.check) return false
    if (isOut(entry) && startedAt < entry.since) return false
    delete record.providers[provider]
    if (isOut(entry)) noteChange(record, { provider, to: "back", reason: entry.reason, at: now })
    return true
  })
}

/** Take every check that is due, of the providers in `only`. The caller runs each one and reports the result. */
export async function claimChecks(root, { now, only = null }) {
  return update(root, (record) => {
    const claimed = []
    for (const [provider, entry] of Object.entries(record.providers)) {
      if (!isOut(entry) || entry.nextCheckAt > now || (only && !only.includes(provider))) continue
      if (entry.checkingSince && now - entry.checkingSince < CHECK_LEASE_MS) continue
      Object.assign(entry, { check: randomUUID(), checkingSince: now, checkBegun: false })
      claimed.push({ provider, reason: entry.reason, check: entry.check })
    }
    return claimed
  })
}

/**
 * FR-039: start the check that has this token. Only the first caller may, and
 * only while the token is current. The lease begins again, so that no other
 * check can start while this one runs.
 */
export async function beginCheck(root, { provider, check }, { now }) {
  return update(root, (record) => {
    const entry = entryOf(record, provider)
    if (!isOut(entry) || !check || entry.check !== check || entry.checkBegun) return false
    Object.assign(entry, { checkingSince: now, checkBegun: true })
    return true
  })
}

/** FR-017: true when every one of these other-lab providers is out on recent evidence. */
export function onlySameLabLeft(record, providers, { now }) {
  return providers.every((provider) => {
    const entry = entryOf(record, provider)
    return isOut(entry) && now - entry.observedAt <= RECENT_MS
  })
}

export const providerOfAgent = (config, agent) => providerOf(runnerExecutable(runnerValueOf(config, agent)))

/**
 * FR-016, FR-017, FR-040: who reviews `owner`'s work now, or null when the
 * review must wait. `unavailable` names every reviewer that btrain may not
 * choose instead. Same-lab reviewers are on it while another lab can review.
 */
export function chooseReviewer(config, record, { owner, sameLabAllowed, now }) {
  const { otherLab, sameLab } = orderCandidates({ ...config, review: { ...config.review, unavailable: [] } }, { owner })
  const ready = (agent) => isAvailable(record, providerOfAgent(config, agent))
  const pick = (group, tier) => {
    const [reviewer] = group.filter(ready)
    return reviewer ? { reviewer, tier, unavailable: [...otherLab, ...sameLab].filter((agent) => !group.includes(agent) || !ready(agent)) } : null
  }
  const other = pick(otherLab, "other-lab")
  if (other || !sameLabAllowed) return other
  return onlySameLabLeft(record, otherLab.map((agent) => providerOfAgent(config, agent)), { now }) ? pick(sameLab, "same-lab") : null
}

/** Where the shared provider record is. An owner can link this folder to another volume. */
export const defaultFactoryRoot = (env = process.env) => env.BTRAIN_FACTORY_ROOT || path.join(getBrainTrainHome(), "factory")

const shortTime = (ms) => `${new Date(ms).toISOString().slice(0, 16)}Z`

/**
 * FR-041: what an agent needs to know about its reviewers. Holds no provider
 * output. `config` adds the names of the project's agents.
 */
export function availabilityNotice(record, { now, config, all = false }) {
  const lines = []
  const named = (provider) => {
    const agents = config ? listConfiguredAgents(config).filter((agent) => providerOfAgent(config, agent) === provider) : []
    return agents.length ? `${provider} (${agents.join(", ")})` : provider
  }
  for (const [provider, entry] of Object.entries(record.providers)) {
    // After a run ends nobody checks, so old news is not shown.
    if (!isOut(entry) || (!all && now - entry.observedAt > NOTICE_MS)) continue
    const expected = entry.resetAt ? ` Expected back by ${shortTime(entry.resetAt)}.` : ""
    lines.push(`${named(provider)} is out: ${REASONS[entry.reason]}. Last checked ${shortTime(entry.observedAt)}.${expected}`)
  }
  const latest = new Map(record.changes.map((change) => [change.provider, change]))
  for (const { provider, to, at } of latest.values()) {
    if (to === "back" && now - at <= NOTICE_MS) lines.push(`${named(provider)} is back since ${shortTime(at)}.`)
  }
  return lines.join("\n")
}
