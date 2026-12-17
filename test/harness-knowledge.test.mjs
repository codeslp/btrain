import test from "node:test"
import assert from "node:assert/strict"
import { compareKnowledge, knowledgePins, sealKnowledge } from "../src/brain_train/harness/knowledge-evaluation.mjs"
import { syntheticCases, scriptedChoice } from "../experiments/jev-btrain/knowledge-simulation.mjs"

function setup() {
  const models = ["baseline", "candidate"]
  const calls = []
  const providers = models.map((model, index) => ({ localOnly: true, async decide({ state, questions }) {
    calls.push(state)
    const choice = scriptedChoice(state, index)
    const probabilities = Object.fromEntries(Object.keys(questions.signal.criteria).map(k => [k, Number(k === choice)]))
    return { ok: true, model, answers: { signal: { choice, probabilities } }, usage: { cost: 0 } }
  } }))
  const plan = { models, policies: knowledgePins, codeRevision: "b".repeat(40), origin: "synthetic",
    cases: syntheticCases() }
  return { plan, providers, calls }
}

test("paired results keep recovered and regressed tasks separate, even at high confidence", async () => {
  const { plan, providers, calls } = setup()
  const result = await compareKnowledge({ ...sealKnowledge(plan), providers })
  assert.equal(result.promotionAllowed, false)
  assert.equal(result.realCases, 0)
  assert.equal(result.known.gains, 1)
  assert.equal(result.fresh.losses, 1)
  assert.equal(result.fresh.candidate.confidentErrors, 1)
  assert.equal(result.known.baseline.confidentErrors, 1)
  assert.equal(result.known.candidate.cost, 0)
  assert.equal(result.known.candidate.correct, result.known.cases)
  assert.equal(result.fresh.baseline.correct, result.fresh.cases)
  assert.equal(result.known.rows.length + result.fresh.rows.length, plan.cases.length)
  assert.doesNotMatch(JSON.stringify(result), /example.invalid|cross-lane|private/)
  assert.doesNotMatch(JSON.stringify(calls), /"expected"|"cohort"|"group"|private/)
})

test("failures and uncertainty cannot count as wins and missing observations remain scheduled", async () => {
  const { plan, providers } = setup()
  providers[1].decide = async () => { throw Error("private") }
  const result = await compareKnowledge({ ...sealKnowledge(plan), providers })
  for (const cohort of [result.known, result.fresh]) {
    assert.equal(cohort.candidate.correct, 0)
    assert.equal(cohort.candidate.incomplete, cohort.cases)
    assert.equal(cohort.candidate.cost, null)
    assert.equal(cohort.gains, 0)
    assert.ok(cohort.candidate.failures > 0)
  }
  assert.equal(result.fresh.losses, result.fresh.cases)
})

test("bad pins, changed evidence, repeated cases and group leakage fail before the first call", async () => {
  for (const mutate of [
    p => { p.cases.at(-1).expected.selectedIds = ["r0"] },
    p => { p.policies = ["wrong"] }, p => { p.models.reverse(); p.models[0] = p.models[1] },
    p => { p.cases.at(-1).source.content += " " }, p => { p.cases.at(-1).expected = {} },
    p => { p.cases.at(-1).group = p.cases[0].group },
    p => { p.cases.push(p.cases[0]) }, p => { p.cases = p.cases.filter(c => c.cohort === "known") },
  ]) {
    const { plan, providers, calls } = setup()
    mutate(plan)
    await assert.rejects(compareKnowledge({ ...sealKnowledge(plan), providers }))
    assert.equal(calls.length, 0)
  }
  const { plan, providers, calls } = setup()
  const frozen = sealKnowledge(plan)
  await assert.rejects(compareKnowledge({ ...frozen, json: frozen.json + " ", providers }))
  providers[1].localOnly = false
  await assert.rejects(compareKnowledge({ ...frozen, providers }))
  assert.equal(calls.length, 0)
})
