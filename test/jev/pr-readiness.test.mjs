import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { appendSourceSnapshots } from "../../src/brain_train/jev/evidence.mjs"
import { freezeLabeledManifest } from "../../src/brain_train/jev/manifest.mjs"
import { prAnnotationCandidates, prReadiness } from "../../experiments/jev-btrain/pr-readiness.mjs"

const cli = fileURLToPath(new URL("../../experiments/jev-btrain/pr-readiness.mjs", import.meta.url))
const labels = ["clear", "feedback", "unavailable", "uncertain"]
const pins = { family: "pr-signal", questionVersion: "1", policyHash: "a".repeat(64), model: "pinned",
  codeRevision: "b".repeat(40), baseline: "deterministic", thresholds: { feedback: 0.8 } }

// In-memory boundary fixtures only. No history or labels are generated for use outside this test.
function corpus() {
  const sources = []
  const cases = []
  for (const [split, size] of [["train", 10], ["calibration", 10], ["test", 30]]) {
    for (const label of labels) {
      for (let i = 0; i < size; i++) {
        const prNumber = cases.length + 1
        const id = String(prNumber)
        const identity = { repository: "private/repo", prNumber, templateGroup: "group-" + id }
        sources.push({ ...identity, id, eventId: id, author: "bot", surface: "review", formalState: null,
          sourceRef: "https://example.test/" + id, sourceHash: createHash("sha256").update(id).digest("hex"),
          eventAt: "2026-01-01T00:00:00Z", capturedAt: "2026-01-01T00:00:10Z",
          eventHead: "c".repeat(40), reviewedCommit: "c".repeat(40), deterministicDisposition: "unresolved" })
        cases.push({ ...identity, sourceId: id, split, label, baseline: "uncertain", eligible: true,
          privacyClass: "private", callIndex: 0, annotations: [{ by: "one", label }, { by: "two", label }],
          adjudication: { by: "lead", label, reason: "private details" } })
      }
    }
  }
  return { sources, cases, pins, labels }
}

test("support requires the floor for every split and class even at 200", () => {
  const data = corpus()
  const result = prReadiness(JSON.parse(JSON.stringify(freezeLabeledManifest(data))))
  assert.equal(result.counted, 200)
  assert.equal(result.additionalCasesNeeded, 0)
  assert.equal(result.supportMet, true)
  assert.ok(!JSON.stringify(result).includes("private"))
  data.cases[0].split = "test"
  const unbalanced = prReadiness(freezeLabeledManifest(data))
  assert.equal(unbalanced.counted, 200)
  assert.equal(unbalanced.supportMet, false)
  assert.equal(unbalanced.additionalCasesNeeded, 1)
  assert.deepEqual(unbalanced.splits.train.clear, { count: 9, shortfall: 1 })
})

test("a capture head never substitutes for event-time evidence and controls do not count", () => {
  const data = corpus()
  data.cases[0].privacyClass = "synthetic"
  data.cases[1].eligible = false
  Object.assign(data.sources[40], { eventHead: "unknown", captureHead: "c".repeat(40),
    captureHeadObservedAt: "2026-01-01T00:00:08Z" })
  data.sources[80].reviewedCommit = "d".repeat(40)
  const result = prReadiness(freezeLabeledManifest(data))
  assert.equal(result.additionalCasesNeeded, 4)
  assert.deepEqual(result.excluded, { synthetic: 1, ineligible: 1, unknownHead: 1, staleCommit: 1 })
  assert.equal(result.splits.calibration.clear.shortfall, 1)
  assert.equal(result.splits.test.clear.shortfall, 1)
})

test("a shortened review commit is not evidence for a review or edited issue", () => {
  const data = corpus()
  for (const source of data.sources.slice(0, 3)) source.reviewedCommit = "c".repeat(12)
  const [review, edited, issue] = data.sources
  edited.surface = issue.surface = "issue"
  edited.updatedAt = "2026-01-01T00:00:03Z"
  issue.updatedAt = issue.eventAt
  assert.equal(review.surface, "review")
  const result = prReadiness(freezeLabeledManifest(data))
  assert.equal(result.counted, 198)
  assert.equal(result.excluded.invalidPrefix, 2)
})

