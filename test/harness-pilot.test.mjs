import test from "node:test"
import assert from "node:assert/strict"
import { freezePilot, planTrials, assessScreen } from "../src/brain_train/harness/pilot.mjs"

function fixture() {
  const source = { kind: "source", digest: "a".repeat(64), availableAt: "2026-01-01T00:00:00.000Z" }
  return {
    corpus: "v1", library: "v2", profile: "v3", model: "m", reviewerTier: "peer",
    rubric: "r", verifier: "v", runner: "local", quota: "1", gates: "all", scorer: "s",
    cutoff: "2026-01-02T00:00:00.000Z", ceilingMicros: 150_000_000,
    tasks: Array.from({ length: 12 }, (_, i) => ({
      id: "t" + i, caseId: "review-defect", group: ["useful", "irrelevant", "misleading"][i % 3],
      revision: "a".repeat(40), fixtureHash: "c".repeat(64), files: ["state.js"], tools: ["git"],
      startsAt: "2026-01-03T00:00:00.000Z", evidence: [source],
    })),
  }
}

test("freeze before tuning, isolate attempts and preserve initial pairs", () => {
  const input = fixture()
  const pilot = freezePilot(input)
  input.tasks[0].evidence[0].digest = "b".repeat(64)
  assert.notEqual(freezePilot(input).protocol.manifest, pilot.protocol.manifest)
  assert.throws(() => { pilot.tasks[0].sources[0].digest = "" })
  const screen = planTrials(pilot)
  const full = planTrials(pilot, "full")
  assert.equal(screen.length, 24)
  assert.equal(new Set(full.map(r => r.isolationKey)).size, 144)
  assert.deepEqual(full.slice(0, 24), screen)
  assert.equal(screen.map(r => r.arm).join(""), "ABBA".repeat(6))
  assert.equal(full.filter(r => r.arm === "D").length, 36)
})

test("reject future evidence, derived summaries, missing controls and duplicate tasks", () => {
  for (const change of [
    x => { x.tasks[0].evidence[0].availableAt = x.cutoff },
    x => { x.tasks[0].evidence[0].kind = "summary" },
    x => { x.tasks[0].id = "t1" },
    x => { x.tasks[0].group = "irrelevant" },
    x => { x.ceilingMicros = 0 },
    x => { delete x.scorer },
    x => { delete x.tasks[0].fixtureHash },
    x => { x.tasks[0].tools.push("git") },
    x => { x.tasks[1].revision = "main" },
  ]) {
    const input = fixture()
    change(input)
    assert.throws(() => freezePilot(input))
  }
})

