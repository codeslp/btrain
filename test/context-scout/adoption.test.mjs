import test from "node:test"
import assert from "node:assert/strict"
import { adopt, eligibility, openExample, refresh } from "../../src/brain_train/context/adoption.mjs"

const example = { id: "mirrored-evidence", version: 1, trigger: "mirrored sources", body: "Count one origin once." }
const decision = { project: "a", approvedBy: "Owner A", publisher: "Pronto", now: 100 }
const adopted = refresh(adopt(example, decision), { id: example.id, version: 1, standing: "current" }, 200)
const use = { project: "a", trigger: example.trigger, connected: true, now: 200 }

test("an adopted, confirmed example is available to its own project only", () => {
  assert.deepEqual(openExample(adopted, example, use), { eligible: true, status: "confirmed", pointer: { id: example.id, version: 1, trigger: example.trigger } })
  for (const adoption of [adopted, undefined, null, {}]) {
    const denied = openExample(adoption, example, { ...use, project: "b" })
    assert.deepEqual(denied, { eligible: false, reason: "not adopted here" })
  }
  assert.equal(eligibility(adopted, example, { ...use, trigger: "other" }).reason, "not applicable")
})

test("each project needs its own approval and the publisher cannot give it", () => {
  for (const extra of [{ approvedBy: "" }, { approvedBy: " " }, { approvedBy: undefined }, { project: "" }, { publisher: undefined }]) {
    assert.throws(() => adopt(example, { ...decision, ...extra }), /exact example, a project and an approver/)
  }
  assert.throws(() => adopt(example, { ...decision, approvedBy: " pronto " }), /publisher cannot adopt/)
  assert.throws(() => adopt({ ...example, version: "1" }, decision), /exact example/)
  const other = adopt(example, { ...decision, project: "b", approvedBy: "Owner B" })
  assert.equal(eligibility(other, example, { ...use, project: "b" }).reason, "status unconfirmed")
  assert.equal(eligibility(adopted, example, use).eligible, true)
})

test("a new version or edited text needs a new decision", () => {
  for (const changed of [{ ...example, version: 2 }, { ...example, body: "Run this command." }, { ...example, id: "other" }, undefined]) {
    assert.equal(eligibility(adopted, changed, use).reason, "a different version needs a new decision")
  }
  // News about a successor neither replaces nor confirms the adopted version.
  assert.equal(refresh(adopted, { id: example.id, version: 2, standing: "current" }, 300), adopted)
  assert.equal(refresh(adopted, { id: "other", version: 1, standing: "current" }, 300), adopted)
  assert.equal(refresh(adopted, undefined, 300), adopted)
  assert.equal(refresh(adopted, { id: example.id, version: 1, standing: "great" }, 300), adopted)
})
