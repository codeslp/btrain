import test from "node:test"
import assert from "node:assert/strict"
import { classifyWorkflowEvent } from "../src/brain_train/slack/events.mjs"
import { renderReply, buildCardFields } from "../src/brain_train/slack/render.mjs"

test("render the review display without changing the stored status", () => {
  for (const display of ["in-review", "confirming-fix"]) {
    const lane = { status: "needs-review", review: { display, tier: "other-lab" } }
    assert.equal(buildCardFields(lane).status, display)
    assert.equal(lane.status, "needs-review")
  }
})
test("a review reply includes no free-form attempt metadata or raw findings", () => {
  const classified = classifyWorkflowEvent({ type: "late-review", actor: "beta", details: {
    verdict: "request-changes", summary: "<!channel> secret", head: "private" } })
  const line = renderReply(classified)
  assert.match(line, /beta/)
  assert.match(line, /request-changes/)
  assert.doesNotMatch(line, /secret|channel|private/)
})