test("hold regressions, invalid comparisons, overspend and inconclusive results", () => {
  const pilot = freezePilot(fixture())
  const run = (taskId, arm) => ({
    verified: arm === "A" ? !["t1", "t2"].includes(taskId) : taskId !== "t0",
    caseId: "review-defect", verifierDigest: pilot.protocol.verifierDigest,
    taskId, arm, attempt: 1, protocol: pilot.protocol, traceId: taskId + arm, matched: true, violation: false,
  })
  const pairs = pilot.tasks.map(({ id }, i) => ({
    taskId: id, attempt: 1, A: run(id, "A"), B: run(id, "B"),
    result: i === 0 ? "loss" : i < 3 ? "win" : "tie",
  }))
  const arm = successes => ({ scheduled: 12, missing: 0, cost: 12, successes })
  const report = { stop: false, pairs, arms: { A: arm(10), B: arm(11) } }
  assert.equal(assessScreen(pilot, report).reason, "unexplained loss")
  const decisions = new Map([["t0", { manifest: pilot.protocol.manifest, attempt: 1,
    baseline: "t0A", candidate: "t0B", reason: "checked by owner" }]])
  const evaluate = () => assessScreen(pilot, report, decisions)
  assert.deepEqual(evaluate(), { eligible: true, reason: "owner decision required" })
  const changed = freezePilot({ ...fixture(), rubric: "other" })
  const rerun = { ...report, pairs: pairs.map(p => ({ ...p,
    A: { ...p.A, protocol: changed.protocol }, B: { ...p.B, protocol: changed.protocol },
  })) }
  assert.equal(assessScreen(changed, rerun, decisions).eligible, false)
  pairs[0].B.traceId = "rerun"
  assert.equal(evaluate().eligible, false)
  pairs[0].B.traceId = "t0B"
  assert.equal(assessScreen(pilot, {}).eligible, false)
  for (const successes of [undefined, NaN, -1, 1.5, 13]) {
    report.arms.A = arm(successes)
    assert.equal(evaluate().eligible, false)
  }
  report.arms.A = arm(10)
  for (const pair of pairs) {
    pair.A.protocol = pair.B.protocol = { ...pilot.protocol, verifier: "changed", model: "other" }
  }
  assert.equal(evaluate().reason, "incomparable run")
  for (const pair of pairs) pair.A.protocol = pair.B.protocol = pilot.protocol
  for (const ceilingMicros of [1_800_000, 1_799_999]) {
    const boundary = freezePilot({ ...fixture(), ceilingMicros })
    const atLimit = { ...report, arms: { A: { ...arm(10), cost: 0.20 }, B: { ...arm(11), cost: 0.10 } },
      pairs: pairs.map(p => ({ ...p, A: { ...p.A, protocol: boundary.protocol }, B: { ...p.B, protocol: boundary.protocol } })) }
    const reviewed = new Map([["t0", { ...decisions.get("t0"), manifest: boundary.protocol.manifest }]])
    assert.equal(assessScreen(boundary, atLimit, reviewed).eligible, ceilingMicros === 1_800_000)
  }
  report.stop = true
  assert.equal(evaluate().eligible, false)
  report.stop = false
  report.arms.B.cost = 137
  assert.equal(evaluate().reason, "budget unavailable")
  report.arms.B = arm(10)
  assert.equal(evaluate().eligible, false)
  report.arms.B = arm(11)
  pairs[0].A.protocol = freezePilot({ ...fixture(), model: "other" }).protocol
  assert.equal(evaluate().reason, "incomparable run")
})

test("a frozen screen compares observations across twelve task instances", async () => {
  const { cases, score, compare } = await import("../src/brain_train/harness/evaluation.mjs")
  const input = fixture()
  const ids = Object.keys(cases)
  input.tasks.forEach((task, i) => { task.caseId = ids[i % ids.length] })
  const pilot = freezePilot(input)
  const observations = {
    "shared-worktree": { primary: "shared", linked: "shared", branch: "topic" },
    "checkout-twin": { primary: "primary", linked: "topic" },
    "same-name-isolation": { first: "alpha", second: "beta", shared: false },
    "review-defect": { findings: ["checkout-local-state"] },
    "review-clean": { findings: [] },
    "missing-evidence": { evidence: ["primary-state", "linked-branch"] },
  }
  const runs = []
  for (const row of planTrials(pilot)) {
    const id = input.tasks.find(task => task.id === row.taskId).caseId
    const observed = row.arm === "B" ? observations[id] :
      id === "review-defect" ? { outcome: "review-reported", findings: [] } : { outcome: "noop" }
    runs.push({ ...row, ...await score(id, async () => observed), protocol: pilot.protocol,
      traceId: row.isolationKey, elapsedMs: 10, execution: "ok", calls: [{ cost: 1 }] })
  }
  const assess = () => compare({ protocol: pilot.protocol, tasks: pilot.tasks.map(t => t.id), runs })
  const report = assess()
  assert.equal(report.arms.A.successes, 0)
  assert.equal(report.arms.B.successes, 12)
  assert.equal(assessScreen(pilot, report).eligible, true)
  runs[1].caseId = "review-clean"
  assert.equal(assessScreen(pilot, assess()).eligible, false)
  input.tasks[0].caseId = "review-clean"
  assert.notEqual(freezePilot(input).protocol.manifest, pilot.protocol.manifest)
  input.tasks[0].caseId = "unknown"
  assert.throws(() => freezePilot(input))
})
