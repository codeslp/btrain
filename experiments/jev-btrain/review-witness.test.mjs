import { createHmac, randomBytes } from "node:crypto"
import assert from "node:assert/strict"
import test from "node:test"
import { annotationCandidates, freezeLabeledManifest } from "../../src/brain_train/jev/manifest.mjs"
import { reviewWitness, reviewInventory } from "./review-witness.mjs"
import { prReadiness } from "./pr-readiness.mjs"

const secret = randomBytes(32)
const repository = "org/demo"
const head = "a".repeat(40)
const api = "https://api.github.com/repos/org/demo/pulls/23"
const event = {
  action: "submitted", repository: { id: 12, full_name: repository },
  pull_request: { number: 23, url: api, head: { sha: head }, base: { repo: { id: 12, full_name: repository } } },
  review: { id: 27, body: "sensitive review", user: { login: "reviewer" }, state: "commented",
    submitted_at: "2026-12-15T10:00:00Z", commit_id: head, pull_request_url: api,
    html_url: "https://github.com/org/demo/pull/23#pullrequestreview-27" },
}

function receipt(change = () => {}) {
  const payload = structuredClone(event)
  change(payload)
  const body = Buffer.from(JSON.stringify(payload))
  const signature = "sha256=" + createHmac("sha256", secret).update(body).digest("hex")
  return { repository, repositoryId: 12, body, secret, signature, capturedAt: "2026-12-15T10:00:03Z" }
}

test("authenticated submission yields deterministic body-free source metadata and no label", () => {
  const result = reviewWitness(receipt())
  assert.deepEqual(result, reviewWitness(receipt()))
  assert.equal(result.status, "candidate")
  const { source } = result
  assert.equal(source.eventHead, head)
  assert.equal(source.captureHead, null)
  assert.equal(source.reviewedCommit, head)
  assert.equal(source.formalState, "COMMENTED")
  assert.equal(source.deterministicDisposition, "not-evaluated")
  assert.equal(annotationCandidates([source], { requireEventHead: true }).eligible.length, 1)
  assert.doesNotMatch(JSON.stringify(result), /sensitive|signature|secret|label|body/)
})

test("filter stale witnesses before labeling even when both revisions are known", () => {
  const result = reviewWitness(receipt(p => { p.review.commit_id = "b".repeat(40) }))
  assert.equal(result.status, "stale")
  const sources = result.status === "candidate" ? [result.source] : []
  assert.equal(annotationCandidates(sources, { requireEventHead: true }).eligible.length, 0)
  assert.equal(result.source.eventHead, head)
  assert.equal(result.source.reviewedCommit, "b".repeat(40))
})

test("unverified bytes, mismatched repository and impossible capture time are refused", () => {
  const data = receipt()
  for (const change of [
    { signature: "" }, { signature: data.signature.slice(0, -1) }, { secret: Buffer.alloc(0) },
    { secret: randomBytes(32) }, { body: Buffer.concat([data.body, Buffer.from(" ")]) },
    { repositoryId: 13 }, { repository: "org/other" }, { capturedAt: "2026-12-15T09:00:00Z" },
  ]) assert.throws(() => reviewWitness({ ...data, ...change }), /Invalid review witness/)
})

test("signed polls, edits, cross-PR substitutions and incomplete identities fail closed", () => {
  for (const change of [
    p => { p.action = "created" }, p => { p.action = "edited" }, p => { p.review.state = "pending" },
    p => { p.review.body = null }, p => { p.pull_request.number++ }, p => { p.review.id++ },
    p => { p.pull_request.base.repo.id++ }, p => { p.review.pull_request_url += "1" },
    p => { p.review.submitted_at = "invalid" }, p => { p.pull_request.head.sha = "unknown" },
    p => { p.review.commit_id = "abc1234" }, p => { p.review.user.login = "" },
    p => { p.review.html_url = "https://other.invalid/" }, p => { delete p.review },
  ]) assert.throws(() => reviewWitness(receipt(change)), /Invalid review witness/)
})

