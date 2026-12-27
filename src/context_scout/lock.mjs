import { createHash, randomBytes } from "node:crypto"
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { basename, dirname, join } from "node:path"

// An exclusive lock that survives a killed holder. The lock is a folder that
// holds one file, and the name of that file is the holder: process id, host
// and a random value. Three file system rules keep it exclusive, without a
// step that has to be fast enough:
//
// - A lock appears complete. The folder and its file are made under a private
//   name and renamed into place, and a rename cannot replace a folder that is
//   not empty. So nobody can publish over a holder.
// - A dead holder is removed by its own name, which is never used again. A
//   caller that is held up after its judgment can then only remove that same
//   dead name, never the lock of a later holder.
// - The folder itself is only removed when it is empty. An empty folder is a
//   free lock, so a caller that is killed between two steps blocks nobody.
// - A holder publishes by moving its own file out of the folder and onto the
//   target. That one step fails when the holder was removed before, and frees
//   the lock when it succeeds. So a replaced holder cannot publish late, and
//   the next holder starts after the publication.
//
// Never remove the lock folder recursively, and never move it aside: both
// would touch a holder that was not judged.
const holderName = /^([1-9]\d*)-([a-f0-9]{16})-[a-f0-9]{32}$/
const attempts = 5

// Age only decides about a holder on another host, which nothing here can check.
// It can be wrong, so a caller must publish through its lock and never beside it.
const abandonMs = 10 * 60 * 1000

const host = () => createHash("sha256").update(hostname()).digest("hex").slice(0, 16)

// Runs one step and reports false for the outcomes that another caller can cause.
function step(action, ...expected) {
  try { action() }
  catch (error) {
    if (!expected.includes(error.code)) throw error
    return false
  }
  return true
}
const removeIfEmpty = folder => step(() => rmdirSync(folder), "ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST")
const removeName = path => step(() => unlinkSync(path), "ENOENT", "ENOTDIR", "EPERM", "EISDIR")

function old(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  return Boolean(stat) && Date.now() - stat.mtimeMs > abandonMs
}

function abandoned(folder, name, sameHost) {
  const holder = holderName.exec(name)
  if (!holder || (!sameHost && holder[2] !== host())) return old(join(folder, name))
  // Only ESRCH proves that the process is gone. EPERM means that it still runs.
  try { process.kill(Number(holder[1]), 0) } catch (error) { return error.code === "ESRCH" }
  return false
}

// Removes the names of holders that are gone. True means that the folder has
// no holder left that this call saw.
function clear(folder, sameHost) {
  let names
  try { names = readdirSync(folder) }
  catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return true
    throw error
  }
  for (const name of names) {
    if (!abandoned(folder, name, sameHost)) return false
    removeName(join(folder, name))
  }
  return true
}

// Earlier versions made an empty lock file. It names no holder, so nothing can
// prove that its writer stopped, and that writer publishes without a last check.
// Only a person can decide, and needs the path for that.
function unowned(path) {
  const error = new Error(`${path} is a lock without an owner. Delete this file only when no command of an ` +
    "earlier version is still running, also on other computers that share this folder.")
  error.code = "UNOWNED_LOCK"
  return error
}

// Takes the lock or returns null at once when another caller holds it. Throws
// UNOWNED_LOCK for a lock file of an earlier version.
// `verify` receives the lstat of an existing lock and throws to refuse it.
// `sameHost` says that every caller runs on this computer. Then the process
// number decides alone, also after the host name changed.
export function tryLock(path, { verify = () => {}, sameHost = false } = {}) {
  const pending = `${path}.${randomBytes(16).toString("hex")}`
  const name = `${process.pid}-${host()}-${randomBytes(16).toString("hex")}`
  let taken = false
  mkdirSync(pending, { mode: 0o700 })
  try {
    // A sweep can remove the folder while it is still empty.
    if (!step(() => writeFileSync(join(pending, name), "", { flag: "wx", mode: 0o600 }), "ENOENT")) return null
    for (let attempt = 0; attempt < attempts && !taken; attempt++) {
      taken = step(() => renameSync(pending, path), "ENOTEMPTY", "EEXIST", "ENOTDIR", "EPERM", "EACCES")
      if (taken) break
      const found = lstatSync(path, { throwIfNoEntry: false })
      if (!found) continue
      verify(found)
      if (found.isFile()) throw unowned(path)
      if (!found.isDirectory() || !clear(path, sameHost)) return null
      // Windows does not rename onto an empty folder, other systems do.
      removeIfEmpty(path)
    }
    if (!taken || !lstatSync(join(path, name), { throwIfNoEntry: false })) return null
  } finally {
    if (!taken) {
      removeName(join(pending, name))
      removeIfEmpty(pending)
    }
  }
  const mine = join(path, name)
  return {
    // Replaces `target` with `text` in one step, and only as the holder. False
    // means that this caller lost the lock and that nothing was changed.
    publish(text, target) {
      return step(() => {
        // Without O_CREAT, a holder that was removed cannot bring its name back.
        const fd = openSync(mine, constants.O_WRONLY | constants.O_NOFOLLOW)
        try {
          writeFileSync(fd, text)
          fsyncSync(fd)
        } finally { closeSync(fd) }
        renameSync(mine, target)
      }, "ENOENT")
    },
    release() {
      removeName(mine)
      removeIfEmpty(path)
    },
  }
}

// Removes the private folders that killed callers left beside this lock. The
// folder of a caller that still runs keeps its name in it and stays.
export function sweepLock(path, { sameHost = false } = {}) {
  const prefix = basename(path) + "."
  for (const entry of readdirSync(dirname(path), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix) ||
        !/^[a-f0-9]{32}$/.test(entry.name.slice(prefix.length))) continue
    const folder = join(dirname(path), entry.name)
    if (clear(folder, sameHost)) removeIfEmpty(folder)
  }
}
