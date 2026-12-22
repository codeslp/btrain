import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { setup, row } from "./impact.mjs"
import { compare, decide, selectCases } from "../../src/brain_train/harness/scout-cochange.mjs"

function history(t) {
  const f = setup(t, { "a.mjs": "0", "pair.mjs": "0", "busy.mjs": "0", "old.mjs": "same\nlines\nhere\n0" })
  let n = 0
  f.touch = (...files) => {
    n++
    for (const file of files) f.write(file, (file === "old.mjs" || file === "new.mjs" ? "same\nlines\nhere\n" : "") + n)
    f.git("add", "-A")
    f.git("commit", "-qm", "change " + n)
  }
  return f
}

test("repeated pairs lead with counts, single pairs and bulk edits do not", t => {
  const f = history(t)
  f.touch("a.mjs", "pair.mjs")
  f.touch("a.mjs", "pair.mjs")
  f.touch("a.mjs", "once.mjs")
  for (let i = 0; i < 4; i++) f.touch("busy.mjs")
  const bulk = Array.from({ length: 51 }, (_, i) => "bulk/" + i + ".mjs")
  f.touch("a.mjs", "busy.mjs", ...bulk)
  f.touch("a.mjs", "busy.mjs", ...bulk)
  const report = f.impact(["--file", "a.mjs", "--co-change"])
  const leads = report.findings.filter(x => x.explanations[0].relation === "changed together")
  assert.deepEqual(leads.map(x => x.path), ["pair.mjs"])
  assert.deepEqual([leads[0].basis, leads[0].explanations[0].joint, leads[0].explanations[0].commits], ["historical", 3, 4])
  assert.equal(row(f.impact(["--file", "a.mjs"]), "pair.mjs"), undefined)
})

test("a rename carries earlier joint commits to the current path", t => {
  const f = history(t)
  f.touch("a.mjs", "old.mjs")
  f.git("mv", "old.mjs", "new.mjs")
  f.git("commit", "-qm", "rename")
  f.touch("a.mjs", "new.mjs")
  const report = f.impact(["--file", "a.mjs", "--co-change"])
  assert.equal(row(report, "new.mjs").explanations[0].joint, 3)
})

test("sparse history offers no co-change lead", t => {
  const f = history(t)
  const report = f.impact(["--file", "a.mjs", "--co-change"])
  assert.equal(report.outcome, "no-observed-links")
})

test("the comparison freezes cases by rule and leaves inconclusive hints off", async t => {
  const f = history(t)
  f.touch("a.mjs", "pair.mjs")
  f.touch("a.mjs", "pair.mjs")
  const head = f.git("rev-parse", "HEAD").toString().trim()
  const cases = selectCases(f.repo, { head })
  assert.deepEqual(cases.map(c => [c.seed, c.expected]), [["a.mjs", ["pair.mjs"]], ["a.mjs", ["pair.mjs"]]])
  const rows = await compare(f.repo, cases)
  // Only the parent of the latest commit already holds two joint commits.
  assert.deepEqual(rows.map(r => r.hints.targets), [["pair.mjs"], []])
  assert.equal(f.git("rev-parse", "HEAD").toString().trim(), head)
  assert.equal(decide([]).recommendation, "leave off")
  const arm = (targets, ms = 1) => ({ targets, ms })
  const base = { expected: ["x"], direct: arm(["y"]) }
  assert.equal(decide([{ ...base, hints: arm(["x"]) }]).recommendation, "enable")
  assert.equal(decide([{ ...base, hints: arm(["y", "z"]) }]).recommendation, "leave off")
  assert.equal(decide([{ ...base, hints: arm(["x"], 900) }]).recommendation, "leave off")
  assert.equal(decide([{ expected: ["x", "w", "v"], direct: arm(["x"]), hints: arm(["w", "v"]) }]).recommendation, "leave off")
})
