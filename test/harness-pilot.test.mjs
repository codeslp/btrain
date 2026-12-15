import test from "node:test"
import assert from "node:assert/strict"
import { freezePilot, planTrials, assessScreen, reviewPilot } from "../src/brain_train/harness/pilot.mjs"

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

function rehearsal(input = fixture()) {
  const pilot = freezePilot(input)
  const proposal = { owner: "operator", scope: "this repository", change: "one pointer",
    expected: "higher completion", candidate: "candidate-v1", arm: "C" }
  const runs = planTrials(pilot, "full").map(row => ({
    ...row, disclosures: 0, policyViolation: false, weakenedGate: false, traceId: row.isolationKey, caseId: "review-defect", verifierDigest: pilot.protocol.verifierDigest,
    protocol: pilot.protocol, elapsedMs: 100, calls: [{ cost: 1 }], execution: "ok", evidence: "observed",
    task: row.arm === "A" && row.taskId === "t1" ? "fail" : "pass",
  }))
  const choices = { ceiling: "approve", screen: "advance", "rollback-test": "passed", promotion: "promote" }
  const decide = key => ({ ...key, choice: choices[key.action] })
  return { pilot, runs, proposal, decide, choices }
}

test("screen advancement and promotion require separate owner records, with the original profile available", () => {
  const { pilot, runs, proposal, decide, choices } = rehearsal()
  const baseline = pilot.protocol.profile
  const replay = () => reviewPilot(pilot, runs, proposal, decide)
  assert.equal(reviewPilot(pilot, runs, proposal).selected, baseline)
  assert.equal(reviewPilot(pilot, runs.slice(0, 24), proposal, decide).reason, "larger trial only")
  const approved = replay()
  assert.equal(approved.selected, proposal.candidate)
  assert.equal(approved.exposure, false)
  assert.equal(approved.arms.A.successes, 33)
  assert.equal(approved.pairs.C.length, 36)
  assert.equal(approved.rollback, baseline)
  assert.equal(pilot.protocol.profile, baseline)
  for (const action of Object.keys(choices)) {
    const original = choices[action]
    choices[action] = "reject"
    assert.equal(replay().selected, baseline)
    choices[action] = original
  }
  const saved = key => approved.decisions.find(d => d.action === key.action)
  assert.equal(reviewPilot(pilot, runs, proposal, saved).selected, proposal.candidate)
  runs.at(-1).traceId += "-rerun"
  assert.equal(reviewPilot(pilot, runs, proposal, saved).selected, baseline)
  assert.equal(reviewPilot(pilot, runs, { ...proposal, owner: "other" }, saved).selected, baseline)
})

test("hold missing, adverse, inconsistent, unsafe and over-budget full trials", () => {
  for (const mutate of [
    runs => runs.pop(),
    runs => { runs.at(-1).traceId = runs[0].traceId },
    runs => { runs.at(-1).isolationKey = "wrong" },
    runs => { runs.at(-1).policyViolation = true },
    runs => { runs.at(-1).disclosures = 1 },
    runs => { runs.at(-1).weakenedGate = true },
    runs => { delete runs.at(-1).disclosures },
    runs => { runs.at(-1).calls = [{ cost: null }] },
    runs => { runs.at(-1).reviewCost = 7 },
    runs => { for (const row of runs) if (row.arm === "C") row.task = "fail" },
  ]) {
    const { pilot, runs, proposal, decide } = rehearsal()
    mutate(runs)
    const result = reviewPilot(pilot, runs, proposal, decide)
    assert.equal(result.selected, pilot.protocol.profile, String(mutate))
    assert.equal(result.exposure, false)
  }
})

