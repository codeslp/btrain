import fs from "node:fs/promises"
import path from "node:path"
import { resolveStateRoot } from "../worktree.mjs"

import { readTraceBundleSummary } from "./trace-bundle.mjs"

// ---------------------------------------------------------------------------
// Unified trace discovery — aggregates decision records across the scattered
// btrain sources (handoff events, harness bundles, agentchattr traces) into a
// single list/show surface. Read-only; no writes, no migration. See spec 013.
// ---------------------------------------------------------------------------

export const TRACE_DISCOVERY_VERSION = 1

const HANDOFF_LIST_TYPES = new Set(["claim", "update", "resolve"])

class BtrainError extends Error {
  constructor({ message, reason, fix, context }) {
    const parts = [`✖ ${message}`]
    if (reason) parts.push(`  ↳ Why: ${reason}`)
    if (fix) parts.push(`  ✦ Fix: ${fix}`)
    if (context) parts.push(`  ℹ ${context}`)
    super(parts.join("\n"))
    this.name = "BtrainError"
  }
}

function getPaths(repoRoot) {
  if (!repoRoot) {
    throw new BtrainError({
      message: "Trace discovery requires a repoRoot.",
      reason: "No repoRoot was provided.",
      fix: "Pass { repoRoot } pointing at the target btrain repo root.",
    })
  }
  const root = path.join(resolveStateRoot(repoRoot), ".btrain")
  return {
    repoRoot,
    eventsDir: path.join(root, "events"),
    harnessRunsDir: path.join(root, "harness", "runs"),
    tracesDir: path.join(root, "traces"),
    tracesIndexPath: path.join(root, "traces", "index.jsonl"),
  }
}

// Entries keep the physical line number of the file they came from, so a
// record's sourceLine still points at the same line after blank, malformed or
// other-kind lines have been dropped. show() resolves raw records by that
// number, which keeps list and show on the same line.
async function readJsonlEntries(filePath) {
  let raw
  try {
    raw = await fs.readFile(filePath, "utf8")
  } catch (err) {
    if (err.code === "ENOENT") return []
    throw err
  }
  const entries = []
  raw.split("\n").forEach((rawLine, lineIndex) => {
    const line = rawLine.trim()
    if (!line) return
    let value
    try {
      value = JSON.parse(line)
    } catch {
      return
    }
    if (!value) return
    entries.push({ lineIndex, value })
  })
  return entries
}

async function readJsonlLineAt(filePath, lineIndex) {
  const entries = await readJsonlEntries(filePath)
  const hit = entries.find((entry) => entry.lineIndex === lineIndex)
  return hit ? hit.value : null
}

// Two records can share a base id. The first keeps the id it has always had;
// later ones get a stable numeric suffix in file order.
function takeUniqueId(baseId, seen) {
  if (!seen.has(baseId)) {
    seen.add(baseId)
    return baseId
  }
  let suffix = 2
  while (seen.has(`${baseId}-${suffix}`)) suffix += 1
  const id = `${baseId}-${suffix}`
  seen.add(id)
  return id
}

