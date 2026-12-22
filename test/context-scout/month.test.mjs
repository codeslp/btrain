import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { cli } from "./continuity.mjs"
import { clock, day } from "./clock.mjs"
import { example } from "./examples.mjs"
import { guard } from "./guards.mjs"
import { managed, reviewFields } from "./lane.mjs"
import { fixture } from "./repo.mjs"

// Covers a month end, a year end and the usual reset dates.
const start = Date.parse("2026-12-15T12:00:00Z")

test("31 offline days answer at every tier with no attempt outside the checkout", t => {
  const f = fixture(t, example)
  const trip = guard(f)
  const at = clock(f.base, trip.env.NODE_OPTIONS)
  const task = "Where is a missed delivery retried?"
  const tiers = { none: 0, targeted: 0, deep: 0 }
  let saved, savedOn, renewals = 0
  for (let i = 0; i < 31; i++) {
    // Later each day than the day before, so day 7 is past the expiry moment.
    const now = start + i * (day + 60000)
    const run = (args, status = 0) => {
      const out = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: f.repo, env: { ...trip.env, ...at(now) }, encoding: "utf8", timeout: 20000 })
      assert.equal(out.status, status, `day ${i}: ${out.stderr}`)
      const report = JSON.parse(status ? out.stderr : out.stdout)
      if (!status && report.counts) assert.equal(report.counts.externalCalls, 0)
      return report
    }
    // Each call is a new process, so every day also covers a restart.
    const skipped = run(["scout", "--kind", "routine", "--task", "Fix the spelling of delivery"])
    assert.deepEqual([skipped.tier, skipped.action], ["none", "skip"])
    tiers.none++
    const deep = run(["scout", "--task", task, "--history", "--criterion", "implementation", "--criterion", "verification"])
    assert.equal(deep.sources[0].path, "src/delivery.js")
    assert.ok(deep.criteria.some(item => item.key === "history"))
    tiers.deep++
    if (saved && i - savedOn >= 7) {
      assert.match(run(["show", saved], 2).error, /expired/)
      saved = undefined
    }
    if (!saved) {
      const report = run(["scout", "--task", task, "--save"])
      assert.equal(report.tier, "targeted")
      assert.ok(report.expiresAt - now < 7 * day + 60000)
      saved = report.id
      savedOn = i
      renewals++
    }
    const shown = run(["show", saved])
    assert.equal(shown.counts.scanned, 0)
    assert.equal(shown.sources[0].path, "src/delivery.js")
    tiers.targeted++
  }
  assert.deepEqual(tiers, { none: 31, targeted: 31, deep: 31 })
  assert.equal(renewals, 5)
  trip.verify()
})

test("claims, scope changes and reviews across the month start no provider while one is enabled", t => {
  const x = managed(t, { features: "context_scout,unblocked" })
  const trip = guard(x)
  x.git("config", "--unset", "core.fsmonitor")
  const at = clock(x.base, trip.env.NODE_OPTIONS)
  for (const [i, offset] of [0, 8, 17, 30].entries()) {
    const env = { ...trip.env, HOME: x.base, ...at(start + offset * day) }
    const run = args => x.ok(args, env)
    run(["handoff", "claim", "--lane", "a", "--task", "Retry work " + i, "--owner", "claude", "--reviewer", "codex", "--files", "src/", "--base", "HEAD"])
    assert.deepEqual(x.local(env).json.receipts, [], "a new claim starts without the last receipt")
    const out = spawnSync(process.execPath, [cli, "scout", "--task", x.task, "--save", "--json"], { cwd: x.repo, env: { ...x.env, ...env }, encoding: "utf8" })
    assert.equal(out.status, 0, out.stderr)
    run(["context", "attach", JSON.parse(out.stdout).id, "--lane", "a", "--task", x.task])
    run(["handoff", "update", "--lane", "a", "--actor", "claude", "--files", "src/,test/"])
    x.write("src/delivery.js", `export function retryDelivery() { return ${i + 2} }\n`)
    run(["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude", "--no-dispatch", ...reviewFields])
    const view = x.local({ ...env, BTRAIN_AGENT: "codex" })
    assert.equal(view.code, 0, view.text)
    assert.equal(view.json.spend.externalCalls, 0)
    assert.ok(view.json.gaps.some(gap => gap.includes("test/")))
    x.ok(["handoff", "--lane", "a"], { ...env, BTRAIN_AGENT: "codex" })
    x.ok(["handoff", "resolve", "--lane", "a", "--summary", "Reviewed", "--actor", "codex"], { ...env, BTRAIN_AGENT: "codex" })
    const later = x.local({ ...env, ...at(start + (offset + 7) * day + 60000) })
    assert.deepEqual(later.json.receipts, [], "an expired receipt is withheld")
  }
  assert.equal(existsSync(join(x.base, "dispatch")), false)
})
