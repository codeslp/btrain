// spec 002 "The evidenced reviewer-outage fallback" in the lane/lock model
// (contract row 21, LaneLock FallbackResolve). These checks run in the
// default suite, like the FR-18 ones; the opt-in harness drives the same
// transition against the real entry points, and cannot do so yet (see the
// end of this file).
//
// The fallback is the owner's entry to ready-for-pr when every configured
// reviewer's own provider quota evidence is current. It is not an approval:
// it records the fallback instead, and any later workflow event clears that
// record, so no round reads a stale local decision.

import { test } from "node:test"
import assert from "node:assert/strict"

import { LaneLockModel } from "./lane-lock-model.mjs"

function reviewLane({ mode = "contract", prFlowEnabled = true } = {}) {
  const model = new LaneLockModel({
    lanes: ["x", "y"],
    agents: ["alpha", "beta", "gamma"],
    prFlowEnabled,
    mode,
  })
  assert.equal(model.claim({ lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] }).ok, true)
  assert.equal(model.update({ lane: "x", actor: "alpha", status: "needs-review" }).ok, true)
  return model
}

const fallback = (model, extra = {}) =>
  model.fallbackResolve({ lane: "x", actor: "alpha", evidenceCurrent: true, ...extra })

test("row 21: the owner's evidenced fallback admits the lane to ready-for-pr and retains locks", () => {
  const model = reviewLane()
  assert.deepEqual(fallback(model), { ok: true })
  const lane = model.lane("x")
  assert.equal(lane.status, "ready-for-pr")
  assert.equal(lane.lastActor, "alpha")
  assert.deepEqual(lane.lockedFiles, ["src/a/"])
  assert.deepEqual(model.registryPaths("x"), ["src/a/"])
  assert.deepEqual(model.invariantViolations(), [])
})

test("row 21: the fallback record is not a peer approval", () => {
  const model = reviewLane()
  assert.equal(fallback(model).ok, true)
  assert.equal(model.lane("x").fallbackAdmitted, true)

  // A peer who runs later approves for real, so the fallback has nothing
  // left to stand in for (LaneLock PeerResolve). The same clearance follows
  // bot feedback (PrFeedback) and the owner's own status updates.
  assert.equal(model.update({ lane: "x", actor: "alpha", status: "pr-review", pr: "7" }).ok, true)
  assert.equal(model.lane("x").fallbackAdmitted, false)

  const second = reviewLane()
  assert.equal(fallback(second).ok, true)
  assert.equal(second.update({ lane: "x", actor: "alpha", status: "pr-review", pr: "7" }).ok, true)
  assert.equal(second.prOutcome({ lane: "x", outcome: "feedback", pr: "7" }).ok, true)
  assert.equal(second.lane("x").fallbackAdmitted, false)
})

test("row 21: a fresh claim starts with no fallback record", () => {
  const model = reviewLane()
  assert.equal(fallback(model).ok, true)
  // A ready-for-pr lane terminates through its PR outcome, not a plain
  // resolve, so the lane leaves the PR flow by closure.
  assert.equal(model.prOutcome({ lane: "x", outcome: "closed", pr: "7" }).ok, true)
  assert.equal(model.claim({ lane: "x", owner: "alpha", reviewer: "beta", files: ["src/a/"] }).ok, true)
  assert.equal(model.lane("x").fallbackAdmitted, false)
})

test("row 21 guards: evidence, owner, needs-review, PR flow, and coverage", () => {
  // No evidence is the default answer, so an unevidenced request is refused.
  assert.equal(fallback(reviewLane(), { evidenceCurrent: undefined }).reason, "fallback-requires-current-evidence")
  assert.equal(fallback(reviewLane(), { evidenceCurrent: false }).reason, "fallback-requires-current-evidence")
  // "truthy" is not evidence either: the guard reads the fold, not a hint.
  assert.equal(fallback(reviewLane(), { evidenceCurrent: "yes" }).reason, "fallback-requires-current-evidence")

  // The reviewer cannot admit the lane on the fallback: an available peer
  // approves through row 4, and this entry exists for an absent one.
  assert.equal(fallback(reviewLane(), { actor: "beta" }).reason, "fallback-requires-owner")
  assert.equal(fallback(reviewLane(), { actor: "gamma" }).reason, "fallback-requires-owner")

  // Only from needs-review: nothing else is a review awaiting a peer.
  const inProgress = reviewLane()
  assert.equal(inProgress.requestChanges({ lane: "x", actor: "beta" }).ok, true)
  assert.equal(fallback(inProgress).reason, "fallback-from-invalid-status")
  const linked = reviewLane()
  assert.equal(fallback(linked).ok, true)
  assert.equal(fallback(linked).reason, "fallback-from-invalid-status")

  // The fallback stands in for a peer review, which exists only in PR flow.
  assert.equal(fallback(reviewLane({ prFlowEnabled: false })).reason, "fallback-requires-pr-flow")

  // spec 002 Force-release override: lost coverage is the owner's to resync
  // first, exactly as it is for the reviewer's approval.
  const uncovered = reviewLane()
  assert.equal(uncovered.dropRegistry({ lane: "x" }).ok, true)
  assert.equal(fallback(uncovered).reason, "fallback-requires-covered-lane")
})

// Pending integration, named so a reviewer sees the gap: core.mjs does not
// pass `localReviewFallbackCurrent` into the transition gate yet (lane d
// holds core.mjs and cli.mjs), so row 21 never matches and the real
// `handoff update --status ready-for-pr` is refused for every actor. The
// implementation mirror refuses with it, and the harness therefore ships no
// generated FallbackResolve command: one would make the model accept a
// transition the implementation rejects, which is a hard divergence, not a
// ledgered candidate. Both land with the core integration.
test("row 21: the implementation mirror refuses the fallback until core.mjs passes the evidence", () => {
  const model = reviewLane({ mode: "implementation" })
  assert.deepEqual(fallback(model), { ok: false, reason: "fallback-not-integrated" })
  assert.equal(model.lane("x").status, "needs-review")
})
