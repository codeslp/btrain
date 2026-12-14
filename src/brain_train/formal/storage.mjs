import { lstatSync, realpathSync } from "node:fs"
import fs from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { execFile } from "node:child_process"
import { randomUUID, createHash } from "node:crypto"
import { resolveStateRoot } from "../worktree.mjs"
import { getEffectiveFeatureMap } from "../repo_mode.mjs"

export const exec = promisify(execFile)
export const hash = (data) =>
  createHash("sha256")
    .update(typeof data === "string" || Buffer.isBuffer(data) ? data : JSON.stringify(data))
    .digest("hex")
export const valid = (id) => typeof id === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(id)
export function relative(file) {
  if (
    typeof file !== "string" ||
    !file ||
    path.isAbsolute(file) ||
    /[:\\\x00-\x1f*?]/.test(file) ||
    file.split("/").some((p) => ["..", ".", ".git", ""].includes(p))
  )
    throw Error("Invalid formal input path")
  return file
}
export async function git(root, ...args) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" }
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[k]
  return (await exec("git", args, { cwd: root, env, timeout: 12000, maxBuffer: 4 * 1024 * 1024 })).stdout
}
export async function revision(root, ref) {
  if (typeof ref !== "string" || !ref) throw Error("Missing revision")
  return (await git(root, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}")).trim()
}
export async function blob(root, sha, file) {
  const name = relative(file)
  const entry = await git(root, "ls-tree", "-z", sha, "--", name)
  if (!/^100(644|755) blob /.test(entry)) throw Error("Missing regular Git blob")
  return git(root, "cat-file", "blob", sha + ":" + name)
}
export function directory(root) {
  const common = path.join(realpathSync(resolveStateRoot(root)), ".git")
  if (!lstatSync(common).isDirectory()) throw Error("A regular Git checkout is required")
  return path.join(common, "btrain-native-formal")
}
export async function secure(file, create = false) {
  const parent = path.dirname(file)
  if (create) {
    // Do not create even an empty descendant through a substituted parent.
    const missing = []
    for (let dir = parent; ; dir = path.dirname(dir)) {
      const real = await fs.realpath(dir).catch((e) => {
        if (e.code !== "ENOENT") throw e
      })
      if (real) {
        if (real !== dir) throw Error("Unsafe storage parent")
        break
      }
      missing.unshift(dir)
    }
    for (const dir of missing) {
      await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
        if (e.code !== "EEXIST") throw e
      })
      if ((await fs.realpath(dir)) !== dir) throw Error("Unsafe storage parent")
    }
  }
  if ((await fs.realpath(parent)) !== path.resolve(parent)) throw Error("Unsafe formal storage path")
  const st = await fs.lstat(file).catch((e) => {
    if (e.code !== "ENOENT") throw e
  })
  if (st && (!st.isFile() || st.size > 4 * 1024 * 1024)) throw Error("Unsafe formal file")
}
export async function read(file, fallback = null) {
  try {
    await secure(file)
    return JSON.parse(await fs.readFile(file, "utf8"))
  } catch (e) {
    if (e.code === "ENOENT") return fallback
    throw e
  }
}
export async function write(file, data) {
  await secure(file, true)
  const tmp = file + "." + randomUUID()
  const encoded = JSON.stringify(data, null, 2) + "\n"
  if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) throw Error("Formal artifact exceeds storage limit")
  await fs.writeFile(tmp, encoded, { mode: 0o600, flag: "wx" })
  await fs.rename(tmp, file)
}
export async function policy(root, config) {
  if (!getEffectiveFeatureMap(config).formal) return null
  let dir
  try {
    dir = directory(root)
  } catch {
    // A submodule or bare worktree may have no eligible policy location.
    // Explicit init still reports the storage error to the operator.
    return null
  }
  const value = await read(path.join(dir, "policy.json"))
  if (!value || value.mode === "off") return null
  if (value.schemaVersion !== 1 || value.mode !== "advisory") throw Error("Unsupported formal policy")
  const contracts = value.contracts ?? []
  const ids = new Set()
  if (!Array.isArray(contracts)) throw Error("Invalid formal policy")
  for (const c of contracts) {
    if (
      !valid(c?.id) ||
      ids.has(c.id) ||
      !Array.isArray(c.runtime) ||
      !c.runtime.length ||
      !Array.isArray(c.source) ||
      !c.source.length ||
      !c.bundle?.controls?.length ||
      !valid(c.bundle.name) ||
      !c.candidate
    )
      throw Error("Invalid staged contract")
    ids.add(c.id)
    for (const file of [...c.runtime, ...(c.dependencies || []), ...c.source.map((s) => s.path)])
      relative(file)
  }
  return value
}

// Track the OS group before awaiting the checker so recovery is possible
// after the parent dies. The lock retains the last known group until exit.
export async function trackedExec(lock, command, args, options) {
  if (!lock) return exec(command, args, options)
  if (!(await lock.stillHeld())) throw Error("Lost formal execution lock")
  await lock.setWorker("starting")
  const running = exec(command, args, { ...options, detached: process.platform !== "win32" })
  const settled = running.catch((error) => error)
  try {
    if (running.child?.pid) await lock.setWorker(running.child.pid)
    const result = await settled
    if (result instanceof Error) throw result
    return result
  } finally {
    await settled
    await lock.setWorker("idle")
  }
}
