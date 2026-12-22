import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { codexPeerVerdictArgs, dispatchPromptFor } from "../src/brain_train/local_review.mjs"
import { reviewedHeadFlag, verdictIntentProblem } from "../src/brain_train/review/verdict-intent.mjs"

const head = "7414e8ca691eaf2f0abfea485596d8bf642ac511"
const check = (options, extra = {}) => verdictIntentProblem({ subcommand: "resolve", laneId: "j", reviewHead: head, options, ...extra })

describe("verdict intent", () => {
  // The verdicts btrain recorded from commands that were only tests.
  for (const [subcommand, summary] of [["resolve", "scope probe"], ["request-changes", "probe two"], ["request-changes", "probe2"]]) {
    it(`records nothing for ${subcommand} "${summary}"`, () => {
      const problem = check({ summary }, { subcommand })
      assert.equal(problem.message, "No verdict was recorded.")
      assert.match(problem.fix, new RegExp(`handoff ${subcommand} --lane j --reviewed-head ${head}`))
    })
  }

  it("records nothing without a summary, even with the head", () => {
    for (const summary of [undefined, true, "", "  "]) {
      assert.match(check({ summary, "reviewed-head": head }).reason, /no --summary/)
    }
  })

  it("refuses another head, a bare flag and a prefix too short to identify one", () => {
    for (const named of ["f59a89985a5e", true, "", "7414", `${head}0`]) {
      assert.match(check({ summary: "Approve.", "reviewed-head": named }).reason, /reviewed-head/)
    }
  })

  it("accepts a summary with the full head or a prefix, in either case", () => {
    for (const named of [head, head.slice(0, 12), head.toUpperCase()]) {
      assert.equal(check({ summary: "Approve.", "reviewed-head": named }), null)
    }
  })

  it("asks only for a summary when the lane has no pinned head", () => {
    assert.equal(check({ summary: "Approve." }, { reviewHead: "" }), null)
    assert.equal(reviewedHeadFlag(""), "")
    assert.doesNotMatch(check({}, { reviewHead: "" }).fix, /reviewed-head/)
  })
})

describe("verdict instructions", () => {
  const base = "2762056e5367bfdad1466e7711c990c3920d770d"

  it("tells a dispatched reviewer the complete commands and that a test counts", () => {
    const prompt = dispatchPromptFor("bth", { laneId: "j", status: "needs-review", reviewHead: head, reviewBase: base })
    assert.ok(prompt.includes(`btrain handoff resolve --lane j --reviewed-head ${head} --summary`))
    assert.ok(prompt.includes(`btrain handoff request-changes --lane j --reviewed-head ${head} --reason-code`))
    assert.match(prompt, /never run either to test it/)
  })

  it("names the head for a verdict given as a final JSON answer", () => {
    const events = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"verdict":"resolve","summary":"Approve."}' } })
    const args = codexPeerVerdictArgs(events, { reviewHead: head })
    assert.deepEqual(args, ["handoff", "resolve", "--summary", "Approve.", "--reviewed-head", head])
    assert.equal(check({ summary: args[3], "reviewed-head": args[5] }), null)
  })
})
