import { test } from "node:test"
import assert from "node:assert/strict"
import { LaneLockModel } from "./lane-lock-model.mjs"

for (const mode of ["contract", "implementation"]) {
  test(mode + " system reassignment preserves the owner and every field outside the reviewer and responsible actor", () => {
    const model = new LaneLockModel({ lanes: ["x"], agents: ["alpha", "beta", "gamma"], mode })
    const lane = "x"
    const state = model.lane(lane)
    const replace = reviewer => model.systemReassign({ lane, reviewer })
    assert.ok(model.claim({ lane, owner: "alpha", reviewer: "beta", files: ["a/"] }).ok)
    assert.equal(replace("gamma").ok, false)
    assert.ok(model.update({ lane, actor: "alpha", status: "needs-review" }).ok)
    const before = structuredClone(state)
    for (const invalid of ["", "unknown", "alpha", "beta"]) assert.equal(replace(invalid).ok, false)
    assert.deepEqual(state, before)
    assert.ok(replace("gamma").ok)
    assert.deepEqual(state, { ...before, reviewer: "gamma", lastActor: "alpha" })
    assert.deepEqual(model.registryPaths(lane), before.lockedFiles)
    state.prNumber = "17"
    assert.equal(replace("beta").ok, false)
    state.prNumber = ""
    assert.ok(model.reassign({ lane, actor: "alpha", owner: "beta" }).ok)
    assert.equal(replace("alpha").ok, false)
    assert.equal(state.reviewer, "gamma")
    assert.equal(state.owner, "beta")
  })
}
