import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"

test("compose inert profiles, scope duplicate names and label only direct syntax", async t => {
  const { repo } = fixture(t, {
    "one/package.json": "not executable", "two/pyproject.toml": "broken",
    "one/run.ts": "export function shipParcel() {}", "two/run.py": "def shipParcel(): pass",
    "one/use.ts": "shipParcel()", "one/in.ts": "import { shipParcel } from './run'",
    "specs/099-parcel.md": "shipParcel",
  })
  const opts = { repo, task: "shipParcel" }
  const r = await scout(opts)
  assert.deepEqual(r.profiles, ["generic", "javascript", "python", "specs"])
  assert.equal(r.sources[0].ambiguous, true)
  assert.deepEqual(r.sources.slice(0, 2).map(x => x.package), ["one", "two"])
  assert.deepEqual(r.sources.filter(x => x.basis === "reference").map(x => x.role), ["caller", "import"])
  assert.equal(r.sources.find(x => x.spec)?.spec, "099")
  assert.deepEqual((await scout({ ...opts, scope: ["one"] })).profiles, ["generic", "javascript"])
  assert.deepEqual((await scout({ ...opts, profile: ["generic"] })).profiles, ["generic"])
  await assert.rejects(scout({ ...opts, profile: ["plugin"] }), /profile/)
})
