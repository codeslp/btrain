import { withFileLock } from "../core.mjs"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { trackedExec, blob, directory, hash, read, write, relative, valid, git, exec } from "./storage.mjs"
import { pin, localText, tlc, jarHash, jar } from "./model.mjs"
import { acquireRequestLock } from "../review/request-lock.mjs"

const pilot = (root) => path.join(path.dirname(directory(root)), "btrain-formal")
const DAY = 86400000
export async function adapterPath(root, id) {
  const file = path.join(directory(root), "adapters", id + ".py")
  const source = await localText(file)
  return { file, source, adapterHash: hash(source) }
}

export function observations(contract, out) {
  let data
  try {
    data = JSON.parse(out)
  } catch {
    return { status: "invalid_input" }
  }
  if (data?.schemaVersion !== 1 || !Array.isArray(data.observations)) return { status: "invalid_input" }
  const results = []
  let incomplete = false
  for (const o of contract.obligations) {
    const examples = o.examples || []
    if (
      !Array.isArray(examples) ||
      !examples.some((e) => e.kind === "positive") ||
      !examples.some((e) => e.kind === "negative")
    ) {
      incomplete = true
      continue
    }
    for (const example of examples) {
      const matches = data.observations.filter((row) => row?.rule === o.rule && row?.case === example.case)
      if (
        matches.length !== 1 ||
        !Object.hasOwn(matches[0], "actual") ||
        !Object.hasOwn(example, "expected")
      ) {
        incomplete = true
        continue
      }
      const matchesContract = JSON.stringify(matches[0].actual) === JSON.stringify(example.expected)
      results.push({ rule: o.rule, case: example.case, kind: example.kind, matchesContract })
    }
  }
  return {
    status: results.some((x) => !x.matchesContract)
      ? "validation_mismatch"
      : incomplete
        ? "partial"
        : "observed",
    incomplete,
    results,
  }
}

export async function importPilot(root, runtime = "isolated") {
  // The unscoped importer must opt in. Neither profile nor contract name
  // may grant access to the environment or the system Git executable.
  if (!["isolated", "git-venv"].includes(runtime)) throw Error("Invalid pilot runtime")
  const dir = pilot(root)
  const p = await read(path.join(dir, "profile.json"))
  if (
    !p ||
    !valid(p.model) ||
    !p.inv?.length ||
    !p.inv.every(valid) ||
    !p.files?.length ||
    !Array.isArray(p.mut) ||
    p.mut.length !== 2
  )
    throw Error("Invalid or missing local pilot")
  const filename = path.join(dir, "specs/tla", p.model)
  const model = await localText(filename + ".tla")
  const cfg = await localText(filename + ".cfg")
  const pinned = model.match(/Pinned-hash:\s*([a-f0-9]{64})/)?.[1]
  if (!pinned || !model.includes("Pinned to: " + p.doc + " \u00a7 " + p.section))
    throw Error("Pilot pin missing")
  const adapterHash = hash(await localText(path.join(dir, "probe.py")))
  return {
    id: p.model,
    source: [{ path: relative(p.doc), heading: p.section, pinned }],
    runtime: p.files.map(relative),
    candidate: true,
    pilotRuntime: runtime,
    adapterHash,
    bundle: { name: p.model, model, cfg, controls: [{ invariant: p.inv[0], replace: p.mut }] },
    invariants: p.inv,
  }
}

async function snapshot(root, sha, c) {
  const files = [...c.runtime, ...(c.dependencies || [])]
  const entries = (await git(root, "ls-tree", "-rz", sha, "--", ...files)).split("\0").filter(Boolean)
  if (
    !files.every((file) =>
      entries.some((row) => row.endsWith("\t" + file) || row.includes("\t" + file + "/")),
    )
  )
    throw Error("Missing inputs")
  return entries
}

// Hash selectors independently of the runtime allowlist. A fallback match
// invalidates observations without exposing additional files to the adapter.
async function selectionDigest(root, sha, contract) {
  const prefixes = contract.fallback || []
  const paths = [...(contract.harness || []), contract.executableModel, "specs/tla/contracts.json"].filter(
    Boolean,
  )
  const tree = await git(root, "ls-tree", "-rz", sha, ...(prefixes.length ? [] : ["--", ...paths]))
  return hash(
    tree.split("\0").filter((row) => {
      const file = row.slice(row.indexOf("\t") + 1)
      return (
        prefixes.some((prefix) => file.startsWith(prefix)) ||
        paths.some((name) => file === name || file.startsWith(name + "/"))
      )
    }),
  )
}

