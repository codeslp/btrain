import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createTraceBundle, finalizeTraceBundle, readTraceBundleSummary } from "../src/brain_train/harness/trace-bundle.mjs"
import { assessScreen, freezePilot, planTrials, reviewPilot } from "../src/brain_train/harness/pilot.mjs"
import { compare } from "../src/brain_train/harness/evaluation.mjs"
import { trialFromTrace } from "../src/brain_train/harness/trial-trace.mjs"

const pilot = freezePilot({
  corpus: "fixtures", library: "notes", profile: "baseline", model: "local", reviewerTier: "other-lab",
  verifier: "fixture", runner: "offline", quota: "fixed", gates: "required", scorer: "1", rubric: "1",
  ceilingMicros: 150_000_000, cutoff: "2026-01-01T00:00:00.000Z",
  tasks: Array.from({ length: 12 }, (_, i) => ({
    id: "task-" + i, caseId: "review-defect", revision: "a".repeat(40), fixtureHash: "c".repeat(64),
    group: ["useful", "irrelevant", "misleading"][i % 3], files: [], tools: [],
    startsAt: "2026-01-02T00:00:00.000Z", evidence: [],
  })),
})
const rows = planTrials(pilot)
const startedAt = "2026-02-01T00:00:00.000Z"
const endedAt = "2026-02-01T00:00:01.000Z"
const secret = "PRIVATE-CONTENT"
const input = (row = rows[0], runId = "run_20260201T000000Z_abcdef") => ({
  runId, startedAt, scenarioId: row.taskId, profileId: pilot.protocol.profile,
  context: { trial: row, raw: secret, task: "pass", findings: ["checkout-local-state"] },
})
function receipt(trace, row = rows[0]) {
  return {
    traceId: trace.runId, isolationKey: row.isolationKey, protocol: pilot.protocol,
    verdict: "approve", calls: [{ cost: 0.1, prompt: secret }, { cost: 0.2, fallback: true }],
    reviewCost: 1, disclosures: 0, policyViolation: false, weakenedGate: false, lessonExposure: row.arm === "A" ? "none" : "pointer",
  }
}
function fixture(row = rows[0], index = 0) {
  const summary = { ...input(row, "run_20260201T000000Z_" + String(index).padStart(6, "0")),
    version: 1, endedAt, outcome: "pass", failureCategory: "" }
  const trace = { runId: summary.runId, summary }
  return { trace, measures: receipt(trace, row), pilot }
}
const verified = key => ({ ...key, observation: { findings: ["checkout-local-state"] } })

test("a finalized trace supplies execution metadata only, never its own score or private content", async t => {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "trial-trace-"))
  t.after(() => fs.rm(repoRoot, { recursive: true, force: true }))
  const bundle = await createTraceBundle({ repoRoot, ...input() })
  await finalizeTraceBundle(bundle.bundleDir, { repoRoot, outcome: "pass", summary: secret, endedAt })
  const trace = await readTraceBundleSummary({ repoRoot, runId: bundle.runId })
  const args = { pilot, trace, measures: receipt(trace) }
  const missing = await trialFromTrace(args)
  assert.equal(missing.task, "unverified")
  assert.equal(missing.evidence, "missing")
  const run = await trialFromTrace({ ...args, observe: key => ({ ...key, observation: { findings: [] } }) })
  assert.equal(run.task, "fail")
  assert.equal(run.execution, "ok")
  assert.equal(run.verdict, "approve")
  assert.equal(run.elapsedMs, 1000)
  assert.equal(run.lessonExposure, "none")
  assert.deepEqual(run.calls, [{ cost: 0.1 }, { cost: 0.2, fallback: true }])
  assert.ok(!JSON.stringify(run).includes(secret))
  assert.equal((await trialFromTrace({ ...args, observe: verified })).task, "pass")
})

test("reject unbound evidence, partial bundles, invalid measures and altered schedules before verification", async () => {
  let observed = 0
  for (const edit of [
    x => { x.pilot = structuredClone(pilot); x.pilot.tasks[0].fixtureHash = "b".repeat(64) },
    x => { x.trace.runId += "x" }, x => { x.measures.traceId += "x" },
    x => { x.trace.summary.version++ }, x => { x.trace.summary.endedAt = "" },
    x => { x.trace.summary.startedAt = "2026-03-01T00:00:00.000Z" },
    x => { x.trace.summary.profileId = "changed" }, x => { x.trace.summary.scenarioId = "other" },
    x => { x.trace.summary.context.trial = rows[1] }, x => { x.measures.isolationKey = "other" },
    x => { x.trace.summary.context.trial = { ...rows[0], arm: "D" } },
    x => { x.measures.calls = Array(2) }, x => { delete x.measures.weakenedGate }, x => { x.measures.calls[0].cost = -1 },
    x => { x.measures.verdict = secret }, x => { x.measures.disclosures = null },
  ]) {
    const args = fixture()
    edit(args)
    await assert.rejects(trialFromTrace({ ...args, observe: () => { observed++ } }))
  }
  assert.equal(observed, 0)
})

