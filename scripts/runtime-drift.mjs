// Local, read-only probe. Never run an executable from a registered project.
import { execFileSync } from "node:child_process"
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    if (statSync(file).isFile()) return realpathSync(file)
  } catch { /* Not on PATH or unavailable. */ }
}

function started(pid) {
  return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"],
  }).trim()
}

export function inspectRuntime({ root, registry, searchPath = process.env.PATH, listener, processInfo = started }) {
  const issues = new Set()
  const git = (...args) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  }).trim()
  const head = git("rev-parse", "HEAD")
  const tree = git("rev-parse", "HEAD:src/brain_train")
  if (git("branch", "--show-current") !== "main") issues.add("not-main")
  if (git("status", "--porcelain", "--", "src", "scripts", "package.json", "chat", "bth")) issues.add("runtime-changed")
  let upstream
  try {
    upstream = git("ls-remote", "--exit-code", "origin", "refs/heads/main").split(/\s/)[0]
    if (head !== upstream) issues.add("upstream-differs")
  } catch { issues.add("upstream-unverified") }

  const { repos } = JSON.parse(readFileSync(registry, "utf8"))
  if (!Array.isArray(repos) || !repos.length) throw Error("Empty registry")
  const dirs = searchPath.split(delimiter)
  if (!dirs.every(isAbsolute)) issues.add("relative-path")
  const commands = new Map()
  for (const [name, file] of [["btrain", "src/brain_train/cli.mjs"], ["bth", "bth"]]) {
    const expected = executable(join(root, file))
    const first = dirs.filter(isAbsolute).map(dir => executable(join(dir, name))).find(Boolean)
    if (!expected || first !== expected) issues.add(name + "-link")
    commands.set(name, expected)
  }
  let overrides = 0
  for (const repo of repos) {
    if (!isAbsolute(repo.path)) throw Error("Expected absolute repository path")
    try {
      if (!statSync(repo.path).isDirectory()) issues.add("repository-unavailable")
    } catch { issues.add("repository-unavailable") }
    for (const [name, expected] of commands) {
      const local = executable(join(repo.path, "node_modules", ".bin", name))
      if (local && local !== expected) {
        overrides++
        issues.add("local-override")
      }
    }
  }

  if (listener !== undefined) {
    let live = false
    try {
      live = Number.isSafeInteger(listener.pid) && listener.pid > 0 && listener.tree === tree &&
        Boolean(listener.started) && processInfo(listener.pid) === listener.started
    } catch { /* Missing process or invalid receipt. */ }
    if (!live) issues.add("listener-restart")
  }
  return { head, upstream, tree, repositories: repos.length, overrides, issues: [...issues] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [root, registry, receipt, ...extra] = process.argv.slice(2)
    if (!root || !registry || extra.length) throw Error("Invalid arguments")
    const result = inspectRuntime({ root: resolve(root), registry,
      listener: receipt ? JSON.parse(readFileSync(receipt, "utf8")) : undefined })
    console.log(JSON.stringify(result))
    process.exitCode = result.issues.length ? 1 : 0
  } catch {
    console.log(JSON.stringify({ issues: ["probe-failed"] }))
    process.exitCode = 2
  }
}