function parseInstant(value) {
  if (typeof value !== "string" || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? null : ms
}

function parseSince(since) {
  if (since instanceof Date) {
    const ms = since.getTime()
    if (Number.isNaN(ms)) {
      throw new BtrainError({
        message: "`since` is not a valid date.",
        reason: "The Date passed as `since` is invalid.",
        fix: "Pass an ISO 8601 instant, e.g. --since 2026-04-20T12:00:00Z.",
      })
    }
    return ms
  }
  const ms = parseInstant(typeof since === "string" ? since : String(since))
  if (ms === null) {
    throw new BtrainError({
      message: `\`since\` is not a readable timestamp: "${since}".`,
      reason: "`since` must be an ISO 8601 instant that Date.parse can read.",
      fix: "Pass an ISO 8601 instant, e.g. --since 2026-04-20T12:00:00Z or --since 2026-04-20T14:00:00+02:00.",
    })
  }
  return ms
}

async function readDirSafe(dirPath, { withFileTypes = false } = {}) {
  try {
    return await fs.readdir(dirPath, { withFileTypes })
  } catch (err) {
    if (err.code === "ENOENT") return []
    throw err
  }
}

function summarizeHandoffEvent(event) {
  const before = event.before || {}
  const after = event.after || {}
  const lane = event.laneId || before.lane || after.lane || ""
  const actor = event.actor || ""
  const type = event.type || "event"
  const rawTask = after.task || before.task || ""
  const task = typeof rawTask === "string" ? rawTask : ""
  const taskSnippet = task ? task.slice(0, 80) : ""
  switch (type) {
    case "claim":
      return taskSnippet ? `claim lane ${lane} — ${taskSnippet}` : `claim lane ${lane}`
    case "update": {
      const fromStatus = before.status || ""
      const toStatus = after.status || ""
      if (fromStatus && toStatus && fromStatus !== toStatus) {
        return `${fromStatus} → ${toStatus} on lane ${lane}`
      }
      return `update lane ${lane}${taskSnippet ? ` — ${taskSnippet}` : ""}`
    }
    case "resolve":
      return `resolve lane ${lane}${actor ? ` by ${actor}` : ""}`
    default:
      return `${type} on lane ${lane}`
  }
}

function buildHandoffRecord(event, sourcePath, lineIndex) {
  const lane = event.laneId || (event.after && event.after.lane) || (event.before && event.before.lane) || ""
  const after = event.after || {}
  const stamp = event.recordedAt || ""
  const stampSafe = stamp ? stamp.replace(/[:.]/g, "-") : `line-${lineIndex}`
  return {
    kind: "handoff",
    id: lane ? `lane-${lane}-${stampSafe}` : `event-${stampSafe}`,
    lane: lane || "",
    actor: event.actor || "",
    ts: stamp,
    outcome: after.status || "",
    summary: summarizeHandoffEvent(event),
    sourcePath,
    sourceLine: lineIndex,
    eventType: event.type || "",
  }
}

async function listHandoffRecords(paths) {
  const entries = await readDirSafe(paths.eventsDir, { withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => entry.name)
    .sort()
  const records = []
  const seenIds = new Set()
  for (const name of files) {
    const filePath = path.join(paths.eventsDir, name)
    const lines = await readJsonlEntries(filePath)
    for (const { lineIndex, value: event } of lines) {
      const type = event && event.type
      if (!HANDOFF_LIST_TYPES.has(type)) continue
      const record = buildHandoffRecord(event, filePath, lineIndex)
      record.id = takeUniqueId(record.id, seenIds)
      records.push(record)
    }
  }
  return records
}

async function listHarnessRecords(paths) {
  const entries = await readDirSafe(paths.harnessRunsDir, { withFileTypes: true })
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  const records = []
  const warnings = []
  for (const name of dirs) {
    const summaryPath = path.join(paths.harnessRunsDir, name, "summary.json")
    let raw
    try {
      raw = await fs.readFile(summaryPath, "utf8")
    } catch (err) {
      if (err.code !== "ENOENT") throw err
      continue
    }
    // One damaged bundle must not sink the whole list: skip that run and
    // report its path. Reasons never quote file contents.
    let summary
    try {
      summary = JSON.parse(raw)
    } catch {
      warnings.push({
        sourcePath: summaryPath,
        reason: "Skipped this run: summary.json is not valid JSON.",
      })
      continue
    }
    if (!summary || typeof summary !== "object" || Array.isArray(summary)) {
      warnings.push({
        sourcePath: summaryPath,
        reason: "Skipped this run: summary.json does not contain a JSON object.",
      })
      continue
    }
    const taskEnv = summary.taskEnvelope || {}
    const card = summary.agentCardRef || {}
    const context = summary.context || {}
    records.push({
      kind: "harness",
      id: summary.runId || name,
      // Loop dispatches record their lane in the bundle context; task
      // envelopes carry it for harness runs. Either makes the trace
      // discoverable by lane.
      lane: taskEnv.laneId || context.laneId || "",
      actor: card.agentName || taskEnv.actor || "",
      ts: summary.endedAt || summary.startedAt || "",
      outcome: summary.outcome || "",
      summary: summary.summary || `${summary.kind || "harness-run"} ${summary.scenarioId || ""}`.trim(),
      sourcePath: summaryPath,
      scenarioId: summary.scenarioId || "",
      profileId: summary.profileId || "",
    })
  }
  return { records, warnings }
}

async function listAgentchattrRecords(paths) {
  const entries = await readJsonlEntries(paths.tracesIndexPath)
  const records = []
  const lines = entries.filter(({ value }) => typeof value === "object" && value.kind === "agentchattr")
  // The first line that carries an id keeps it verbatim. Those ids are reserved
  // up front, so a suffixed or derived id never takes one from a later line.
  const firstLineById = new Map()
  for (const { lineIndex, value } of lines) {
    if (value.id && !firstLineById.has(value.id)) firstLineById.set(value.id, lineIndex)
  }
  const seenIds = new Set(firstLineById.keys())
  for (const { lineIndex, value: line } of lines) {
    const baseId = line.id || `ac-${(line.ts || "").replace(/[:.]/g, "-") || `line-${lineIndex}`}`
    const id = line.id && firstLineById.get(line.id) === lineIndex ? line.id : takeUniqueId(baseId, seenIds)
    records.push({
      kind: "agentchattr",
      id,
      lane: line.lane || "",
      actor: line.agent || "",
      ts: line.ts || "",
      outcome: line.outcome || "",
      summary: line.summary || `${line.event || "event"}${line.route ? ` → ${line.route}` : ""}`,
      sourcePath: paths.tracesIndexPath,
      sourceLine: lineIndex,
      event: line.event || "",
    })
  }
  return records
}

// Newest instant first, whatever offset a stamp is written with. Records with
// no readable time go last.
function sortRecordsDesc(records) {
  return records.sort((a, b) => {
    const ta = parseInstant(a.ts) ?? -Infinity
    const tb = parseInstant(b.ts) ?? -Infinity
    if (tb === ta) return (b.id || "").localeCompare(a.id || "")
    return tb > ta ? 1 : -1
  })
}

export async function listTraces({ repoRoot, kind, lane, since, limit } = {}) {
  const paths = getPaths(repoRoot)
  const sinceMs = since ? parseSince(since) : null
  const [handoff, harness, agentchattr] = await Promise.all([
    listHandoffRecords(paths),
    listHarnessRecords(paths),
    listAgentchattrRecords(paths),
  ])
  let records = [...handoff, ...harness.records, ...agentchattr]

  if (kind) {
    const kinds = Array.isArray(kind) ? new Set(kind) : new Set([kind])
    records = records.filter((r) => kinds.has(r.kind))
  }
  if (lane) {
    records = records.filter((r) => r.lane === lane)
  }
  if (sinceMs !== null) {
    // Instant comparison, so an offset stamp is weighed against the cutoff by
    // the moment it names. A record with no readable time is left out.
    records = records.filter((r) => {
      const ms = parseInstant(r.ts)
      return ms !== null && ms >= sinceMs
    })
  }

  records = sortRecordsDesc(records)

  const total = records.length
  const bounded = typeof limit === "number" && limit > 0 ? records.slice(0, limit) : records

  return {
    repoRoot,
    total,
    returned: bounded.length,
    records: bounded,
    warnings: harness.warnings,
    sources: {
      eventsDir: paths.eventsDir,
      harnessRunsDir: paths.harnessRunsDir,
      tracesIndexPath: paths.tracesIndexPath,
    },
  }
}

function dispatchShowKind(id) {
  if (!id || typeof id !== "string") return "unknown"
  if (id.startsWith("run_")) return "harness"
  if (id.startsWith("ac-")) return "agentchattr"
  if (id.startsWith("lane-") || id.startsWith("event-")) return "handoff"
  return "unknown"
}

export async function showTrace({ repoRoot, id, lane } = {}) {
  if (!id) {
    throw new BtrainError({
      message: "showTrace requires a trace id.",
      reason: "No id was provided.",
      fix: "Pass { repoRoot, id } where id comes from listTraces().records[].id.",
    })
  }
  // A lane-scoped lookup may only surface that lane's records; a known id
  // from another lane must not escape the scope that `traces list` enforces.
  if (lane) {
    const scoped = await listTraces({ repoRoot, lane })
    if (!scoped.records.some((record) => record.id === id)) {
      throw new BtrainError({
        message: `Trace "${id}" does not belong to lane ${lane}.`,
        reason: "This lookup is scoped to a single lane and can only inspect that lane's traces.",
        fix: `Run \`btrain traces list --lane ${lane}\` to see this lane's trace ids.`,
      })
    }
  }
  const paths = getPaths(repoRoot)
  const kind = dispatchShowKind(id)

  if (kind === "harness") {
    return { kind, detail: await readTraceBundleSummary({ repoRoot, runId: id }) }
  }

  if (kind === "handoff") {
    const all = await listHandoffRecords(paths)
    const match = all.find((r) => r.id === id)
    if (!match) {
      throw new BtrainError({
        message: `No handoff trace found for id "${id}".`,
        reason: `Looked in ${paths.eventsDir}.`,
        fix: "Run listTraces({ kind: 'handoff' }) to see available ids.",
      })
    }
    const raw = await readJsonlLineAt(match.sourcePath, match.sourceLine)
    return { kind, detail: { record: match, raw } }
  }

  if (kind === "agentchattr") {
    const all = await listAgentchattrRecords(paths)
    const match = all.find((r) => r.id === id)
    if (!match) {
      throw new BtrainError({
        message: `No agentchattr trace found for id "${id}".`,
        reason: `Looked in ${paths.tracesIndexPath}.`,
        fix: "Run listTraces({ kind: 'agentchattr' }) to see available ids.",
      })
    }
    const raw = await readJsonlLineAt(match.sourcePath, match.sourceLine)
    return { kind, detail: { record: match, raw } }
  }

  throw new BtrainError({
    message: `Could not dispatch trace id "${id}".`,
    reason: "Id did not match any known trace kind prefix.",
    fix: "Ids start with run_ (harness), lane- or event- (handoff), or ac- (agentchattr).",
  })
}
