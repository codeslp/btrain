import { test } from "node:test"
import assert from "node:assert/strict"
import { evidenceHash, inspectPromotion } from "./promotion.mjs"

// Invented records exercise the shape only. No real approval is issued.
function fixture(family = "handoff-evidence") {
  const pins = { family, questionVersion: "1", policyHash: "a".repeat(64), model: "example-1",
    codeRevision: "c".repeat(40), baseline: "manual", thresholds: { warning: 0.9 } }
  const evaluation = { id: "eval", repository: "example", pins, benchmark: "example-v1", datasetHash: "d".repeat(64),
    completed: 100, split: "test", provenance: "real", familyGate: "passed", metricsHash: "e".repeat(64),
    eligible: 100, decisions: 80, attempted: 100, failures: 0 }
  const registration = { id: "plan", at: 200, evaluationHash: evidenceHash(evaluation), privacyApproval: "privacy-1",
    days: 7, minimumCases: 30, minimumGain: 0.1, maxHarm: 0, maxFailureRate: 0.05 }
  const shadow = { id: "shadow", registrationHash: evidenceHash(registration), start: 300, end: 300 + 7 * 86400000,
    continuous: true, provenance: "live", eligible: 40, attempted: 40, failures: 2, harm: 0,
    baseline: 0.5, candidate: 0.75, adjudication: "labels-1", verdict: "pass" }
  const approval = { approver: "operator", at: 2000000000, shadowHash: evidenceHash(shadow), mode: "advisory",
    action: "warn", rollback: "off", trigger: "first harmful error" }
  return { version: 1, evaluation, registration, shadow, approval }
}

function inspect(record, overrides = {}) {
  const { evaluation, registration, shadow, approval } = record
  registration.evaluationHash = evidenceHash(evaluation)
  shadow.registrationHash = evidenceHash(registration)
  approval.shadowHash = evidenceHash(shadow)
  return inspectPromotion(record, {
    repository: "example", pins: evaluation.pins, now: 2100000000,
    registrationHash: evidenceHash(registration), approvalHash: evidenceHash(approval), ...overrides,
  })
}

test("an intact evidence chain grants no action", () => {
  const report = inspect(fixture())
  assert.equal(report.consistent, true)
  assert.equal(report.promotionAllowed, false)
  assert.equal(report.eligible, 40)
  assert.equal(report.gain, 0.25)
})

test("reject missing approvals, wrong scope, changed evidence and broken links", () => {
  for (const changes of [{ repository: "other" }, { pins: { ...fixture().evaluation.pins, model: "other" } },
    { now: 100 }, { registrationHash: "0".repeat(64) }, { approvalHash: "0".repeat(64) }]) {
    assert.throws(() => inspect(fixture(), changes))
  }
  const record = fixture()
  const trusted = { repository: "example", pins: record.evaluation.pins, now: 2100000000,
    registrationHash: evidenceHash(record.registration), approvalHash: evidenceHash(record.approval) }
  for (const key of ["evaluation", "registration", "shadow", "approval"]) {
    const copy = structuredClone(record)
    copy[key].at = 301
    assert.throws(() => inspectPromotion(copy, trusted))
  }
})

test("even rehashed records must meet all floors, chronology and rollback checks", () => {
  for (const [section, changes] of Object.entries({
    evaluation: [{ provenance: "synthetic" }, { familyGate: "failed" }, { split: "train" }, { decisions: 79 },
      { failures: 1 }, { decisions: 101 }, { datasetHash: "" }, { completed: 201 }],
    registration: [{ days: 6 }, { minimumCases: 29 }, { minimumCases: 41 }, { minimumGain: 0.26 },
      { privacyApproval: "" }, { maxFailureRate: 0.049 }, { at: 301 }],
    shadow: [{ continuous: false }, { provenance: "simulated" }, { adjudication: "" }, { harm: 1 },
      { end: 600 }, { attempted: 0 }, { failures: -1 }, { verdict: "pending" }, { candidate: NaN }],
    approval: [{ approver: "" }, { at: 350 }, { rollback: "assist" }, { trigger: "" }, { action: "" }],
  })) {
    for (const patch of changes) {
      const record = fixture()
      Object.assign(record[section], patch)
      assert.throws(() => inspect(record), section + " " + JSON.stringify(patch))
    }
  }
})

test("PR evidence needs fourteen days even with a seven-day record", () => {
  const record = fixture("pr-signal")
  assert.throws(() => inspect(record))
  record.registration.days = 14
  assert.throws(() => inspect(record))
  record.shadow.end += 7 * 86400000
  assert.equal(inspect(record).consistent, true)
})

test("PR runs enforce failure rate and case floors", () => {
  const record = fixture("pr-signal")
  record.registration.days = 14
  record.shadow.end += 7 * 86400000
  record.registration.minimumCases = 1
  assert.throws(() => inspect(record))
  record.registration.minimumCases = 30
  record.evaluation.failures = 1
  assert.throws(() => inspect(record))
})

test("require live call volume for the eligible cohort", () => {
  const record = fixture()
  record.shadow.attempted = 1
  record.shadow.failures = 0
  assert.throws(() => inspect(record))
})

test("compare the registered gain at the exact decimal boundary", () => {
  const record = fixture()
  record.shadow.candidate = 0.6
  assert.equal(inspect(record).gain, 0.1)
  record.shadow.candidate = 0.5999999999999999
  assert.throws(() => inspect(record))
})