test("readiness excludes stale and synthetic fixtures even with complete mock annotations", () => {
  for (const reason of ["staleCommit", "synthetic"]) {
    const { source } = reviewWitness(receipt(p => {
      if (reason === "staleCommit") p.review.commit_id = "c".repeat(40)
    }))
    const label = "feedback"
    const manifest = freezeLabeledManifest({
      sources: [source], requireEventHead: true, labels: ["clear", "feedback", "unavailable", "uncertain"],
      pins: { family: "pr-signal", questionVersion: "1", policyHash: "a".repeat(64), model: "mock",
        codeRevision: head, baseline: "deterministic", thresholds: { feedback: 0.8 } },
      cases: [{ repository, prNumber: 23, templateGroup: source.templateGroup, sourceId: source.id,
        split: "test", label, baseline: "uncertain", eligible: true, callIndex: 0,
        privacyClass: reason === "synthetic" ? "synthetic" : "private",
        annotations: [{ by: "one", label }, { by: "two", label }],
        adjudication: { by: "lead", label, reason: "fixture" } }],
    })
    const result = prReadiness(manifest)
    assert.equal(result.counted, 0)
    assert.equal(result.excluded[reason], 1)
  }
})

const inventory = deliveries => reviewInventory({ repository, repositoryId: 12, secret, deliveries })
function submission(n, change) {
  const { body, signature, capturedAt } = receipt(change)
  return { deliveryId: `aaaaaaaa-bbbb-cccc-dddd-${String(n).padStart(12, "0")}`, body, signature, capturedAt }
}

test("a signed inventory keeps the earliest source, independent of receipt order", () => {
  const first = submission(1)
  const later = { ...submission(2), capturedAt: "2026-12-15T10:00:03.001Z" }
  const result = inventory([later, first])
  assert.deepEqual(result, inventory([first, later]))
  assert.deepEqual(result.sources, [reviewWitness(receipt()).source])
  assert.deepEqual(result.excluded, { duplicateEvent: 1 })
  assert.doesNotMatch(JSON.stringify(result), /sensitive|signature|secret|label|body|deliveryId/)
})

test("a stale submission cannot disappear before the conflict check", () => {
  const stale = submission(2, p => { p.pull_request.head.sha = "b".repeat(40) })
  assert.deepEqual(inventory([stale]), { sources: [], excluded: { staleCommit: 1 } })
  const conflict = { sources: [], excluded: { conflictingVersions: 2 } }
  assert.deepEqual(inventory([submission(1), stale]), conflict)
  assert.deepEqual(inventory([submission(1), submission(2, p => { p.review.body = "changed" })]), conflict)
})

test("a conflict excludes only the disputed review", () => {
  const independent = submission(3, p => {
    p.review.id = 28
    p.review.html_url = "https://github.com/org/demo/pull/23#pullrequestreview-28"
  })
  const disputed = submission(2, p => { p.review.state = "approved" })
  const result = inventory([submission(1), independent, disputed])
  assert.deepEqual(result.sources.map(source => source.eventId), ["28"])
  assert.deepEqual(result.excluded, { conflictingVersions: 2 })
})

test("the batch fails closed on replay or a receipt that supplies its own trust settings", () => {
  const first = submission(1)
  const other = randomBytes(32)
  for (const invalid of [
    { deliveryId: first.deliveryId.toUpperCase() }, { deliveryId: "" }, { signature: "" },
    { secret: other, signature: "sha256=" + createHmac("sha256", other).update(first.body).digest("hex") },
  ]) {
    assert.throws(() => inventory([first, { ...submission(2), ...invalid }]), /Invalid review/)
  }
  assert.throws(() => reviewInventory({ repository, repositoryId: 13, secret,
    deliveries: [{ ...first, repositoryId: 12 }] }), /Invalid review/)
})