test("failed, skipped, mismatched and unsafe runs retain costs and cannot earn credit", async () => {
  for (const [outcome, failureCategory, execution] of [
    ["fail", "timeout", "timeout"], ["error", "unknown", "error"], ["skipped", "", "unsupported"],
    ["fail", "delivery-failure", "fail"],
  ]) {
    const args = fixture()
    Object.assign(args.trace.summary, { outcome, failureCategory })
    const run = await trialFromTrace({ ...args, observe: verified })
    assert.equal(run.execution, execution)
    assert.equal(run.task, "unverified")
    assert.equal(run.calls.length, 2)
  }
  for (const patch of [{ weakenedGate: true }, { disclosures: 1 }, { policyViolation: true },
    { protocol: { ...pilot.protocol, reviewerTier: "same-lab" } }, { calls: [{ cost: null }] }]) {
    const args = fixture()
    Object.assign(args.measures, patch)
    const run = await trialFromTrace({ ...args, observe: verified })
    assert.equal(run.task, "unverified")
    const report = compare({ protocol: pilot.protocol, tasks: [run.taskId], runs: [run] })
    assert.equal(report.arms.A.successes, 0)
    assert.equal(report.stop, true)
  }
})

test("a verifier crash or evidence from a different trace or arm cannot certify a run", async () => {
  for (const observe of [() => { throw Error(secret) }, key => verified({ ...key, traceId: "other" }),
    key => verified({ ...key, isolationKey: rows[1].isolationKey })]) {
    const run = await trialFromTrace({ ...fixture(), observe })
    assert.equal(run.task, "unverified")
    assert.equal(run.evidence, "verifier-error")
    assert.ok(!JSON.stringify(run).includes(secret))
  }
})

test("replay a 24-run screen through the independent verifier and the owner gate", async () => {
  const runs = await Promise.all(rows.map((row, index) => trialFromTrace({
    ...fixture(row, index), observe: key => row.arm === "B" ? verified(key) : { ...key, observation: { findings: [] } },
  })))
  const report = compare({ protocol: pilot.protocol, tasks: pilot.tasks.map(task => task.id),
    runs: runs.map(run => ({ ...run, reviewCost: 0.5 })) })
  assert.equal(assessScreen(pilot, report).eligible, true)
  const tampered = structuredClone(report)
  tampered.pairs[0].A.lessonExposure = "pointer"
  assert.equal(assessScreen(pilot, tampered).eligible, false)
  report.pairs[0].B.weakenedGate = true
  assert.equal(assessScreen(pilot, report).eligible, false)
  const proposal = { owner: "operator", scope: "repo", change: "one note", expected: "fewer misses", candidate: "v2", arm: "B" }
  const decide = key => ({ ...key, choice: key.action === "ceiling" ? "approve" : "advance" })
  assert.equal(reviewPilot(pilot, runs, proposal, decide).reason, "budget unavailable")
  const affordable = runs.map(run => ({ ...run, reviewCost: 0.5 }))
  const result = reviewPilot(pilot, affordable, proposal, decide)
  assert.equal(result.byTask.B.length, 12)
  assert.ok(result.byTask.B.every(task => task.win === 1))
  assert.equal(result.reason, "larger trial only")
  assert.equal(result.screen.B.successes, 12)
  assert.equal(result.screen.A.successes, 0)
  assert.equal(result.selected, "baseline")
  assert.equal(result.exposure, false)
})


test("full replay reports paired outcomes for each candidate and retains rollback without promotion", async () => {
  const runs = await Promise.all(planTrials(pilot, "full").map(async (row, i) => {
    const args = fixture(row, i)
    args.measures.reviewCost = 0.5
    return trialFromTrace({ ...args, observe: key => row.arm === "A"
      ? { ...key, observation: { findings: [] } } : verified(key) })
  }))
  const proposal = { owner: "operator", scope: "repo", change: "one note", expected: "fewer misses", candidate: "v2", arm: "C" }
  const choices = { ceiling: "approve", screen: "advance", "rollback-test": "passed" }
  const result = reviewPilot(pilot, runs, proposal, key => ({ ...key, choice: choices[key.action] }))
  assert.equal(result.reason, "promotion pending")
  assert.equal(result.selected, "baseline")
  assert.equal(result.rollback, "baseline")
  for (const arm of ["B", "C", "D"]) {
    assert.equal(result.byTask[arm].length, 12)
    assert.ok(result.byTask[arm].every(task => task.win === 3))
  }
})

test("contaminated baseline blocks the 24-run screen without dropping spend", async () => {
  const runs = await Promise.all(rows.map((row, i) => {
    const args = fixture(row, i)
    args.measures.lessonExposure = row.arm === "A" ? "detail" : "pointer"
    args.measures.reviewCost = 0.5
    return trialFromTrace({ ...args, observe: key => row.arm === "B" ? verified(key) : { ...key, observation: { findings: [] } } })
  }))
  const report = compare({ protocol: pilot.protocol, tasks: pilot.tasks.map(task => task.id), runs })
  assert.ok(report.arms.A.cost > 0)
  assert.equal(report.stop, true)
  assert.equal(assessScreen(pilot, report).eligible, false)
})

test("only D can expand details, and only A must have no exposure", async () => {
  for (const row of planTrials(pilot, "full").slice(0, 48)) {
    for (const exposure of ["none", "pointer", "detail"]) {
      const args = fixture(row)
      args.measures.lessonExposure = exposure
      const run = await trialFromTrace({ ...args, observe: verified })
      const allowed = exposure === "none" || row.arm === "D" || (row.arm !== "A" && exposure === "pointer")
      assert.equal(run.task, allowed ? "pass" : "unverified")
    }
  }
})
