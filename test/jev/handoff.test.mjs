import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"
import { fakeProvider } from "../../src/brain_train/jev/decision.mjs"
import { inspectHandoff } from "../../src/brain_train/jev/handoff.mjs"

function sample(extra = {}) {
  const source = { id: "p1", sourceRef: "https://example.test/packets/1", content: JSON.stringify({
    claim: "All tests passed", output: "negative path failed", changed: "logic.js", asks: "Check rollback",
    task: "Handle failures", gaps: "none", verification: "tested success path", ...extra,
  }) }
  const sources = [{ id: source.id, sourceRef: source.sourceRef, sourceHash: createHash("sha256").update(source.content).digest("hex") }]
  return { source, sourceProof: { sources, sourceSnapshotHash: sourceSnapshotHashFor(sources) },
    mode: "offline", codeRevision: "f".repeat(40), modelPin: "fixture",
    provider: fakeProvider({ ok: true, model: "fixture", answers: { signal: {
      choice: "mismatch", probabilities: { mismatch: 1, supported: 0, uncertain: 0 },
    } } }) }
}

test("warnings link to bounded supplied fields and never apply actions", async () => {
  const { warnings, traces } = await inspectHandoff(sample())
  assert.equal(warnings.length, 4)
  assert.deepEqual(warnings.find(w => w.check === "failure-disclosure").fields, ["output", "gaps"])
  assert.ok(warnings.every(w => w.sourceId === "p1" && w.sourceRef === "https://example.test/packets/1"))
  assert.ok(traces.every(t => t.actionTaken === "none"))
  assert.doesNotMatch(JSON.stringify(warnings), /logic.js/)
})
test("off, altered evidence, privacy refusal and provider failures leave review unchanged", async () => {
  let calls = 0
  const provider = { decide: async () => { calls++; throw Error("outage") } }
  for (const mode of ["off", "assist", "offline"]) assert.deepEqual((await inspectHandoff({ ...sample(), mode, provider })).warnings, [])
  const invalid = sample()
  invalid.source.id = "swapped"
  assert.deepEqual((await inspectHandoff(invalid)).warnings, [])
  assert.equal(calls, 0)
  const failed = await inspectHandoff({ ...sample(), provider: { ...provider, localOnly: true } })
  assert.deepEqual(failed.warnings, [])
  assert.equal(calls, 4)
})
test("timeout never turns a missing result into an assertion", async () => {
  const provider = { localOnly: true, decide: () => new Promise(() => {}) }
  const result = await inspectHandoff({ ...sample(), provider })
  assert.deepEqual(result.warnings, [])
  assert.ok(result.traces.some(trace => trace.reason === "timeout"))
})

test("verification sees the task and proof together without unrelated fields", async () => {
  const seen = []
  const provider = { localOnly: true, async decide({ state }) {
    if (state.check === "verification-support") seen.push(state.slices)
    return { ok: false, reason: "probe" }
  } }
  const proof = { claim: "Guard verified", verification: "Same-lane update succeeds", output: "1 passed" }
  for (const task of ["Allow same-lane updates", "Reject cross-lane updates", ""]) {
    await inspectHandoff({ ...sample({ ...proof, task }), provider })
  }
  assert.deepEqual(seen, [
    { task: "Allow same-lane updates", ...proof },
    { task: "Reject cross-lane updates", ...proof },
  ])
})
