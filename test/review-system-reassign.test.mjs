// spec 023 T024: system reassignment authority and canonical-actor contract.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { isReviewerChange } from "../src/brain_train/review/dispatch-attempt.mjs"
import { applyTransition } from "../src/brain_train/transitions.mjs"

describe("system reassignment transition authority (T024)", () => {
  it("accepts systemEvent for reassign authority only when the owner is unchanged", () => {
    const state = { status: "needs-review", owner: "owner", reviewer: "peer-a", prNumber: "" }
    const ok = {
      to: "needs-review",
      actor: "btrain-system",
      systemEvent: true,
      ownerChanged: false,
      reviewerIsPriorAuthor: false,
      distinctReviewer: true,
      prLinked: false,
      reviewerLabAllowed: true,
    }
    assert.equal(applyTransition(state, "handoff update --reassign", ok).row.id, "20")
    assert.throws(
      () => applyTransition(state, "handoff update --reassign", { ...ok, ownerChanged: true }),
      { name: "TransitionRejection", rowId: "L10" },
    )
  })
})

it("counts only a system attempt with an actual reviewer change for repair ownership", () => {
  const event = {
    type: "review-attempt", actor: "owner",
    before: { owner: "owner", reviewer: "prior" },
    after: { owner: "owner", reviewer: "next" },
    details: { by: "btrain-system", changesReviewer: true, reviewer: "next" },
  }
  assert.equal(isReviewerChange(event), true)
  for (const invalid of [
    { before: event.after }, { actor: "peer" },
    { details: { ...event.details, by: "other" } },
    { details: { ...event.details, changesReviewer: false } },
    { details: { ...event.details, reviewer: "other" } },
  ]) assert.equal(isReviewerChange({ ...event, ...invalid }), false)
})

it("denies a system reassignment outside a pending review", () => {
  for (const status of ["in-progress", "changes-requested"]) {
    assert.throws(() => applyTransition({ status, owner: "alice", reviewer: "bob" },
      "handoff update --reassign", {
        to: status, actor: "btrain-system", systemEvent: true, ownerChanged: false,
        distinctReviewer: true, reviewerLabAllowed: true,
      }), { rowId: "L10" })
  }
})
