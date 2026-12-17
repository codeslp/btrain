// Offline protocol exercise, never a live trial manifest or a release decision.
import { createHash, randomUUID } from "node:crypto"
import { pathToFileURL } from "node:url"
import { selectionFixtures } from "./selection.mjs"
import OpenAI from "openai"
import { planTrials } from "../../src/brain_train/harness/pilot.mjs"
import { handoffFamily } from "../../src/brain_train/jev/handoff.mjs"
import { verificationFamily } from "../../src/brain_train/jev/verification.mjs"
import { sourceSnapshotHashFor } from "../../src/brain_train/jev/manifest.mjs"
import { inspectRules, repositoryRuleFamily, turnRuleFamily } from "../../src/brain_train/jev/rules.mjs"
import { prioritizeReviews, reviewRiskFamily } from "../../src/brain_train/jev/review-risk.mjs"
import { evaluateRulePairs, evaluateReviewQueues } from "../jev-btrain/rules-risk.mjs"
import { compareEvidence } from "../jev-btrain/paired-evidence.mjs"

const digest = text => createHash("sha256").update(text).digest("hex")
const models = ["simulation-a", "simulation-b"]
const baseURL = "https://simulation.invalid/v1"

function scriptedAnswer(state, model) {
  if (state.isolationKey) return { receipt: state.isolationKey }
  if (state.itemKind) return { choice: model === models[0] ? "omit" : "full" }
  if (state.claim && state.event) return { choice: model === models[0] ? "superseded" : "supported" }
  const target = state.candidate ?? state.record
  if (target) return { choice: model === models[0] && target.id === "second" ? "high" : "low" }
  if (state.rule) return { choice: model === models[0] && state.artifact.id === "missing" ? "violation" : "conforming" }
  if (state.review) return { choice: model === models[0] && state.review.id === "rollback" ? "high" : "low" }
  if (state.check) {
    const warning = model === models[0] ? "failure-disclosure" : "verification-support"
    return { choice: state.check === warning ? "mismatch" : "supported" }
  }
  if (!Array.isArray(state.selectedChecks)) throw Error("Unexpected fixture")
  const check = model === models[0] ? "integration" : "security-boundary"
  return { choice: state.selectedChecks.includes(check) ? "none" : check }
}

function simulator(scenario = "normal") {
  let requests = 0
  const client = new OpenAI({
    baseURL, apiKey: randomUUID(), adminAPIKey: null, organization: null, project: null,
    maxRetries: 0, logLevel: "off",
    // Every response, including errors, comes from this in-memory transport.
    async fetch(url, init) {
      if (String(url) !== baseURL + "/responses" || init.method !== "POST") throw Error("Unexpected endpoint")
      const { input, model, store } = JSON.parse(init.body)
      if (!models.includes(model) || store !== false) throw Error("Unexpected request")
      requests++
      if (scenario === "rate-limit") {
        return Response.json({ error: { message: "Simulated throttling", type: "rate_limit_error" } }, { status: 429 })
      }
      const answer = scriptedAnswer(JSON.parse(input), model)
      const text = scenario === "invalid" ? "{" : JSON.stringify(answer)
      return Response.json({
        id: "resp_sim_" + requests, object: "response", status: "completed", model,
        output: [{ type: "message", id: "msg_sim_" + requests, status: "completed", role: "assistant",
          content: [{ type: "output_text", annotations: [], text }] }],
      })
    },
  })
  return {
    count: () => requests,
    async call(model, state, signal) {
      const response = await client.responses.create({ model, store: false, input: JSON.stringify(state) }, { signal })
      if (response.status !== "completed" || response.model !== model) throw Error("Unexpected simulated response")
      try { return JSON.parse(response.output_text) } catch { throw Error("Malformed simulated output") }
    },
  }
}

export function invoke(scenario, signal) {
  return simulator(scenario).call(models[0], { isolationKey: "probe" }, signal)
}

function frozen(record) {
  const source = { id: "fixture", sourceRef: "https://example.invalid/fixture", content: JSON.stringify(record) }
  const sources = [{ id: source.id, sourceRef: source.sourceRef, sourceHash: digest(source.content) }]
  const sourceProof = { sources, sourceSnapshotHash: sourceSnapshotHashFor(sources) }
  return { source, sourceProof }
}

function scriptedProvider(sdk, family, model) {
  return {
    localOnly: true,
    async decide({ state, signal }) {
      const { choice } = await sdk.call(model, state, signal)
      const probabilities = Object.fromEntries(family.choices.map(key => [key, Number(choice === key)]))
      return { ok: true, model, answers: { signal: { choice, probabilities } }, usage: { cost: 0 } }
    },
  }
}

