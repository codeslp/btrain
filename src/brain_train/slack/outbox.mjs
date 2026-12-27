// Spec 024 FR-3 and the plan's "Data model": the outbox is a directory of
// entry files under `<state root>/.btrain/slack/outbox/`, one file per entry,
// named `<stamp>-<id>.json`. Nothing appends to a shared file: an entry is
// written under a temporary name and renamed into place, so a reader never
// sees half an entry and two writers never share a file.
//
// `delivery-state.json` beside it holds each failed entry's retry state, the
// pause, and the counters. Only the delivery lock holder writes it, by the
// same temporary-file-and-rename.
//
// Every function takes the Slack state directory (`<state root>/.btrain/slack`)
// as its first argument. Imports nothing from core.mjs.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

export const OUTBOX_DIRNAME = "outbox"
export const DELIVERY_STATE_FILENAME = "delivery-state.json"

// `<stamp>-<sequence>-<uuid>.json`: the stamp is fixed-width UTC with no
// colon, so names sort in time order and are legal on Windows.
const ENTRY_NAME = /^\d{8}T\d{9}Z-(?:\d{10}-)?[0-9a-f-]{36}\.json$/
const TEMP_PREFIX = ".tmp-"
const TEMP_SUFFIX = /^\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const TEMP_MAX_AGE_MS = 60 * 60 * 1000

export function outboxDir(slackDir) {
  return path.join(slackDir, OUTBOX_DIRNAME)
}

/** `2026-11-23T21:45:00.123Z` as `20261123T214500123Z`. */
export function formatStamp(date) {
  const iso = new Date(date).toISOString()
  return iso.replace(/[-:.]/g, "")
}

/**
 * Write `value` as JSON to `filePath` through a temporary file in the same
 * directory and a rename, so no reader sees a partial file. The file is synced
 * before the rename, so a power loss leaves the old content or the new.
 */
export async function writeJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath)
  await fs.mkdir(dir, { recursive: true })
  const temp = path.join(dir, `${TEMP_PREFIX}${path.basename(filePath)}-${process.pid}-${randomUUID()}`)
  try {
    const text = `${JSON.stringify(value, null, 2)}\n`
    const handle = await fs.open(temp, "wx", 0o600)
    try {
      await handle.writeFile(text, "utf8")
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => {})
      throw error
    }
    await handle.close()
    await fs.rename(temp, filePath)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
  await removeOldTemps(filePath).catch(() => {})
}

// Remove the temporary files that killed writers of this same target left. A
// name must be exactly one that writeJsonAtomic makes for it.
async function removeOldTemps(filePath) {
  const dir = path.dirname(filePath)
  const prefix = `${TEMP_PREFIX}${path.basename(filePath)}-`
  for (const name of await fs.readdir(dir)) {
    if (!name.startsWith(prefix) || !TEMP_SUFFIX.test(name.slice(prefix.length))) continue
    const temp = path.join(dir, name)
    const stat = await fs.lstat(temp).catch(() => null)
    if (stat?.isFile() && Date.now() - stat.mtimeMs > TEMP_MAX_AGE_MS) await fs.unlink(temp).catch(() => {})
  }
}

/** Read a JSON file, or return `fallback` when it is missing or does not parse. */
export async function readJsonOr(filePath, fallback) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"))
  } catch {
    return fallback
  }
}

export const STATE_DAMAGED = "BTRAIN_STATE_DAMAGED"
const STATE_LOG_FILENAME = "publisher.log"
// Another process may move or replace a damaged file between the read and the
// rename; look again this many times.
const MAX_STATE_READS = 5

/**
 * Read a state file, which holds one JSON object. A missing file gives
 * `fallback`. Any other read error is thrown: a file that cannot be read now
 * is not an empty one. Anything but a JSON object is damaged and throws
 * `STATE_DAMAGED` with the path, and without the content.
 */
export async function readStateJson(filePath, fallback) {
  let text
  try {
    text = await fs.readFile(filePath, "utf8")
  } catch (error) {
    if (error.code === "ENOENT") return fallback
    throw error
  }
  let value = null
  try {
    value = JSON.parse(text)
  } catch {
    // The parser's message quotes the content, so it is not passed on.
  }
  if (value && typeof value === "object" && !Array.isArray(value)) return value
  throw Object.assign(new Error(`${path.basename(filePath)} is damaged`), { code: STATE_DAMAGED, path: filePath })
}

/** For a reader that writes nothing: a damaged file gives `fallback` and stays where it is. */
export async function readStateOrDamaged(filePath, fallback) {
  try {
    return await readStateJson(filePath, fallback)
  } catch (error) {
    if (error.code === STATE_DAMAGED) return fallback
    throw error
  }
}

/**
 * Read a state file in order to write it again; the caller holds the lock of
 * that file. A damaged file is first moved to `<name>.damaged-<stamp>-<pid>`
 * and the move is logged. Returns `{ value, damage }`: `value` is `{}` for a
 * missing or moved file, and `damage` says what was moved, or is "".
 */
export async function readStateForUpdate(filePath) {
  for (let reads = 1; ; reads += 1) {
    try {
      return { value: await readStateJson(filePath, {}), damage: "" }
    } catch (error) {
      if (error.code !== STATE_DAMAGED) throw error
      const copy = await freeDamagedName(filePath)
      try {
        await fs.rename(filePath, copy)
      } catch (renameError) {
        if (renameError.code === "ENOENT" && reads < MAX_STATE_READS) continue
        throw renameError
      }
      const damage = `${path.basename(filePath)} was damaged; the old copy is ${path.basename(copy)}`
      await logStateProblem(filePath, damage)
      return { value: {}, damage }
    }
  }
}

