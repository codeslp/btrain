import test from "node:test"
import assert from "node:assert/strict"
import { classifyPrReviewState, formatPrStatusSummary } from "../src/brain_train/pr-flow.mjs"
import { collectReviewDoctorFindings } from "../src/brain_train/review/doctor.mjs"

import { nextBotAction, routeBots } from "../src/brain_train/review/bot-routing.mjs"

const head = "a".repeat(40)
const pr = { number: 7, state: "OPEN", headRefOid: head }
const approved = id => ({ user: { login: id }, state: "APPROVED", commit_id: head })
const bots = { primary: { id: "primary", aliases: ["primary"], lab: "openai" } }
const flow = { requiredBots: ["primary"], bots }

test("a security-only receipt with help text cannot erase current inline feedback or approve code", () => {
  const user = { login: "primary" }
  const issueComments = [{ user, created_at: "2026-04-02T00:00:00Z",
    body: "<!-- codex-review-receipt:v1 -->\n### 🛡️ Codex Security Review · _Automatically triggered_\nSecurity review completed. No security issues were found.\n**Reviewed commit:** " + head + "\n<details>Once complete, Codex will leave suggestions, or a comment if no findings are found.</details>" }]
  const reviewComments = [{ user, created_at: "2026-04-01T00:00:00Z", commit_id: head, body: "fix this" }]
  const status = comments => classifyPrReviewState({ pr, prFlowConfig: flow, rawComments: { issueComments, reviewComments: comments } })
  assert.equal(status(reviewComments).overall, "feedback")
  assert.equal(status([]).overall, "waiting")
  const combined = { ...issueComments[0], body: "Changes requested\n" + issueComments[0].body }
  assert.equal(classifyPrReviewState({ pr, prFlowConfig: flow,
    rawComments: { issueComments: [combined], reviews: [approved("primary")] } }).overall, "feedback")
  assert.equal(classifyPrReviewState({ pr, prFlowConfig: flow, rawComments: { issueComments, reviews: [approved("primary")] } }).overall, "ready-to-merge")
})

const config = {
  agents: { active: ["writer"], labs: { writer: "openai", earlier: "anthropic" }, runners: { writer: "codex" } },
  pr_flow: { enabled: true },
}
const configured = { ...flow, bots: { ...bots,
  other: { id: "other", aliases: ["other"], lab: "anthropic" },
  unknown: { id: "unknown", aliases: ["unknown"] },
  third: { id: "third", aliases: ["third"], lab: "xai" },
} }

test("every author since the latest claim counts, and an unlabeled bot cannot satisfy the gate", () => {
  const prior = { type: "claim", after: { owner: "earlier" } }
  const current = { type: "claim", after: { owner: "writer" } }
  const single = routeBots(config, configured, "writer", [prior, current])
  assert.deepEqual(single.outside, ["other", "third"])
  const multi = routeBots(config, configured, "writer", [current, { ...prior, type: "update" }])
  assert.deepEqual(multi.outside, ["third"])
  const status = (prFlowConfig, ...ids) => classifyPrReviewState({ pr, prFlowConfig, rawComments: { reviews: ids.map(approved) } })
  assert.equal(status(single, "primary", "unknown").overall, "waiting")
  assert.equal(status(single, "other").overall, "waiting")
  assert.equal(status(multi, "primary", "other").overall, "waiting")
  const done = status(single, "primary", "other")
  assert.equal(done.overall, "ready-to-merge")
  // Spec 018 FR-4 labels the clearing bot so it cannot read as a local agent.
  assert.match(formatPrStatusSummary(done), /outside-lab clearance: bot other/)
  assert.equal(status(routeBots(config, flow, "writer", []), "primary").overall, "ready-to-merge")
})

test("timers start at a successful outside request, give retries a full window and never exempt silence", () => {
  const policy = routeBots(config, configured, "writer", [])
  assert.equal(policy.botPendingTimeoutMs, 1800000)
  const requests = [{ bot: "other", at: 0 }]
  assert.equal(nextBotAction(policy, [], 2000000), null)
  assert.equal(nextBotAction(policy, requests, 1799999), null)
  assert.deepEqual(nextBotAction(policy, requests, 1800000), { bot: "third" })
  requests.push({ bot: "third", at: 1800000 })
  assert.equal(nextBotAction(policy, requests, 3599999), null)
  assert.equal(nextBotAction(policy, requests, 3600000).reason, "bots-silent")
})

test("doctor distinguishes no fallback from no outside lab", () => {
  const warnings = bots => collectReviewDoctorFindings({ ...config, pr_flow: { enabled: true, bots } }).warnings.join(" ")
  assert.match(warnings({ extra: { lab: "Bad Lab" } }), /extra.*Bad Lab/)
  assert.match(warnings(bots), /No outside-lab PR bot/)
  assert.match(warnings({ ...bots, other: configured.bots.other }), /Only one outside-lab PR bot/)
  assert.doesNotMatch(warnings(configured.bots), /outside-lab PR bot/)
})

test("quoted bot labs and trailing TOML comments cannot disable the gate", () => {
  const normalized = { ...flow, bots: { ...bots, other: { id: "other", lab: '"Anthropic" # external' },
    third: { id: "third", lab: "'xai' # extra" }, local: { id: "local", lab: "'OPENAI'" } } }
  assert.deepEqual(routeBots(config, normalized, "writer", []).outside, ["other", "third"])
})
