// Spec 023 T021 and 026 T06b. The live loop serializes acquisition, then
// observes the owner and its process group before recovering a generation.
// The legacy timer-only policy is used only without a serializer. Handoff
// writes have a separate lock and never wait for a review to finish.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { lockOrigin, machineIdentity } from "./machine-identity.mjs"

export const REQUEST_LOCK_STALE_MS = 60_000
export const REQUEST_LOCK_HEARTBEAT_MS = 15_000

async function readNonce(lockPath) {
  try {
    const parsed = JSON.parse(await fs.readFile(lockPath, "utf8"))
    return typeof parsed?.nonce === "string" ? parsed.nonce : ""
  } catch {
    return ""
  }
}

export function exited(pid, { platform = process.platform, proc = "/proc", signal = process.kill } = {}) {
  try {
    signal(pid, 0)
  } catch (error) {
    return error.code === "ESRCH"
  }
  // Some container init processes never reap orphans. Signal zero still
  // finds a zombie, even though it can no longer execute or spawn children.
  if (platform !== "linux") return false
  try {
    if (pid > 0) return processStat(proc, String(pid)).state === "Z"
    // A group leader can exit before its children. Require a visible
    // group and positive evidence for every member, even for reconciliation.
    const mounts = readFileSync(path.join(proc, "mounts"), "utf8")
    const mount = mounts.split("\n").find(line => line.includes(" /proc proc "))
    if (!mount || mount.includes("hidepid=")) return false
    let found = false
    for (const id of readdirSync(proc)) {
      if (!/^\d+$/.test(id)) continue
      let stat
      try {
        stat = processStat(proc, id)
      } catch (error) {
        if (error.code === "ENOENT") continue // exited during enumeration
        throw error
      }
      if (stat.group !== -pid) continue
      if (stat.state !== "Z") return false
      found = true
    }
    if (found) return true
    // A zombie seen by the initial probe can be reaped before /proc lists it.
    // An empty scan alone proves nothing. Require a fresh kernel confirmation.
    try {
      signal(pid, 0)
      return false
    } catch (error) {
      return error.code === "ESRCH"
    }
  } catch {
    return false
  }
}

function processStat(proc, id) {
  const stat = readFileSync(path.join(proc, id, "stat"), "utf8")
  // comm is parenthesized but can itself contain spaces and parentheses.
  const end = stat.lastIndexOf(") ")
  const [state, , group] = stat.slice(end + 2).split(" ")
  if (end < 0 || !/^\d+$/.test(group)) throw new Error("Malformed process status")
  return { state, group: Number(group) }
}

function trackedGroup(worker) {
  return process.platform !== "win32" && Number.isSafeInteger(worker) && worker > 1
}

// A voluntary release ends this dispatch even if the CLI remains alive.
// Recovery still requires local proof that the tracked group stopped.
function recoveryState(owner, self) {
  const local = lockOrigin(owner, self) === "local" && typeof owner.nonce === "string" && owner.nonce.length > 0
    && Number.isSafeInteger(owner.pid) && owner.pid > 1
  if (owner?.retired === true) {
    if (!local || !trackedGroup(owner.worker)) return "uncertain"
    return exited(-owner.worker) ? "stopped" : "draining"
  }
  if (local && exited(owner.pid) && (owner.worker === "idle" ||
      trackedGroup(owner.worker) && exited(-owner.worker))) return "stopped"
  return "observe"
}

// The live serializer verifies process exit before replacing a generation.
// A nonce copied onto a different holder is not evidence. Manual pickups
// have no process, but retirement still needs the correct lane's lease.
const dispatchLeases = new WeakMap()

export function holdsDispatchLease(lock, lockPath) {
  const lease = dispatchLeases.get(lock)
  return !!lease && lease.path === path.resolve(lockPath) && lease.nonce === lock.nonce
}

export function recoveredDispatch(lock, previousNonce) {
  return !!previousNonce && dispatchLeases.get(lock)?.previous === previousNonce &&
    lock.recoveredNonce === previousNonce
}

export function requestLockPath(reviewsDir, laneId) {
  return path.join(reviewsDir, laneId ? "lane-" + encodeURIComponent(laneId) + ".lock" : "repo.lock")
}

// The caller serializes against acquisition, then holds the handoff lock.
// Persist the end *before* unlinking. Neither a missing lock nor its age
// alone is evidence of a stopped worker.
export async function reconcileStopped(lockPath, nonce, endAttempt) {
  const owner = await fs.readFile(lockPath, "utf8").then(JSON.parse).catch(error => {
    if (error.code !== "ENOENT") throw error
    return null
  })
  if (owner) {
    if (owner.nonce !== nonce) throw new Error("The review lock belongs to a different attempt.")
    const self = await machineIdentity()
    const origin = lockOrigin(owner, self)
    if (origin === "local") {
      const running = owner.retired === true
        ? recoveryState(owner, self) !== "stopped"
        : !exited(owner.pid) || (Number.isSafeInteger(owner.worker) && !exited(-owner.worker))
      if (running) throw new Error("The dispatcher or its reviewer group is still running.")
    } else if (origin === "unknown") {
      // This machine may have been renamed since. The operator vouches for
      // another machine, but not against a matching process that runs here.
      const dispatcherRunning = owner.retired !== true && Number.isSafeInteger(owner.pid) && owner.pid > 1 && !exited(owner.pid)
      const groupRunning = trackedGroup(owner.worker) && !exited(-owner.worker)
      if (dispatcherRunning || groupRunning) {
        throw new Error("Cannot tell which machine wrote the lock, and a process with its dispatcher or reviewer group id is still running on this machine.")
      }
    }
  }
  await endAttempt()
  if (owner && await readNonce(lockPath) === nonce) await fs.unlink(lockPath)
}

