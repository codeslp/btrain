import { spawn } from "node:child_process"
import { limits } from "./contract.mjs"

const codes = new Map([
  ["Search cancelled", "cancelled"], ["Search timed out", "deadline"],
  ["Git output limit", "child-bytes"], ["Skipped input: oversized", "file-bytes"],
  ["Skipped input: byte limit", "total-bytes"], ["Skipped long lines", "line-length"],
])

export function incomplete(gaps) {
  return [...new Set([...gaps].map(gap => codes.get(gap) ?? (gap.startsWith("Read limit") ? "read-limit" : "incomplete")))]
}

export function budget(timeoutMs, signal, gaps = new Set()) {
  const deadline = Date.now() + timeoutMs
  function stop() {
    if (signal?.aborted) gaps.add("Search cancelled")
    else if (Date.now() >= deadline) gaps.add("Search timed out")
    else return gaps.has("Git output limit") || gaps.has("Search timed out")
    return true
  }
  return { deadline, signal, gaps, stop }
}

// Discard partial Git output. On POSIX, terminate the isolated group so a
// helper holding a pipe cannot extend the caller's deadline.
export function runChild(command, args, { input, raw, ...options }, limit, cap = limits.childBytes) {
  return new Promise((resolve, reject) => {
    if (limit.stop()) return reject(new Error("Search stopped"))
    const group = process.platform !== "win32"
    const child = spawn(command, args, { ...options, detached: group, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"] })
    // The child may exit before draining its input. Its status reports the failure.
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
    const chunks = []
    let bytes = 0, stopped = false
    function terminate(reason) {
      if (stopped) return
      stopped = true
      limit.gaps.add(reason)
      child.stdout.destroy()
      if (child.pid && group) {
        try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") }
      } else child.kill("SIGKILL")
    }
    const abort = () => terminate("Search cancelled")
    const timer = setTimeout(() => terminate("Search timed out"), Math.max(0, limit.deadline - Date.now()))
    limit.signal?.addEventListener("abort", abort, { once: true })
    child.stdout.on("data", chunk => {
      bytes += chunk.length
      if (bytes > cap) terminate("Git output limit")
      else chunks.push(chunk)
    })
    child.stdout.on("error", () => terminate("Git output unavailable"))
    child.on("error", reject)
    child.once("close", code => {
      clearTimeout(timer)
      limit.signal?.removeEventListener("abort", abort)
      if (stopped || limit.stop() || code !== 0) reject(new Error("Git command incomplete"))
      else resolve(raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString("utf8"))
    })
  })
}
