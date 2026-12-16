import test from "node:test"
import assert from "node:assert/strict"
import { reviewPilot } from "../scripts/review-pilot-report.mjs"

const start = Date.UTC(2026, 9, 1)
const end = start + 14 * 86400000
const event = (type, offset, details = {}) => ({ type, recordedAt: new Date(start + offset).toISOString(), details })
const claim = { ...event("claim", -10), after: { owner: "writer" } }
const needs = { ...event("update", 0), before: { status: "in-progress" }, after: { status: "needs-review" } }
const attempt = (attemptId, tier) => event("review-attempt", 2, { attemptId, tier, reviewer: "peer" })
const fix = event("fix-applied", 8, { attemptId: "a", fixHead: "head" })
const confirm = how => ({ ...event("fix-confirmed", 10, { fixHead: "head", how }), actor: "writer" })

test("counts reused claims separately and ignores superseded verdicts and PR cleanup", () => {
  const log = [claim, needs, attempt("old", "other-lab"), attempt("a", "same-lab"),
    event("resolve", 4, { attemptId: "old" }), fix, confirm("amend"), confirm("amend"),
    attempt("next", "other-lab"), event("resolve", 20, { attemptId: "next" }), event("resolve", 30),
    claim, needs, attempt("b", "other-lab"), event("request-changes", 40, { attemptId: "b" }),
    claim, needs, attempt("pending", "other-lab")]
  const result = reviewPilot([log], start, end)
  assert.equal(result.claims, 3)
  assert.equal(result.withoutBoundVerdict, 1)
  assert.deepEqual(result.firstVerdictMs, [8, 40])
  assert.deepEqual(result.reviewedClaimsByTier, { "other-lab": 1, "same-lab": 0.5 })
  assert.equal(result.verdicts, 3)
  assert.equal(result.closedByConfirmedFix, 0)
  assert.equal(result.ownerAmendmentRate, 1)
})

test("matches a confirmation once by owner and head and separates pending fixes", () => {
  const base = [claim, needs, attempt("a", "other-lab"), fix]
  const other = { ...confirm("amend"), actor: "peer" }
  const stale = { ...confirm("amend"), details: { fixHead: "old", how: "amend" } }
  const result = reviewPilot([[...base, other, stale, confirm("confirm-fix")], base], start, end)
  assert.equal(result.closedByConfirmedFix, 0.5)
  assert.equal(result.pendingFixes, 1)
  assert.equal(result.ownerAmendmentRate, 0)
})

test("exposes partial coverage and rejects invalid dates or damaged events", () => {
  const log = [claim, needs, attempt("a", "other-lab"), fix]
  const result = reviewPilot([log], start, start + 6)
  assert.equal(result.windowElapsed, false)
  assert.equal(result.closedByConfirmedFix, null)
  assert.equal(result.ownerAmendmentRate, null)
  assert.equal(result.reviewedClaimsByTier["same-lab"], null)
  assert.throws(() => reviewPilot([], NaN, end))
  assert.throws(() => reviewPilot([[{}]], start, end))
  assert.equal(reviewPilot([log], start + 1, end).claims, 0)
  assert.equal(reviewPilot([log], start - (end - start), end).claims, 0)
})

test("a verdict before the first review transition cannot be attributed to a later review", () => {
  const log = [claim, attempt("before", "same-lab"), event("resolve", 5, { attemptId: "before" }),
    { ...needs, recordedAt: event("update", 6).recordedAt }, attempt("a", "other-lab"), fix, confirm("confirm-fix")]
  const result = reviewPilot([log], start, end)
  assert.equal(result.verdicts, 1)
  assert.deepEqual(result.firstVerdictMs, [2])
  assert.equal(result.closedByConfirmedFix, 1)
})

test("duplicate and stale fixes cannot hide confirmation, a new bound fix can", () => {
  const base = [claim, needs, attempt("a", "other-lab"), fix]
  const stale = event("fix-applied", 9, { attemptId: "old", fixHead: "old" })
  const answered = reviewPilot([[...base, fix, stale, confirm("amend")]], start, end)
  assert.equal(answered.pendingFixes, 0)
  assert.equal(answered.ownerAmendmentRate, 1)
  const next = event("fix-applied", 9, { attemptId: "b", fixHead: "next" })
  const pending = reviewPilot([[...base, attempt("b", "same-lab"), next, confirm("amend")]], start, end)
  assert.equal(pending.pendingFixes, 2)
})

test("follow the enrolled cohort past day fourteen through the observation time", () => {
  const elapsed = end - start + 100
  const log = [claim, needs, attempt("a", "other-lab"), event("resolve", elapsed, { attemptId: "a" })]
  assert.equal(reviewPilot([log], start, end).withoutBoundVerdict, 1)
  const later = reviewPilot([log], start, end + 100)
  assert.deepEqual(later.firstVerdictMs, [elapsed])
  assert.equal(later.withoutBoundVerdict, 0)
})

test("owner identity ignores case and surrounding space but never matches blank actors", () => {
  const log = (owner, actor) => [{ ...claim, after: { owner } }, needs, attempt("a", "other-lab"),
    fix, { ...confirm("amend"), actor }]
  assert.equal(reviewPilot([log(" Writer ", "WRITER")], start, end).ownerAmendmentRate, 1)
  assert.equal(reviewPilot([log(" ", " ")], start, end).pendingFixes, 1)
})
