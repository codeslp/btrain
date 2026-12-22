import test from "node:test"
import assert from "node:assert/strict"
import { coverage } from "../../src/context_scout/coverage.mjs"
import { renderCoverage } from "../../src/context_scout/render.mjs"

const rule = { id: "rule", type: "document", inputs: ["guide"] }
const result = { id: "result", type: "execution", inputs: ["implementation", "test"], checks: ["no-write"] }
const task = { id: "import", prompt: "Are invalid imports rejected?", criteria: [rule, result] }
const current = { guide: "g1", implementation: "i1", test: "t1" }
const mirrors = Array.from({ length: 5 }, (_, i) => ({
  id: "doc" + i, origin: { id: "guide", revision: "g1" }, locator: "guide-" + i,
  authority: "local", type: "document", supports: ["rule"], requires: { guide: "g1" }, observedAt: 1,
}))
const proof = { id: "run", origin: { id: "local-test", revision: "run1" }, locator: "tests:10",
  authority: "host", type: "execution", check: "no-write", supports: ["result"],
  requires: { implementation: "i1", test: "t1" }, observedAt: 2 }
const evaluate = (observations, options = {}) => coverage({ task, current, observations, now: 3, ...options })

test("five mirrors, complementary check and dirty implementation give 1/2, 2/2, 1/2", () => {
  const all = [...mirrors, proof]
  assert.deepEqual(evaluate(mirrors).support, ["doc0"])
  const full = evaluate(all, { maxGroups: 2 })
  assert.deepEqual(full.support, ["doc0", "run"])
  assert.equal(full.complete, true)
  assert.equal(full.sources.length, 6)
  const dirty = evaluate(all, { current: { ...current, implementation: "i2" } })
  assert.deepEqual(dirty.stale, ["run"])
  assert.deepEqual(dirty.support, ["doc0"])
  assert.equal(dirty.complete, false)
})

test("unknown origins, leads, located tests, wrong checks and stale inputs cannot prove execution", () => {
  for (const patch of [{ origin: null }, { authority: "lead" }, { type: "test" }, { check: "other" },
    { authority: "local" }, { requires: { test: "t1" } }, { expiresAt: 3 }, { observedAt: 4 }]) {
    const report = evaluate([{ ...proof, ...patch }])
    assert.deepEqual(report.support, [])
    assert.ok(report.gaps.some(gap => gap.criterion === "result"))
  }
})

test("conflicts survive limits and all three views preserve warnings and check references", () => {
  const conflict = { ...proof, id: "negative", supports: [], contradicts: ["result"] }
  const report = evaluate([...mirrors, proof, conflict], { maxGroups: 1, scanComplete: false })
  assert.deepEqual(report.contrary, ["negative"])
  assert.equal(report.criteria[1].state, "contradicted")
  assert.equal(report.complete, false)
  for (const tier of ["briefing", "sources", "audit"]) {
    const text = renderCoverage(report, tier)
    for (const warning of ["negative", "incomplete", "truncated", "no-write"]) assert.ok(text.includes(warning))
    assert.equal(text.includes("guide-0"), tier !== "briefing")
  }
})

test("bounded search escapes a greedy trap and reports exhaustion", () => {
  const criteria = Array.from("abcdef", id => ({ ...rule, id }))
  const observations = ["abcd", "abe", "cdf", "abe"].map((s, i) => ({
    ...mirrors[i], origin: { id: "source" + i, revision: "1" }, supports: [...s],
  }))
  const options = { task: { ...task, criteria } }
  assert.deepEqual(evaluate(observations, options).support, ["doc1", "doc2"])
  const limited = evaluate(observations, { ...options, maxSelections: 1 })
  assert.ok(limited.gaps.some(gap => gap.reason === "truncated"))
  assert.equal(limited.complete, false)
})

test("interleaved mirrors retain input rank for ties and bounded selection", () => {
  const criteria = ["a", "b"].map(id => ({ ...rule, id }))
  const observations = [mirrors[0], { ...mirrors[1], origin: { id: "other", revision: "1" } }, mirrors[2]]
    .map((source, i) => ({ ...source, supports: i === 0 ? ["a"] : ["a", "b"] }))
  for (const maxSelections of [4096, 2]) {
    const report = evaluate(observations, { task: { ...task, criteria }, maxSelections })
    assert.deepEqual(report.support, ["doc1"])
    assert.equal(report.complete, true)
  }
})
