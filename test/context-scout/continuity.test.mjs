import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { chmodSync, existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { guard } from "./guards.mjs"
import { setup } from "./continuity.mjs"
import { store } from "../../src/context_scout/store.mjs"
import { checkout } from "../../src/context_scout/identity.mjs"
import { budget } from "../../src/context_scout/limits.mjs"

test("installed offline CLI restarts, reuses without discovery and withholds revoked references", t => {
  const f = setup(t)
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const npm = (...args) => execFileSync("npm", [...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: f.base, env: f.env, encoding: "utf8" })
  const [{ filename }] = JSON.parse(npm("pack", root, "--json"))
  npm("install", "--prefix", f.base, join(f.base, filename))
  const trip = guard(f)
  const run = (...args) => JSON.parse(execFileSync(join(f.base, "node_modules/.bin/context-scout"), [...args, "--json"],
    { cwd: f.repo, env: trip.env, encoding: "utf8", timeout: 5000 }))
  run("scout", "--task", "uniqueAlpha")
  assert.ok(!existsSync(join(f.base, ".context-scout")))
  const saved = run("scout", "--task", "uniqueAlpha", "--save")
  for (const detail of ["briefing", "sources", "audit"]) {
    const view = run("show", saved.id, "--detail", detail)
    assert.deepEqual(view.sources, saved.sources)
    assert.equal(view.counts.scanned, 0)
    assert.equal(view.spend.externalCalls, 0)
    assert.deepEqual(view.gaps, saved.gaps)
  }
  const refreshed = run("refresh", saved.id)
  assert.equal(refreshed.revision, saved.revision)
  assert.equal(refreshed.counts.scanned, 0)
  assert.equal(run("ask", saved.id, "uniqueAlpha").spend.searches, 1)
  trip.verify()
  f.git("rm", "--cached", "-q", "src/one.js")
  assert.doesNotMatch(JSON.stringify(run("show", saved.id, "--detail", "audit")), /one\.js|privateBody/)
  assert.equal(run("forget", saved.id).forgotten, true)
})

test("cancel before publish retains prior revision, expiration and exhausted allowance fail closed", async t => {
  const f = setup(t)
  const { id } = f.save()
  const home = join(f.base, ".context-scout")
  const previous = process.env.CONTEXT_SCOUT_HOME
  process.env.CONTEXT_SCOUT_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.CONTEXT_SCOUT_HOME
    else process.env.CONTEXT_SCOUT_HOME = previous
  })
  const context = await checkout(f.repo, budget(5000))
  const storage = store(context, id)
  const record = storage.load()
  const path = join(home, id + ".json")
  const before = readFileSync(path)
  record.revision++
  assert.throws(() => storage.save(record, AbortSignal.abort()), /cancelled/)
  assert.deepEqual(readFileSync(path), before)
  record.spend.searches = 16
  storage.save(record)
  f.run(["ask", id, "uniqueBeta"], 1)
  assert.equal(f.run(["show", id]).revision, 2)
  record.revision++
  record.expiresAt = 1
  storage.save(record)
  f.run(["show", id], 2)
  chmodSync(home, 0o755)
  f.run(["forget", id], 2)
  chmodSync(home, 0o700)
  f.run(["forget", id])
})
