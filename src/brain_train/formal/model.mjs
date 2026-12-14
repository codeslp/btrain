import os from "node:os"
import fs from "node:fs/promises"
import path from "node:path"
import { trackedExec, hash, blob, secure, valid } from "./storage.mjs"

export const jarHash = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
export const jar = () => process.env.TLC_JAR || path.join(os.homedir(), ".btrain/formal/tla2tools.jar")

export function leaseDraft() {
  return {
    name: "Lease",
    model: String.raw`---- MODULE Lease ----
EXTENDS Naturals
\* Two workers, one job. The original holder may return after takeover.
VARIABLES owner, acknowledged, stale
vars == <<owner, acknowledged, stale>>
Init == /\ owner = 1 /\ acknowledged = 0 /\ stale = FALSE
Takeover == /\ owner = 1 /\ acknowledged = 0 /\ owner' = 2
            /\ UNCHANGED <<acknowledged, stale>>
Ack(i) == /\ acknowledged = 0 /\ i = owner
          /\ acknowledged' = i /\ stale' = (i # owner) /\ UNCHANGED owner
Next == Takeover \/ (\E i \in {1,2}: Ack(i)) \/ UNCHANGED vars
LeaseSafety == ~stale
Spec == Init /\ [][Next]_vars
====
`,
    cfg: "SPECIFICATION Spec\nINVARIANT LeaseSafety\n",
    controls: [{ invariant: "LeaseSafety", replace: ["/\\ i = owner", "/\\ i <= owner"] }],
    positive: "Worker 2 takes over, then acknowledges. Expect one update.",
    counterexample: "Worker 2 takes over. Worker 1 acknowledges. Expect zero updates.",
  }
}
export function verdict(out, code) {
  const failure = out.match(/Error: Invariant (\w+) is violated/)
  if (failure)
    return {
      status: "counterexample",
      invariant: failure[1],
      witness: [...out.matchAll(/State (\d+): <([A-Za-z0-9_]+)/g)].slice(0, 30).map((m) => m[2]),
    }
  if (/OutOfMemory|out of memory/i.test(out)) return { status: "state_space_exhausted" }
  const counts = out.match(/([\d,]+) states generated, ([\d,]+) distinct states found/)
  const depth = out.match(/depth of the complete state graph search is (\d+)/)
  if (
    code === 0 &&
    counts &&
    depth &&
    out.includes("Finished in ") &&
    !out.includes("Error:") &&
    out.includes("Model checking completed. No error has been found.")
  ) {
    return { status: "pass", generated: counts[1], distinct: counts[2], depth: Number(depth[1]) }
  }
  return { status: "invalid_input" }
}
export async function tlc(bundle, timeout = 45000, lock) {
  const { name, model, cfg } = bundle
  if (!valid(name) || !cfg.includes("SPECIFICATION") || !cfg.includes("INVARIANT"))
    return { status: "invalid_input" }
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "bt-tlc-"))
  try {
    const bytes = await fs.readFile(jar())
    if (hash(bytes) !== jarHash) return { status: "policy_blocked" }
    await fs.writeFile(path.join(cwd, "tools.jar"), bytes)
    await fs.writeFile(path.join(cwd, name + ".tla"), model)
    await fs.writeFile(path.join(cwd, name + ".cfg"), cfg)
    // Only the built-in template and explicitly trusted, local snapshots
    // reach this process. Never load project files on the JVM classpath.
    const args = [
      "-Xmx384m",
      "-XX:+UseParallelGC",
      "-cp",
      "tools.jar",
      "tlc2.TLC",
      "-workers",
      "1",
      "-config",
      name + ".cfg",
      name + ".tla",
    ]
    const env = { HOME: cwd, PATH: process.env.PATH, LC_ALL: "C" }
    const p = await trackedExec(lock, "java", args, {
      cwd,
      env,
      timeout,
      maxBuffer: 1024 * 1024,
      killSignal: "SIGKILL",
    }).catch((e) => e)
    if (p.killed || p.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { status: "state_space_exhausted" }
    if (p.code === "ENOENT") return { status: "tool_unavailable" }
    const output = (p.stdout || "") + (p.stderr || "")
    return { ...verdict(output, p.code ?? 0), outputHash: hash(output), trace: output.slice(-16000) }
  } catch {
    return { status: "tool_unavailable" }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true })
  }
}
export async function pin(root, sha, { path: file, heading }) {
  const lines = (await blob(root, sha, file)).split(/\r?\n/).map((l) => l.trimEnd())
  const start = lines.filter((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s+/, "") === heading)
  if (start.length !== 1) throw Error("Missing or ambiguous rule")
  const level = start[0].indexOf(" ")
  const section = [start[0]]
  for (const line of lines.slice(lines.indexOf(start[0]) + 1)) {
    if (/^#{1,6}\s/.test(line) && line.indexOf(" ") <= level) break
    section.push(line)
  }
  return hash(section.join("\n").trimEnd() + "\n")
}
export async function localText(file) {
  await secure(file)
  return fs.readFile(file, "utf8")
}
