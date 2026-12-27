import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { isAbsolute, join, dirname, basename, resolve, sep } from "node:path"
import { ScoutError, schemaVersion } from "./contract.mjs"
import { digest } from "./identity.mjs"

export const newId = () => randomBytes(16).toString("hex")
const maxBytes = 1024 * 1024
// Locked work is synchronous and takes milliseconds, so an older unattributed lock is abandoned.
const abandonMs = 10 * 60 * 1000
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
  const lock = path + ".lock"
  // Temporary files from save and locks moved aside by a takeover share one shape.
  const leftover = new RegExp(`^${id}\\.json(?:\\.lock)?\\.[a-f0-9]{32}$`)
  function read(target) {
    let fd
    try {
      fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const stat = fstatSync(fd)
      return stat.isFile() && stat.size <= maxBytes ? readFileSync(fd, "utf8") : null
    } catch { return null }
    finally { if (fd !== undefined) closeSync(fd) }
  }
  function holder(text) {
    try {
      const { pid, host, nonce } = JSON.parse(text)
      if (!Number.isSafeInteger(pid) || pid <= 0 || typeof host !== "string" ||
          !/^[a-f0-9]{32}$/.test(nonce)) return null
      return { pid, host, nonce }
    } catch { return null }
  }
  const identity = stat => `${stat.dev}:${stat.ino}`
  // Owner, mode and file type are checked as for the record, without following a link.
  function inspect() {
    const stat = lstatSync(lock, { throwIfNoEntry: false })
    if (!stat) return null
    check(stat, context.owner)
    if (!stat.isFile()) deny()
    return { text: read(lock), mtimeMs: stat.mtimeMs, identity: identity(stat) }
  }
  function abandoned({ text, mtimeMs }) {
    const owner = text === null ? null : holder(text)
    // Only ESRCH proves the writer is gone; EPERM means it still runs.
    if (owner && owner.host === hostname()) {
      try { process.kill(owner.pid, 0) } catch (error) { return error.code === "ESRCH" }
      return false
    }
    return Date.now() - mtimeMs > abandonMs
  }
  // An exclusive create that leaves no half-written file behind.
  function create(target, text) {
    const fd = openSync(target, "wx", 0o600)
    try { writeFileSync(fd, text) }
    catch (error) { rmSync(target, { force: true }); throw error }
    finally { closeSync(fd) }
  }
  // Claim an abandoned lock without ever taking it away. The judged file is linked to a
  // unique name and read again: a different file or different content means another writer
  // was first, and that writer's lock is left untouched. The replacement is created with the
  // exclusive flag and renamed over the judged one, so no moment passes without a lock.
  function takeover(found, text) {
    const witness = lock + "." + newId()
    try { linkSync(lock, witness) } catch { throw busy() }
    try {
      const stat = lstatSync(witness, { throwIfNoEntry: false })
      if (!stat) throw busy()
      check(stat, context.owner)
      if (!stat.isFile() || identity(stat) !== found.identity || read(witness) !== found.text) throw busy()
      const spare = lock + "." + newId()
      try { create(spare, text); renameSync(spare, lock) }
      catch { rmSync(spare, { force: true }); throw busy() }
    }
    finally { rmSync(witness, { force: true }) }
  }
  const mine = nonce => holder(read(lock) ?? "")?.nonce === nonce
  function locked(action) {
    const nonce = newId()
    const text = JSON.stringify({ pid: process.pid, host: hostname(), nonce })
    const found = inspect()
    if (found) {
      if (!abandoned(found)) throw busy()
      takeover(found, text)
      // Two writers may recover the same abandoned lock at once; only the one the lock
      // names goes on, and the other leaves the work to it.
      if (!mine(nonce)) throw busy()
    }
    else {
      try { create(lock, text) } catch { throw busy() }
    }
    try { return action(nonce) }
    finally { if (mine(nonce)) rmSync(lock, { force: true }) }
  }
  function save(record, signal) {
    if (!privateDir()) deny()
    const text = JSON.stringify({ record, checksum: digest(JSON.stringify(record)) })
    if (Buffer.byteLength(text) > maxBytes) throw new ScoutError("Investigation size limit reached.", 1)
    const unchanged = () => {
      if ((load()?.revision ?? 0) !== record.revision - 1) throw new ScoutError("Revision changed. Reopen first.", 1)
    }
    locked(nonce => {
      unchanged()
      const tmp = path + "." + newId()
      const fd = openSync(tmp, "wx", 0o600)
      try {
        writeFileSync(fd, text)
        fsyncSync(fd)
        if (signal?.aborted) throw new ScoutError("Save cancelled.", 1)
        // Publish only while this process still holds the lock and nothing else has
        // published in the meantime.
        if (!mine(nonce)) throw busy()
        unchanged()
        renameSync(tmp, path)
      } finally { closeSync(fd); rmSync(tmp, { force: true }) }
    })
  }
  function forget() {
    if (!privateDir()) return
    locked(nonce => {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat) {
        check(stat, context.owner)
        if (!stat.isFile()) deny()
        // An owner may also discard a corrupt record without rendering it.
        load(true)
      }
      if (!mine(nonce)) throw busy()
      if (stat) rmSync(path)
      // A killed save or a recovered lock leaves private files of this investigation behind.
      for (const name of readdirSync(dir)) {
        const stale = leftover.test(name) && lstatSync(join(dir, name), { throwIfNoEntry: false })
        if (stale && stale.isFile()) rmSync(join(dir, name), { force: true })
      }
    })
  }
  return { load, save, forget }
}
