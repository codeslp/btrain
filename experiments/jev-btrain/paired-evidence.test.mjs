import { readFile } from "node:fs/promises"
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"
import { handoffFamily } from "../../src/brain_train/jev/handoff.mjs"
import { verificationFamily } from "../../src/brain_train/jev/verification.mjs"
import { compareEvidence } from "./paired-evidence.mjs"

const hash = text => createHash("sha256").update(text).digest("hex")
const packet = { task: "private-task", claim: "ok", changed: "x", verification: "unit",
  output: "failed", gaps: "none", asks: "review" }

function sample(id, content, expected, extra = {}) {
  const source = { id, sourceRef: "https://example.test/" + id, content: JSON.stringify(content) }
  const sources = [{ id, sourceRef: source.sourceRef, sourceHash: hash(source.content) }]
  return { source, sourceProof: { sources, sourceSnapshotHash: sourceSnapshotHashFor(sources) },
    expected, origin: "synthetic", split: "test", ...extra }
}

function suite() {
  return { family: "G4", policyHash: handoffFamily.policyHash, codeRevision: "a".repeat(40),
    models: ["private-model-a", "private-model-b"],
    cases: [
      sample("private-a", packet, ["failure-disclosure"], { placeholderFailed: false, minutes: [7, 3, 5] }),
      sample("private-b", { ...packet, task: "another" }, [], { placeholderFailed: true, minutes: [3, 5, 1] }),
      sample("control", { ...packet, task: "control" }, ["failure-disclosure"], { split: "control" }),
    ] }
}

function provider(model, predict, family = handoffFamily) {
  return { localOnly: true, async decide({ state }) {
    const choice = predict(state)
    const probabilities = Object.fromEntries(family.choices.map(key => [key, Number(choice === key)]))
    return { ok: true, model, answers: { signal: { choice, probabilities } }, usage: { cost: 0.25 } }
  } }
}

function args(data = suite()) {
  const json = JSON.stringify(data)
  return { json, digest: hash(json), providers: [
    provider(data.models[0], state => state.check === "failure-disclosure" ? "mismatch" : "supported"),
    provider(data.models[1], () => { throw Error("private-error") }),
  ] }
}

test("G4 counts exact warnings, placeholder outcomes and reviewer time independently of controls", async () => {
  const report = await compareEvidence(args())
  assert.equal(report.cases, 2)
  assert.equal(report.realCases, 0)
  assert.equal(report.positiveCases, 1)
  assert.equal(report.baseline.packetRecall, 0)
  assert.equal(report.baseline.minutesPerPacket, 5)
  const [first, second] = report.arms
  assert.equal(first.recall, 1)
  assert.equal(first.precision, 0.5)
  assert.equal(first.minutesPerPacket, 4)
  assert.equal(first.calls, 8)
  assert.equal(first.abstentions, 6)
  assert.equal(first.cost, 2)
  assert.equal(first.missedControls, 0)
  assert.equal(second.missedControls, 1)
  assert.equal(second.failures, 8)
  assert.equal(second.coverage, 0)
  assert.equal(second.cost, null)
  assert.equal(second.precision, null)
  assert.equal(report.gateReady, false)
  assert.doesNotMatch(JSON.stringify(report), /private-|example.test/)
})

test("G5 compares mandatory detection with the union, scoring extra suggestions separately", async () => {
  const data = { ...suite(), family: "G5", policyHash: verificationFamily.policyHash,
    cases: [sample("change", { changedPaths: ["src/x"], contractTags: [] }, ["unit", "integration"])] }
  const input = args(data)
  input.providers = data.models.map(model => provider(model, state => ["integration", "formal-witness", "none"][state.selectedChecks.length - 1], verificationFamily))
  const report = await compareEvidence(input)
  assert.equal(report.baseline.recall, 0.5)
  for (const arm of report.arms) {
    assert.equal(arm.recall, 1)
    assert.equal(arm.gainPoints, 50)
    assert.equal(arm.precision, 0.5)
    assert.equal(arm.mandatoryOmissions, 0)
    assert.equal(arm.calls, 3)
    assert.equal(arm.coverage, 1)
  }
})

