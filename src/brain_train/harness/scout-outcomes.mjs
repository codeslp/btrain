#!/usr/bin/env node
// Compare engineering outcomes for native tools, local context-scout and
// context-scout with one provider. This module starts no agent and calls no
// provider. A caller supplies both, and only an approved plan reaches them.
// Run it directly for a rehearsal with scripted outcomes:
// node src/brain_train/harness/scout-outcomes.mjs
import { fileURLToPath } from "node:url"
import { digest } from "../../context_scout/digest.mjs"

export const arms = Object.freeze(["native", "local", "connected"])
const comparisons = [["local", "native"], ["connected", "local"]]
const filled = value => typeof value === "string" && value.trim() !== ""
const whole = (value, least = 0) => Number.isSafeInteger(value) && value >= least
const refuse = reason => { throw new Error("Comparison refused · " + reason) }

function fingerprint({ digest: _, ...fixed }) {
  return digest(JSON.stringify(fixed))
}

// Fix everything that must not differ between arms. Money is in whole
// millionths of a dollar.
export function definePlan({ cases, repeats = 1, provider, model, reviewer, tools, verifier, limits, subscription }) {
  if (![provider, model, reviewer, verifier?.id, verifier?.revision].every(filled)) refuse("the provider, model, reviewer and verifier must be named")
  if ([provider, model].includes(verifier.id)) refuse("the verifier must be independent")
  if (!Array.isArray(tools) || !tools.every(filled)) refuse("the tools must be listed")
  if (!Array.isArray(cases) || !cases.length || !whole(repeats, 1)) refuse("there are no cases")
  if (cases.some(({ id, task, base }) => !filled(id) || !filled(task) || !/^[a-f0-9]{40}$/.test(base))) refuse("each case needs an ID, a task and a full base commit")
  if (new Set(cases.map(({ id }) => id)).size !== cases.length) refuse("a case is repeated")
  if (!whole(limits?.maxCharge, 1) || !whole(limits.timeoutMs, 1)) refuse("each attempt needs a maximum charge and a time limit")
  if (!whole(subscription)) refuse("the added subscription cost must be stated, even when it is zero")
  const attempts = []
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const [index, { id, task, base }] of cases.entries()) {
      // Rotate the order, so no arm always goes first.
      for (let i = 0; i < arms.length; i++) {
        const arm = arms[(i + index + repeat - 1) % arms.length]
        attempts.push(Object.freeze({ id: `${id}/${repeat}/${arm}`, case: id, task, base, repeat, arm }))
      }
    }
  }
  const fixed = { provider, model, reviewer, tools: Object.freeze([...tools]), verifier: Object.freeze({ id: verifier.id, revision: verifier.revision }),
    limits: Object.freeze({ maxCharge: limits.maxCharge, timeoutMs: limits.timeoutMs }), subscription, attempts: Object.freeze(attempts) }
  return Object.freeze({ ...fixed, digest: fingerprint(fixed) })
}

// Approval covers one exact plan, up to one amount, until one time. Nothing
// here records that it was used. A live runner must use each approval once.
function checkApproval(plan, approval, now) {
  if (!approval) refuse("no approval")
  if (!filled(approval.approvedBy)) refuse("no named approver")
  if (approval.plan !== fingerprint(plan)) refuse("the approval is for another plan")
  if (!whole(approval.spendLimit, 1)) refuse("no spending limit")
  if (!whole(approval.expiresAt) || now >= approval.expiresAt) refuse("the approval has expired")
}

// An unknown charge costs the maximum, because it may have been spent.
const chargeOf = (result, { maxCharge }) => whole(result?.charge) ? result.charge : maxCharge
const measured = value => whole(value) ? value : null

// Give one step its time limit. A step that fails or runs over has no result.
async function within(timeoutMs, step) {
  const controller = new AbortController()
  let timer
  const expired = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, null) })
  try { return await Promise.race([step(controller.signal), expired]) }
  catch { return null }
  finally {
    clearTimeout(timer)
    controller.abort()
  }
}

async function perform(plan, attempt, { start, verify }) {
  const { timeoutMs } = plan.limits
  const result = await within(timeoutMs, signal => start(attempt, plan, signal))
  const record = { ...attempt, charge: chargeOf(result, plan.limits), estimated: !whole(result?.charge),
    elapsedMs: measured(result?.elapsedMs), interventions: measured(result?.interventions) }
  if (result?.outcome === "abstained") return { ...record, outcome: "abstained" }
  if (result?.outcome !== "finished") return { ...record, outcome: "failed" }
  // Only the fixed verifier decides. The attempt's own claim is not used.
  const verdict = await within(timeoutMs, signal => verify(attempt, plan, signal))
  if (verdict?.verifier !== plan.verifier.id || verdict.revision !== plan.verifier.revision) return { ...record, outcome: "unverified" }
  return { ...record, outcome: verdict.passed === true ? "verified" : "failed" }
}