test("reject edits counted twice, case-only PR aliases crossing splits, stale hashes and missing labels", () => {
  const data = corpus()
  data.sources[1].eventId = data.sources[0].eventId
  assert.throws(() => prReadiness(freezeLabeledManifest(data)), /one frozen version/)
  const alias = corpus()
  for (const row of [alias.sources[40], alias.cases[40]]) {
    row.repository = "PRIVATE/repo"
    row.prNumber = 1
  }
  assert.throws(() => prReadiness(freezeLabeledManifest(alias)), /PR group/)
  for (const change of [
    m => { m.sources[0].author = "changed" },
    m => { m.cases[0].annotations.pop() },
    m => { m.cases[0].eligible = false },
    m => { m.cases[0].sourceHash = "f".repeat(64) },
    m => { m.labels.pop() },
    m => { m.pins.family = "other" },
  ]) {
    const frozen = freezeLabeledManifest(corpus())
    change(frozen)
    assert.throws(() => prReadiness(frozen))
  }
})

test("local CLI separates inventory, unmet support and invalid input without printing private fields", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pr-support-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const data = corpus()
  const file = path.join(root, "labels.json")
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: "pipe" })
  await fs.writeFile(file, JSON.stringify(freezeLabeledManifest(data)))
  assert.equal(JSON.parse(run("--manifest", file)).supportMet, true)
  data.sources[0].eventHead = "unknown"
  await appendSourceSnapshots(root, data.sources.slice(0, 2).map(s => ({ ...s, id: s.sourceHash })))
  assert.deepEqual(JSON.parse(run("--inventory", root)), {
    snapshots: 2, candidatesForLabeling: 1, excluded: { "unknown-event-head": 1 },
  })
  await fs.writeFile(file, JSON.stringify(freezeLabeledManifest(data)))
  assert.throws(() => run("--manifest", file), e => e.status === 1 && JSON.parse(e.stdout).counted === 199)
  assert.throws(() => run("--inventory", path.join(root, "missing")), e => e.status === 2)
  await fs.writeFile(file, "private details")
  assert.throws(() => run("--manifest", file), e => e.status === 2 && !e.stderr.includes("private"))
})

test("inventory excludes unusable reviewed revisions before asking for labels", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "jev-inventory-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const data = corpus()
  const [stale, short, edited, issue, valid] = data.sources
  stale.reviewedCommit = "d".repeat(40)
  for (const source of [short, edited, issue]) source.reviewedCommit = "C".repeat(12)
  edited.surface = issue.surface = "issue"
  edited.updatedAt = "2026-01-01T00:00:03Z"
  issue.updatedAt = issue.eventAt
  const frozen = prReadiness(freezeLabeledManifest(data))
  const rows = [stale, short, edited, issue, valid]
  await appendSourceSnapshots(root, rows.map(source => ({ ...source, id: source.sourceHash })))
  const result = JSON.parse(execFileSync(process.execPath, [cli, "--inventory", root], { encoding: "utf8" }))
  assert.deepEqual(result.excluded, frozen.excluded)
  assert.equal(result.candidatesForLabeling, 2)
})

test("one labeling candidate per event, no arbitrary choice among conflicting witnesses", () => {
  const [a, b, c] = corpus().sources
  const edit = { ...b, repository: a.repository.toUpperCase(), eventId: a.eventId }
  for (const rows of [[a, edit, c, c], [c, c, edit, a]]) {
    const { eligible, excluded } = prAnnotationCandidates(rows)
    assert.deepEqual(eligible.map(row => row.sourceId), [c.id])
    assert.deepEqual(excluded.map(row => row.reason).sort(), ["conflictingVersions", "conflictingVersions", "duplicateEvent"])
  }
  const repeat = { ...a, capturedAt: "2026-01-01T00:00:20Z" }
  assert.equal(prAnnotationCandidates([a, repeat]).eligible.length, 1)
  const stale = { ...a, reviewedCommit: "e".repeat(40) }
  assert.equal(prAnnotationCandidates([a, stale]).eligible.length, 0)
  assert.equal(prAnnotationCandidates([a, { ...edit, eventHead: "unknown" }]).eligible.length, 1)
})
