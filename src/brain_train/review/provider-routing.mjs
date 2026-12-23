// Advisory reports only. This module never writes lane or outage evidence.
import { classifyExit, classifyProviderQuota } from "./runner-table.mjs"

const minute = 60_000
const labs = { claude: "anthropic", cursor: "xai" }
const stamp = value => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
  ? Date.parse(value) : NaN

// AI Switch QuotaOverview.rows, never route credentials or a proxy endpoint.
export function switchHold(route, overview, now) {
  if (route.cli !== "claude" || !route.account || !Array.isArray(overview?.rows)) return 0
  const rows = overview.rows.filter(row => row?.id === route.account)
  if (rows.length !== 1 || rows[0].provider !== "claude") return 0
  const row = rows[0]
  const age = now - stamp(row.quota_updated_at)
  if (!(age >= 0 && age <= 15 * minute)) return 0
  let hold = 0
  for (const window of ["primary", "weekly"]) {
    const reset = stamp(row["reset_" + window])
    if (row[window + "_remain"] === 0 && reset > now && reset <= now + 8 * 86400000) {
      hold = Math.max(hold, reset)
    }
  }
  return hold
}

function checkRoute(route) {
  if (!route || route.billing !== "subscription" || !Object.hasOwn(labs, route.cli) ||
      typeof route.model !== "string" || !/^[a-z0-9.-]{1,80}$/.test(route.model) ||
      !route.model.startsWith(route.cli === "claude" ? "claude-" : "grok-") ||
      (route.holdUntil !== undefined && !Number.isFinite(stamp(route.holdUntil))) ||
      (route.account !== undefined && (typeof route.account !== "string" || !route.account.trim())) ||
      Object.keys(route).some(k => !["cli", "model", "billing", "holdUntil", "account"].includes(k))) {
    throw Error("Expected a pinned native subscription route")
  }
}

export function planReview({ routes, authors, state = {}, overview, now = Date.now() }) {
  if (!Array.isArray(authors) || !authors.length ||
      authors.some(name => !["openai", "anthropic", "xai", "google"].includes(name))) {
    throw Error("Supply every author lab")
  }
  if (!Array.isArray(routes) || !routes.length || routes.length > 2 ||
      new Set(routes.map(r => r?.cli)).size !== routes.length) throw Error("Invalid or duplicate route")
  const eligible = [], skipped = []
  for (const route of routes) {
    checkRoute(route)
    const { cli } = route
    const lab = labs[cli]
    const local = state[cli]?.retryAt ?? 0
    if (!Number.isSafeInteger(local) || local < 0) throw Error("Invalid cooldown")
    const retryAt = Math.max(local, stamp(route.holdUntil) || 0, switchHold(route, overview, now))
    if (authors.includes(lab)) skipped.push({ cli, reason: "author" })
    else if (retryAt > now) skipped.push({ cli, reason: "cooldown", retryAt })
    else eligible.push({ cli, lab, model: route.model })
  }
  return { eligible, skipped }
}

// A Claude limit message ends with a wall clock and IANA zone. It starts with a
// date when the reset is more than a day away. Search forward minute by minute,
// which handles midnight, the year end and DST. Returns null when unreadable.
// Call it only after the runner table recognized a captured quota signal.
export function limitReset(message, now) {
  const match = /(?:^| )(?:([A-Z][a-z]{2}) (\d{1,2}) at )?(1[0-2]|[1-9])(?::([0-5]\d))?([ap])m \(([A-Za-z0-9_+./-]{1,64})\)$/.exec(message)
  if (!match) return null
  const [, month, date, clock, minutes, half, timeZone] = match
  const hour = Number(clock) % 12 + (half === "p" ? 12 : 0)
  const time = String(hour).padStart(2, "0") + ":" + (minutes || "00")
  try {
    const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit",
      ...(month && { month: "short", day: "numeric" }) })
    const target = month ? `${month} ${Number(date)}, ${time}` : time
    const end = now + (month ? 8 * 24 : 26) * 60 * minute
    for (let t = now - now % minute; t <= end; t += minute) {
      if (format.format(t) === target) return Math.max(t, now)
    }
  } catch { /* Unknown time zone. */ }
  return null
}

