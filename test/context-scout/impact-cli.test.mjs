import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { guard } from "./guards.mjs"
import { setup, cli } from "./impact.mjs"

test("exactly one comparison mode is accepted and unsafe refs or paths are refused", t => {
  const f = setup(t)
  for (const args of [[], ["--staged", "--file", "src/limit.mjs"], ["--base", "HEAD", "--staged"], ["--base", "--output=x"], ["--base", "a b"],
    ["--base=--output=x"], ["--file", "../x"], ["--file", "missing.mjs"], ["--staged", "--limit", "0"], ["--staged", "--limit", "51"], ["--staged", "--save"]]) f.impact(args, 2)
  const scoped = spawnSync(process.execPath, [cli, "impact", "--staged"], { cwd: f.repo, env: { ...f.env, BTRAIN_LANE_LOCKED: "1" }, encoding: "utf8" })
  assert.equal(scoped.status, 2)
  assert.match(scoped.stderr, /scoped btrain session/)
})

test("text and JSON agree on four labelled groups, and unrelated co-changes stay historical", t => {
  const f = setup(t)
  for (const n of [1, 2]) {
    f.write("docs/notes.md", "n" + n)
    f.edit("src/limit.mjs", "return 1", "return 1" + n)
    f.git("add", ".")
    f.git("commit", "-qm", "Fix limit " + n)
  }
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  const report = f.impact(["--base", "HEAD", "--co-change"])
  assert.deepEqual([...new Set(report.findings.map(x => x.group))], ["dependencies", "obligations", "verification", "history"])
  assert.equal(report.findings.find(x => x.path === "docs/notes.md").group, "history")
  assert.equal(report.findings.filter(x => x.sha).length, 2)
  const text = execFileSync(process.execPath, [cli, "impact", "--base", "HEAD", "--co-change"], { cwd: f.repo, env: f.env, encoding: "utf8" })
  for (const title of ["Direct dependencies", "Documented obligations", "Suggested verification (not run)", "Historical associations"]) assert.ok(text.includes(title))
  for (const x of report.findings) assert.ok(text.includes(x.id + " " + (x.sha ?? x.path + ":" + x.line)), x.id)
  assert.doesNotMatch(text + JSON.stringify(report), /Fix limit/)
  const short = f.impact(["--base", "HEAD", "--limit", "1"])
  assert.ok(short.totals.obligations > 1)
  assert.equal(short.findings.filter(x => x.group === "obligations").length, 1)
})

test("installed command traces offline and leaves the checkout, index and state untouched", t => {
  const f = setup(t)
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const npm = (...args) => execFileSync("npm", [...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: f.base, env: f.env, encoding: "utf8" })
  const [{ filename }] = JSON.parse(npm("pack", root, "--json"))
  npm("install", "--prefix", f.base, join(f.base, filename))
  f.edit("src/limit.mjs", "count > 3", "count > 4")
  f.write(".btrain/locks.json", "{\"lane\":\"a\"}")
  const trip = guard(f)
  for (const mode of [["--base", "main"], ["--staged"], ["--file", "src/limit.mjs"]]) {
    const report = JSON.parse(execFileSync(join(f.base, "node_modules/.bin/context-scout"), ["impact", ...mode, "--json"], { cwd: f.repo, env: trip.env, encoding: "utf8", timeout: 10000 }))
    assert.equal(report.schemaVersion, 1)
    assert.equal(report.persisted, false)
    assert.equal(report.counts.externalCalls, 0)
  }
  trip.verify()
})
