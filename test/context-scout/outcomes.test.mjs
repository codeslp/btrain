import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { arms, definePlan, example, rehearse, runPlan, summarize } from "../../src/brain_train/harness/scout-outcomes.mjs"

const spec = {
  cases: [{ id: "a", task: "Fix a", base: "a".repeat(40) }, { id: "b", task: "Fix b", base: "b".repeat(40) }],
  provider: "fake-provider", model: "fake-model", reviewer: "fake-reviewer", tools: ["read"], verifier: { id: "fake-tests", revision: "1" },
  limits: { maxCharge: 100, timeoutMs: 1000 }, subscription: 0,
}
const plan = definePlan(spec)
const approval = { approvedBy: "Owner", plan: plan.digest, spendLimit: 10_000, expiresAt: 2000 }
const good = { outcome: "finished", passes: true, charge: 10, elapsedMs: 5, interventions: 0 }
const script = change => Object.fromEntries(plan.attempts.map(({ id }) => [id, { ...good, ...change?.[id] }]))
const passing = async () => ({ verifier: "fake-tests", revision: "1", passed: true })
const forbidden = async () => assert.fail("An attempt started")
const attempt = extra => runPlan(plan, { approval, start: async () => good, verify: passing, now: () => 0, ...extra })

test("a plan fixes the inputs and rotates the arms", () => {
  assert.deepEqual(plan.attempts.map(({ id }) => id), ["a/1/native", "a/1/local", "a/1/connected", "b/1/local", "b/1/connected", "b/1/native"])
  assert.ok(Object.isFrozen(plan) && Object.isFrozen(plan.attempts) && Object.isFrozen(plan.attempts[0]) && Object.isFrozen(plan.limits))
  const first = definePlan({ ...spec, repeats: 3 }).attempts.filter((_, i) => i % 3 === 0).map(({ arm }) => arm)
  assert.deepEqual([...first].sort(), [...arms, ...arms].sort(), "each arm goes first equally often")
  for (const change of [{ model: "other" }, { subscription: 1 }, { tools: [] }, { cases: [{ ...spec.cases[0], task: "Fix c" }, spec.cases[1]] }]) {
    assert.notEqual(definePlan({ ...spec, ...change }).digest, plan.digest)
  }
  const [a] = spec.cases
  for (const change of [{ provider: "" }, { model: undefined }, { reviewer: " " }, { verifier: undefined }, { verifier: { id: "fake-tests" } }, { verifier: { id: "fake-model", revision: "1" } },
    { tools: undefined }, { cases: [] }, { cases: [{ ...a, base: "main" }] }, { cases: [{ ...a, task: "" }] }, { cases: [a, a] }, { repeats: 0 }, { limits: undefined },
    { limits: { maxCharge: 0, timeoutMs: 1 } }, { limits: { maxCharge: 1.5, timeoutMs: 1 } }, { limits: { maxCharge: 1 } }, { subscription: undefined }, { subscription: -1 }]) {
    assert.throws(() => definePlan({ ...spec, ...change }), /Comparison refused/, JSON.stringify(change))
  }
})

test("without a matching approval and a spending limit, nothing starts", async () => {
  for (const bad of [undefined, null, {}, { ...approval, approvedBy: "" }, { ...approval, plan: "0".repeat(64) }, { ...approval, spendLimit: undefined },
    { ...approval, spendLimit: 0 }, { ...approval, spendLimit: Infinity }, { ...approval, expiresAt: undefined }, { ...approval, expiresAt: 0 }]) {
    await assert.rejects(attempt({ approval: bad, start: forbidden }), /Comparison refused/, JSON.stringify(bad))
  }
  // A plan edited after its approval keeps the old digest and is still refused.
  const edited = { ...plan, model: "expensive" }
  await assert.rejects(runPlan(edited, { approval, start: forbidden, verify: passing, now: () => 0 }), /another plan/)
  const { attempted } = (await attempt({ approval: { ...approval, spendLimit: 99 }, start: forbidden })).arms.native
  assert.equal(attempted, 0, "a limit below one maximum charge starts nothing")
})

test("spending stays under the limit, and the subscription counts first", async () => {
  const run = (spendLimit, charge, subscription = 0) => {
    const priced = definePlan({ ...spec, subscription })
    return runPlan(priced, { approval: { ...approval, plan: priced.digest, spendLimit }, start: async () => ({ ...good, charge }), verify: passing, now: () => 0 })
  }
  const count = report => arms.reduce((sum, arm) => sum + report.arms[arm].attempted, 0)
  for (const [limit, charge, subscription, attempted, spent, stopped] of [
    [300, 100, 0, 3, 300, "spending limit reached"], [299, 100, 0, 2, 200, "spending limit reached"], [300, 100, 100, 2, 300, "spending limit reached"],
    [150, 10, 0, 6, 60, null], [300, undefined, 0, 3, 300, "spending limit reached"], [300, -5, 0, 3, 300, "spending limit reached"], [10_000, 101, 0, 1, 101, "charge above the maximum"],
  ]) {
    const report = await run(limit, charge, subscription)
    assert.deepEqual([count(report), report.spent, report.stopped], [attempted, spent, stopped], `${limit} ${charge} ${subscription}`)
  }
})

test("an approval that expires stops the remaining attempts", async () => {
  let clock = 0
  const report = await attempt({ now: () => clock, start: async () => { clock += 1000; return good } })
  assert.deepEqual([report.stopped, report.arms.native.attempted, report.arms.local.attempted, report.arms.connected.attempted], ["approval expired", 1, 1, 0])
  assert.ok(report.comparisons.every(({ decision }) => decision === "incomplete"))
})

