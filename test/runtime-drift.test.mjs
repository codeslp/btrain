import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspectRuntime } from "../scripts/runtime-drift.mjs"

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "runtime check "))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: root }).toString().trim()
  git("init", "-q", "-b", "main")
  mkdirSync(join(root, "src/brain_train"), { recursive: true })
  const bin = join(root, "bin")
  mkdirSync(bin)
  const commands = { btrain: "src/brain_train/cli.mjs", bth: "bth", "btrain-chat": "chat" }
  writeFileSync(join(root, "package.json"), JSON.stringify({ bin: commands }))
  for (const [name, file] of Object.entries(commands)) {
    writeFileSync(join(root, file), "fixture", { mode: 0o755 })
    symlinkSync(join(root, file), join(bin, name))
  }
  git("add", "src", "bth", "chat", "package.json")
  git("-c", "user.name=test", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "base")
  git("remote", "add", "origin", root)
  const registry = join(root, "repos.json")
  writeFileSync(registry, JSON.stringify({ repos: [{ path: root, enabled: false }] }))
  const check = options => inspectRuntime({ root, registry, searchPath: bin, ...options })
  return { root, git, bin, check }
}

test("linked commands pass without a listener receipt and count overrides per project", t => {
  const { root, bin, check } = fixture(t)
  assert.deepEqual(check().issues, [])
  assert.equal(check().repositories, 1)
  const local = join(root, "node_modules/.bin")
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, "btrain"), "wrong", { mode: 0o755 })
  writeFileSync(join(local, "bth"), "wrong", { mode: 0o755 })
  assert.ok(check().issues.includes("local-override"))
  assert.equal(check().overrides, 1)
  rmSync(join(bin, "btrain-chat"))
  assert.ok(check().issues.includes("btrain-chat-link"))
  rmSync(join(bin, "bth"))
  assert.ok(check().issues.includes("bth-link"))
})

test("checkout changes, a different upstream tip and offline checks stay visible", t => {
  const { root, git, check } = fixture(t)
  writeFileSync(join(root, "src/brain_train/cli.mjs"), "changed")
  assert.ok(check().issues.includes("runtime-changed"))
  git("checkout", "-qb", "other")
  git("-c", "user.name=test", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "commit", "-qam", "different")
  assert.ok(check().issues.includes("upstream-differs"))
  assert.ok(check().issues.includes("not-main"))
  git("remote", "remove", "origin")
  assert.ok(check().issues.includes("upstream-unverified"))
})

test("only a configured listener needs a matching runtime tree and live process", t => {
  const { check, git } = fixture(t)
  const listener = { tree: git("rev-parse", "HEAD:src/brain_train"), pid: 123, started: "start" }
  const processInfo = () => "start"
  assert.deepEqual(check({ listener, processInfo }).issues, [])
  assert.ok(check({ listener, processInfo: () => "different" }).issues.includes("listener-restart"))
  assert.ok(check({ listener: { ...listener, tree: "old" }, processInfo }).issues.includes("listener-restart"))
})

test("an unavailable registration and a relative PATH are never marked current", t => {
  const { root, bin, check } = fixture(t)
  writeFileSync(join(root, "repos.json"), JSON.stringify({ repos: [{ path: join(root, "gone") }] }))
  const report = check({ searchPath: ".:" + bin })
  assert.ok(report.issues.includes("repository-unavailable"))
  assert.ok(report.issues.includes("relative-path"))
  assert.equal(JSON.stringify(report).includes(root), false)
})