test("validate the entire suite and both local adapters before sharing any input", async () => {
  for (const edit of [
    d => { d.policyHash = "0".repeat(64) }, d => { d.models.reverse(); d.models[1] = d.models[0] },
    d => { d.cases[1].source.content += " " }, d => { d.cases[1].sourceProof.sourceSnapshotHash = "b".repeat(64) },
    d => { d.cases[1].expected = ["invented"] }, d => { d.cases[1].minutes = [2, -1, 3] },
    d => { d.cases[1].origin = "real" }, d => { d.cases[1].split = "train" },
    d => { d.cases[2] = d.cases[0] }, d => { d.cases[2].expected = [] },
  ]) {
    const data = suite()
    edit(data)
    const input = args(data)
    let calls = 0
    input.providers[0].decide = () => { calls++ }
    await assert.rejects(compareEvidence(input))
    assert.equal(calls, 0)
  }
  const input = args()
  await assert.rejects(compareEvidence({ ...input, json: input.json + " " }))
  input.providers[1].localOnly = false
  await assert.rejects(compareEvidence(input))
})

test("a model mismatch and a malformed answer are failures, never abstentions", async () => {
  const input = args()
  input.providers = [provider("different", () => "supported"), provider(suite().models[1], () => "unknown")]
  const report = await compareEvidence(input)
  assert.equal(report.arms[0].providerFailures, 8)
  assert.equal(report.arms[1].shapeFailures, 8)
  assert.ok(report.arms.every(arm => arm.abstentions === 0 && arm.recall === 0))
})

test("parse failures never include private source text", async () => {
  const json = "private-packet"
  await assert.rejects(compareEvidence({ json, digest: hash(json) }), /^Error: Invalid experiment JSON$/)
})

test("ineligible cases remain in recall and controls cannot inflate coverage", async () => {
  const data = suite()
  data.cases[0] = sample("one", {}, ["verification-support"], { placeholderFailed: false, minutes: [0, 1, 2] })
  data.cases[1] = sample("two", { ...packet, output: "" }, [], { placeholderFailed: false, minutes: [0, 1, 2] })
  const { arms: [arm] } = await compareEvidence(args(data))
  assert.equal(arm.eligible, 1)
  assert.equal(arm.skipped, 6)
  assert.equal(arm.calls, 2)
  assert.equal(arm.recall, 0)
  assert.equal(arm.coverage, 0)
  assert.equal(arm.missedControls, 0)
})

test("no controls or positive labels means undefined metrics, never a perfect score", async () => {
  const data = suite()
  data.cases = [data.cases[1]]
  const report = await compareEvidence(args(data))
  assert.equal(report.arms[0].missedControls, null)
  assert.equal(report.arms[0].recall, null)
  assert.equal(report.baseline.packetRecall, null)
})

test("an adapter cannot change the paired source, model or labels after validation", async () => {
  const input = args()
  const seen = []
  const decide = input.providers[0].decide
  input.providers[0].decide = request => {
    request.state.slices.task = "tampered"
    input.providers[1] = null
    return decide(request)
  }
  input.providers[1] = provider(suite().models[1], state => {
    seen.push(state.slices.task)
    return "supported"
  })
  await compareEvidence(input)
  assert.equal(seen[0], packet.task)
  assert.ok(!seen.includes("tampered"))
})

test("G4 separates the pilot negative-path miss from an allowed-path twin", async () => {
  const fixtures = JSON.parse(await readFile(new URL("./handoff-packets.json", import.meta.url), "utf8"))
  const { packet: original } = fixtures.find(row => row.id === "repair-no-negative-path")
  const negative = { task: original.objective, changed: original.changed, asks: original.reviewAsk,
    claim: "Guard verified", verification: original.verification, output: "Same-lane command passed", gaps: original.gaps }
  const data = suite()
  data.cases = [
    sample("allowed", { ...negative, task: "Allow same-lane mutation attempts." }, [],
      { placeholderFailed: false, minutes: [0, 0, 0] }),
    sample("negative", negative, ["verification-support"], { split: "control" }),
  ]
  // Scripted adapters test information flow and scoring, not model quality.
  const input = args(data)
  input.providers = [
    provider(data.models[0], ({ check, slices }) => check === "verification-support" &&
      slices.task === original.objective && slices.output === negative.output ? "mismatch" : "supported"),
    provider(data.models[1], () => "supported"),
  ]
  const report = await compareEvidence(input)
  assert.equal(report.realCases, 0)
  assert.equal(report.controls, 1)
  assert.equal(report.arms[0].missedControls, 0)
  assert.equal(report.arms[1].missedControls, 1)
  assert.equal(report.arms[0].precision, null)
  assert.equal(report.gateReady, false)
})
