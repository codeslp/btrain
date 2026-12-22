import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, measure, monorepo, percentile, summarize as timings } from "../../src/brain_train/harness/scout-performance.mjs"
import { runLocal, shadow, summarize } from "../../src/brain_train/harness/scout-pilot.mjs"
import { report } from "../../src/brain_train/harness/scout-score.mjs"
import { baseline } from "../../src/brain_train/harness/scout-baseline.mjs"
import { cli } from "./continuity.mjs"

const groups = ["routine", "discovery", "history", "evidence", "reuse", "provider"]
const cases = groups.flatMap(group => Array.from({ length: 5 }, (_, i) => ({ id: group + i, group })))
const row = (id, path, investigation = {}) => ({ id, sources: path ? [{ path, line: 1 }] : [], investigation: { action: "search", covered: [], ...investigation } })

test("the report keeps every local case in the denominator and names each paired loss", () => {
  const key = cases.map(({ id, group }) => group === "routine"
    ? { id, expect: { action: id === "routine4" ? "search" : "skip" } }
    : { id, criteria: { file: [{ path: "right" }] }, ...(group === "reuse" && { expect: { covered: ["implementation"], withheld: ["stale"] } }) })
  const local = cases.filter(c => c.group !== "provider")
  const before = local.map(c => row(c.id, "right", { covered: ["implementation"], bytes: 1 }))
  const after = local.map(c => c.group === "routine" ? row(c.id, null, { action: "skip" }) : row(c.id, "right", { covered: ["implementation"], bytes: 2, externalCalls: 0 }))
  after.find(r => r.id === "discovery0").sources = [{ path: "wrong", line: 1 }]
  after.find(r => r.id === "reuse1").sources = [{ path: "stale", line: 1 }]
  after.find(r => r.id === "reuse2").error = true
  after.splice(after.findIndex(r => r.id === "reuse3"), 1)
  const result = report(cases, [...before, row("provider0", "right")], after, key)
  assert.deepEqual(result.cases, { local: 25, excluded: 5, located: 20 })
  assert.deepEqual(result.retrieval.discovery.file, { total: 5, baseline: 5, candidate: 4, losses: 1, gains: 0 })
  assert.equal(result.retrieval.provider, undefined)
  const { skips, unsafeSkips, coverage, withheld } = result.investigation
  assert.deepEqual([skips.total, skips.baseline, skips.candidate], [4, 0, 4])
  assert.deepEqual(unsafeSkips.gains, ["routine4"], "a skip that needed research is reported")
  assert.deepEqual(coverage.losses, ["reuse2.implementation", "reuse3.implementation"])
  assert.deepEqual(withheld.losses, ["reuse1.stale", "reuse2.stale", "reuse3.stale"], "an absent result earns no credit")
  assert.deepEqual(result.unfinished, { baseline: [], candidate: ["reuse2", "reuse3"] })
  assert.throws(() => report(cases.slice(1), before, after, key), /five routine/)
  assert.throws(() => report(cases, before, after, key.slice(1)), /label/)
})

test("shadow results never reach or alter the baseline briefing", async () => {
  const briefing = { text: "baseline", verdict: "pending", sources: [{ path: "a" }, { path: "b" }] }
  const rows = []
  const run = (candidate, timeoutMs) => shadow({ id: "t", baseline: async () => briefing, candidate, record: async r => { rows.push(r) }, timeoutMs })
  assert.deepEqual(await run(async () => {
    briefing.verdict = "approved"
    return { text: "private candidate prompt", partial: true, sources: [{ path: "b" }, { path: "c" }] }
  }), { ...briefing, verdict: "pending" })
  assert.deepEqual([rows[0].shared, rows[0].baselineOnly, rows[0].candidateOnly, rows[0].partial], [1, 1, 1, true])
  assert.doesNotMatch(JSON.stringify(rows), /prompt|"a"|"c"/)
  await run(async () => { throw new Error("refused") })
  let aborted = false
  await run(({ signal }) => new Promise(() => signal.addEventListener("abort", () => { aborted = true })), 10)
  assert.equal(aborted, true)
  assert.deepEqual(rows.slice(1), [{ id: "t", error: true }, { id: "t", error: true }])
  assert.equal((await shadow({ id: "t", baseline: async () => briefing, candidate: async () => ({}), record() { throw new Error("full") } })).text, "baseline")
  const total = summarize(rows)
  assert.deepEqual([total.tasks, total.failed, total.partial, total.shared], [3, 2, 1, 1])
})

