import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"

test("explicit routine work skips research and user criteria request a local pass", async t => {
  const { repo } = fixture(t, { "a.js": "function shipOrder() {}" })
  const opts = { repo, task: "Fix a spelling typo", kind: "routine" }
  const skip = await scout(opts)
  assert.equal(skip.action, "skip")
  assert.match(skip.reason, /routine/i)
  assert.equal(skip.counts.scanned, 0)
  const r = await scout({ ...opts, task: "shipOrder", criterion: ["implementation", "verification"] })
  assert.equal(r.sources[0].basis, "definition")
  assert.deepEqual(r.criteria[0].leads, [r.sources[0].id])
  assert.equal(r.criteria[1].leads.length, 0)
  assert.ok(r.criteria[1].gap)
  assert.deepEqual(r, await scout({ ...opts, task: "shipOrder", criterion: ["implementation", "verification"] }))
})

test("CLI renders the same criteria, citations and gaps with no test execution", t => {
  const f = fixture(t, { "a.js": "function shipOrder() {}" })
  const cli = fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))
  const run = (...args) => execFileSync(process.execPath, [cli, "scout", "--task", "shipOrder",
    "--kind", "feature", "--criterion", "implementation", "--criterion", "verification", ...args],
    { cwd: f.repo, env: f.env, encoding: "utf8" })
  const json = JSON.parse(run("--json"))
  const text = run()
  assert.ok(text.includes(json.sources[0].id))
  assert.ok(text.includes(json.criteria[1].gap))
  assert.equal(json.verified, false)
})

test("provided leads must match an observed current citation and never add new paths", async t => {
  const { repo } = fixture(t, { "app.js": "function shipOrder() {}", "else.js": "shipOrder()" })
  const opts = { repo, scope: ["app.js"], task: "shipOrder" }
  const r = await scout({ ...opts, leads: [
    { path: "app.js", line: 1, symbol: "shipOrder" },
    { path: "else.js", line: 1, symbol: "shipOrder" },
    { path: "app.js", line: 2, symbol: "wrong" },
  ] })
  assert.equal(r.sources[0].hintMatched, true)
  assert.equal(r.sources.length, 1)
  assert.equal(r.verified, false)
  assert.ok(!JSON.stringify(r).includes("else.js"))
})

test("requesting the history criterion activates bounded history", async t => {
  const { repo } = fixture(t, { "app.js": "function shipOrder() {}" })
  const r = await scout({ repo, task: "shipOrder", criterion: ["history"] })
  assert.equal(r.criteria[0].leads.length, 1)
  assert.equal(r.commits[0].sha, r.criteria[0].leads[0])
})

test("narrow routine cues skip only when no criterion or explicit mode needs a search", async t => {
  const { repo } = fixture(t, { "app.js": "function shipOrder() {}" })
  const task = "Fix a spelling typo in the local label"
  assert.equal((await scout({ repo, task })).action, "skip")
  assert.equal((await scout({ repo, task, mode: "discover" })).action, "search")
  assert.equal((await scout({ repo, task: task + " and change access policy" })).action, "search")
})

test("reject invalid kinds and criteria without opening a remote or running checkout code", async t => {
  const { repo } = fixture(t, { "src/a.ts": "function runOrder() {}" })
  for (const options of [{ kind: "__proto__" }, { criterion: ["run"] }, { profile: ["plugin"] }]) {
    await assert.rejects(scout({ repo, task: "runOrder", ...options }), { status: 2 })
  }
  const r = await scout({ repo, task: "runOrder", criterion: ["verification"] })
  assert.equal(r.criteria[0].key, "verification")
  assert.equal(r.criteria[0].leads.length, 0)
  assert.equal(r.counts.externalCalls, 0)
})