// A migrated pilot keeps its original policy and rollback journal. Its optional
// structured adapter binds every invariant and the complete imported contract.
// No runtime permission comes from the adapter or a tracked manifest.
async function pilotAdapter(dir, c) {
  if (c.declaration || !c.pilotRuntime || !valid(c.id)) return null
  const adapter = await read(path.join(dir, "adapters", c.id + ".pilot.json"))
  if (adapter === null) return null
  const rules = adapter.obligations
  if (
    adapter.schemaVersion !== 1 ||
    adapter.contractSha !== hash(c) ||
    typeof adapter.source !== "string" ||
    !adapter.source.trim() ||
    !Array.isArray(rules) ||
    !rules.length ||
    rules.length !== c.invariants?.length ||
    !c.invariants.every((id) => rules.filter((r) => r?.rule === id).length === 1) ||
    !rules.every(({ examples }) =>
      Array.isArray(examples) &&
      examples.every((e) => typeof e?.case === "string" && e.case && ["positive", "negative"].includes(e.kind) && Object.hasOwn(e, "expected")) &&
      new Set(examples.map((e) => e.case)).size === examples.length &&
      ["positive", "negative"].every((kind) => examples.some((e) => e.kind === kind)),
    )
  )
    throw Error("Invalid or stale pilot adapter")
  return adapter
}

async function probeSource(root, c) {
  if (c.declaration) return (await adapterPath(root, c.id)).source
  return localText(path.join(pilot(root), "probe.py"))
}

// A probe is local code. Only an explicit unscoped request naming its digest
// can execute it. Never execute a probe during a handoff or import.
async function probe(root, c, entries, python, lock, deadline, signal, adapter) {
  if (process.platform !== "darwin") return { status: "policy_blocked" }
  const source = adapter?.source ?? (await probeSource(root, c))
  if (!adapter && hash(source) !== c.adapterHash) return { status: "stale" }
  const work = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bt-proof-")))
  try {
    let total = 0
    if (entries.length > 400) throw Error("Snapshot too large")
    for (const row of entries) {
      const match = row.match(/^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/)
      if (!match) return { status: "policy_blocked" }
      const dest = path.join(work, relative(match[2]))
      const { stdout } = await exec("git", ["--no-replace-objects", "cat-file", "blob", match[1]], {
        cwd: root,
        encoding: "buffer",
        maxBuffer: 2 ** 22,
        timeout: 3000,
      })
      total += stdout.length
      if (total > 16 * 1024 * 1024) return { status: "policy_blocked" }
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.writeFile(dest, stdout, { flag: "wx" })
    }
    await fs.writeFile(path.join(work, "probe.py"), source, { flag: "wx" })
    const base = await fs.realpath(python)
    if (base.startsWith(path.dirname(path.dirname(directory(root))) + path.sep))
      return { status: "policy_blocked" }
    const site = path.join(path.dirname(path.dirname(directory(root))), ".venv/lib/python3.12/site-packages")
    const quote = JSON.stringify
    const gitBin =
      !c.declaration && c.pilotRuntime === "git-venv"
        ? (await exec("/usr/bin/xcrun", ["-f", "git"])).stdout.trim()
        : ""
    const gitRule = gitBin
      ? "(allow process-fork) (allow process-exec file-read* (literal " + quote(gitBin) + "))"
      : ""
    const profile =
      `(version 1)(deny default) ` +
      gitRule +
      `
      (allow sysctl-read file-read-metadata file-map-executable) (allow file-read* (subpath "/private/var/db/dyld") (subpath "/System/Volumes/Preboot"))
      (allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library/Apple")
        (literal "/dev/null") (literal "/dev/urandom") (subpath ` +
      quote(path.dirname(path.dirname(base))) +
      `)
        (subpath ` +
      quote(gitBin ? site : path.dirname(base)) +
      `))
      (allow file-write* (literal "/dev/null")) (allow file-read* file-write* (subpath ` +
      quote(work) +
      `))`
    const env = {
      HOME: work,
      PATH: gitBin ? path.dirname(gitBin) : "/usr/bin:/bin",
      TMPDIR: work,
      PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1",
    }
    // Initialize dyld before restricting filesystem access. No checkout code
    // or site-package startup files run before the sandbox is active.
    const bootstrap = `import ctypes,sys,os
import sqlite3
lib=ctypes.CDLL("/usr/lib/libsandbox.dylib")
error=ctypes.c_char_p()
if lib.sandbox_init(sys.argv[1].encode(),0,ctypes.byref(error))!=0: sys.exit(78)
# Isolated Python omits cwd. Append only the private snapshot after confinement.
sys.path.append(os.getcwd())
if len(sys.argv)>2: sys.path.append(sys.argv[2])
exec(compile(open("probe.py","rb").read(),"probe.py","exec"))`
    const extra = !c.declaration && c.pilotRuntime === "git-venv" ? [site] : []
    const p = await trackedExec(lock, python, ["-I", "-S", "-B", "-c", bootstrap, profile, ...extra], {
      cwd: work,
      env,
      timeout: Math.min(45000, Math.max(1, deadline - Date.now())),
      signal,
      maxBuffer: 1024 * 1024,
      killSignal: "SIGKILL",
    }).catch((e) => e)
    if (signal?.aborted) return { status: "cancelled" }
    const status = probeStatus(p)
    const observation =
      (adapter || c.declaration) && status === "partial"
        ? observations(adapter || c, p.stdout)
        : { status }
    return { ...observation, code: p.signal || p.code || 0, outputHash: hash([p.stdout, p.stderr]) }
  } finally {
    await fs.rm(work, { recursive: true, force: true })
  }
}

