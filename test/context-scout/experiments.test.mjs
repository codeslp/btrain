import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { snapshot, route, fuse, screen, choices, selectLine, shortlist } from "./experiments.mjs"

test("disposable routing accepts only eligible scoped working files and follows a unique call", async t => {
  const f = fixture(t, {
    "api/order.js": "export function shipParcel() {}",
    "api/test/order.js": "test('success', () => shipParcel())",
    "api/aaa.js": "function unrelated() {}",
    "api/.env": "shipParcel",
    "outside.js": "function shipParcel() {}",
  })
  const map = await snapshot(f.repo, ["api"])
  assert.equal(map.length, 3)
  assert.deepEqual(route(map, "ship parcel").slice(0, 2), ["api/order.js", "api/test/order.js"])
  f.write("api/order.js", "export function closeOrder() {}")
  assert.equal(route(await snapshot(f.repo, ["api"]), "close order")[0], "api/order.js")
  await assert.rejects(() => snapshot(f.repo, ["../other"]))
})

test("fusion rewards agreement, removes repeats and bounds routed reads", () => {
  assert.equal(fuse(["a", "b"], ["c", "b"])[0], "b")
  assert.deepEqual(fuse(["a", "a"], ["a"]), ["a"])
  const map = Array.from({ length: 60 }, (_, i) => ({ path: String(i), test: i >= 50 }))
  const result = shortlist(map, map.map(m => m.path))
  assert.equal(result.length, 32)
  assert.equal(result.filter(n => Number(n) >= 50).length, 10)
})

test("local processing rejects ambiguous payloads and overlong inputs", () => {
  for (const value of ["", "x".repeat(2049), "person@example.org", "https://example.org", "password = value", "a\u0000b"]) {
    assert.equal(screen(value), false)
  }
  assert.equal(screen("check a delivery limit"), true)
})

test("line comparisons keep the original file, bounded candidates and fallback", () => {
  const h = { path: "delivery.js", line: 1, kind: "source", block: { start: 1, end: 4 }, span: { start: 1, end: 4 } }
  const rows = choices(h, ["function deliver() {", " if (overLimit) return false", " return true", "}", "if (overLimit) return false"], "delivery over limit")
  assert.equal(rows[0].line, 1)
  assert.ok(rows.length <= 3 && rows.some(r => r.line === 2) && !rows.some(r => r.line === 5))
  assert.equal(selectLine(h, rows, []).line, 1)
  assert.equal(selectLine(h, rows, rows.map(() => NaN)).line, 1)
  assert.equal(selectLine(h, rows, rows.map(r => Number(r.line === 2))).line, 2)
  assert.deepEqual(choices(h, ["password = value"], "delivery"), [])
  assert.equal(h.line, 1)
})
