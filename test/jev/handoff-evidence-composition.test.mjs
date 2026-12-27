import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"
import { appendDecisionTrace } from "../../src/brain_train/jev/decision.mjs"
import { handoffFamily, inspectHandoff, serializeHandoffEvidence } from "../../src/brain_train/jev/handoff.mjs"

const packet = {
  task: "Reject unauthorized changes",
  claim: "All paths verified",
  changed: "permissions.js",
  verification: "Tested success only",
  output: "Rejection test failed",
  gaps: "No issues disclosed",
  asks: "Inspect rollback",
}
const checks = {
  "changed-surface": ["task", "claim", "changed"],
  "verification-support": ["task", "claim", "verification", "output"],
  "failure-disclosure": ["output", "gaps"],
  "actionable-review": ["task", "changed", "asks"],
}

function fixture() {
  const content = serializeHandoffEvidence({ ...packet, risks: "excluded metadata",
    get notes() { throw Error("unexpected access") }, toJSON() { throw Error("raw packet") } })
  assert.deepEqual(JSON.parse(content), packet)
  const source = { id: "synthetic", sourceRef: "https://example.test/packets/1", content }
  const sourceHash = createHash("sha256").update(content).digest("hex")
  const sources = [{ id: source.id, sourceRef: source.sourceRef, sourceHash }]
  const sourceProof = { sources, sourceSnapshotHash: sourceSnapshotHashFor(sources) }
  const calls = []
  const provider = { localOnly: true, async decide({ state }) {
    calls.push(structuredClone(state))
    const failed = state.check === "failure-disclosure"
    return { ok: true, model: "fixture", answers: { signal: {
      choice: failed ? "mismatch" : "supported",
      probabilities: { mismatch: Number(failed), supported: Number(!failed), uncertain: 0 },
    } } }
  } }
  return { calls, source, sourceProof, provider, mode: "offline", codeRevision: "c".repeat(40), modelPin: "fixture" }
}

test("G4 projects complete bounded fields before freezing any evidence", () => {
  const limit = "é".repeat(1536)
  assert.equal(JSON.parse(serializeHandoffEvidence({ ...packet, task: limit })).task, limit)
  for (const output of [undefined, "", 42, limit + "x"]) {
    assert.throws(() => serializeHandoffEvidence({ ...packet, output }))
  }
  assert.throws(() => serializeHandoffEvidence(Object.create(packet)))
  const escaped = Object.fromEntries(Object.keys(packet).map(key => [key, "\u0000".repeat(3072)]))
  assert.ok(Buffer.byteLength(serializeHandoffEvidence(escaped)) <= 128 * 1024)
})

test("G4 binds each question to its slices and persists only advisory traces", async t => {
  const input = fixture()
  const { warnings, traces } = await inspectHandoff(input)
  assert.deepEqual(input.calls, Object.entries(checks).map(([check, keys]) => ({
    check, slices: Object.fromEntries(keys.map(key => [key, packet[key]])),
  })))
  assert.deepEqual(warnings, [{ kind: "possible-mismatch", check: "failure-disclosure",
    fields: ["output", "gaps"], sourceId: input.source.id, sourceRef: input.source.sourceRef }])
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-g4-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const trace of traces) await appendDecisionTrace(root, trace, handoffFamily, input.sourceProof)
  const raw = await fs.readFile(path.join(root, ".btrain", "jev", "decision-traces.jsonl"), "utf8")
  const rows = raw.trim().split("\n").map(line => JSON.parse(line))
  assert.equal(rows.length, 4)
  for (const row of rows) {
    assert.equal(row.family, "handoff-evidence")
    assert.equal(row.actionTaken, "none")
    assert.equal(row.sourceSnapshotHash, input.sourceProof.sourceSnapshotHash)
  }
  const published = JSON.stringify({ warnings, rows })
  for (const text of Object.values(packet)) assert.ok(!published.includes(text))
})

test("G4 refuses altered packet or snapshot before offline calls", async () => {
  const changed = fixture()
  changed.source.content += " "
  const stale = fixture()
  stale.sourceProof.sourceSnapshotHash = "a".repeat(64)
  for (const input of [changed, stale]) {
    assert.equal((await inspectHandoff(input)).reason, "invalid-source")
    assert.equal(input.calls.length, 0)
  }
})
