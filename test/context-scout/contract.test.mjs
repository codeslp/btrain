import test from "node:test"
import assert from "node:assert/strict"
import { question, origin, observation, gap, receipt, limits, ScoutError } from "../../src/context_scout/contract.mjs"

const criteria = [
  { id: "rule", type: "document", inputs: ["guide"] },
  { id: "result", type: "execution", inputs: ["implementation", "test"], checks: ["no-write"] },
]
const task = { id: "import", prompt: "Do invalid imports write anything?", criteria }
const proof = { id: "check-1", origin: { id: "local-test", revision: "run1" },
  locator: "test:1", type: "execution", check: "no-write", supports: ["result"],
  requires: { implementation: "i1", test: "t1" }, authority: "host", observedAt: 10 }

test("schema 1 preserves relationships, fingerprints and unknown origins without widening authority", () => {
  const q = question(task)
  const source = observation(proof, q)
  assert.equal(q.schemaVersion, 1)
  assert.equal(source.origin.revision, "run1")
  assert.equal(origin(null), null)
  assert.ok(Object.isFrozen(source.requires) && Object.isFrozen(q.criteria[0].inputs))
  assert.equal(source.requires.implementation, "i1")
  assert.deepEqual(gap("rule", "unavailable"), { criterion: "rule", reason: "unavailable" })
  assert.equal(observation({ ...proof, body: "private" }, q).body, undefined)
})

test("invalid records fail closed", () => {
  const q = question(task)
  for (const bad of [{ schemaVersion: 2 }, { criteria: [] }, { criteria: [...criteria, criteria[0]] },
    { criteria: [{ id: "x", type: "execution", inputs: ["a"] }] }]) {
    assert.throws(() => question({ ...task, ...bad }), ScoutError)
  }
  for (const bad of [{ supports: ["missing"] }, { origin: { id: "no-revision" } },
    { requires: { test: "" } }, { observedAt: -1 }, { authority: "guessed" }]) {
    assert.throws(() => observation({ ...proof, ...bad }, q), ScoutError)
  }
  assert.throws(() => gap("rule", "probably"), ScoutError)
})

test("receipt is bounded, reference-only and never a lane approval", () => {
  const record = { investigation: "local", revision: 1, question: "import", support: ["check-1"],
    contrary: [], stale: [], gaps: [gap("rule", "missing")], checks: ["no-write"], limits,
    counts: { bytes: 10, externalCalls: 0 }, approved: true, body: "private" }
  const result = receipt(record)
  assert.equal(result.schemaVersion, 1)
  assert.deepEqual(result.support, ["check-1"])
  assert.equal(result.approved, undefined)
  assert.equal(result.body, undefined)
  assert.throws(() => receipt({ ...record, counts: { bytes: limits.totalBytes + 1, externalCalls: 0 } }), ScoutError)
  assert.throws(() => receipt({ ...record, limits: { ...limits, timeoutMs: -1 } }), ScoutError)
  assert.throws(() => receipt({ ...record, counts: { bytes: 0, externalCalls: 1 } }), ScoutError)
})
