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

/**
 * Run one command without a shell, with its output in files. When it ends, any
 * program it left in its process group is stopped too.
 */
export async function runCommand([executable, ...args], { cwd, env, input = "", stdout, stderr, timeoutMs, graceMs = STOP_GRACE_MS, onStart }) {
  const [out, err] = [await fs.open(stdout, "a", 0o600), await fs.open(stderr, "a", 0o600)]
  let timedOut = false
  let child
  let timer
  let killer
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
    }
    const result = await ended
    return { ...result, timedOut }
  } finally {
    clearTimeout(timer)
    clearTimeout(killer)
    if (child?.pid) signalGroup(child.pid, "SIGKILL")
    await out.close()
    await err.close()
  }
}