function failed(outcome, now, delay) {
  return { outcome, retryAt: now + delay * minute, observedModel: null }
}

export function readResult(route, { code, stdout = "", stderr = "", uncertain, authDenied }, now) {
  if (uncertain || code == null) return failed("uncertain", now, 15)
  if (authDenied) return failed("auth", now, 15)
  const events = []
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { events.push(null) }
  }
  const last = events.at(-1)
  const terminal = last?.type === "result"
  const error = terminal && last.is_error === true
  if (code !== 0 || error) {
    const message = error && typeof last.result === "string" ? last.result.trim() : stderr.trim()
    if (route.cli === "cursor" && classifyProviderQuota({ executable: "agent", exitCode: code, providerStderr: stderr })) {
      return failed("quota", now, 15)
    }
    const signal = classifyExit({ executable: route.cli === "cursor" ? "agent" : route.cli,
      exitCode: code, tail: message })
    if (signal.kind === "authentication") return failed("auth", now, 15)
    if (signal.kind === "quota") {
      const quota = failed("quota", now, 15)
      if (route.cli === "claude") quota.retryAt = limitReset(message, now) ?? quota.retryAt
      return quota
    }
    // Protocol status and POSIX codes only, never prose in a report.
    const [protocol, status] = stderr.trim().split(/\s+/)
    if (protocol === "HTTP" && status === "429") return failed("quota", now, 15)
    if ((protocol === "HTTP" && /^5\d\d$/.test(status)) ||
        ["ECONNREFUSED", "ENETUNREACH"].includes(protocol)) return failed("outage", now, 2)
    return failed("failure", now, 0)
  }
  if (!terminal || last.subtype !== "success" || typeof last.result !== "string" ||
      !last.result.trim() || events.some(e => !e?.type)) return failed("failure", now, 0)
  const models = new Set(Object.keys(last.modelUsage || {}))
  for (const event of events) {
    if (event.type === "assistant" && event.message?.model) models.add(event.message.model)
    if (["system", "result"].includes(event.type) && event.model) models.add(event.model)
  }
  // Match a display name only if the normalized tokens equal the pinned ID.
  if (route.cli === "cursor") {
    for (const label of [...models]) {
      if (typeof label !== "string") continue
      const id = label.replace(/\u200b+$/, "").replace(/ \d{1,4}K /, " ").toLowerCase().replaceAll(" ", "-")
      if (id === route.model && models.delete(label)) models.add(route.model)
    }
  }
  if (models.size && (models.size !== 1 || !models.has(route.model))) {
    const [name] = models
    const safe = models.size === 1 && typeof name === "string" &&
      (/^(?:claude|grok|gpt|gemini)-[a-z0-9.-]{1,70}$/.test(name) ||
        /^Grok [0-9.]{1,8}(?: \d{1,4}K)? (?:Low|Medium|High|Extra High)(?: Fast)?$/.test(name))
    return { ...failed("identity", now, 60), observedModel: safe ? name : null }
  }
  return { outcome: "report", observedModel: models.size ? route.model : null, retryAt: 0, text: last.result }
}

export function recordAttempt(state, route, result, { now, head, ms, attemptId }) {
  if (attemptId && state.history?.some(entry => entry.attemptId === attemptId)) return state
  const { cli, model } = route
  const previous = state[cli]
  const { outcome, observedModel, retryAt } = result
  const counts = { ...previous?.counts, [outcome]: (previous?.counts?.[outcome] || 0) + 1 }
  const attempt = { ...(attemptId ? { attemptId } : {}), cli, head, lab: labs[cli], model, observedModel, outcome, retryAt, finishedAt: now, elapsedMs: ms }
  const history = [...(state.history || []).slice(-99), attempt]
  return { ...state, history, [cli]: { ...attempt, counts, totalMs: (previous?.totalMs || 0) + ms } }
}
