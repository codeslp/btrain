import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { evaluate, readExercise } from "../../src/brain_train/context/pronto.mjs"
import { compare, localRun } from "../../src/brain_train/harness/scout-pronto.mjs"
import { given, source } from "./exercise.mjs"

const harness = fileURLToPath(new URL("../../src/brain_train/harness/scout-pronto.mjs", import.meta.url))
const pinned = process.env.BTRAIN_PRONTO_FIXTURE

test("mirrors count once, the check completes the task and an edit makes it stale", () => {
  const [mirrors, complement, edited] = evaluate(readExercise(given()))
  assert.deepEqual([mirrors.covered, mirrors.missing, mirrors.eligibleOrigins], [["documented-rule"], ["current-test"], 1])
  assert.deepEqual([complement.complete, complement.eligibleOrigins, complement.stale], [true, 2, []])
  assert.deepEqual([edited.complete, edited.missing, edited.stale, edited.eligibleOrigins], [false, ["current-test"], ["check"], 1])
})

test("an input with no recorded revision is stale, not current", () => {
  const value = given()
  delete value.inputs.steps[2].revisions.code
  assert.deepEqual(evaluate(readExercise(value))[2].stale, ["check"])
})

test("real local files give the same steps and both local controls hold", () => {
  const { steps, controls } = localRun()
  assert.deepEqual(steps.map(step => [step.id, step.covered.length, step.stale]), [["mirrors", 1, []], ["complement", 2, []], ["edited", 1, ["local-test"]]])
  assert.equal(controls.unrelatedEdit.complete, true)
  assert.deepEqual(controls.conflict.conflicts, ["current-test"])
  assert.equal(controls.conflict.complete, false)
  assert.deepEqual(controls.revoked.missing, ["documented-rule"])
})

test("a missing partner fixture skips only this comparison", () => {
  for (const args of [[], ["--fixture", join(tmpdir(), "no-such-fixture.json")]]) {
    const report = JSON.parse(execFileSync(process.execPath, [harness, ...args], { encoding: "utf8" }))
    assert.equal(report.status, "skipped")
    assert.equal(report.partner, undefined)
    assert.equal(report.local.steps[1].complete, true)
  }
})

test("a fixture that is not the pinned revision is refused", () => {
  assert.throws(() => compare(JSON.stringify(source())), /pinned revision/)
  const dir = mkdtempSync(join(tmpdir(), "scout-pin-"))
  try {
    writeFileSync(join(dir, "f.json"), JSON.stringify(source()))
    assert.throws(() => execFileSync(process.execPath, [harness, "--fixture", join(dir, "f.json")], { stdio: "pipe" }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("the pinned Pronto exercise agrees with the local run", { skip: pinned && existsSync(pinned) ? false : "Set BTRAIN_PRONTO_FIXTURE to compare the pinned exercise" }, () => {
  const report = compare(readFileSync(pinned))
  assert.deepEqual([report.partner.passed, report.local.score.passed], [3, 3])
})
