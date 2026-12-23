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

/**
 * Stable evidence of this machine, hashed. Empty when none is available.
 *
 * `machine` (macOS) is the hardware UUID. It survives a rename and a restart,
 * so it decides both ways: a different value is a different machine.
 *
 * `pidSpace` (Linux) is the running kernel plus the process-id namespace. An
 * equal value means the same process table. A different value decides nothing,
 * because a restart changes it. /etc/machine-id is not used: containers from
 * one image, and cloned machines, can share it without sharing processes.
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
      return boot && namespace ? { pidSpace: hash("btrain-pid-space:" + boot + ":" + namespace) } : {}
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
 *   "unknown"  only the hostname differs, so this machine may have been renamed
 *
 * Locks from an older btrain carry only `host` and keep the hostname rule.
 */
export function lockOrigin(owner, self) {
  if (owner?.machine && self.machine) return owner.machine === self.machine ? "local" : "foreign"
  if (owner?.pidSpace && owner.pidSpace === self.pidSpace) return "local"
  if (owner?.host === self.host) return "local"
  return owner?.pidSpace && self.pidSpace ? "foreign" : "unknown"
}
