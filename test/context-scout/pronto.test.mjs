import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { evaluate, exposeReferences, readExercise } from "../../src/brain_train/context/pronto.mjs"
import { scoreSteps, separate } from "../../src/brain_train/harness/scout-pronto.mjs"
import { given, source } from "./exercise.mjs"

const refused = /Partner evidence refused/

test("the reader refuses a record that carries its answers", () => {
  assert.throws(() => readExercise(source()), refused)
  assert.throws(() => readExercise({ ...given(), expected: source().expected }), refused)
  const hidden = given()
  hidden.inputs.steps[0].expected = { covered: ["PRIVATE"] }
  assert.throws(() => readExercise(hidden), error => refused.test(error.message) && !error.message.includes("PRIVATE"))
})

test("private reports and other extra fields are refused without repeating them", () => {
  for (const change of [
    value => { value.inputs.origins.handbook.privateReport = "SECRET" },
    value => { value.inputs.SECRET = 1 },
    value => { value.notebook = "SECRET" },
    value => { value.inputs.steps[0].command = "SECRET" },
  ]) {
    const value = given()
    change(value)
    assert.throws(() => readExercise(value), error => refused.test(error.message) && !error.message.includes("SECRET"))
  }
})

test("only the pinned exercise, version and known references are accepted", () => {
  for (const change of [
    value => { value.id = "other" }, value => { value.version = 2 }, value => { value.version = "1" },
    value => { value.inputs.criteria = [] }, value => { value.inputs.criteria.push("toString") },
    value => { value.inputs.origins.handbook.supports = "constructor" },
    value => { value.inputs.results.a = "missing" }, value => { value.inputs.steps[0].add = ["missing"] },
    value => { value.inputs.steps = [] }, value => { value.inputs.steps[1].add = ["a"] }, value => { value.inputs.steps[0].add = ["a", "a"] },
    value => { value.inputs.origins["x\u0007"] = value.inputs.origins.check }, value => { value.inputs.results["n".repeat(1001)] = "check" }, value => { value.inputs.steps = Array(17).fill(value.inputs.steps[2]) },
    value => { value.inputs.question = "line\nbreak" }, value => { value.inputs.origins.handbook.observation = "" },
    value => { value.inputs.origins.handbook.requires = { handbook: 1 } }, value => { value.inputs.origins = null },
    value => { value.inputs = [] },
  ]) {
    const value = given()
    change(value)
    assert.throws(() => readExercise(value), refused, change.toString())
  }
  for (const value of [null, undefined, [], "text"]) assert.throws(() => readExercise(value), refused)
})

test("the reader and adoption modules can reach no file, process or network", () => {
  const seen = new Set()
  const visit = url => {
    if (seen.has(url.href)) return
    seen.add(url.href)
    const code = readFileSync(url, "utf8")
    assert.doesNotMatch(code, /\bfetch\(|\bimport\(|\brequire\(|\bprocess\./, url.href)
    for (const [, target] of code.matchAll(/(?:\bfrom|\bimport) "([^"]+)"/g)) {
      if (target.startsWith(".")) visit(new URL(target, url))
      else assert.equal(target, "node:crypto", url.href)
    }
  }
  for (const name of ["pronto", "adoption"]) visit(new URL(`../../src/brain_train/context/${name}.mjs`, import.meta.url))
  assert.ok(seen.size > 3, "indirect imports are followed")
})

test("the scorer keeps the answers apart and reports a wrong step", () => {
  const { given, key } = separate(JSON.stringify(source()))
  assert.deepEqual(Object.keys(given), ["id", "version", "inputs"])
  const steps = evaluate(readExercise(given))
  assert.equal(JSON.stringify(steps).includes("expected"), false)
  assert.deepEqual(scoreSteps(steps, key), { passed: 3, total: 3, steps: [
    { id: "mirrors", covered: "1/2", passed: true }, { id: "complement", covered: "2/2", passed: true }, { id: "edited", covered: "1/2", passed: true }] })
  for (const [name, value] of [["covered", []], ["missing", ["current-test"]], ["stale", ["check"]], ["eligibleOrigins", 1]]) {
    const wrong = structuredClone(key)
    wrong.complement[name] = value
    assert.equal(scoreSteps(steps, wrong).passed, 2, name)
  }
  assert.throws(() => scoreSteps(steps, undefined), /key/)
  assert.throws(() => scoreSteps(steps.slice(1), key), /key/)
})

const now = 1000
const reference = extra => ({ kind: "notebook", id: "run-1", revision: "r1", scope: ["btrain"], audience: ["claude"], expiresAt: 2000, ...extra })
const use = extra => ({ project: "btrain", reader: "claude", now, check: async () => "current", ...extra })

test("a reference is shown only after its owner confirms it now", async () => {
  const seen = []
  const shown = await exposeReferences([reference()], use({ check: async value => { seen.push(value); return "current" } }))
  assert.deepEqual(shown, { references: [{ kind: "notebook", id: "run-1", revision: "r1" }], gaps: [], actions: [] })
  assert.deepEqual(seen, [{ kind: "notebook", id: "run-1", revision: "r1" }])
  assert.ok(Object.isFrozen(shown) && Object.isFrozen(shown.references[0]) && Object.isFrozen(seen[0]))
  for (const standing of ["withdrawn", "", undefined, true]) {
    const hidden = await exposeReferences([reference()], use({ check: async () => standing }))
    assert.deepEqual(hidden, { references: [], gaps: ["notebook reference · withheld"], actions: [] })
  }
  const down = await exposeReferences([reference()], use({ check: async () => { throw new Error("run-1 private") } }))
  assert.deepEqual(down.gaps, ["notebook reference · unavailable"])
})

test("another project, another reader or an expired reference is never checked", async () => {
  // A thrown failure would be caught and hidden, so count the calls.
  let asked = 0
  const check = async () => { asked++; return "current" }
  for (const extra of [{ scope: ["other"] }, { audience: ["codex"] }, { expiresAt: now }]) {
    assert.deepEqual((await exposeReferences([reference(extra)], use({ check }))).references, [])
  }
  assert.deepEqual((await exposeReferences([reference()], use({ check, now: undefined }))).references, [])
  assert.equal(asked, 0)
  for (const extra of [{ kind: "lane" }, { expiresAt: Infinity }, { body: "SECRET" }, { scope: "btrain" }]) {
    await assert.rejects(exposeReferences([reference(extra)], use({ check })), error => refused.test(error.message) && !error.message.includes("SECRET"))
  }
  await assert.rejects(exposeReferences(Array(33).fill(reference()), use()), refused)
})
