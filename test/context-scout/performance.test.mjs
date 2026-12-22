import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { appendFileSync, readSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { limits } from "../../src/context_scout/contract.mjs"
import { readText } from "../../src/context_scout/reads.mjs"
import { bestMatch, queryFor } from "../../src/context_scout/search.mjs"
import { scout } from "../../src/context_scout/scout.mjs"
import { fixture } from "./repo.mjs"

test("filter preserves full matching for inflections, phrases, identifiers and Unicode", () => {
  const lines = [
    "function retryDelivery() {}", "const retried = policies", "libraries queried",
    "recovering jobs", "export function calculateInvoice() {}", "calculated invoices",
    "mixedCase123", "café İSTANBUL", "Kelvin", "quoted phrase", "foo$bar", "unrelated",
  ]
  for (const task of ["retry", "policy", "library", "query", "recovery", "calculate", "calculated",
    "mixedCase123", "retryDelivery", "retryShipment", "café", "kelvin", '"quoted phrase" jobs', "foo$bar"]) {
    const query = queryFor(task, "auto")
    for (const line of lines) {
      const match = q => bestMatch("file.js", line, q, new Set(), () => false)
      assert.deepEqual(match(query), match({ ...query, filter: null }), task + " / " + line)
    }
  }
})

test("impossible lines skip tokenization without hiding long lines or cancellation", () => {
  const query = queryFor("delivery", "discover")
  assert.equal(query.filter.test("unrelated"), false)
  const gaps = new Set()
  const lines = ["x".repeat(limits.lineChars + 1), ...Array(128).fill("unrelated"), "delivery"]
  let checks = 0
  const hit = bestMatch("file.js", lines.join("\n"), query, gaps, () => ++checks > 0)
  assert.equal(checks, 1)
  assert.ok(gaps.has("Skipped long lines"))
  assert.equal(hit, undefined)
})

test("short, interrupted and changing reads charge only consumed bytes and expose a gap", t => {
  const { repo } = fixture(t, { "sample.js": "x".repeat(9000) })
  const scan = read => readText(realpathSync(repo), "sample.js", limits, 9000, read)
  for (const cutoff of [10, 8200]) {
    const result = scan((fd, buffer, offset, size) =>
      readSync(fd, buffer, offset, Math.min(size, cutoff - offset)))
    assert.deepEqual(result, { gap: "changed during read", bytes: cutoff })
  }
  const failed = scan((fd, buffer, offset, size) => {
    if (offset) throw new Error("interrupted")
    return readSync(fd, buffer, offset, size)
  })
  assert.deepEqual(failed, { gap: "unavailable", bytes: 8192 })
  const changed = scan((fd, buffer, offset, size) => {
    const bytes = readSync(fd, buffer, offset, size)
    if (!offset) appendFileSync(join(repo, "sample.js"), "!")
    return bytes
  })
  assert.deepEqual(changed, { gap: "changed during read", bytes: 9000 })
})

test("first and repeated scans retain the same coverage under binary pressure", async t => {
  const files = { "z.js": "function targetAction() {}" }
  for (let i = 0; i < 16; i++) files[i + ".bin"] = Buffer.alloc(limits.fileBytes)
  const { repo } = fixture(t, files)
  const times = []
  for (let i = 0; i < 4; i++) {
    const start = performance.now()
    const r = await scout({ repo, task: "targetAction" })
    times.push(Math.round(performance.now() - start))
    assert.equal(r.partial, false)
    assert.equal(r.counts.bytes, 16 * 8192 + files["z.js"].length)
    assert.equal(r.sources[0].path, "z.js")
  }
  t.diagnostic("First scan ms " + times[0] + ", repeated ms " + times.slice(1).join(", "))
})

test("a provisional lead is detached and cancellation still stops the single scan", async t => {
  const { repo } = fixture(t, { "a.js": "enqueueParcel(input)", "b.js": "function enqueueParcel() {}" })
  const controller = new AbortController()
  let previews = 0
  const r = await scout({ repo, task: "enqueueParcel", signal: controller.signal, onPreview(preview) {
    previews++
    preview.sources[0].path = "changed"
    controller.abort()
  } })
  assert.equal(previews, 1)
  assert.equal(r.sources[0].path, "a.js")
  assert.equal(r.counts.bytes, Buffer.byteLength("enqueueParcel(input)"))
  assert.ok(r.partial && r.gaps.includes("Search cancelled"))
})