// Exit 78 is reserved for sandbox initialization refusal in the bootstrap.
export function probeStatus(result) {
  if (result.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "output_limit"
  if (result.killed) return "timeout"
  if (result.code === 78) return "policy_blocked"
  if (result.code === undefined) return "partial"
  if (/PermissionError|INTERNALERROR|^ERROR /m.test(result.stdout + result.stderr)) return "policy_blocked"
  if (/AssertionError/.test(result.stderr)) return "validation_mismatch"
  return typeof result.code === "number" ? "probe_failed" : "tool_unavailable"
}

export async function verify(root, head, c, options = {}) {
  const dir = directory(root)
  if (!c.bundle)
    return { id: c.id, status: "unverified", reason: "Tracked proposal needs a trusted local model binding" }
  if (c.declaration) {
    const [model, cfg] = await Promise.all([c.model, c.config].map((file) => blob(root, head, file)))
    if (model !== c.bundle.model || cfg !== c.bundle.cfg) return { id: c.id, status: "stale_model" }
  }
  const entries = await snapshot(root, head, c)
  const actual = await pin(root, head, c.source[0])
  const python = await exec("which", ["python3"]).then(
    (r) => r.stdout.trim(),
    () => "",
  )
  const testPython =
    !c.declaration && c.pilotRuntime === "git-venv"
      ? await fs.realpath(path.join(path.dirname(path.dirname(dir)), ".venv/bin/python")).catch(() => "")
      : python
  const tool = await fs
    .readFile(jar())
    .then(hash)
    .catch(() => "missing")
  const java =
    process.platform === "linux"
      ? "/usr/bin/java"
      : await exec("/usr/bin/which", ["java"]).then(
          (r) => r.stdout.trim(),
          () => "",
        )
  const adapter = options.legacyRehearsal === true ? null : await pilotAdapter(dir, c)
  const inputs = {
    java: await fs
      .readFile(java)
      .then(hash)
      .catch(() => "missing"),
    limits: { heapMiB: 384, timeoutMs: 45000, streamBytes: 1048576 },
    environment: { locale: "C", os: os.release(), sandbox: process.platform },
    schema: 1,
    engine: hash(
      await Promise.all(
        ["verify.mjs", "model.mjs", "storage.mjs"].map(async (f) =>
          hash(await fs.readFile(new URL(f, import.meta.url))),
        ),
      ),
    ),
    repository: hash(dir),
    uncertainRevision: options.uncertain ? head : null,
    contract: hash(c),
    actual,
    source: hash(entries),
    selection: await selectionDigest(root, head, c),
    tool,
    adapter: adapter
      ? hash(adapter)
      : c.adapterHash
        ? await probeSource(root, c).then(hash).catch(() => "missing")
        : null,
    interpreter: await fs
      .readFile(testPython)
      .then(hash)
      .catch(() => "missing"),
    platform: [process.platform, process.arch, process.version],
  }
  const key = hash(inputs)
  if (options.inspectOnly) return { key }
  const lock = await acquireRequestLock(path.join(dir, key + ".lock"), {
    serialize: withFileLock,
  })
  if (!lock.acquired) return { id: c.id, status: "pending" }
  try {
    const deadline = options.deadline ?? Date.now() + 90000
    const phases = {}
    const run = async (name, fn) => {
      const start = Date.now()
      if (options.signal?.aborted || start >= deadline) {
        phases[name] = { status: options.signal?.aborted ? "cancelled" : "budget_exhausted" }
        return
      }
      const file = path.join(dir, "results", key + "-" + name + ".json")
      const prior = await read(file)
      const age = Date.now() - prior?.body?.time
      if (
        !options.fresh &&
        prior?.digest === hash(prior?.body || {}) &&
        prior?.body?.key === key &&
        prior.body.name === name &&
        age >= 0 &&
        age < DAY &&
        prior.body.result.status === "pass"
      ) {
        phases[name] = {
          ...prior.body.result,
          receipt: prior.digest,
          reused: true,
          tested: prior.body.head,
          expires: prior.body.time + DAY,
        }
        return
      }
      let result = await fn()
      if (options.signal?.aborted) result = { status: "cancelled" }
      else if (Date.now() >= deadline && ["pass", "observed", "timeout"].includes(result.status))
        result = { status: "budget_exhausted" }
      const body = {
        schemaVersion: 1,
        key,
        inputs,
        name,
        elapsedMs: Date.now() - start,
        time: Date.now(),
        head,
        result,
      }
      if (!(await lock.stillHeld())) throw Error("Formal lock lost")
      await write(file, { body, digest: hash(body) })
      phases[name] = { ...result, receipt: hash(body), tested: head, expires: body.time + DAY }
    }
    const checked = (bundle) => {
      const remaining = deadline - Date.now()
      if (remaining < 1) return { status: "budget_exhausted" }
      return tool === jarHash
        ? tlc(bundle, Math.min(45000, remaining), lock, options.signal)
        : { status: "tool_unavailable" }
    }
    await run("model", () => checked(c.bundle))
    for (const [i, control] of c.bundle.controls.entries()) {
      await run("control" + i, async () => {
        const [before, after] = control.replace
        if (!before || c.bundle.model.split(before).length !== 2) return { status: "invalid_input" }
        const result = await checked({ ...c.bundle, model: c.bundle.model.replace(before, () => after) })
        if (
          result.status === "counterexample" &&
          result.invariant === control.invariant &&
          result.witness?.length
        )
          return { ...result, status: "pass", expectedViolation: result.invariant }
        return { ...result, status: result.status === "pass" ? "insensitive" : result.status }
      })
    }
    if (c.adapterHash && options["probe-sha"] === (adapter ? inputs.adapter : c.adapterHash)) {
      await run("implementation", () => probe(root, c, entries, testPython, lock, deadline, options.signal, adapter))
    } else if (c.adapterHash) {
      // Automatic handoff can read a receipt but never run an adapter.
      const saved = await read(path.join(dir, "results", key + "-implementation.json"))
      const d = saved?.body
      const age = Date.now() - d?.time
      phases.implementation =
        !options.fresh &&
        d?.key === key &&
        d.name === "implementation" &&
        saved.digest === hash(d) &&
        age >= 0 &&
        age < DAY &&
        (d.result.status === "validation_mismatch" ||
          (["partial", "observed"].includes(d.result.status) && d.result.code === 0))
          ? { ...d.result, receipt: saved.digest, reused: true, tested: d.head, expires: d.time + DAY }
          : { status: "unverified" }
    }
    if (!(await lock.stillHeld())) throw Error("Lost formal lock")
    const pinStatus = actual === c.source[0].pinned ? "pass" : "stale_model"
    const failures = [pinStatus, ...Object.values(phases).map((p) => p.status)].filter(
      (s) => !["pass", "observed"].includes(s),
    )
    const status = failures.includes("validation_mismatch")
      ? "validation_mismatch"
      : failures[0] || "candidate"
    return { id: c.id, status, key, failures, pin: pinStatus, phases, candidate: true }
  } finally {
    await lock.release()
  }
}
