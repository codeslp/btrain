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
