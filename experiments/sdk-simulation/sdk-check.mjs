import test from "node:test"
import assert from "node:assert/strict"
import net from "node:net"
import { simulate, invoke } from "./simulate.mjs"

function denyNetwork(t) {
  let network = 0
  const deny = () => { network++; throw Error("Unexpected network access") }
  t.mock.method(net.Socket.prototype, "connect", deny)
  t.mock.method(globalThis, "fetch", deny)
  t.after(() => assert.equal(network, 0))
}

test("both schedules and all comparison families run through the SDK with no sockets", async t => {
  denyNetwork(t)
  const report = await simulate()
  assert.equal(report.simulated, true)
  assert.equal(report.spendUSD, 0)
  assert.equal(report.promotionAllowed, false)
  assert.deepEqual(report.screen, { A: 12, B: 12 })
  assert.deepEqual(report.full, { A: 36, B: 36, C: 36, D: 36 })
  assert.equal(report.scheduleCalls, 144)
  assert.equal(report.transportCalls, 144 + 8 + 4 + 2 * (2 + 2 + 4 + 2 + 10 + 1 + 2))
  assert.deepEqual(report.offlineArms.map(arm => arm.model), ["simulation-a", "simulation-b"])
  for (const [index, arm] of report.offlineArms.entries()) {
    const { context, routing, staleWarnings, history } = arm.decisions
    const selections = { required: "full", optional: index ? "full" : "omit" }
    assert.deepEqual(context, { dispatch: selections, transcript: selections })
    const order = index ? ["first", "second"] : ["second", "first"]
    assert.deepEqual(history, order)
    assert.deepEqual(Object.keys(routing), ["task", "lane", "reviewer", "runner", "skill"])
    for (const ranked of Object.values(routing)) assert.deepEqual(ranked, order)
    assert.deepEqual(staleWarnings, index ? [] : ["replacement"])
    assert.deepEqual(arm.results.map(result => result.family), ["repository-rules", "end-of-turn-rules", "review-risk"])
    for (const result of arm.results) {
      assert.equal(result.real.cases, 0)
      assert.equal(result.gateReady, false)
      const metrics = result.synthetic
      assert.equal(metrics.gateway.actionableDecisionCoverage, 1)
      assert.equal(metrics.gateway.cost.total, 0)
      if (result.family === "review-risk") {
        assert.equal(metrics.severeRecallInTopThirtyPercent, 1 - index)
        assert.equal(metrics.gateway.attemptedCalls, 4)
      } else {
        assert.equal(metrics.semantic.truePositive, 1 - index)
        assert.equal(metrics.semantic.trueNegative, 1)
        assert.equal(metrics.gateway.attemptedCalls, 2)
      }
    }
  }
  for (const comparison of report.comparisons) {
    assert.equal(comparison.realCases, 0)
    assert.equal(comparison.gateReady, false)
    for (const arm of comparison.arms) {
      assert.equal(arm.cost, 0)
      assert.equal(arm.failures, 0)
      assert.equal(arm.actionable, 1)
    }
  }
})

test("API errors, invalid output and cancellation cannot trigger live fallback", async t => {
  denyNetwork(t)
  await assert.rejects(invoke("rate-limit"), error => error.status === 429)
  await assert.rejects(invoke("invalid"), /Malformed simulated output/)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(invoke("normal", controller.signal), /abort/i)
})
