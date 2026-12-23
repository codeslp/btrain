// Which machine wrote a review lock? A process id proves nothing unless it is
// checked in the process table it came from. The hostname alone cannot say
// that: macOS takes a new one from the network when HostName is not set.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import { promisify } from "node:util"

const exec = promisify(execFile)
const hash = value => createHash("sha256").update(value).digest("hex")

// Read once at import, like the locks this process wrote before a rename.
const host = hash(os.hostname())

const readPlatformUuid = async () => (await exec("/usr/sbin/ioreg",
  ["-rd1", "-c", "IOPlatformExpertDevice"], { timeout: 2000 })).stdout

// The kernel gives the first process-id namespace this fixed number. A
// container has its own namespace, unless it was started in the host's.
const INITIAL_PID_NAMESPACE = "pid:[4026531836]"

/**
 * Stable evidence of this machine, hashed. Empty when none is available.
 *
 * `machine` (macOS) is the hardware UUID. It survives a rename and a restart.
 *
 * `pidSpace` (Linux) is the running kernel plus the process-id namespace: one
 * process table. A restart changes it.
 *
 * `install` (Linux, outside containers) is /etc/machine-id. It only helps to
 * recognize a restart. Containers from one image can share it without sharing
 * processes, so it is never read inside one.
 */
export async function readStableIdentity({
  platform = process.platform,
  platformUuid = readPlatformUuid,
  readFile = fs.readFile,
  readlink = fs.readlink,
} = {}) {
  try {
    if (platform === "darwin") {
      const uuid = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(await platformUuid())?.[1]
      return uuid ? { machine: hash("btrain-machine:" + uuid.toUpperCase()) } : {}
    }
    if (platform === "linux") {
      const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
      const namespace = await readlink("/proc/self/ns/pid")
      if (!boot || !namespace) return {}
      const found = { pidSpace: hash("btrain-pid-space:" + boot + ":" + namespace) }
      if (namespace === INITIAL_PID_NAMESPACE) {
        const id = (await readFile("/etc/machine-id", "utf8").catch(() => "")).trim()
        if (id) found.install = hash("btrain-install:" + id)
      }
      return found
    }
  } catch { /* The hostname remains. */ }
  return {}
}

let stable

// Keep only a successful read. A failed one can be a passing load problem.
export async function machineIdentity() {
  if (!stable) {
    const found = await readStableIdentity()
    if (Object.keys(found).length > 0) stable = found
  }
  return { host, ...stable }
}

/**
 * Where a lock came from, seen from `self`:
 *
 *   "local"    its process ids can be checked here
 *   "foreign"  its process ids belong to another process table
 *   "unknown"  the evidence cannot decide, so this machine may have written it
 *
 * Stable evidence decides over the hostname, which two machines or containers
 * can share. Only a lock without any keeps the hostname rule: an older btrain
 * or a system without such evidence wrote it.
 */
export function lockOrigin(owner, self) {
  if (!owner?.machine && !owner?.pidSpace) return owner?.host === self.host ? "local" : "unknown"
  if (!self.machine && !self.pidSpace) return "unknown"
  if (owner.machine && owner.machine === self.machine) return "local"
  if (owner.pidSpace && owner.pidSpace === self.pidSpace) return "local"
  // Both ran outside containers, so a new process table means a restart. The
  // hostname guards against a cloned machine that kept its machine-id.
  const restarted = owner.install && owner.install === self.install && owner.host === self.host
  return restarted ? "local" : "foreign"
}
