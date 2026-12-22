import { randomBytes } from "node:crypto"
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, dirname, basename, resolve, sep } from "node:path"
import { ScoutError, schemaVersion } from "./contract.mjs"
import { digest } from "./identity.mjs"

export const newId = () => randomBytes(16).toString("hex")
const maxBytes = 1024 * 1024
function deny() { throw new ScoutError("Private investigation unavailable or invalid.") }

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
  function locked(action) {
    const lock = path + ".lock"
    let fd
    try { fd = openSync(lock, "wx", 0o600) }
    catch { throw new ScoutError("Investigation busy. Reopen before retrying.", 1) }
    try { return action() }
    finally { closeSync(fd); rmSync(lock, { force: true }) }
  }
  function save(record, signal) {
    if (!privateDir()) deny()
    const text = JSON.stringify({ record, checksum: digest(JSON.stringify(record)) })
    if (Buffer.byteLength(text) > maxBytes) throw new ScoutError("Investigation size limit reached.", 1)
    locked(() => {
      if ((load()?.revision ?? 0) !== record.revision - 1) throw new ScoutError("Revision changed. Reopen first.", 1)
      const tmp = path + "." + newId()
      const fd = openSync(tmp, "wx", 0o600)
      try {
        writeFileSync(fd, text)
        fsyncSync(fd)
        if (signal?.aborted) throw new ScoutError("Save cancelled.", 1)
        renameSync(tmp, path)
      } finally { closeSync(fd); rmSync(tmp, { force: true }) }
    })
  }
  function forget() {
    if (!privateDir()) return
    locked(() => {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return
      check(stat, context.owner)
      if (!stat.isFile()) deny()
      // An owner may also discard a corrupt record without rendering it.
      load(true)
      rmSync(path)
    })
  }
  return { load, save, forget }
}
