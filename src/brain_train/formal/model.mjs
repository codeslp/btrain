import os from "node:os"
import fs from "node:fs/promises"
import path from "node:path"
import { exec, trackedExec, hash, blob, secure, valid } from "./storage.mjs"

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
export function allowedBundle({ model, cfg, controls = [] }) {
  // Reject I/O modules at import and again on each concrete mutant. The
  // sandbox remains mandatory regardless of this conservative token check.
  return ![model, cfg, ...controls.flatMap((c) => c.replace)].some((text) =>
    /\b(?:Json\w*|IOUtils|CSV\w*|Serialize|Deserialize|ReadFile|WriteFile|TLCSerialize|TLCDeserialize)\b/i.test(
      text,
    ),
  )
}

async function isolate(cwd, args) {
  if (process.platform === "darwin") {
    const java = await fs.realpath((await exec("/usr/bin/which", ["java"])).stdout.trim())
    const home = path.dirname(path.dirname(java))
    const quote = JSON.stringify
    const profile = `(version 1)(deny default)
      (allow process-exec (literal ${quote(java)})) (allow file-read* (subpath "/private/preboot") (subpath "/System/Volumes/Preboot") (subpath "/private/var/db/dyld") (literal "/") (subpath "/private/var/db/os_eligibility"))
      (allow sysctl-read file-read-metadata file-map-executable)
      (allow file-read* (subpath "/System") (subpath "/usr") (subpath "/Library/Apple")
        (subpath "/private/var/db/dyld") (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt")
        (literal "/private/etc/localtime") (literal "/dev/random") (literal "/dev/urandom")
        (subpath ${quote(home)}))
      (allow file-read* file-write* (literal "/dev/null") (subpath ${quote(cwd)}))`
    return ["/usr/bin/sandbox-exec", ["-p", profile, java, ...args]]
  }
  if (process.platform === "linux") {
    // No checkout, user home, host tmp, network, or inherited host root.
    await fs.access("/usr/bin/bwrap")
    const mounts = []
    for (const dir of [
      "/usr",
      "/lib",
      "/lib64",
      "/etc/alternatives",
      "/etc/java-17-openjdk",
      "/etc/java-21-openjdk",
    ]) {
      if (await fs.stat(dir).catch(() => null)) mounts.push("--ro-bind", dir, dir)
    }
    return [
      "/usr/bin/bwrap",
      [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        ...mounts,
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--tmpfs",
        "/tmp",
        "--bind",
        cwd,
        cwd,
        "--chdir",
        cwd,
        "/usr/bin/java",
        ...args,
      ],
    ]
  }
  throw Error("No TLC sandbox")
}

export async function tlc(bundle, timeout = 45000, lock, signal) {
  if (!allowedBundle(bundle)) return { status: "policy_blocked" }
  const { name, model, cfg } = bundle
  if (!valid(name) || !cfg.includes("SPECIFICATION") || !cfg.includes("INVARIANT"))
    return { status: "invalid_input" }
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bt-tlc-")))
  try {
    const bytes = await fs.readFile(jar())
    if (hash(bytes) !== jarHash) return { status: "policy_blocked" }
    await fs.writeFile(path.join(cwd, "tools.jar"), bytes)
    await fs.writeFile(path.join(cwd, name + ".tla"), model)
    await fs.writeFile(path.join(cwd, name + ".cfg"), cfg)
    // Only the built-in template and explicitly trusted, local snapshots
    // reach this process. Never load project files on the JVM classpath.
    // TLC exports a fingerprint set via Java RMI even in single-worker mode.
    // Supply an unbound socket that never accepts connections. This keeps all
    // network operations denied without changing the model or the pinned jar.
    await fs.writeFile(
      path.join(cwd, "Offline.java"),
      `
import java.io.*;
import java.net.*;
import java.rmi.server.RMISocketFactory;
class Offline {
  public static void main(String[] args) throws Exception {
    RMISocketFactory.setSocketFactory(new RMISocketFactory() {
      public Socket createSocket(String host, int port) throws IOException {
        throw new SocketException("Offline model checker");
      }
      public ServerSocket createServerSocket(int port) throws IOException {
        return new ServerSocket() {
          public int getLocalPort() { return 1; }
          public synchronized Socket accept() throws IOException {
            while (!isClosed()) {
              try { wait(); } catch (InterruptedException e) { throw new InterruptedIOException(); }
            }
            throw new SocketException("Closed");
          }
          public synchronized void close() throws IOException { super.close(); notifyAll(); }
        };
      }
    });
    tlc2.TLC.main(args);
  }
}`,
    )
    const args = [
      "-Xmx384m",
      "-XX:-UsePerfData",
      "-Djava.io.tmpdir=" + cwd,
      "-Duser.home=" + cwd,
      "-XX:+UseParallelGC",
      "-cp",
      "tools.jar",
      "Offline.java",
      "-workers",
      "1",
      "-config",
      name + ".cfg",
      name + ".tla",
    ]
    const env = { HOME: cwd, PATH: process.env.PATH, LC_ALL: "C" }
    const sandbox = await isolate(cwd, args).catch(() => null)
    if (!sandbox) return { status: "policy_blocked" }
    const p = await trackedExec(lock, sandbox[0], sandbox[1], {
      cwd,
      env,
      timeout,
      signal,
      maxBuffer: 1024 * 1024,
      killSignal: "SIGKILL",
    }).catch((e) => e)
    if (signal?.aborted) return { status: "cancelled" }
    if (p.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return { status: "output_limit" }
    if (p.killed) return { status: "timeout" }
    if (p.code === "ENOENT") return { status: "tool_unavailable" }
    const output = (p.stdout || "") + (p.stderr || "")
    if (/^(sandbox-exec|bwrap):/m.test(output)) return { status: "policy_blocked" }
    return { ...verdict(output, p.code ?? 0), outputHash: hash(output), trace: output.slice(-16000) }
  } catch {
    return { status: "tool_unavailable" }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true })
  }
}
export async function ruleSection(root, sha, { path: file, heading }) {
  const lines = (await blob(root, sha, file)).split(/\r?\n/).map((l) => l.trimEnd())
  const start = lines.filter((l) => /^#{1,6}\s/.test(l) && l.replace(/^#+\s+/, "") === heading)
  if (start.length !== 1) throw Error("Missing or ambiguous rule")
  const level = start[0].indexOf(" ")
  const section = [start[0]]
  for (const line of lines.slice(lines.indexOf(start[0]) + 1)) {
    if (/^#{1,6}\s/.test(line) && line.indexOf(" ") <= level) break
    section.push(line)
  }
  return section.join("\n").trimEnd() + "\n"
}
export async function pin(root, sha, source) {
  return hash(await ruleSection(root, sha, source))
}
export async function localText(file) {
  await secure(file)
  return fs.readFile(file, "utf8")
}
