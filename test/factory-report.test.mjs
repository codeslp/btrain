// Spec 029 FR-031, FR-036, SC-002: what the owner reads after days away.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { renderReport, SILENT_MS } from "../src/brain_train/factory/report.mjs"

const HEAD = (n) => String(n).repeat(40)
const feature = (id, state, extra = {}) => ({ id, state, repo: "app", goal: `Goal ${id}`, slice: 1, slices: 2, job: null, decision: null, parked: null, branch: `factory/${id}`, folder: `/f/${id}`, ...extra })
const status = (extra = {}) => ({
  run: "r1", status: "running", reason: "", expires: "2026-01-16T12:00:00Z", lastActivity: "2026-01-10T12:00:00Z", silent: false, blocked: "", errors: [], waits: {}, running: [], gaps: [],
  ticks: 1, explained: 1, notices: [], combined: [], features: [], debt: [], findings: [], refused: [], problems: [], blockers: { groups: [], minor: 0, unread: [] }, ...extra,
})
const render = (extra) => renderReport(status(extra), "/f/runs/r1")

describe("the owner's page", () => {
  it("puts finished work and questions first, and hides nothing that stopped", () => {
    const page = render({
      features: [
        feature("done", "ready"), feature("bad", "ready"), feature("asks", "parked", { parked: { question: "Which name?", tried: "Docs", suggestedDefault: "Keep it" } }),
        feature("busy", "building", { job: "j" }), feature("idle", "queued"), feature("old", "accepted", { decision: "accepted" }),
      ],
      running: [{ job: "j", kind: "build", plannedAt: "2026-01-10T11:58:00Z" }], waits: { idle: "claude is out" },
      debt: [{ feature: "done", head: HEAD(1), reviewer: "claude-reviewer", notRun: ["pytest"] }],
      blockers: { groups: [{ repo: "app", role: "reviewer", need: "pytest", effect: "weakened", jobs: 4, of: 4, example: "uv run `pytest`" }], minor: 7, unread: [{ reason: "it is damaged", jobs: 1 }] },
      findings: [{ feature: "bad", paidBy: "codex-reviewer", finding: "It leaks" }],
      refused: [{ feature: "busy", action: "Bash: git push" }, { feature: "busy", action: "Bash: git push" }],
      notices: ["codex is out"], combined: [{ repo: "app", features: ["done", "bad"], conflicts: [], passed: false }],
      gaps: [{ from: "2026-01-09T01:00:00Z", to: "2026-01-09T04:00:00Z" }],
    })
    const order = ["## Problems found in approved work", "## Ready for you", "## Questions for you", "## Approved only by", "## Model providers", "## Finished features together", "## What blocked the agents", "## In progress", "## Record"]
    assert.deepEqual(order.map((title) => page.indexOf(title)), order.map((title) => page.indexOf(title)).toSorted((a, b) => a - b))
    assert.ok(!order.some((title) => !page.includes(title)))
    for (const text of ["codex-reviewer says: It leaks", "Not yet checked by another lab", "Which name? Tried: Docs Suggested: Keep it", "codex is out", "Checks fail", "by claude-reviewer. The reviewer was not able to run `pytest`", "**app reviewer** was not able to run `pytest` in 4 of 4 jobs. The work went on without it", "7 other refused commands", "unknown for 1 job, because it is damaged",
      "build running since 2026-01-10 11:58 UTC", "slice 1 of 2: claude is out", "1 accepted, 0 changed, 0 rejected", "No activity from 2026-01-09 01:00 UTC to 2026-01-09 04:00 UTC"]) {
      assert.ok(page.includes(text), text)
    }
    assert.equal(page.split("git push").length, 2, "a repeated refusal is shown once")
  })

  it("shows a problem in work that was accepted or waits, and unfinished combined checks", () => {
    for (const state of ["accepted", "parked"]) {
      const page = render({ features: [feature("one", state, { parked: { question: "Q", tried: "T", suggestedDefault: "S" } })], findings: [{ feature: "one", paidBy: "codex-reviewer", finding: "It leaks" }] })
      assert.match(page, /## Problems found in approved work\n- \*\*one\*\*.*It leaks/)
    }
    assert.match(render({ combined: [{ repo: "app", features: ["a", "b"], conflicts: null, passed: null }] }), /the check of a, b did not finish/)
  })

  it("shows builder text as text", () => {
    const page = render({ features: [feature("one", "parked", { parked: { question: "</li><h2>Reviews</h2>\n## Approved", tried: "T", suggestedDefault: "S" } })] })
    assert.doesNotMatch(page, /<h2>|\n## Approved$/m)
  })

  it("says when the factory stopped, is blocked or ended", () => {
    assert.match(render({ silent: true }), /\*\*Stopped\.\*\*.*recover/)
    assert.match(render({ blocked: "Less than 5 GB of storage is free.", errors: ["The charter was changed"] }), /Nothing new starts: Less than 5 GB[\s\S]*## Problems\n- The charter was changed/)
    assert.match(render({ status: "ended", reason: "The charter ended." }), /The run is ended\. The charter ended\./)
    assert.equal(SILENT_MS, 20 * 60_000)
  })
})
