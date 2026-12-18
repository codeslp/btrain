import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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
  for (const [name, file] of [["btrain", "src/brain_train/cli.mjs"], ["bth", "bth"]]) {
    writeFileSync(join(root, file), "fixture", { mode: 0o755 })
    symlinkSync(join(root, file), join(bin, name))
  }
  git("add", "src", "bth")
  git("-c", "user.name=test", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "base")
  git("remote", "add", "origin", root)
  const registry = join(root, "repos.json")
  writeFileSync(registry, JSON.stringify({ repos: [{ path: root, enabled: false }] }))
  const check = options => inspectRuntime({ root, registry, searchPath: bin, ...options })
  return { root, git, bin, check }
}

test("a linked CLI needs no Slack setup and never executes consumer programs", t => {
  const { root, bin, check } = fixture(t)
  assert.deepEqual(check().issues, [])
  assert.equal(check().repositories, 1)
  const local = join(root, "node_modules/.bin")
  mkdirSync(local, { recursive: true })
  writeFileSync(join(local, "btrain"), "wrong", { mode: 0o755 })
  assert.ok(check().issues.includes("local-override"))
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