async function createLock(lockPath, owner) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const handle = await fs.open(lockPath, "wx")
  try {
    await handle.writeFile(JSON.stringify(owner) + "\n", "utf8")
  } finally {
    await handle.close()
  }
}

/**
 * Try to take the request lock at `lockPath`.
 *
 * Returns `{ acquired: false, reason }` when a live lock is held by another
 * process (`live`), or when a stale lock could not be removed or another
 * process took it first (`contended`). Callers without runner reconciliation
 * can disable stale takeover (`uncertain`). Otherwise returns a holder:
 *
 *   { acquired: true, nonce, stillHeld(), touch(), release() }
 *
 * `stillHeld()` reads the nonce again; call it before every dispatch.
 * `release()` stops the heartbeat and removes the file only if it still holds
 * this holder's nonce. With guardReviewGroup, a surviving POSIX reviewer
 * group retains the reservation. Serialized acquisition returns draining
 * until it verifies group exit, then recovers the retired nonce.
 */
export async function acquireRequestLock(lockPath, {
  staleMs = REQUEST_LOCK_STALE_MS,
  heartbeatMs = REQUEST_LOCK_HEARTBEAT_MS,
  recoverStale = true,
  guardReviewGroup = false,
  serialize,
  now = Date.now,
} = {}) {
  const self = await machineIdentity()
  // Production serializes creation and orphan recovery only. Never hold
  // this short mutex across the runner or a handoff write.
  if (serialize) {
    return serialize(lockPath + ".reconcile", async () => {
      const previous = await fs.readFile(lockPath, "utf8").then(JSON.parse).catch(() => null)
      const state = recoveryState(previous, self)
      if (state === "stopped") await fs.unlink(lockPath)
      else if (state !== "observe") return { acquired: false, reason: state }
      const result = await acquireRequestLock(lockPath, { staleMs, heartbeatMs, now, guardReviewGroup, recoverStale: false })
      if (state === "stopped" && result.acquired) result.recoveredNonce = previous.nonce
      if (guardReviewGroup && result.acquired) dispatchLeases.set(result, {
        path: path.resolve(lockPath), nonce: result.nonce, previous: result.recoveredNonce,
      })
      return result
    })
  }
  const nonce = randomUUID()
  const owner = { nonce, ...self, pid: process.pid, createdAt: new Date(now()).toISOString(), worker: "idle" }
  try {
    await createLock(lockPath, owner)
  } catch (error) {
    if (error?.code !== "EEXIST") throw error
    let stat
    try {
      stat = await fs.stat(lockPath)
    } catch (statError) {
      if (statError?.code !== "ENOENT") throw statError
      stat = null
    }
    if (stat && now() - stat.mtimeMs < staleMs) {
      return { acquired: false, reason: "live" }
    }
    // A detached child can outlive its dispatcher. Never unlink a possibly
    // live generation, even if stat raced a release and found no file.
    if (!recoverStale) return { acquired: false, reason: stat ? "uncertain" : "contended" }
    // Legacy callers have no serializer. They may recover idle leases by
    // age, but may never retire a registered process group on that basis.
    try {
      const previous = JSON.parse(await fs.readFile(lockPath, "utf8"))
      if (previous?.retired || (previous?.worker !== undefined && previous.worker !== "idle")) return { acquired: false, reason: "uncertain" }
      await fs.rm(lockPath, { force: true })
      await createLock(lockPath, owner)
    } catch {
      return { acquired: false, reason: "contended" }
    }
  }

  let released = false
  const groupPending = () => guardReviewGroup && trackedGroup(owner.worker) && !exited(-owner.worker)
  const publish = async fields => {
    const pending = lockPath + "." + nonce
    const next = { ...owner, ...fields }
    await fs.writeFile(pending, JSON.stringify(next) + "\n", { mode: 0o600, flag: "wx" })
    await fs.rename(pending, lockPath)
    Object.assign(owner, fields)
  }
  const touch = async () => {
    if (released) return false
    const date = new Date(now())
    try {
      await fs.utimes(lockPath, date, date)
      return true
    } catch {
      return false
    }
  }
  const timer = heartbeatMs > 0 ? setInterval(() => { void touch() }, heartbeatMs) : null
  timer?.unref?.()

  return {
    acquired: true,
    nonce,
    touch,
    async setWorker(worker) {
      if (!await this.stillHeld()) throw new Error("Lost review dispatch lock.")
      if (groupPending()) throw new Error("Previous reviewer process group has not stopped.")
      await publish({ worker })
    },
    async stillHeld() {
      if (released) return false
      return (await readNonce(lockPath)) === nonce
    },
    async release() {
      if (released) return
      released = true
      if (timer) clearInterval(timer)
      if ((await readNonce(lockPath)) === nonce) {
        if (groupPending()) await publish({ retired: true })
        else await fs.rm(lockPath, { force: true })
      }
    },
  }
}