async function freeDamagedName(filePath) {
  const base = `${filePath}.damaged-${formatStamp(Date.now())}-${process.pid}`
  for (let count = 1; ; count += 1) {
    const candidate = count === 1 ? base : `${base}-${count}`
    const taken = await fs.lstat(candidate).then(() => true, (error) => {
      if (error.code === "ENOENT") return false
      throw error
    })
    if (!taken) return candidate
  }
}

/**
 * One line in the publisher log beside a state file, in the form index.mjs
 * writes. `message` holds file names and codes only. Never throws.
 */
export async function logStateProblem(filePath, message) {
  const line = `${new Date().toISOString()} state: ${message}\n`
  await fs.appendFile(path.join(path.dirname(filePath), STATE_LOG_FILENAME), line, { mode: 0o600 }).catch(() => {})
}

/**
 * Queue one entry. `entry` holds `laneId`, `claimKey`, `kind`, `reply`,
 * `mention`, and `fields` already prepared by the text pipeline; `id` and
 * `queuedAt` are filled in when missing. Returns `{ name, entry }`.
 */
// A per-process sequence in the name, after the stamp: two entries queued in
// the same millisecond would otherwise sort by their random ids, out of
// queue order. The queue time itself is never changed.
let sequence = 0

export async function writeEntry(slackDir, entry, { now = Date.now } = {}) {
  const at = now()
  sequence += 1
  const full = { id: randomUUID(), queuedAt: new Date(at).toISOString(), ...entry }
  if (!/^[0-9a-f-]{36}$/.test(String(full.id))) {
    throw new Error("An outbox entry id must be a UUID.")
  }
  const name = `${formatStamp(full.queuedAt)}-${String(sequence).padStart(10, "0")}-${full.id}.json`
  await writeJsonAtomic(path.join(outboxDir(slackDir), name), full)
  return { name, entry: full }
}

/**
 * The pending entries in name order (queue order). A file that does not parse
 * is listed with `entry: null` and its `error`, so delivery can drop it; one
 * that cannot be read right now is left out of this listing.
 * Temporary files and anything else in the directory are not listed.
 */
export async function listEntries(slackDir) {
  let names
  try {
    names = await fs.readdir(outboxDir(slackDir))
  } catch (error) {
    if (error.code === "ENOENT") return []
    throw error
  }
  const listed = []
  for (const name of names.filter((item) => ENTRY_NAME.test(item)).sort()) {
    try {
      const entry = JSON.parse(await fs.readFile(path.join(outboxDir(slackDir), name), "utf8"))
      listed.push({ name, entry: entry && typeof entry === "object" && !Array.isArray(entry) ? entry : null, error: "" })
    } catch (error) {
      // Only an entry that does not parse is broken. A read that failed for
      // another reason (EMFILE, EACCES) leaves the entry for the next run.
      if (error instanceof SyntaxError) listed.push({ name, entry: null, error: error.message })
    }
  }
  return listed
}

/** Remove a finished entry. A file already gone is not an error. */
export async function removeEntry(slackDir, name) {
  if (!ENTRY_NAME.test(name)) {
    throw new Error(`Not an outbox entry name: ${name}`)
  }
  await fs.rm(path.join(outboxDir(slackDir), name), { force: true })
}

/**
 * `entries`: retry state of failed entries, by entry id. `cards`: cards whose
 * refresh is still owed, by thread key. `paused`: the configuration error that
 * paused delivery. The channel pace is shared across repositories, so it
 * lives in the btrain home (threads.mjs), not here.
 */
export function emptyDeliveryState() {
  return { entries: {}, cards: {}, paused: null, counters: { sent: 0, dropped: 0, collapsed: 0 }, lastError: "" }
}

/**
 * The delivery state, with defaults for anything missing. A damaged file gives
 * the defaults and says so in `lastError`; it is moved aside by the next
 * write. A file that cannot be read is an error: its pause must not be lost.
 */
export async function readDeliveryState(slackDir) {
  const state = emptyDeliveryState()
  let stored
  try {
    stored = await readStateJson(path.join(slackDir, DELIVERY_STATE_FILENAME), {})
  } catch (error) {
    if (error.code !== STATE_DAMAGED) throw error
    state.lastError = error.message
    return state
  }
  for (const key of ["entries", "cards"]) {
    if (stored[key] && typeof stored[key] === "object" && !Array.isArray(stored[key])) state[key] = { ...stored[key] }
  }
  if (stored.paused && typeof stored.paused === "object") state.paused = { ...stored.paused }
  if (stored.counters && typeof stored.counters === "object") {
    for (const key of Object.keys(state.counters)) {
      const value = Number(stored.counters[key])
      state.counters[key] = Number.isFinite(value) && value >= 0 ? value : 0
    }
  }
  if (typeof stored.lastError === "string") state.lastError = stored.lastError
  return state
}

/**
 * Write the delivery state. When the file on disk is damaged, it is moved
 * aside first and `state.lastError` names the old copy, also for the caller's
 * later writes of the same state.
 */
export async function writeDeliveryState(slackDir, state) {
  const filePath = path.join(slackDir, DELIVERY_STATE_FILENAME)
  const { damage } = await readStateForUpdate(filePath)
  if (damage) state.lastError = damage
  await writeJsonAtomic(filePath, state)
}
