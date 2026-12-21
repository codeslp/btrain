import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { scoutScenario } from "../../src/brain_train/harness/benchmark-registry.mjs"
import { fixture } from "./repo.mjs"

test("a six-group rehearsal refuses post-task evidence and preserves native passages privately", t => {
  const { git, write } = fixture(t, { "src/a.js": "function locateFixture() {}" })
  const head = () => git("rev-parse", "HEAD").toString().trim()
  const base = head()
  write("src/a.js", "function laterSolution() {}")
  git("commit", "-qam", "later solution")
  const cases = ["routine", "discovery", "history", "evidence", "reuse", "provider"].flatMap(group =>
    Array.from({ length: 5 }, (_, i) => {
      const historical = group === "history" || group === "discovery"
      return {
        id: group + i, family: group + i, group, task: "locate fixture " + i, scopes: ["src"],
        base: historical ? base : null, files: historical ? null : { "src/a.js": "fixture" },
        observations: { clock: "2026-12-01", policy: "local only", history: group === "history" ? "reachable" : "none" },
      }
    }))
  const pins = {
    keyDigest: "a".repeat(64), scorerDigest: "b".repeat(64), policy: "local only",
    excludedFamilies: [], bases: Object.fromEntries(cases.filter(c => c.base).map(c => [c.id, base])),
  }
  const prepare = () => {
    const raw = JSON.stringify(cases)
    return scoutScenario.prepare(raw, { ...pins, readerDigest: createHash("sha256").update(raw).digest("hex") })
  }
  const plans = prepare()
  assert.equal(plans.length, 30)
  const plan = plans[5]
  const record = scoutScenario.record(plan, {
    base, command: plan.command, sources: [{ path: "src/a.js", line: 1, text: "function locateFixture() {}" }],
  })
  assert.equal(record.sources[0].text, "function locateFixture() {}")
  assert.throws(() => scoutScenario.record(plan, { ...record, base: head() }))
  assert.throws(() => scoutScenario.record(plan, { ...record, sources: [{ path: "test/x", line: 1, text: "" }] }))
  cases[5].base = head()
  assert.throws(prepare)
})
