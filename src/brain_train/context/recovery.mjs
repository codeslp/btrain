// When a provider may be asked again. Everything here follows from a request:
// no timer, no probe and no spending while idle.
const maxBackoffMs = 60 * 60 * 1000
const minute = 60_000
const refusals = new Set(["authentication", "subscription"])

// Pause no more than the failure proves. A refused login covers the account, a
// quota or plan covers one operation of it, and anything unconfirmed covers
// only the project that saw it.
export function scopesOf({ provider, account, operation, project }) {
  const base = [provider, account]
  return { account: [...base, "*"].join("|"), operation: [...base, operation].join("|"), project: [...base, operation, project].join("|") }
}

function scopeFor(scopes, reason) {
  if (reason === "authentication") return scopes.account
  return reason === "quota" || reason === "subscription" ? scopes.operation : scopes.project
}

// The pause in force, or null when a request may go.
export function pause(health, scopes, now) {
  for (const key of Object.values(scopes)) {
    const record = health[key]
    if (!record?.reason) continue
    if (record.blocked) return { reason: record.reason, next: "after access changes or an owner asks for a recheck" }
    if (now < record.until) return { reason: record.reason, next: new Date(record.until).toISOString() }
  }
  return null
}

// Let one request test each expired pause. Moving the pause forward first makes
// every other request wait, also when this one dies. Returns the undo record.
export function admit(health, scopes, now) {
  const paused = {}
  for (const key of Object.values(scopes)) {
    const record = health[key]
    if (!record?.reason) continue
    paused[key] = { ...record }
    if (refusals.has(record.reason)) record.blocked = true
    else record.until = now + record.pauseMs
    record.trial = now
  }
  return { trial: now, paused }
}

// Undo an admission whose request was never sent.
export function withdraw(health, { trial, paused }) {
  for (const [key, record] of Object.entries(paused)) if (health[key]?.trial === trial) health[key] = record
}

export function observe(health, scopes, { availability, resetAt, useful }, { now, sentAt, cooldownMs }) {
  if (availability === "missing-tool") return
  if (availability === "available") {
    for (const key of Object.values(scopes)) {
      const record = health[key]
      // An answer to a request sent before the pause says nothing about it.
      if (record?.reason && sentAt >= record.since) health[key] = { lastAttempt: now, lastUseful: record.lastUseful }
    }
    const record = health[scopes.project] ??= {}
    Object.assign(record, { lastAttempt: now, ...(useful && { lastUseful: now }) })
    return
  }
  const key = scopeFor(scopes, availability), previous = health[key] ?? {}
  const failures = previous.reason === availability ? previous.failures + 1 : 1
  const blocked = refusals.has(availability)
  const pauseMs = availability === "quota" ? cooldownMs : Math.min(maxBackoffMs, minute * 2 ** (failures - 1))
  const until = availability === "quota" && resetAt > now ? resetAt : now + pauseMs
  health[key] = { lastUseful: previous.lastUseful, lastAttempt: now, reason: availability, failures, blocked, pauseMs, since: now, until: blocked ? null : until }
}

// An owner may ask for one recheck of a refusal. A quota clears only at its
// reset or cooldown, so a new project budget or month never lifts it.
export function reauthorize(health, scopes, now) {
  const cleared = Object.values(scopes).filter(key => refusals.has(health[key]?.reason) && health[key].blocked)
  for (const key of cleared) Object.assign(health[key], { blocked: false, until: now })
  return cleared.length > 0
}
