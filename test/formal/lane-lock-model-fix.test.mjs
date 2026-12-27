import assert from "node:assert/strict"
import test from "node:test"
import { LaneLockModel } from "./lane-lock-model.mjs"

const lane = "a"
const files = ["lib/"]
const owner = { lane, actor: "writer" }
const reviewer = { lane, actor: "peer", fixAllowed: true }

for (const mode of ["contract", "implementation"]) {
  function pending(prFlowEnabled = true) {
    const model = new LaneLockModel({ mode, lanes: [lane], agents: ["writer", "peer", "other"], prFlowEnabled })
    assert.ok(model.claim({ lane, owner: "writer", reviewer: "peer", files }).ok)
    assert.equal(model.amendFix({ ...owner, commitAfterFixHead: true }).ok, false)
    assert.ok(model.update({ ...owner, status: "needs-review" }).ok)
    assert.equal(model.reviewerFix({ ...owner, fixAllowed: true }).ok, false)
    assert.equal(model.reviewerFix({ ...reviewer, fixAllowed: false }).ok, false)
    assert.equal(model.update({ ...reviewer, status: "fix-confirmation" }).ok, false)
    assert.ok(model.reviewerFix(reviewer).ok)
    assert.deepEqual(model.invariantViolations(), [])
    return model
  }

  test(mode + " only owner confirmation preserves the reviewer’s approval for PR flow", () => {
    const m = pending()
    for (const status of ["in-progress", "needs-review", "repair-needed", "fix-confirmation", "ready-for-pr", "pr-review"]) {
      assert.equal(m.update({ ...owner, status }).ok, false)
    }
    assert.equal(m.reassign({ ...owner, reviewer: "other" }).ok, false)
    assert.equal(m.confirmFix(reviewer).ok, false)
    assert.equal(m.resolve({ ...reviewer, final: true }).ok, false)
    assert.equal(m.prOutcome({ lane, pr: 9, outcome: "merged" }).ok, false)
    assert.equal(m.fallbackResolve({ ...owner, evidenceCurrent: true }).ok, false)
    assert.equal(m.amendFix({ ...reviewer, commitAfterFixHead: true }).ok, false)
    assert.equal(m.amendFix(owner).ok, false)
    assert.ok(m.confirmFix(owner).ok)
    assert.equal(m.lane(lane).status, "ready-for-pr")
    assert.equal(m.lane(lane).fixApprover, "peer")
    assert.equal(m.lane(lane).localApproved, true)
    assert.deepEqual(m.registryPaths(lane), files)
  })

  test(mode + " coverage loss waits for resync, then confirmation can release local locks", () => {
    const m = pending(false)
    m.dropRegistry({ lane })
    m.doctorRepair()
    assert.equal(m.lane(lane).status, "fix-confirmation")
    assert.equal(m.confirmFix(owner).ok, false)
    assert.ok(m.rescope({ ...owner, files }).ok)
    assert.ok(m.confirmFix(owner).ok)
    assert.equal(m.lane(lane).status, "resolved")
    assert.deepEqual(m.registryPaths(lane), [])
  })

  test(mode + " amendment clears approval but retains prior fix authors across reassignment", () => {
    const m = pending()
    assert.ok(m.amendFix({ ...owner, commitAfterFixHead: true }).ok)
    assert.equal(m.lane(lane).localApproved, false)
    assert.equal(m.lane(lane).fixApprover, "")
    assert.deepEqual(m.lane(lane).authors, ["writer"])
    assert.ok(m.reassign({ ...owner, owner: "peer", reviewer: "other" }).ok)
    assert.ok(m.reviewerFix({ lane, actor: "other", fixAllowed: true }).ok)
    assert.deepEqual(m.lane(lane).fixAuthors, ["peer", "other"])
    assert.deepEqual(m.invariantViolations(), [])
    assert.equal(m.confirmFix(reviewer).ok, false)
    assert.equal(m.amendFix(reviewer).ok, false)
    assert.ok(m.amendFix({ ...reviewer, commitAfterFixHead: true }).ok)
    assert.equal(m.lane(lane).status, "needs-review")
    assert.equal(m.lane(lane).localApproved, false)
    assert.equal(m.lane(lane).reviewer, "other")
    assert.ok(m.resolve({ lane, actor: "other" }).ok)
    assert.equal(m.lane(lane).status, "ready-for-pr")
  })
}
