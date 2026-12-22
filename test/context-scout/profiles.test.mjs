import "../helpers/session-env.mjs"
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

test("bind JS and Python verification to package-local definitions, never a namesake", async t => {
  const { repo } = fixture(t, {
    "js/package.json": "{}", "other/package.json": "{}",
    "js/src/api.ts": "export function shipParcel() {}",
    "other/src/api.ts": "export function shipParcel() {}",
    "js/parcel.spec.ts": "import { shipParcel } from './src/api'\nshipParcel()",
    "py/pyproject.toml": "", "py/core/__init__.py": "", "py/core/api.py": "def shipParcel(): pass",
    "py/parcel_test.py": "from core.api import shipParcel\nshipParcel()",
    "specs/032-parcel.md": "FR-02 shipParcel",
    "specs/032-parcel-tasks.md": "FR-02 shipParcel",
    "js/test/feature.test.ts": "// Spec 032 FR-02 shipParcel",
  })
  const r = await scout({ repo, task: "shipParcel", limit: 12 })
  const by = name => r.sources.find(x => x.path === name)
  for (const [check, source] of [["js/parcel.spec.ts", "js/src/api.ts"], ["py/parcel_test.py", "py/core/api.py"]]) {
    assert.equal(by(check).kind, "test")
    assert.ok(by(check).relatedTo)
    assert.equal(by(check).relatedTo, by(source).id)
  }
  assert.equal(by("js/test/feature.test.ts").specRef, by("specs/032-parcel.md").id)
  assert.equal(by("specs/032-parcel-tasks.md").specRef, by("specs/032-parcel.md").id)
  assert.equal(r.sources[0].basis, "definition")
  assert.equal(r.verified, false)
})

test("ambiguous duplicate definitions never produce an invented test link", async t => {
  const { repo } = fixture(t, {
    "a.js": "function sendQueue() {}", "b.js": "function sendQueue() {}", "test/send.js": "sendQueue()",
  })
  const r = await scout({ repo, task: "sendQueue" })
  const check = r.sources.find(x => x.kind === "test")
  assert.equal(check.ambiguous, true)
  assert.equal(check.relatedTo, undefined)
})

test("an explicit other import prevents a namesake verification link", async t => {
  const { repo } = fixture(t, {
    "src/publish.js": "export function pushChanges() {}",
    "test/check.test.js": "import { pushChanges } from '../mock'\npushChanges()",
  })
  const r = await scout({ repo, task: "pushChanges" })
  assert.equal(r.sources.find(h => h.kind === "test").relatedTo, undefined)
})
