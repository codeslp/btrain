// Spec 029: start a program in its own process group, and recognize it later.
//
// A process number alone proves nothing, because the system uses it again. The
// identity adds the start time and the boot session.

import { execFile, spawn } from "node:child_process"
import fs from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"

const exec = promisify(execFile)
export const STOP_GRACE_MS = 20_000
const LOOK_MS = 1500

let boot
async function bootSession() {
  boot ??= process.platform === "darwin"
    ? (await exec("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"])).stdout.trim()
    : (await fs.readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
  return boot
}

async function startTime(pid) {
  try {
    const { stdout } = await exec("ps", ["-o", "lstart=", "-p", String(pid)], { env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" } })
    return stdout.trim().replace(/\s+/g, " ")
  } catch (error) {
    // `ps` exits 1 when there is no such process. Any other failure is unknown.
    if (error.code === 1) return ""
    throw error
  }
}

/** True when the program that has this number now began after `time`. */
export async function startedAfter(pid, time) {
  const started = await startTime(pid)
  return started !== "" && Date.parse(`${started} UTC`) > time
}

export async function processIdentity(pid) {
  return { pid, startedAt: await startTime(pid), boot: await bootSession() }
}

export async function isAlive(identity) {
  if (!identity?.startedAt || identity.boot !== await bootSession()) return false
  return await startTime(identity.pid) === identity.startedAt
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code !== "ESRCH" && error.code !== "EPERM") throw error
  }
}

/** Stop what is left of a recorded process group, including after its leader ended. */
export async function stopGroup(identity) {
  if (!identity?.startedAt || identity.boot !== await bootSession()) return
  const current = await startTime(identity.pid)
  // Another program has this number now. The old group cannot exist.
  if (current && current !== identity.startedAt) return
  signalGroup(identity.pid, "SIGKILL")
}

/** Ask a recorded process group to end, then end it. */
export async function endGroup(identity, { graceMs = STOP_GRACE_MS } = {}) {
  if (!await isAlive(identity)) return stopGroup(identity)
  signalGroup(identity.pid, "SIGTERM")
  for (const end = Date.now() + graceMs; Date.now() < end && await isAlive(identity);) await delay(100)
  await stopGroup(identity)
}

/** Every running program: its number, parent, group and start time. */
async function processTable() {
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,pgid=,lstart="], { env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" }, maxBuffer: 16 * 1024 * 1024 })
  return new Map(stdout.split("\n").map((line) => line.trim().split(/\s+/)).filter((words) => words.length > 3)
    .map(([pid, parent, group, ...start]) => [Number(pid), { parent: Number(parent), group: Number(group), startedAt: start.join(" ") }]))
}

/**
 * Add to `found` the programs below `pid` that left its process group. A shell
 * that an agent starts does this. Once their parent ends, nothing else links
 * them to the job.
 */
async function findDetached(pid, found) {
  const table = await processTable()
  const session = await bootSession()
  const known = new Set([pid, ...[...found.values()].filter((entry) => table.get(entry.pid)?.startedAt === entry.startedAt).map((entry) => entry.pid)])
  const before = found.size
  for (let grown = true; grown;) {
    grown = false
    for (const [child, { parent, group, startedAt }] of table) {
      if (known.has(child) || !known.has(parent)) continue
      known.add(child)
      grown = true
      if (group !== pid) found.set(`${child} ${startedAt}`, { pid: child, startedAt, boot: session })
    }
  }
  return found.size > before
}

/** Stop exactly these programs, and no other that has the same number now. */
export async function stopDetached(identities) {
  if (!identities.length) return
  const table = await processTable()
  const session = await bootSession()
  for (const { pid, startedAt, boot: started } of identities) {
    if (started !== session || table.get(pid)?.startedAt !== startedAt) continue
    try { process.kill(pid, "SIGKILL") } catch { /* It ended meanwhile. */ }
  }
}

/**
 * Run one command without a shell, with its output in files. When it ends, any
 * program it left is stopped too. `onDetached` gets the identities of those
 * that left its process group, so that they can be found if this process dies.
 */
export async function runCommand([executable, ...args], { cwd, env, input = "", stdout, stderr, timeoutMs, graceMs = STOP_GRACE_MS, onStart, onDetached }) {
  const [out, err] = [await fs.open(stdout, "a", 0o600), await fs.open(stderr, "a", 0o600)]
  let timedOut = false
  let child
  let timer
  let killer
  let looking = null
  let watch
  const detached = new Map()
  try {
    child = spawn(executable, args, { cwd, env, detached: true, stdio: ["pipe", out.fd, err.fd] })
    // A program may exit before it reads its input.
    child.stdin.on("error", () => {})
    const ended = new Promise((resolve) => {
      child.once("error", (error) => resolve({ exitCode: null, signal: null, spawnError: error.code ?? "UNKNOWN" }))
      child.once("exit", (exitCode, signal) => resolve({ exitCode, signal, spawnError: "" }))
    })
    if (child.pid) {
      timer = setTimeout(() => {
        timedOut = true
        signalGroup(child.pid, "SIGTERM")
        killer = setTimeout(() => signalGroup(child.pid, "SIGKILL"), graceMs)
      }, timeoutMs)
      // The program gets its input only after its identity is saved.
      await onStart?.(child.pid)
      child.stdin.end(input)
      const look = async () => {
        if (await findDetached(child.pid, detached)) await onDetached?.([...detached.values()])
      }
      watch = setInterval(() => { looking ??= look().catch(() => {}).finally(() => { looking = null }) }, LOOK_MS)
    }
    const result = await ended
    return { ...result, timedOut }
  } finally {
    clearTimeout(timer)
    clearTimeout(killer)
    clearInterval(watch)
    await looking
    if (child?.pid) signalGroup(child.pid, "SIGKILL")
    await stopDetached([...detached.values()]).catch(() => {})
    await out.close()
    await err.close()
  }
}
