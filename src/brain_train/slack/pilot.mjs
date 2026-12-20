// Spec 024 WS6. Opt-in local observations only. Keep free text, provider
// responses, channel/user identifiers and raw queue IDs out of the journal.
import { createHash } from "node:crypto"
import { constants } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"

const publisher = "pilot.jsonl"
const listener = "listener-pilot.jsonl"
const sizeLimit = name => (name === listener ? 64 : 8) * 1024 * 1024
const lanePattern = /^[a-z](?:[0-9]{1,4})?$/
const events = new Set(["card", "update", "reply", "retry", "collapsed", "dropped", "command"])
const fingerprint = id => createHash("sha256").update(String(id)).digest("hex")

// Require a private, ordinary file directly inside the canonical state
// directory. Never truncate a previous pilot or follow a replacement link.
async function openJournal(dir, name, write) {
  if (!constants.O_NOFOLLOW || await fs.realpath(dir) !== dir) throw Error("Unsafe pilot directory")
  const flags = write ? constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT : constants.O_RDONLY
  const file = await fs.open(path.join(dir, name), flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.size > sizeLimit(name) ||
        (process.getuid && stat.uid !== process.getuid())) throw Error("Unsafe or oversized pilot file")
    return { file, size: stat.size }
  } catch (error) {
    await file.close()
    throw error
  }
}

async function readJournal(dir, name) {
  const { file } = await openJournal(dir, name, false)
  try {
    return await file.readFile("utf8")
  } finally {
    await file.close()
  }
}

export async function readPilot(dir) {
  return pilotReport(await readJournal(dir, publisher))
}

export const readListenerJournal = dir => readJournal(dir, listener)
export const appendListenerRows = (dir, rows) => appendRows(dir, listener, rows)

async function appendRows(dir, name, rows) {
  if (!rows.length) return
  const lock = path.join(dir, name + ".lock")
  let acquired = false
  let handle
  try {
    if (await fs.realpath(dir) !== dir) return
    // One nonblocking claim for both delivery and command writers. A
    // suspended writer must never have its size reservation stolen.
    await fs.mkdir(lock, { mode: 0o700 })
    acquired = true
    const body = rows.map(row => JSON.stringify(row)).join("\n") + "\n"
    handle = await openJournal(dir, name, true)
    if (handle.size + Buffer.byteLength(body) <= sizeLimit(name)) await handle.file.write(body)
  } catch {
    // A missing observation does not authorize a retry of a post.
  } finally {
    await handle?.file.close().catch(() => {})
    if (acquired) await fs.rmdir(lock).catch(() => {})
  }
}

// Buffer during delivery. Make one best-effort append after releasing the
// delivery lock. Measurement failures must never become delivery failures.
export function pilotBatch(dir, root, now) {
  if (typeof root !== "string" || !path.isAbsolute(root) || path.join(root, ".btrain", "slack") !== dir) return null
  const rows = []
  return {
    record(kind, lane, entry, { mentions = 0, start } = {}) {
      const at = now()
      const ms = at - start
      rows.push({ kind, at, lane: typeof lane === "string" && lanePattern.test(lane) ? lane : "other",
        key: typeof entry?.id === "string" ? fingerprint(entry.id) : null, mentions,
        ms: Number.isFinite(ms) && ms >= 0 ? ms : null })
    },
    async flush() {
      await appendRows(dir, publisher, rows)
    },
  }
}

export function distribution(values) {
  values.sort((a, b) => a - b)
  const n = values.length
  return { samples: n, median: n ? (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2 : null,
    p95: n ? values[Math.ceil(n * 0.95) - 1] : null }
}

export function pilotReport(log) {
  const lanes = {}
  const mentionsByDay = {}
  const retries = new Set()
  const replies = new Set()
  const latency = []
  const commands = []
  let dropped = 0, collapsed = 0
  let first = Infinity, last = -Infinity
  for (const line of log.split("\n")) {
    if (!line) continue
    let row
    try { row = JSON.parse(line) } catch { throw Error("Malformed pilot row") }
    const { kind, at, lane, key, ms, mentions } = row
    if (!events.has(kind) || !Number.isSafeInteger(at) || at < 0 || at > 8640000000000000 ||
        typeof lane !== "string" || !(lane === "other" || lanePattern.test(lane)) ||
        !(key === null || typeof key === "string" && /^[a-f0-9]{64}$/.test(key)) ||
        !Number.isSafeInteger(mentions) || mentions < 0 ||
        !(ms === null || Number.isFinite(ms) && ms >= 0)) throw Error("Invalid pilot row")
    first = Math.min(first, at)
    last = Math.max(last, at)
    const day = new Date(at).toISOString().slice(0, 10)
    mentionsByDay[day] ??= 0
    if (kind === "command") {
      if (ms !== null) commands.push(ms)
      continue
    }
    const counts = lanes[lane] ??= { replies: 0, cards: 0, updates: 0, duplicateReplies: 0 }
    if (kind === "card") counts.cards++
    if (kind === "update") counts.updates++
    if (kind === "reply") {
      counts.replies++
      if (key && replies.has(key)) counts.duplicateReplies++
      if (key) replies.add(key)
      mentionsByDay[day] += mentions
      if (ms !== null) latency.push(ms)
    }
    if (kind === "retry" && key) retries.add(key)
    if (kind === "dropped") dropped++
    if (kind === "collapsed") collapsed++
  }
  return {
    first: Number.isFinite(first) ? new Date(first).toISOString() : null,
    last: Number.isFinite(last) ? new Date(last).toISOString() : null,
    lanes, mentionsByDay, retryEntries: retries.size, dropped, collapsed,
    queueToReplyMs: distribution(latency), commandMs: distribution(commands),
    unnecessaryMentions: null, operatorReadability: null,
  }
}
