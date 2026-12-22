import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"

test("silent e variants find definitions without weakening exact or quoted queries", async t => {
  const { repo } = fixture(t, {
    "a.py": "def trace_request(): pass", "b.js": "export function decodeEvent() {}",
    "c.js": "function saveReport() {}", "d.js": "function encodeEvent() {}",
  })
  for (const [task, file] of [["Where is a request traced?", "a.py"], ["Where is an event decoded?", "b.js"],
    ["How is a report saved?", "c.js"]]) {
    const r = await scout({ repo, task })
    assert.deepEqual(r.sources.map(h => h.path), [file])
    assert.equal(r.sources[0].basis, "definition")
  }
  for (const task of ['"traced"', "traced", "decodeEvents"]) {
    assert.equal((await scout({ repo, task })).sources.length, 0)
  }
})

test("long tasks keep literal constraints and expose narrowing", async t => {
  const { repo } = fixture(t, { "one.js": "export const a = 'only here'", "two.js": "word1 word2" })
  const task = Array.from({length: 65}, (_, i) => "word" + i).join(" ") + ' "only here"'
  const r = await scout({ repo, task })
  assert.deepEqual(r.sources.map(x => x.path), ["one.js"])
  assert.match(r.gaps.join(" "), /terms/i)
  assert.equal(r.partial, true)
})

test("one pass preserves definitions and leaves room for test leads", async t => {
  const files = { "test/a.js": "retryOrder()", "test/b.js": "retryOrder()", "test/c.js": "retryOrder()" }
  for (let i = 0; i < 6; i++) files[i + ".js"] = "function retryOrder() {}"
  const { repo } = fixture(t, files)
  const r = await scout({ repo, task: "Where is an order retried?" })
  assert.equal(r.sources.filter(x => x.kind === "test").length, 2)
  assert.equal(r.sources[0].basis, "definition")
  assert.equal(r.counts.scanned, 9)
  assert.equal(r.verified, false)
  assert.equal((await scout({ repo, task: "retryOrder", limit: 1 })).sources[0].kind, "source")
})

test("direct use outranks imports and comments, without inventing a call", async t => {
  const { repo } = fixture(t, {
    "client.js": "import { shipParcel } from './api'\n// shipParcel()\nshipParcel()",
    "guide.js": "// shipParcel()",
  })
  const r = await scout({ repo, task: "shipParcel" })
  assert.equal(r.sources[0].line, 3)
  assert.equal(r.sources[0].role, "caller")
  assert.equal(r.sources[1].role, undefined)
})

test("a weak second test cannot evict the fourth implementation", async t => {
  const files = {
    "test/order.test.js": "retryOrder()",
    "test/unrelated.test.js": "// retry order",
  }
  for (let i = 0; i < 4; i++) files[i + ".js"] = "function retryOrder" + i + "() { retryOrder() }"
  const { repo } = fixture(t, files)
  const r = await scout({ repo, task: "Where is an order retried?" })
  assert.equal(r.sources.filter(s => s.kind === "source").length, 4)
  assert.ok(r.sources.some(s => s.path === "test/order.test.js"))
  assert.equal(r.counts.scanned, 6)
})

test("a matching guard outranks a comment and incidental string", async t => {
  const { repo } = fixture(t, { "sync.ts": [
    "// where are sync errors rejected before dispatch?",
    "const label = 'sync errors rejected before dispatch'",
    "if (syncError) throw rejectDispatch()",
  ].join("\n") })
  const r = await scout({ repo, task: "Where are sync errors rejected before dispatch?" })
  assert.equal(r.sources[0].line, 3)
  assert.equal(r.sources[0].role, "guard")
})

test("a direct retry test outranks nearby setup but never proves execution", async t => {
  const { repo } = fixture(t, {
    "src/parcel.ts": "export function retryParcel() {}",
    "src/vendor.ts": "export function retryVendor() {}",
    "test/a.test.ts": "const label = 'parcel retry delivery errors'",
    "test/z.test.ts": "import {retryParcel} from '../src/parcel'\nretryParcel()",
  })
  const r = await scout({ repo, task: "parcel retry delivery errors", limit: 2 })
  const check = r.sources.find(x => x.kind === "test")
  assert.equal(check.path, "test/z.test.ts")
  assert.equal(check.line, 2)
  assert.equal(check.relatedTo, r.sources.find(h => h.kind === "source").id)
  assert.equal(r.verified, false)
})

test("generic assertion syntax cannot outrank a more specific test fixture", async t => {
  const { repo } = fixture(t, {
    "src/load.js": "function loadParcelReceipt() {}",
    "test/a.js": "assert(loadParcel())",
    "test/z.js": "const name = 'load parcel receipt'",
  })
  const result = await scout({ repo, task: "load parcel receipt", limit: 2 })
  assert.equal(result.sources.find(x => x.kind === "test").path, "test/z.js")
})

test("a refined second test stays eligible ahead of an incidental production mention", async () => {
  const { rank } = await import("../../src/context_scout/search.mjs")
  for (const role of ["check", "assertion"]) {
    const sources = [1, 2, 3, 4].map(i => ({ kind: "source", path: "src/" + i, score: 90 - i }))
    const tests = [
      { kind: "test", path: "test/one", role: "assertion", score: 87 },
      { kind: "test", path: "test/two", role, score: 70 },
    ]
    const picked = rank([...sources, ...tests], 5, true)
    assert.ok(picked.includes(tests[1]), role)
    assert.equal(picked[0], sources[0])
    assert.equal(picked.filter(h => h.kind === "source").length, 3)
  }
})
