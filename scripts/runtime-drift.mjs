// See docs/runtime-drift.md for setup and exit codes.
// Local, read-only probe. Never run an executable from a registered project.
import { execFileSync } from "node:child_process"
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// Probe tools never resolve through the PATH being audited.
const tools = { PATH: "/usr/bin:/bin", LC_ALL: "C" }

function readJson(file, kind) {
  try { return JSON.parse(readFileSync(file, "utf8")) }
  catch { throw Error("Unreadable or malformed " + kind) }
}

function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    if (statSync(file).isFile()) return realpathSync(file)
  } catch { /* Not on PATH or unavailable. */ }
}

// Git stderr can include a private URL. Only return fixed classifications.
function gitFailure(command, error) {
  const diagnostics = String(error.stderr ?? "")
  const status = error.code ?? ("exit " + error.status)
  let reason = "command failed"
  if (/could not resolve|failed to connect|network is unreachable|timed out/i.test(diagnostics)) reason = "network"
  else if (/authentication|could not read username|permission denied/i.test(diagnostics)) reason = "credentials"
  else if (/not appear to be a git repository|repository .*not found|not a git repository/i.test(diagnostics)) reason = "repository unavailable"
  else if (command === "ls-remote" && error.status === 2) reason = "missing main ref"
  return Error("Git " + command + " failed (" + status + "): " + reason)
}

function started(pid) {
  return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
    encoding: "utf8", env: tools, stdio: ["ignore", "pipe", "ignore"],
  }).trim()
}

export function inspectRuntime({ root, registry, expectedOrigin, searchPath = process.env.PATH ?? "", listener, processInfo = started }) {
  const issues = new Set()
  const dirs = searchPath.split(delimiter)
  if (!dirs.every(isAbsolute)) issues.add("relative-path")
  const git = (...args) => {
    try {
      return execFileSync("git", args, {
        cwd: root, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"],
        env: { ...tools, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
          GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_REPLACE_OBJECTS: "1", GIT_LITERAL_PATHSPECS: "1" },
      }).trim()
    } catch (error) { throw gitFailure(args[0], error) }
  }
  if (git("rev-parse", "--show-prefix")) throw Error("Expected checkout root")
  const head = git("rev-parse", "HEAD")
  const tree = git("rev-parse", "HEAD:src/brain_train")
  if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") issues.add("not-main")
  if (git("status", "--porcelain", "--untracked-files=all", "--", "src", "scripts", "package.json", "chat", "agentchattr", "bth")) issues.add("runtime-changed")
  let upstream, upstreamError
  try {
    if (expectedOrigin !== undefined && (!expectedOrigin ||
        git("config", "--get-all", "remote.origin.url") !== expectedOrigin ||
        git("remote", "get-url", "origin") !== expectedOrigin)) {
      issues.add("origin-url")
    } else {
      upstream = git("ls-remote", "--exit-code", "origin", "refs/heads/main").split(/\s/)[0]
      if (head !== upstream) issues.add("upstream-differs")
    }
  } catch (error) {
    upstreamError = error.message
    issues.add("upstream-unverified")
  }

  const repos = readJson(registry, "registry")?.repos
  if (!Array.isArray(repos)) throw Error("Invalid registry")
  const commands = new Map()
  const bins = readJson(join(root, "package.json"), "package metadata")?.bin
  if (!bins?.btrain || !bins.bth) throw Error("Missing btrain or bth command")
  for (const [name, file] of Object.entries(bins)) {
    if (!/^[a-z0-9-]+$/.test(name) || typeof file !== "string" || isAbsolute(file) ||
        file.split("/").includes("..")) throw Error("Invalid package command")
    const expected = executable(join(root, file))
    const first = dirs.filter(isAbsolute).map(dir => executable(join(dir, name))).find(Boolean)
    if (!expected || first !== expected) issues.add(name + "-link")
    commands.set(name, expected)
  }
  let overrides = 0
  for (const repo of repos) {
    if (typeof repo?.path !== "string" || !isAbsolute(repo.path)) {
      issues.add("invalid-registration")
      continue
    }
    try {
      if (!statSync(repo.path).isDirectory()) issues.add("repository-unavailable")
    } catch { issues.add("repository-unavailable") }
    for (const [name, expected] of commands) {
      const local = executable(join(repo.path, "node_modules", ".bin", name))
      if (expected && local && local !== expected) {
        overrides++
        issues.add("local-override")
        break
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
  return { head, upstream, upstreamError, tree, repositories: repos.length, overrides, issues: [...issues] }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [root, registry, receipt, ...extra] = process.argv.slice(2)
    if (!root || !registry || extra.length) throw Error("Invalid arguments")
    const result = inspectRuntime({ root: resolve(root), registry,
      expectedOrigin: process.env.BTRAIN_EXPECTED_ORIGIN,
      listener: receipt ? readJson(receipt, "listener receipt") : undefined })
    console.log(JSON.stringify(result))
    process.exitCode = result.issues.length ? 1 : 0
  } catch (error) {
    console.error(error.message)
    console.log(JSON.stringify({ issues: ["probe-failed"] }))
    process.exitCode = 2
  }
}