test("a failed, abstained or unverified attempt keeps its cost and is never a success", async () => {
  const outcomes = async start => (await attempt({ start })).arms.native
  const row = ({ verified, failed, abstained, unverified, usage, costPerVerified }) => [verified, failed, abstained, unverified, usage, costPerVerified]
  assert.deepEqual(row(await outcomes(async () => { throw new Error("crash") })), [0, 2, 0, 0, 200, null])
  assert.deepEqual(row(await outcomes(async () => undefined)), [0, 2, 0, 0, 200, null])
  assert.deepEqual(row(await outcomes(async () => ({ ...good, outcome: "abstained" }))), [0, 0, 2, 0, 20, null])
  assert.deepEqual(row(await outcomes(async () => ({ ...good, outcome: "verified", passed: true }))), [0, 2, 0, 0, 20, null], "its own claim is not used")
  for (const verify of [async () => undefined, async () => { throw new Error("down") }, async () => ({ passed: true }), async () => ({ verifier: "fake-tests", revision: "2", passed: true }),
    async () => ({ verifier: "fake-model", revision: "1", passed: true })]) {
    const report = await attempt({ verify })
    assert.deepEqual(row(report.arms.native), [0, 0, 0, 2, 20, null])
    assert.equal(report.comparisons[0].decision, "incomplete")
  }
  assert.deepEqual(row((await attempt({ verify: async () => ({ ...await passing(), passed: "yes" }) })).arms.native), [0, 2, 0, 0, 20, null])
})

test("an attempt or check that runs over is stopped and charged in full", { timeout: 10_000 }, async () => {
  const quick = definePlan({ ...spec, cases: spec.cases.slice(0, 1), limits: { maxCharge: 100, timeoutMs: 20 } })
  const stopped = []
  const hang = (_, __, signal) => new Promise(() => signal.addEventListener("abort", () => stopped.push(1)))
  const run = extra => runPlan(quick, { approval: { ...approval, plan: quick.digest }, start: async () => good, verify: passing, now: () => 0, ...extra })
  assert.deepEqual(((({ failed, usage, estimatedCharges }) => [failed, usage, estimatedCharges])((await run({ start: hang })).arms.native)), [1, 100, 1])
  assert.equal((await run({ verify: hang })).arms.native.unverified, 1)
  assert.equal(stopped.length, 6)
})

test("the report pairs cases, shows losses and never hides a missing number", async () => {
  const report = change => rehearse(plan, script(change), { spendLimit: 10_000 })
  const decisions = ({ comparisons }) => comparisons.map(({ decision }) => decision)
  assert.deepEqual(decisions(await report()), ["no benefit shown", "no benefit shown"], "equal arms")
  const win = await report({ "a/1/native": { passes: false } })
  assert.deepEqual([win.comparisons[0].wins, win.comparisons[0].losses, decisions(win)[0]], [["a/1"], [], "consider a wider pilot"])
  const loss = await report({ "a/1/native": { passes: false }, "b/1/local": { passes: false, charge: 0 } })
  assert.deepEqual([loss.comparisons[0].losses, decisions(loss)[0]], [["b/1"], "explain the losses first"])
  assert.equal(decisions(await report({ "a/1/local": { charge: 5 } }))[0], "consider a wider pilot", "cheaper with equal results")
  assert.equal(decisions(await report({ "a/1/native": { passes: false }, "a/1/local": { charge: 90 } }))[0], "no benefit shown", "more results at a higher cost each")
  const same = { "a/1/native": { passes: false }, "a/1/local": { charge: 0 }, "b/1/native": { charge: 0 }, "a/1/connected": { charge: 0 }, "b/1/connected": { charge: 0 } }
  assert.equal(decisions(await report({ ...same, "b/1/local": { charge: 20 } }))[0], "consider a wider pilot", "more results at the same cost each")
  const failing = { "a/1/native": { passes: false }, "b/1/native": { passes: false } }
  assert.equal(decisions(await report(failing))[0], "consider a wider pilot", "the baseline never succeeds")
  const none = await report(Object.fromEntries(plan.attempts.map(({ id }) => [id, { passes: false }])))
  assert.deepEqual([none.arms.local.costPerVerified, decisions(none)[0]], [null, "no benefit shown"])
  for (const missing of ["elapsedMs", "interventions", "charge"]) {
    const partial = await report({ "a/1/local": { [missing]: undefined } })
    assert.equal(decisions(partial)[0], "incomplete", missing)
    if (missing !== "charge") assert.equal(partial.arms.local[missing], null)
  }
  const { comparisons } = summarize(plan, [])
  assert.deepEqual(comparisons.map(({ pairs, decision }) => [pairs, decision]), [[0, "incomplete"], [0, "incomplete"]])
})

test("the subscription is reported apart and only for the connected arm", async () => {
  const paid = definePlan({ ...spec, subscription: 50 })
  const { arms: result } = await rehearse(paid, script(), { spendLimit: 10_000 })
  assert.deepEqual([result.connected.usage, result.connected.subscription, result.connected.costPerVerified], [20, 50, 35])
  assert.deepEqual([result.local.subscription, result.local.costPerVerified], [0, 10])
})

test("the module can only rehearse on its own", async () => {
  const { complete, outOfBudget } = await example()
  assert.deepEqual([complete.simulated, outOfBudget.simulated, complete.stopped, outOfBudget.stopped], [true, true, null, "spending limit reached"])
  const code = readFileSync(new URL("../../src/brain_train/harness/scout-outcomes.mjs", import.meta.url), "utf8")
  assert.deepEqual([...code.matchAll(/from "([^"]+)"/g)].map(([, name]) => name), ["node:url", "../../context_scout/digest.mjs"])
  assert.doesNotMatch(code, /\bfetch\(|\bimport\(|\bprocess\.env/)
})