test("the CLI isolates Git redirection and ignores a relative git executable", t => {
  const { root, bin } = fixture(t)
  const other = fixture(t)
  const script = join(process.cwd(), "scripts/runtime-drift.mjs")
  const env = { ...process.env, BTRAIN_EXPECTED_ORIGIN: root, PATH: bin + ":/usr/bin:/bin", GIT_DIR: join(other.root, ".git"),
    GIT_WORK_TREE: other.root, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "url./nonexistent/.insteadOf",
    GIT_CONFIG_VALUE_0: root }
  const run = () => spawnSync(process.execPath, [script, root, join(root, "repos.json")], { cwd: root, env })
  writeFileSync(join(root, "bth"), "edited")
  assert.deepEqual(JSON.parse(run().stdout).issues, ["runtime-changed"])
  writeFileSync(join(root, "git"), "#!/bin/sh\nexit 17\n", { mode: 0o755 })
  env.PATH = ".:" + env.PATH
  assert.ok(JSON.parse(run().stdout).issues.includes("relative-path"))
})

test("CLI reports current, drift and invalid inputs without logging private values", t => {
  const { root, bin } = fixture(t)
  const args = [root, join(root, "repos.json")]
  const run = (...extra) => spawnSync(process.execPath, ["scripts/runtime-drift.mjs", ...args, ...extra],
    { encoding: "utf8", env: { ...process.env, BTRAIN_EXPECTED_ORIGIN: root, PATH: bin + ":/usr/bin:/bin" } })
  assert.equal(run().status, 0)
  const file = join(root, "receipt")
  writeFileSync(file, "{}")
  assert.equal(run(file).status, 1)
  writeFileSync(file, "private-receipt")
  for (const failure of [run(file), run(file, "extra")]) {
    assert.equal(failure.status, 2)
    assert.ok(failure.stderr.trim())
    assert.doesNotMatch(failure.stderr + failure.stdout, /private-receipt/)
  }
  rmSync(join(bin, "btrain"))
  assert.ok(JSON.parse(run().stdout).issues.includes("btrain-link"))
})

test("chat code and other drift stay visible with malformed or empty registrations", t => {
  const { root, git, check } = fixture(t)
  git("config", "status.showUntrackedFiles", "no")
  mkdirSync(join(root, "agentchattr"))
  writeFileSync(join(root, "agentchattr", "wrapper.py"), "changed")
  const registry = join(root, "repos.json")
  assert.ok(check().issues.includes("runtime-changed"))
  writeFileSync(registry, JSON.stringify({ repos: [null, { path: root }] }))
  const result = check({ searchPath: "" })
  for (const issue of ["runtime-changed", "invalid-registration", "btrain-link", "relative-path"]) {
    assert.ok(result.issues.includes(issue), issue)
  }
  writeFileSync(registry, JSON.stringify({ repos: [] }))
  assert.equal(check().repositories, 0)
})

test("the system process check recognizes this process and detects a departed process", t => {
  const { git, check } = fixture(t)
  const started = execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="],
    { encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } }).trim()
  const listener = { pid: process.pid, tree: git("rev-parse", "HEAD:src/brain_train"), started }
  assert.deepEqual(check({ listener }).issues, [])
  const gone = spawnSync(process.execPath, ["-e", ""])
  assert.equal(gone.status, 0)
  assert.ok(check({ listener: { ...listener, pid: gone.pid } }).issues.includes("listener-restart"))
})

test("Git failures retain an exit status and a safe reason without exposing the remote", t => {
  const { git, check, root } = fixture(t)
  git("remote", "set-url", "origin", join(root, "private-missing-origin"))
  const result = check()
  assert.deepEqual(result.issues, ["upstream-unverified"])
  assert.match(result.upstreamError, /exit 128.*repository/)
  assert.equal(JSON.stringify(result).includes("private-missing-origin"), false)
})

test("a pinned origin refuses local URL changes and rewrites before remote lookup", t => {
  const { root, check, git } = fixture(t)
  const pinned = () => check({ expectedOrigin: root })
  assert.deepEqual(pinned().issues, [])
  const other = join(root, "untrusted-remote")
  git("config", "url." + other + ".insteadOf", root)
  for (const url of [root, other]) {
    git("remote", "set-url", "origin", url)
    const report = pinned()
    assert.deepEqual(report.issues, ["origin-url"])
    assert.equal(report.upstream, undefined)
    assert.equal(report.upstreamError, undefined)
    assert.equal(JSON.stringify(report).includes(root), false)
  }
})
