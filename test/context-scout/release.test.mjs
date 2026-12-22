import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { readdirSync, readFileSync, renameSync } from "node:fs"
import { join } from "node:path"
import { btrainCli, managed } from "./lane.mjs"
import { guard } from "./guards.mjs"
import { install } from "./pack.mjs"
import { example } from "./examples.mjs"
import { fixture } from "./repo.mjs"

test("the packed scout runs with btrain's own code removed", t => {
  const f = fixture(t, example)
  const installed = install(f)
  renameSync(join(installed.package, "src/brain_train"), join(f.base, "removed"))
  const trip = guard(f)
  const run = (...args) => {
    const out = spawnSync(installed.bin("context-scout"), [...args, "--json"], { cwd: f.repo, env: trip.env, encoding: "utf8", timeout: 20000 })
    assert.equal(out.status, 0, out.stderr)
    return JSON.parse(out.stdout)
  }
  assert.equal(run("scout", "--task", "retryDelivery").sources[0].path, "src/delivery.js")
  assert.equal(run("impact", "--file", "src/delivery.js").operation, "impact")
  const { id } = run("scout", "--task", "retryDelivery", "--save")
  assert.equal(run("show", id).sources.length > 0, true)
  run("forget", id)
  trip.verify()
})

test("the packed btrain attaches and opens a receipt with network and provider tools blocked", t => {
  const x = managed(t)
  const installed = install(x)
  const trip = guard(x)
  x.git("config", "--unset", "core.fsmonitor")
  const run = (name, args, agent = "claude") => {
    const out = spawnSync(installed.bin(name), args, { cwd: x.repo, env: { ...x.env, ...trip.env, BTRAIN_AGENT: agent }, encoding: "utf8", timeout: 60000 })
    assert.equal(out.status, 0, out.stdout + out.stderr)
    return out.stdout
  }
  run("btrain", ["handoff", "claim", "--lane", "a", "--task", "Retry work", "--owner", "claude", "--reviewer", "codex", "--files", "src/", "--base", "HEAD"])
  const { id } = JSON.parse(run("context-scout", ["scout", "--task", x.task, "--save", "--json"]))
  run("btrain", ["context", "attach", id, "--lane", "a", "--task", x.task])
  const view = JSON.parse(run("btrain", ["review", "context", "--lane", "a", "--local", "--format", "json"], "codex"))
  assert.equal(view.receipts[0].question, x.task)
  assert.equal(view.spend.externalCalls, 0)
  assert.ok(!readdirSync(x.base).includes("dispatch"))
})

test("a new repository leaves the feature off, and the skill manifest is current", t => {
  const x = managed(t, { features: "" })
  assert.doesNotMatch(readFileSync(join(x.repo, ".btrain/project.toml"), "utf8"), /^context_scout\s*=\s*true/m)
  assert.notEqual(x.local().code, 0)
  execFileSync(process.execPath, [join(btrainCli, "../../../scripts/generate-skill-manifest.mjs"), "--check"], { stdio: "pipe" })
})
