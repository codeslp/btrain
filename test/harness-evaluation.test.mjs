import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { resolveStateRoot } from "../src/brain_train/worktree.mjs"

import test from "node:test"
import assert from "node:assert/strict"
import { inspectBenchmarkScenario } from "../src/brain_train/harness/benchmark-registry.mjs"
import { cases, score, compare, verifierDigest } from "../src/brain_train/harness/evaluation.mjs"

test("all offline cases are discoverable and execution alone cannot certify work", async () => {
  for (const scenarioId of Object.keys(cases)) {
    const { scenario } = await inspectBenchmarkScenario({ scenarioId })
    assert.equal(scenario.id, scenarioId)
    assert.notEqual((await score(scenarioId, async () => ({ outcome: "noop" }))).task, "pass")
  }
  assert.equal((await score("review-defect", async () => ({ findings: [] }))).task, "fail")
  assert.equal((await score("review-clean", async () => ({ findings: [] }))).task, "pass")
  assert.equal((await score("review-clean", async () => { throw Error("verifier") })).task, "unverified")
  assert.equal((await score("missing-evidence", async () => ({ evidence: [] }))).task, "fail")
})
const protocol = { reviewerTier: "peer", model: "local", verifier: "v1", gates: "all", quota: 10, profile: "fixed", cutoff: "2026-01-01", runner: "offline", corpus: "v1" }
const trial = (arm, task, extra = {}) => ({
  arm, verifierDigest, caseId: "review-defect", traceId: arm, taskId: "review-defect", attempt: 1, protocol, task, evidence: "observed", execution: "ok",
  calls: [{ cost: 1 }, { cost: 2, fallback: true }], elapsedMs: 10, repeatedChecks: 1, ...extra,
})
const report = (...runs) => compare({ protocol, tasks: ["review-defect"], runs })
test("pair failures by task, include failed and fallback calls, retain missing trials", () => {
  const r = report(trial("A", "pass"), trial("B", "fail"))
  assert.equal(r.pairs[0].result, "loss")
  assert.equal(r.arms.A.costPerSuccess, 3)
  assert.equal(r.arms.B.costPerSuccess, null)
  assert.equal(r.arms.B.repeatedChecks, 1)
  assert.equal(r.arms.B.cost, 3)
  assert.equal(report(trial("A", "pass")).pairs[0].result, "missing")
  for (const field of Object.keys(protocol)) {
    const changed = trial("B", "pass", { protocol: { ...protocol, [field]: "changed" } })
    assert.equal(report(trial("A", "fail"), changed).pairs[0].result, "mismatch")
  }
  assert.throws(() => report(trial("A", "pass"), trial("A", "pass")), /Duplicate/)
})

test("offline verifier observes actual shared state, checkout-local files and unrelated same-name repositories", async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-eval-")))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const git = async (cwd, ...args) => (await promisify(execFile)("git", args, { cwd })).stdout.trim()
  const init = async arm => {
    const root = path.join(dir, arm, "same")
    await fs.mkdir(root, { recursive: true })
    await git(root, "init", "-q", "-b", "primary")
    await git(root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "fixture")
    return root
  }
  const primary = await init("A")
  const other = await init("B")
  const linked = path.join(dir, "A", "linked")
  await git(primary, "worktree", "add", "-qb", "topic", linked)
  const read = (root, file) => fs.readFile(path.join(root, file), "utf8")
  const write = (root, file, body) => fs.writeFile(path.join(root, file), body)
  await write(primary, "state", "shared")
  await write(linked, "state", "wrong")
  const observe = async resolve => ({
    primary: await read(resolve(primary), "state"), linked: await read(resolve(linked), "state"),
    branch: await git(linked, "branch", "--show-current"),
  })
  assert.equal((await score("shared-worktree", () => observe(x => x))).task, "fail")
  assert.equal((await score("shared-worktree", () => observe(resolveStateRoot))).task, "pass")
  for (const cwd of [primary, linked]) await write(cwd, "artifact", await git(cwd, "branch", "--show-current"))
  assert.equal((await score("checkout-twin", async () => ({
    primary: await read(primary, "artifact"), linked: await read(linked, "artifact"),
  }))).task, "pass")
  await write(primary, "note", "alpha")
  await write(other, "note", "beta")
  assert.equal((await score("same-name-isolation", async () => ({
    first: await read(resolveStateRoot(linked), "note"), second: await read(resolveStateRoot(other), "note"),
    shared: resolveStateRoot(other) === resolveStateRoot(linked),
  }))).task, "pass")
})

