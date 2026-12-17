// Spec 025 WS5. The host supplies the checked CLI and arguments. No log
// contents or PID-derived command text ever enter a Slack response.
import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import fs from "node:fs/promises"
import path from "node:path"
import { childEnvironment } from "./commands.mjs"

const retention = 7 * 24 * 60 * 60 * 1000

function privateDirectory(stat) {
  return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0
}

export async function pruneLoopLogs(slackDir, loops, now) {
  const runs = path.join(slackDir, "runs")
  const stat = await fs.lstat(runs).catch(() => null)
  if (!stat || !privateDirectory(stat)) return
  const active = new Set(loops.map(loop => loop?.log))
  for (const name of await fs.readdir(runs)) {
    if (!/^loop-[a-f0-9]{32}\.log$/.test(name)) continue
    const file = path.join(runs, name)
    if (active.has(file)) continue
    const info = await fs.lstat(file).catch(() => null)
    if (info?.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
        info.mtimeMs <= now - retention) await fs.unlink(file)
  }
}

// macOS and Linux ps provide the process birth time to the second. Keep
// ambiguous matches live, including old records and missing ps support.
// With no PATH in env, Node searches the system default for ps.
const startPattern = /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/
function processStart(pid) {
  return new Promise(resolve => {
    execFile("ps", ["-p", String(pid), "-o", "lstart="], {
      env: { LC_ALL: "C", TZ: "UTC" }, timeout: 500, killSignal: "SIGKILL", maxBuffer: 1024,
    }, (error, stdout) => {
      const stamp = stdout.trim()
      resolve(!error && startPattern.test(stamp) ? stamp : "")
    })
  })
}

export function createLoopTracker() {
  const children = new Map()
  return {
    // Intentionally not installed as detachWithStatusGuard. The loop CLI
    // must enforce its own status precondition before enabling retry-review.
    async launch(argv, { slackDir, cwd, env, cli }) {
      const runs = path.join(slackDir, "runs")
      await fs.mkdir(runs, { recursive: true, mode: 0o700 })
      if (!privateDirectory(await fs.lstat(runs))) throw new Error("Unsafe loop log directory")
      const log = path.join(runs, "loop-" + randomBytes(16).toString("hex") + ".log")
      const file = await fs.open(log, "wx", 0o600)
      try {
        const child = spawn(process.execPath, [cli, ...argv], {
          cwd, env: childEnvironment(env), detached: true, stdio: ["ignore", file.fd, file.fd],
        })
        // node:events.once rejects on an error before spawn.
        await once(child, "spawn")
        children.set(log, child)
        child.unref()
        return { pid: child.pid, log, processStart: await processStart(child.pid) }
      } finally {
        await file.close()
      }
    },

    // Only the original parent knows an exit code. After restart an
    // inaccessible process conservatively continues to occupy a slot.
    async completed({ pid, log, processStart: original }) {
      if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647) throw new Error("Invalid loop PID")
      const child = children.get(log)
      if (child && child.pid === pid) {
        if (child.exitCode === null && child.signalCode === null) return
        return child.signalCode ? { code: null, signal: child.signalCode } : { code: child.exitCode }
      }
      try {
        process.kill(pid, 0)
      } catch (error) {
        if (error.code === "ESRCH") return { code: null }
        return
      }
      if (typeof original === "string" && startPattern.test(original)) {
        const current = await processStart(pid)
        if (current && current !== original) return { code: null }
      }
    },

    forget(loop) {
      children.delete(loop.log)
    },
  }
}