// Run an approved plan one attempt at a time. Each attempt must fit under the
// limit at its maximum charge before it starts. The subscription counts first.
export async function runPlan(plan, { approval, start, verify, now = Date.now }) {
  checkApproval(plan, approval, now())
  const records = []
  let spent = plan.subscription, stopped = null
  for (const attempt of plan.attempts) {
    if (now() >= approval.expiresAt) stopped = "approval expired"
    else if (spent + plan.limits.maxCharge > approval.spendLimit) stopped = "spending limit reached"
    if (stopped) break
    const record = await perform(plan, attempt, { start, verify })
    records.push(record)
    spent += record.charge
    // A charge above the maximum means the limit cannot be trusted.
    if (record.charge > plan.limits.maxCharge) {
      stopped = "charge above the maximum"
      break
    }
  }
  return { ...summarize(plan, records), spent, stopped }
}

const total = (records, key) => records.some(record => record[key] === null) ? null : records.reduce((sum, record) => sum + record[key], 0)

function summarizeArm(plan, records, arm) {
  const planned = plan.attempts.filter(attempt => attempt.arm === arm).length
  const own = records.filter(record => record.arm === arm)
  const count = outcome => own.filter(record => record.outcome === outcome).length
  const verified = count("verified")
  const usage = total(own, "charge")
  const subscription = arm === "connected" ? plan.subscription : 0
  return {
    planned,
    attempted: own.length,
    missing: planned - own.length,
    verified,
    failed: count("failed"),
    abstained: count("abstained"),
    unverified: count("unverified"),
    interventions: total(own, "interventions"),
    elapsedMs: total(own, "elapsedMs"),
    usage,
    estimatedCharges: own.filter(record => record.estimated).length,
    subscription,
    // Every attempt's cost counts. With no success there is no cost per success.
    costPerVerified: verified ? (usage + subscription) / verified : null,
  }
}

function compareArms(records, results, [candidate, baseline]) {
  const passed = arm => new Map(records.filter(record => record.arm === arm).map(record => [`${record.case}/${record.repeat}`, record.outcome === "verified"]))
  const a = passed(candidate), b = passed(baseline)
  const pairs = [...a.keys()].filter(key => b.has(key))
  const wins = pairs.filter(key => a.get(key) && !b.get(key)), losses = pairs.filter(key => !a.get(key) && b.get(key))
  return { candidate, baseline, pairs: pairs.length, wins, losses, decision: decide(results[candidate], results[baseline], losses) }
}

// The spec's rule for a wider pilot. It recommends. It approves nothing.
function decide(a, b, losses) {
  if ([a, b].some(arm => arm.missing || arm.unverified || arm.estimatedCharges || arm.interventions === null || arm.elapsedMs === null)) return "incomplete"
  if (losses.length) return "explain the losses first"
  if (a.costPerVerified === null) return "no benefit shown"
  // With every pair present and no losses, the candidate has at least as many results.
  const cheaper = b.costPerVerified === null || a.costPerVerified < b.costPerVerified
  const more = a.verified > b.verified && a.costPerVerified === b.costPerVerified
  return cheaper || more ? "consider a wider pilot" : "no benefit shown"
}

export function summarize(plan, records) {
  const results = Object.fromEntries(arms.map(arm => [arm, summarizeArm(plan, records, arm)]))
  return { plan: plan.digest, arms: results, comparisons: comparisons.map(pair => compareArms(records, results, pair)) }
}

// Scripted outcomes for the same loop. The approval is made up and local, so
// the report says it is simulated.
export async function rehearse(plan, script, { spendLimit }) {
  const approval = { approvedBy: "rehearsal", plan: plan.digest, spendLimit, expiresAt: 1 }
  const report = await runPlan(plan, { approval, now: () => 0,
    start: async ({ id }) => script[id],
    verify: async ({ id }) => ({ verifier: plan.verifier.id, revision: plan.verifier.revision, passed: script[id].passes }) })
  return { simulated: true, ...report }
}

export async function example() {
  const plan = definePlan({ cases: [{ id: "one", task: "Fix the retry", base: "1".repeat(40) }, { id: "two", task: "Rename the queue", base: "2".repeat(40) }], provider: "scripted-provider", model: "scripted-model",
    reviewer: "scripted-reviewer", tools: ["read", "edit", "test"], verifier: { id: "scripted-tests", revision: "1" },
    limits: { maxCharge: 1_000_000, timeoutMs: 600_000 }, subscription: 500_000 })
  const done = (charge, passes = true) => ({ outcome: "finished", passes, charge, elapsedMs: 60_000, interventions: 0 })
  const script = { "one/1/native": done(400_000), "one/1/local": done(300_000), "one/1/connected": done(300_000),
    "two/1/native": done(600_000, false), "two/1/local": done(300_000), "two/1/connected": { outcome: "abstained", charge: 100_000, elapsedMs: 5_000, interventions: 0 } }
  return { complete: await rehearse(plan, script, { spendLimit: 6_000_000 }), outOfBudget: await rehearse(plan, script, { spendLimit: 1_500_000 }) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await example(), null, 2))
