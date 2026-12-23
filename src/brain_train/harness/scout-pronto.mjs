#!/usr/bin/env node
// Compare the shared Pronto exercise with the same case built from local files.
// Without a supplied file this comparison is skipped. Nothing else depends on it.
// node src/brain_train/harness/scout-pronto.mjs [--fixture FILE]
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { evaluate, exercise, readExercise } from "../context/pronto.mjs"
import { digest } from "../../context_scout/identity.mjs"

// Pronto revision 00615ba, specs/008-cross-project-learning/example/context-scout.json
export const pin = Object.freeze({ revision: "00615ba", sha256: "67e039bb626cf4dccfc2495f844cb8ae8e7e8eb7ec4e17a3d480999ff6edc51c" })

// Part the answers from the inputs. Only the scorer keeps the second half.
export function separate(source) {
  const { id, version, inputs, expected } = JSON.parse(source)
  return { given: { id, version, inputs }, key: expected }
}

const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort())

export function scoreSteps(steps, key) {
  if (!key || !same(steps.map(({ id }) => id), Object.keys(key))) throw new Error("The key does not match the steps")
  const rows = steps.map(step => {
    const want = key[step.id]
    return { id: step.id, covered: `${step.covered.length}/${step.covered.length + step.missing.length}`,
      passed: ["covered", "missing", "stale"].every(name => same(step[name], want[name])) && step.eligibleOrigins === want.eligibleOrigins }
  })
  return { passed: rows.filter(row => row.passed).length, total: rows.length, steps: rows }
}

// The same task from real files, plus the two controls that btrain adds.
export function localRun() {
  const dir = mkdtempSync(join(tmpdir(), "scout-pronto-"))
  try {
    const write = (name, body) => writeFileSync(join(dir, name), body)
    write("guide", "An invalid row prevents all writes.\n")
    write("implementation", "export const importRows = rows => rows.every(valid) ? save(rows) : reject()\n")
    write("test", "test('an invalid row writes nothing', () => assert.equal(writes, 0))\n")
    write("unrelated", "Release notes\n")
    const current = () => Object.fromEntries(["guide", "implementation", "test"].map(name => [name, digest(readFileSync(join(dir, name)))]))
    const tested = current(), mirrors = [1, 2, 3, 4, 5].map(n => "mirror-" + n)
    const mirrored = { id: "mirrors", add: mirrors, revisions: tested }
    const complement = { id: "complement", add: ["check-1"], revisions: tested }
    write("unrelated", "Release notes, edited\n")
    const repeat = { id: "unrelated edit", add: [], revisions: current() }
    write("implementation", "export const importRows = rows => save(rows.filter(valid))\n")
    const edited = { id: "edited", add: [], revisions: current() }
    const inputs = {
      question: "What does the import guide promise for invalid rows, and does the no-write test pass?", criteria: ["documented-rule", "current-test"],
      origins: { guide: { observation: "The guide prevents all writes.", supports: "documented-rule", requires: { guide: tested.guide } },
        "local-test": { observation: "The no-write test passed.", supports: "current-test", requires: { implementation: tested.implementation, test: tested.test } } },
      results: { ...Object.fromEntries(mirrors.map(name => [name, "guide"])), "check-1": "local-test", "check-2": "local-test" },
    }
    const run = (steps, extra) => evaluate(readExercise({ ...exercise, inputs: { ...inputs, steps } }), extra)
    // A second, conflicting test result, then a run without the withdrawn source.
    const conflicting = { ...complement, add: ["check-1", "check-2"] }
    return {
      steps: run([mirrored, complement, edited]),
      controls: {
        unrelatedEdit: run([mirrored, complement, repeat]).at(-1),
        conflict: run([mirrored, conflicting], { contradicts: ["check-2"] }).at(-1),
        revoked: run([{ ...complement, id: "revoked" }]).at(-1),
      },
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

export function compare(source) {
  const local = localRun()
  if (source === undefined) return { status: "skipped", reason: "No partner fixture was found", local }
  if (digest(source) !== pin.sha256) throw new Error("The fixture is not the pinned revision " + pin.revision)
  const { given, key } = separate(source), partner = evaluate(readExercise(given))
  return { status: "compared", pin, partner: scoreSteps(partner, key), local: { ...local, score: scoreSteps(local.steps, key) } }
}

function main() {
  const { values } = parseArgs({ options: { fixture: { type: "string" } } })
  let source
  if (values.fixture) {
    try { source = readFileSync(values.fixture) }
    catch (error) { if (error.code !== "ENOENT") throw error }
  }
  console.log(JSON.stringify(compare(source), null, 2))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
