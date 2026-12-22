import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { scout } from "../../src/context_scout/scout.mjs"
import { limits } from "../../src/context_scout/contract.mjs"
import { fixture } from "./repo.mjs"

// One invented fixture per retrieval failure confirmed in docs/context-scout.md.
// Each fixture fails on the original command (`fa165fc`) and passes since `7b49053`.
// Names and text are synthetic. None comes from a pilot repository.
const failures = [
  { name: "a fabricated identifier returned primary leads", task: "shipParcelMissingV9",
    files: { "src/parcel.js": "export function shipParcel() {}\n" }, first: null },
  { name: "tracked guidance was invisible", task: "Parcel handling standards",
    files: { ".claude/skills/parcel/SKILL.md": "# Parcel handling standards\n", "src/a.js": "const other = 1\n" }, first: ".claude/skills/parcel/SKILL.md" },
  { name: "a noun form missed its action", task: "Where are parcels validated?",
    files: { "src/check.js": "export function validateParcel(parcel) {}\n", "src/list.js": "export function listParcels() {}\n" }, first: "src/check.js" },
  { name: "a silent e hid the definition", task: "How is freight calculated?",
    files: { "src/freight.js": "export function calculateFreight() {}\n", "src/label.js": "export function printFreight() {}\n" }, first: "src/freight.js" },
]

for (const { name, task, files, first } of failures) {
  test(name, async t => {
    const { repo } = fixture(t, files)
    const result = await scout({ repo, task })
    assert.equal(result.sources[0]?.path ?? null, first)
    assert.equal(result.verified, false)
  })
}

test("binary files no longer exhaust the read budget before the source", async t => {
  const files = { "z/parcel.js": "export function shipParcel() {}\n" }
  for (let i = 0; i < 17; i++) files[`a/${i}.bin`] = Buffer.alloc(limits.fileBytes)
  const { repo } = fixture(t, files)
  const result = await scout({ repo, task: "shipParcel" })
  assert.equal(result.sources[0].path, "z/parcel.js")
  assert.equal(result.partial, false)
})
