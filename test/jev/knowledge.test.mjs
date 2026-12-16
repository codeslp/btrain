import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"
import { inspectKnowledge } from "../../src/brain_train/jev/knowledge.mjs"

function input(record, predict) {
  const content = JSON.stringify(record)
  const sourceRef = "https://example.invalid/frozen"
  const sources = [{ id: "fixture", sourceRef, sourceHash: createHash("sha256").update(content).digest("hex") }]
  const provider = { localOnly: true, async decide({ state, questions }) {
    const choice = predict(state)
    const probabilities = Object.fromEntries(Object.keys(questions.signal.criteria).map(k => [k, Number(k === choice)]))
    return { ok: true, model: "test", answers: { signal: { choice, probabilities } }, usage: { cost: 0 } }
  } }
  return { source: { id: "fixture", content, sourceRef }, sourceProof: { sources, sourceSnapshotHash: sourceSnapshotHashFor(sources) },
    mode: "offline", provider, modelPin: "test", codeRevision: "a".repeat(40) }
}

const packet = { kind: "handoff", task: "Reject cross-lane updates", claim: "Guard verified",
  changed: "lane guard", verification: "Same-lane allowed", output: "1 passed", gaps: "None", risks: "Concurrent update", asks: "Check races" }

test("review preparation sees task and output and returns focused gaps without granting authority", async () => {
  const states = []
  const result = await inspectKnowledge(input(packet, state => {
    states.push(state)
    return state.check === "negative-path" ? "partial" : state.check === "risk" ? "contradicts" : "supports"
  }))
  assert.equal(states.length, 4)
  assert.equal(states[3].asks, packet.asks)
  assert.deepEqual(result.prompts.map(p => p.check), ["negative-path", "risk"])
  assert.equal(result.prompts[0].sourceRef, "https://example.invalid/frozen")
  assert.match(result.prompts[0].question, /reject/)
  assert.equal(states[1].task, packet.task)
  assert.equal(states[1].output, packet.output)
  assert.equal(result.status, "conflict")
  assert.deepEqual(result.gaps, ["negative-path", "risk"])
  assert.ok(result.traces.every(t => t.actionTaken === "none" && t.sourceSnapshotHash))
  assert.doesNotMatch(JSON.stringify(result), /Same-lane|Concurrent update/)
})

const entry = (id, version, text = id) => ({ id, key: "scope", version, text, authorized: true,
  sourceRef: "https://example.invalid/" + id })
const memory = { kind: "memory", proposal: entry("new", 3), passage: entry("passage", 3),
  prior: [entry("old", 1), entry("related", 2)] }

test("source support precedes reconciliation and preserves existing versions", async () => {
  for (const relation of ["duplicate", "complementary", "contradiction", "supersedes", "unrelated"]) {
    const result = await inspectKnowledge(input(memory, state => state.check === "source" ? "supports" : relation))
    assert.equal(result.status, relation === "contradiction" ? "conflict" : "supported")
    assert.deepEqual(result.relations.map(r => r.relation), [relation, relation])
    assert.equal(result.relations[0].prior.version, 1)
    assert.equal(result.relations[0].proposal.version, 3)
    assert.equal(result.relations[0].prior.sourceRef, memory.prior[0].sourceRef)
    assert.equal(result.passage.sourceRef, memory.passage.sourceRef)
  }
  for (const prediction of ["partial", "contradicts", "unrelated", "uncertain", "bad"]) {
    const result = await inspectKnowledge(input(memory, () => prediction))
    assert.equal(result.traces.length, 1)
    assert.notEqual(result.status, "supported")
    assert.deepEqual(result.relations, [])
  }
})

test("unauthorized, mismatched and stale material cannot authorize memory use", async () => {
  for (const change of [
    m => { m.passage.authorized = false }, m => { m.proposal.authorized = false },
    m => { m.passage.key = "foreign" }, m => { m.passage.version = 1 },
    m => { m.prior[1].authorized = false }, m => { m.prior[1].key = "other" },
    m => { m.prior[1].version = 4 }, m => { m.prior[1].id = "old" },
  ]) {
    const data = structuredClone(memory)
    change(data)
    let calls = 0
    await assert.rejects(inspectKnowledge(input(data, () => { calls++; return "supports" })))
    assert.equal(calls, 0)
  }
})

const history = { kind: "history", requirements: ["entry", "rollback"], query: "policy",
  principal: { id: "reader", roles: ["peer"] }, filters: { repositories: ["test"], kinds: ["event"] },
  records: ["private", "first", "second", "third", "fourth", "fifth"].map(id => ({
    id, text: "policy " + id, kind: "event", sourceRef: "https://example.invalid/" + id, repository: "test",
    access: { principalIds: [], roles: id === "private" ? [] : ["peer"] },
  })) }

test("authorized ranking precedes smallest complete set selection, breaking ties in rank order", async () => {
  const seen = []
  const result = await inspectKnowledge(input(history, state => {
    seen.push(state)
    if (state.record) return "high"
    if (state.requirement === "entry") return state.evidence === "policy first" ? "supports" : "unrelated"
    return state.evidence === "policy first" ? "partial" : "supports"
  }))
  assert.doesNotMatch(JSON.stringify(seen), /private/)
  assert.equal(seen.length, 5 + 8)
  assert.ok(seen.slice(5).every(s => s.evidence !== "policy fifth"))
  assert.deepEqual(result.selectedIds, ["first", "second"])
  assert.equal(result.status, "complete")
  assert.deepEqual(result.rankedIds, ["first", "second", "third", "fourth", "fifth"])
  const single = await inspectKnowledge(input(history, state => state.record ? "medium" :
    state.evidence === "policy fourth" || state.requirement === "entry" ? "supports" : "partial"))
  assert.deepEqual(single.selectedIds, ["fourth"])
})

test("conflicts, partial answers, uncertainty and failed rankings never yield a complete set", async () => {
  for (const [answer, status] of [["contradicts", "conflict"], ["partial", "incomplete"], ["uncertain", "unknown"]]) {
    const result = await inspectKnowledge(input(history, s => s.record ? "high" :
      s.evidence === "policy first" ? answer : answer === "partial" ? "unrelated" : "supports"))
    assert.deepEqual(result.selectedIds, [])
    assert.equal(result.status, status)
  }
  const failed = await inspectKnowledge(input(history, () => "bogus"))
  assert.equal(failed.status, "unknown")
  assert.deepEqual(failed.selectedIds, [])
  assert.equal(failed.traces.length, 5)
  const empty = await inspectKnowledge(input({ ...history, records: [] }, () => "high"))
  assert.deepEqual(empty.selectedIds, [])
})

test("default off, missing fields, privacy denial and changed bytes never reach the model", async () => {
  let calls = 0
  const opts = input(packet, () => { calls++; return "supports" })
  assert.equal((await inspectKnowledge({ ...opts, mode: undefined })).status, "disabled")
  await assert.rejects(inspectKnowledge({ ...opts, mode: "assist" }))
  await assert.rejects(inspectKnowledge(input({ ...packet, output: "" }, () => { calls++ })))
  const denied = await inspectKnowledge({ ...opts, provider: { ...opts.provider, localOnly: false } })
  assert.equal(denied.status, "unknown")
  opts.source.content += " "
  await assert.rejects(inspectKnowledge(opts))
  assert.equal(calls, 0)
})
