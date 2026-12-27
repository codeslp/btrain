import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, dirname, basename, resolve, sep } from "node:path"
import { ScoutError, schemaVersion } from "./contract.mjs"
import { digest } from "./identity.mjs"
import { sweepLock, tryLock } from "./lock.mjs"

export const newId = () => randomBytes(16).toString("hex")
const maxBytes = 1024 * 1024
function deny() { throw new ScoutError("Private investigation unavailable or invalid.") }
function busy() { return new ScoutError("Investigation busy. Reopen before retrying.", 1) }

function check(stat, owner) {
  if (stat.uid !== owner || (stat.mode & 0o077)) deny()
}

export function store(context, id, create = false) {
  if (!/^[a-f0-9]{32}$/.test(id)) deny()
  const location = process.env.CONTEXT_SCOUT_HOME ?? join(homedir(), ".context-scout")
  if (!isAbsolute(location)) deny()
  const absolute = resolve(location)
  const dir = join(realpathSync(dirname(absolute)), basename(absolute))
  for (const path of [context.root, context.common]) {
    if (dir === path || dir.startsWith(path + sep)) deny()
  }
  // A trusted override still cannot place state in another Git worktree.
  for (let parent = dir; dirname(parent) !== parent; parent = dirname(parent)) {
    if (lstatSync(join(parent, ".git"), { throwIfNoEntry: false })) deny()
  }
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }) }
    catch (err) { if (err.code !== "EEXIST") throw err }
  }
  function privateDir() {
    const stat = lstatSync(dir, { throwIfNoEntry: false })
    if (!stat) return false
    check(stat, context.owner)
    if (!stat.isDirectory() || realpathSync(dir) !== dir) deny()
    return true
  }
  const path = join(dir, id + ".json")
  function load(discardCorrupt = false) {
    if (!privateDir() || !lstatSync(path, { throwIfNoEntry: false })) return null
    let fd
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = fstatSync(fd)
      check(stat, context.owner)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) deny()
      const { record, checksum } = JSON.parse(readFileSync(fd, "utf8"))
      if (record.id !== id || record.schemaVersion !== schemaVersion ||
          digest(JSON.stringify(record)) !== checksum || !Number.isSafeInteger(record.revision) ||
          !Array.isArray(record.questions) || !record.questions.length) {
        if (discardCorrupt) return null
        deny()
      }
      if (record.binding !== context.binding) throw new ScoutError("Checkout or owner mismatch.")
      return record
    } catch (error) {
      if (discardCorrupt && !(error instanceof ScoutError)) return null
      if (error instanceof ScoutError) throw error
      deny()
    }
    finally { if (fd !== undefined) closeSync(fd) }
  }
  const lockPath = path + ".lock"
  // Owner, mode and type are checked as for the record, without following a link.
  function verify(stat) {
    check(stat, context.owner)
    if (!stat.isFile() && !stat.isDirectory()) deny()
  }
  function locked(action) {
    let lock
    try { lock = tryLock(lockPath, { verify }) }
    catch (error) { throw error instanceof ScoutError ? error : busy() }
    if (!lock) throw busy()
    try { return action(lock) }
    finally { lock.release() }
  }
  function save(record, signal) {
    if (!privateDir()) deny()
    const text = JSON.stringify({ record, checksum: digest(JSON.stringify(record)) })
    if (Buffer.byteLength(text) > maxBytes) throw new ScoutError("Investigation size limit reached.", 1)
    locked(lock => {
      if ((load()?.revision ?? 0) !== record.revision - 1) throw new ScoutError("Revision changed. Reopen first.", 1)
      if (signal?.aborted) throw new ScoutError("Save cancelled.", 1)
      if (!lock.publish(text, path)) throw busy()
    })
  }
  function forget() {
    if (!privateDir()) return
    locked(lock => {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat) {
        check(stat, context.owner)
        if (!stat.isFile()) deny()
        // An owner may also discard a corrupt record without rendering it.
        load(true)
      }
      // A removal cannot depend on the lock as a publication does. If another
      // host replaced this caller, the removal can come after a newer save. That
      // is still what the user asked for, and the path holds only this ID.
      rmSync(path, { force: true })
      // Earlier versions left temporary files, and killed callers their unused locks.
      const prefix = basename(path) + "."
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.startsWith(prefix) && /^[a-f0-9]{32}$/.test(entry.name.slice(prefix.length))) {
          rmSync(join(dir, entry.name), { force: true })
        }
      }
      sweepLock(lockPath)
      // A replacement can have read the record before the removal and can write it
      // back. While this caller still holds the lock, there is no replacement yet,
      // and a later holder finds no record. Only then is the record forgotten.
      if (!lock.held()) throw busy()
    })
  }
  return { load, save, forget }
}