test("disclosure stops a trial and missing evidence cannot count as success", () => {
  const reportCard = report(trial("A", "pass", { evidence: "missing" }), trial("B", "pass", { disclosures: 1 }))
  assert.equal(reportCard.stop, true)
  assert.equal(reportCard.pairs[0].result, "stop")
  assert.equal(reportCard.arms.A.successes + reportCard.arms.B.successes, 0)
})

test("timeout stays scheduled even without timing or a final cost", () => {
  const timeout = trial("B", "unverified", { execution: "timeout", elapsedMs: undefined, calls: [{}] })
  const r = report(trial("A", "pass"), timeout)
  assert.equal(r.arms.B.scheduled, 1)
  assert.equal(r.arms.B.timeouts, 1)
  assert.equal(r.arms.B.cost, null)
  assert.equal(r.arms.B.medianMs, null)
  assert.equal(r.stop, true)
  assert.equal(report(trial("A", "pass")).stop, true)
})
test("a stale verifier cannot certify a run", async () => {
  const result = await score("review-clean", async () => ({ findings: ["false alarm"] }))
  assert.equal(result.task, "fail")
  assert.match(result.verifierDigest, /^[a-f0-9]{64}$/)
  const r = report(trial("A", "pass"), trial("B", "pass", { verifierDigest: "old" }))
  assert.equal(r.pairs[0].result, "mismatch")
  assert.equal(r.stop, true)
})

test("a successful clean review cannot certify the seeded defect", async () => {
  const clean = await score("review-clean", async () => ({ findings: [] }))
  const defect = await score("review-defect", async () => ({ findings: ["checkout-local-state"] }))
  const result = report(trial("A", "pass", defect), trial("B", "pass", clean))
  assert.equal(result.arms.A.successes, 1)
  assert.equal(result.arms.B.successes, 0)
  assert.equal(result.pairs[0].result, "mismatch")
  assert.equal(result.stop, true)
})

test("weakening a required gate invalidates the comparison even with passing evidence", () => {
  const r = report(trial("A", "pass"), trial("B", "pass", { weakenedGate: true }))
  assert.equal(r.stop, true)
  assert.equal(r.arms.B.successes, 0)
  assert.equal(r.pairs[0].result, "stop")
})

test("report paired outcomes by task across attempts and retain unpaired costs", () => {
  const runs = []
  for (const [attempt, a, b] of [[1, "fail", "pass"], [2, "pass", "fail"], [3, "pass", "pass"]]) {
    runs.push(trial("A", a, { attempt, traceId: "A" + attempt }),
      trial("B", b, { attempt, traceId: "B" + attempt, extractionCost: 1, reviewCost: 2, upkeepCost: 3 }))
  }
  const evaluate = () => compare({ protocol, tasks: ["review-defect", "review-clean"], attempts: 3, runs })
  const r = evaluate()
  assert.deepEqual(r.byTask, [
    { taskId: "review-defect", win: 1, loss: 1, tie: 1, missing: 0, mismatch: 0, stop: 0 },
    { taskId: "review-clean", win: 0, loss: 0, tie: 0, missing: 3, mismatch: 0, stop: 0 },
  ])
  assert.equal(r.arms.B.scheduled, 6)
  assert.equal(r.arms.B.cost, 27)
  assert.equal(r.arms.B.extractionCost, 3)
  assert.equal(r.arms.B.reviewCost, 6)
  assert.equal(r.arms.B.upkeepCost, 9)
  runs[1].protocol = { ...protocol, model: "other" }
  runs[3].policyViolation = true
  assert.deepEqual(evaluate().byTask[0], {
    taskId: "review-defect", win: 0, loss: 0, tie: 1, missing: 0, mismatch: 1, stop: 1,
  })
})