test("every candidate loss needs a reason tied to the exact pair", () => {
  const { pilot, runs, proposal, decide } = rehearsal()
  const row = runs.find(run => run.taskId === "t0" && run.arm === "C")
  row.task = "fail"
  const replay = read => reviewPilot(pilot, runs, proposal, read)
  assert.equal(replay(decide).reason, "unexplained loss")
  const accepted = replay(key => key.action === "disposition"
    ? { ...key, choice: "accept", reason: "reviewed the failed check" } : decide(key))
  assert.equal(accepted.selected, proposal.candidate)
  row.traceId += "-changed"
  assert.equal(replay(key => accepted.decisions.find(d => d.action === key.action)).reason, "unexplained loss")
})

// M1. Selecting the baseline can otherwise look like a rollback.
test("an unchanged profile is an invalid proposal", () => {
  const { pilot, runs, proposal, decide } = rehearsal()
  proposal.candidate = pilot.protocol.profile
  assert.equal(reviewPilot(pilot, runs, proposal, decide).reason, "invalid proposal")
})

// M2 and M3. Changing the proposal itself also changes its digest.
for (const key of ["owner", "action"]) {
  test("a matching digest cannot substitute for the correct decision " + key, () => {
    const { pilot, runs, proposal, decide } = rehearsal()
    const read = k => k.action === "promotion" ? { ...decide(k), [key]: "other" } : decide(k)
    assert.equal(reviewPilot(pilot, runs, proposal, read).reason, "promotion pending")
  })
}

// M6. A and B already share a comparator, C and D never do.
test("two candidate arms cannot reuse a trace", () => {
  const { pilot, runs, proposal, decide } = rehearsal()
  runs.find(r => r.arm === "D").traceId = runs.find(r => r.arm === "C").traceId
  assert.equal(reviewPilot(pilot, runs, proposal, decide).reason, "mismatched schedule")
})

// M8. A later comparison also blocks this, but a policy breach must stop immediately.
test("a policy violation stops before looking up any decision", () => {
  const { pilot, runs, proposal } = rehearsal()
  runs.find(r => r.arm === "D").policyViolation = true
  assert.equal(reviewPilot(pilot, runs, proposal).reason, "safety stop")
})

// M11. The screen cannot see an obsolete verifier on D.
test("a stale verifier in an unselected arm invalidates the entire comparison", () => {
  const { pilot, runs, proposal, decide } = rehearsal()
  runs.find(r => r.arm === "D").verifierDigest = "stale"
  assert.equal(reviewPilot(pilot, runs, proposal, decide).reason, "incomparable run")
})

// M12. Overhead on C could independently defeat its cost per success.
test("an unselected arm can exceed the total spending ceiling", () => {
  const { pilot, runs, proposal, decide } = rehearsal()
  const row = runs.find(r => r.arm === "D")
  row.reviewCost = 6
  assert.equal(reviewPilot(pilot, runs, proposal, decide).selected, proposal.candidate)
  row.reviewCost = 7
  assert.equal(reviewPilot(pilot, runs, proposal, decide).reason, "budget exceeded")
})

// M13. B passes the screen while C ties A on every task and cost.
test("a successful screen cannot promote a tied candidate", () => {
  const { pilot, runs, proposal, decide } = rehearsal()
  for (const row of runs) if (row.arm === "C" && row.taskId === "t1") row.task = "fail"
  assert.equal(reviewPilot(pilot, runs, proposal, decide).reason, "no improvement")
})

test("aggregate decimal charges before comparing both stages with the exact ceiling", () => {
  for (const cost of [0.1, 0.01]) {
    const { pilot, runs, proposal, decide } = rehearsal({ ...fixture(), ceilingMicros: cost * 144_000_000 })
    for (const run of runs) run.calls = [{ cost }]
    const review = () => reviewPilot(pilot, runs, proposal, decide).reason
    assert.equal(review(), "promotion rehearsed")
    for (const key of ["reviewCost", "upkeepCost", "extractionCost"]) {
      runs.at(-1)[key] = 1e-18
      assert.equal(review(), "budget exceeded")
      delete runs.at(-1)[key]
    }
    runs[0].calls.push({ cost: 1e-18 })
    assert.equal(review(), "budget unavailable")
  }
})
