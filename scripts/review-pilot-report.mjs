// node scripts/review-pilot-report.mjs <pilot-start-UTC>, e.g. 2026-12-16T12:00:00Z
// Local observations only. No event payloads or actor identities in the output.
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { getRepoPaths } from "../src/brain_train/core.mjs"
import { foldReviewRecord } from "../src/brain_train/review/record.mjs"

const fortnight = 14 * 86400000
const agentKey = value => typeof value === "string" ? value.trim().toLowerCase() : ""
const ratio = (count, total) => total ? count / total : null

function* claims(log) {
  let group = []
  for (const event of log) {
    if (!event?.type || !Number.isFinite(Date.parse(event.recordedAt))) throw Error("Invalid event")
    if (event.type === "claim" && group.length) {
      yield group
      group = []
    }
    group.push(event)
  }
  if (group.length) yield group
}

function fixIndex(events, attempt) {
  return events.findIndex(event => event.type === "fix-applied" &&
    event.details?.attemptId === attempt.id && event.recordedAt === attempt.endedAt)
}

function confirmation(events, index, until, owner) {
  const head = events[index]?.details?.fixHead
  if (!head) return null
  for (const [i, event] of events.entries()) {
    if (i > index) {
      if (i === until) break
      const { fixHead, how } = event.details ?? {}
      if (event.type === "fix-confirmed" && agentKey(owner) && agentKey(event.actor) === agentKey(owner) && head === fixHead &&
          ["amend", "confirm-fix"].includes(how)) return how
    }
    owner = event.after?.owner || owner
  }
  return null
}

// Cohort by first needs-review per claim, in log order. Tiers overlap when a
// claim has verdicts at both tiers. Only attempt-bound verdicts are measured.
export function reviewPilot(logs, start, now = Date.now()) {
  if (!Number.isFinite(start) || !Number.isFinite(now) || start > now) throw Error("Invalid window")
  const end = start + fortnight
  const firstVerdictMs = []
  const tiers = { "other-lab": 0, "same-lab": 0 }
  let total = 0, reviewed = 0, verdicts = 0, fixes = 0, confirmed = 0, amended = 0
  let supersededFixes = 0
  for (const log of logs) {
    for (const group of claims(log)) {
      const index = group.findIndex(e => e.after?.status === "needs-review" && e.before?.status !== "needs-review")
      if (index < 0) continue
      const entered = Date.parse(group[index].recordedAt)
      if (entered < start || entered >= end || entered > now) continue
      total++
      const owner = group.slice(0, index).findLast(e => e.after?.owner)?.after.owner
      // Enrollment closes after fourteen days. Follow enrolled claims through observation.
      const events = group.slice(index).filter(e => Date.parse(e.recordedAt) <= now)
      const { attempts } = foldReviewRecord(events)
      const decisions = attempts.filter(a => a.verdict && a.id && events.some(e =>
        e.type === (a.verdict === "fix" ? "fix-applied" : a.verdict) &&
        e.details?.attemptId === a.id && e.recordedAt === a.endedAt))
      if (!decisions.length) continue
      reviewed++
      const elapsed = Date.parse(decisions[0].endedAt) - entered
      if (elapsed >= 0) firstVerdictMs.push(elapsed)
      for (const tier of Object.keys(tiers)) if (decisions.some(a => a.tier === tier)) tiers[tier]++
      verdicts += decisions.length
      const boundaries = decisions.filter(a => a.verdict === "fix").map(a => fixIndex(events, a))
      fixes += boundaries.length
      for (const [i, position] of boundaries.entries()) {
        const how = confirmation(events, position, boundaries[i + 1], owner)
        if (how === "confirm-fix") confirmed++
        else if (how === "amend") amended++
        else if (i + 1 < boundaries.length) supersededFixes++
      }
    }
  }
  return {
    observedAt: new Date(now).toISOString(),
    start: new Date(start).toISOString(), endExclusive: new Date(end).toISOString(), windowElapsed: now >= end,
    claims: total, withoutBoundVerdict: total - reviewed, firstVerdictMs: firstVerdictMs.sort((a, b) => a - b),
    reviewedClaimsByTier: Object.fromEntries(Object.entries(tiers).map(([tier, n]) => [tier, ratio(n, reviewed)])),
    verdicts, fixes, supersededFixes, pendingFixes: fixes - confirmed - amended - supersededFixes,
    // Closure covers all verdicts. Only answered fixes contribute to the owner decision rate.
    closedByConfirmedFix: ratio(confirmed, verdicts), ownerAmendmentRate: ratio(amended, confirmed + amended),
  }
}

const maxPlaces = 20

function parseStart(text) {
  const start = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(text ?? "") ? Date.parse(text) : NaN
  // A day such as February 30 parses as another day.
  if (Number.isNaN(start) || new Date(start).toISOString() !== text.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z")) {
    throw Error(`Invalid pilot start ${JSON.stringify(text ?? "")}. Provide a UTC timestamp ending in Z.`)
  }
  if (start > Date.now()) throw Error(`The pilot start ${text} is in the future.`)
  return start
}

function parseLine(line) {
  try {
    const event = JSON.parse(line)
    return event && typeof event === "object" && !Array.isArray(event) ? event : null
  } catch {
    return null
  }
}

// One lane's log. A line that holds no event, such as one cut off by a crash,
// is left out and its number kept. Its content is never shown.
async function readLog(eventsDir, entry) {
  if (!entry.isFile()) throw Error(`The event log ${entry.name} is not a regular file.`)
  const text = await readFile(path.join(eventsDir, entry.name), "utf8").catch(error => {
    throw Error(`Cannot read the event log ${entry.name} (${error.code}).`)
  })
  const events = [], damaged = []
  for (const [i, line] of text.split("\n").entries()) {
    if (!line.trim()) continue
    const event = parseLine(line)
    if (event) events.push(event)
    else damaged.push({ file: entry.name, line: i + 1 })
  }
  return { file: entry.name, events, damaged }
}

async function readLogs(eventsDir) {
  const entries = await readdir(eventsDir, { withFileTypes: true }).catch(error => {
    throw Error(`Cannot read the event folder of this repository (${error.code}).`)
  })
  const logs = []
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (entry.name === "repo.jsonl" || /^lane-.+\.jsonl$/.test(entry.name)) logs.push(await readLog(eventsDir, entry))
  }
  return logs
}

function isRejected(events, start, now) {
  try {
    reviewPilot([events], start, now)
    return false
  } catch {
    return true
  }
}

function reportOn(logs, start, now = Date.now()) {
  try {
    return reviewPilot(logs.map(log => log.events), start, now)
  } catch {
    const files = logs.filter(log => isRejected(log.events, start, now)).map(log => log.file)
    throw Error(`An event has an invalid shape in ${files.join(", ")}.`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const start = parseStart(process.argv[2])
    const logs = await readLogs(getRepoPaths(process.cwd()).eventsDir)
    const report = reportOn(logs, start)
    const damaged = logs.flatMap(log => log.damaged)
    // An event that was left out can change the result of its claim.
    if (damaged.length) Object.assign(report, { damagedLines: { count: damaged.length, where: damaged.slice(0, maxPlaces) }, partial: true })
    console.log(JSON.stringify(report, null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