test("each local case runs once per arm, and later edits withhold the saved source", () => {
  const files = { "src/parcel.js": "// Ship a parcel\nexport function shipParcel() {}\n", "src/other.js": "const other = 1\n" }
  const base = { group: "reuse", task: "How do we ship a parcel?", scopes: [], files }
  const list = [
    { ...base, id: "changed", observations: { history: "none", edits: { "src/parcel.js": "export function shipParcel() { return 1 }\n" } } },
    { ...base, id: "deleted", observations: { history: "none", edits: { "src/parcel.js": null } } },
    { ...base, id: "unrelated", observations: { history: "none", edits: { "src/other.js": "const other = 2\n" } } },
    { ...base, id: "fix", group: "routine", task: "Fix a typo in the docs", observations: { history: "none" } },
    { ...base, id: "outside", group: "provider" },
  ]
  const plans = list.filter(c => c.observations).map(c => ({ ...baseline(c), id: c.id }))
  const rows = runLocal(list, plans, { cli })
  const by = Object.fromEntries(rows.candidate.map(r => [r.id, r]))
  assert.deepEqual(Object.keys(by), ["changed", "deleted", "unrelated", "fix"])
  assert.deepEqual([by.changed, by.deleted, by.unrelated].map(r => r.sources.length), [0, 0, 1])
  assert.deepEqual(by.unrelated.investigation.covered, ["implementation"])
  assert.equal(by.unrelated.investigation.reread, 0)
  assert.equal(by.fix.investigation.action, "skip")
  // The native arm needs ripgrep. Without it the row is an error, never a miss.
  const native = rows.baseline.find(r => r.id === "changed")
  assert.ok(native.error || native.sources[0].path === "src/parcel.js", JSON.stringify(native))
})

test("a failed native search is an error, not an empty result", t => {
  const bin = mkdtempSync(join(tmpdir(), "scout-rg-")), original = process.env.PATH
  t.after(() => { process.env.PATH = original; rmSync(bin, { recursive: true, force: true }) })
  writeFileSync(join(bin, "rg"), "#!/bin/sh\nexit 2\n", { mode: 0o755 })
  process.env.PATH = bin + ":" + original
  const entry = { id: "a", group: "evidence", task: "Ship a parcel", scopes: [], files: { "a.js": "// ship parcel\n" }, observations: { history: "none" } }
  assert.deepEqual(runLocal([entry], [{ ...baseline(entry), id: "a" }], { cli }).baseline, [{ id: "a", error: true }])
})

test("a failed history search is an error for that case only", () => {
  const entry = { id: "a", group: "evidence", task: "Ship a parcel", scopes: [], files: { "a.js": "// ship parcel\n" }, observations: { history: "none" } }
  const plan = { ...baseline(entry), id: "a" }
  const rows = runLocal([entry, { ...entry, id: "b" }], [{ ...plan, command: ["true"], history: ["log", "--no-such-option"] }, { ...plan, id: "b" }], { cli })
  assert.deepEqual(rows.baseline[0], { id: "a", error: true })
  assert.deepEqual(rows.candidate.map(({ id, error }) => [id, error]), [["a", undefined], ["b", undefined]])
})

test("a stopped or cut-off run counts as failed instead of ending the measurement", t => {
  const base = mkdtempSync(join(tmpdir(), "scout-stopped-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const stub = join(base, "cli.mjs")
  // Save works. Every later run is killed before it can report memory use.
  writeFileSync(stub, `if (process.argv.includes("--save")) console.log('{"id":"x"}')\nelse { process.stdout.write('{"cut'); process.kill(process.pid, "SIGKILL") }\n`)
  const operations = measure({ repo: base, identifier: "a", question: "b" }, { runs: 1, cli: stub })
  for (const result of Object.values(operations)) assert.deepEqual([result.failed, result.met, result.peakMiB], [2, false, 0])
})

test("percentiles use observed values and the first launch stays separate", () => {
  const values = Array.from({ length: 20 }, (_, i) => i + 1)
  assert.deepEqual([percentile(values, 0.5), percentile(values, 0.95), percentile([7], 0.95)], [10, 19, 7])
  const run = (ms, extra) => ({ ms, rssKiB: 2048, bytes: 5, calls: 0, failed: false, incomplete: [], ...extra })
  const result = timings([run(900), run(1), run(2, { incomplete: ["deadline"], calls: 1 }), run(3, { failed: true })])
  assert.deepEqual(result, { runs: 3, firstMs: 900, medianMs: 2, p95Ms: 3, peakMiB: 2, bytesRead: 5, calls: 1, failed: 1, incomplete: 1, reasons: ["deadline"] })
})

test("the generated monorepo has the requested size and every operation is measured", t => {
  const base = mkdtempSync(join(tmpdir(), "scout-harness-"))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const item = monorepo(base, "mixed", { files: 60, commits: 5 })
  const facts = describe(item.repo)
  assert.deepEqual([facts.paths, facts.commits], [60, 5])
  const operations = measure(item, { runs: 1 })
  assert.deepEqual(Object.keys(operations), ["startup", "identifier", "routine", "sources", "history", "reopen"])
  for (const [name, result] of Object.entries(operations)) {
    assert.deepEqual([result.failed, result.calls], [0, 0], name)
    assert.ok(result.peakMiB > 0)
  }
  assert.ok(operations.identifier.bytesRead > 0)
})
