import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { getPrFlowConfig } from "../src/brain_train/core.mjs"
import { classifyPrReviewState } from "../src/brain_train/pr-flow.mjs"

// spec 017 OQ-1 Option A: the operator edits [pr_flow].required_bots by hand.
// An explicit empty list is that edit taken to its end: no GitHub bot gates
// the merge. Only a missing key falls back to the default bots.
describe("[pr_flow].required_bots", () => {
  it("requires no bot when the list is explicitly empty", () => {
    const flow = getPrFlowConfig({ pr_flow: { enabled: true, required_bots: [] } })
    assert.deepEqual(flow.requiredBots, [])
    assert.deepEqual(flow.bots, {})
  })

  it("keeps the default bots when the key is missing", () => {
    const flow = getPrFlowConfig({ pr_flow: { enabled: true } })
    assert.deepEqual(flow.requiredBots, ["codex", "unblocked"])
  })

  it("lets an open PR reach ready-to-merge with no required bot", () => {
    const status = classifyPrReviewState({
      pr: { number: 7, state: "OPEN", headRefOid: "a".repeat(40) },
      rawComments: {},
      prFlowConfig: { requiredBots: [], bots: {}, outside: [] },
    })
    assert.equal(status.overall, "ready-to-merge")
  })
})