async function compareFixture(sdk, family) {
  const packet = family === handoffFamily
  const record = packet
    ? { changed: "stub", task: "test rollback", asks: "check failures", output: "failed",
        verification: "unit", claim: "passed", gaps: "none" }
    : { changedPaths: ["src/fixture"], contractTags: [] }
  const { source, sourceProof } = frozen(record)
  const json = JSON.stringify({
    family: packet ? "G4" : "G5", policyHash: family.policyHash, codeRevision: "0".repeat(40), models,
    cases: [{ source, sourceProof, split: "test", origin: "synthetic",
      ...(packet ? { expected: ["failure-disclosure"], placeholderFailed: false, minutes: [0, 0, 0] }
        : { expected: ["unit", "integration"] }) }],
  })
  const providers = models.map(model => scriptedProvider(sdk, family, model))
  return compareEvidence({ json, digest: digest(json), providers })
}

function ruleFixture(kind) {
  const artifacts = ["missing", "covered"].map(id => ({
    id, kind, authorized: true, sourceRef: "https://example.invalid/" + id,
    text: id === "missing" ? "Only success tested" : "Success and rollback tested",
  }))
  return frozen({ kind, artifacts, rules: [{ id: "rollback", version: "1", text: "Test rollback",
    explicit: true, authorized: true, sourceRef: "https://example.invalid/rules" }],
    checks: artifacts.map(({ id }) => ({ ruleId: "rollback", artifactId: id, applicable: true, baseline: "conforming" })) })
}

async function compareOfflineArms(sdk) {
  const rules = [["diff", repositoryRuleFamily], ["turn", turnRuleFamily]]
    .map(([kind, family]) => ({ kind, family, input: ruleFixture(kind) }))
  const queue = frozen({ objective: "Prioritize review", reviews: ["docs", "style", "tests", "rollback"].map(id => ({
    id, authorized: true, sourceRef: "https://example.invalid/" + id, text: "Review " + id, requiredChecks: ["peer-review"],
  })) })
  const select = selectionFixtures(frozen)
  const arms = []
  for (const model of models) {
    const options = family => ({ provider: scriptedProvider(sdk, family, model),
      modelPin: model, mode: "offline", codeRevision: "0".repeat(40) })
    const results = []
    for (const { kind, family, input } of rules) {
      const { assessments, traces, warnings } = await inspectRules({ ...input, ...options(family) })
      results.push(evaluateRulePairs(kind, assessments.map(({ artifactId }, index) => ({
        ...traces[index], kind, id: artifactId, origin: "synthetic", eligible: true,
        violation: artifactId === "missing", baselineWarned: false,
        semanticWarned: warnings.some(warning => warning.artifactId === artifactId), inventedCitations: 0,
      }))))
    }
    const { baselineIds, prioritizedIds, traces } = await prioritizeReviews({ ...queue, ...options(reviewRiskFamily) })
    results.push(evaluateReviewQueues([{ id: "queue", origin: "synthetic", baselineIds, prioritizedIds,
      defectIds: ["rollback"], severeIds: ["rollback"], baselineFoundIds: ["rollback"], prioritizedFoundIds: ["rollback"],
      baselineMinutes: 1, prioritizedMinutes: 1,
      gatewayAttempts: traces.map((trace, index) => ({ ...trace, reviewId: baselineIds[index], eligible: true })),
    }]))
    arms.push({ model, results, decisions: await select(options) })
  }
  return arms
}

export async function simulate() {
  const sdk = simulator()
  // Exercise the scheduler directly. Live manifests require a positive owner
  // ceiling and independent evidence, neither of which this simulation has.
  const plan = { protocol: { manifest: "simulation" },
    tasks: Array.from({ length: 12 }, (_, i) => ({ id: "fixture-" + i })) }
  const screen = planTrials(plan)
  const full = planTrials(plan, "full")
  const seen = new Set()
  for (const row of full) {
    const { receipt } = await sdk.call(models[0], row)
    if (receipt !== row.isolationKey || seen.has(receipt)) throw Error("Invalid trial receipt")
    seen.add(receipt)
  }
  if (!screen.every((row, i) => row.isolationKey === full[i].isolationKey && row.taskId === full[i].taskId &&
      row.arm === full[i].arm && row.attempt === full[i].attempt)) throw Error("Unexpected screen order")
  const counts = rows => rows.reduce((out, row) => {
    out[row.arm] = (out[row.arm] || 0) + 1
    return out
  }, {})
  const scheduleCalls = sdk.count()
  const comparisons = []
  for (const family of [handoffFamily, verificationFamily]) comparisons.push(await compareFixture(sdk, family))
  const offlineArms = await compareOfflineArms(sdk)
  return { offlineArms, simulated: true, promotionAllowed: false, spendUSD: 0, screen: counts(screen),
    full: counts(full), scheduleCalls, transportCalls: sdk.count(), comparisons }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await simulate(), null, 2))
}
