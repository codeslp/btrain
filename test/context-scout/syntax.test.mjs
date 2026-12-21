import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"

const code = [
  "export function approveTransfer(input) {",
  "  // approveTransfer when transfer exceeds limit",
  "  if (!input) return false",
  "  if (input.amount > input.limit) {",
  "    return false",
  "  }",
  "  return true",
  "}",
].join("\n")
const task = "Where does approveTransfer check the amount limit?"

test("anchor a natural question on a matching branch and keep exact definitions intact", async t => {
  const { repo } = fixture(t, { "src/transfer.js": code })
  const r = await scout({ repo, task })
  assert.equal(r.sources[0].line, 4)
  assert.equal(r.sources[0].definitionLine, 1)
  assert.equal(r.sources[0].role, "guard")
  assert.equal(r.sources[0].basis, "statement")
  assert.equal((await scout({ repo, task: "approveTransfer" })).sources[0].line, 1)
  assert.equal((await scout({ repo, task: '"approveTransfer when"' })).sources[0].line, 2)
  assert.equal(r.counts.bytes, Buffer.byteLength(code))
  assert.equal(r.verified, false)
})

test("follow the enclosing function, excluding nested helper and unrelated sibling checks", async t => {
  const { repo } = fixture(t, { "src/transfer.js": code.replace("  if (!input)",
    "  function helper() { if (input.amount > input.limit) return true }\n  if (!input)") +
    "\nfunction other() { if (input.amount > input.limit) return true }" })
  const r = await scout({ repo, task })
  assert.equal(r.sources[0].line, 5)
})

test("an imported assertion beats titles and unrelated calls without claiming coverage", async t => {
  const { repo } = fixture(t, {
    "src/transfer.js": code,
    "test/a.test.js": "test('approveTransfer check amount limit', () => assert.ok(true))",
    "test/b.test.js": "import {approveTransfer} from '../src/transfer.js'\napproveTransfer(data)\nassert.equal(other(), false)",
    "test/c.test.js": "import {approveTransfer} from '../src/transfer.js'\ntest('blocked', () => {\n  assert.equal(approveTransfer(data), false)\n})",
  })
  const r = await scout({ repo, task, limit: 2 })
  const check = r.sources.find(h => h.kind === "test")
  assert.equal(check.path, "test/c.test.js")
  assert.equal(check.line, 3)
  assert.equal(check.role, "assertion")
  assert.equal(check.relatedTo, r.sources.find(h => h.kind === "source").id)
  assert.equal(r.verified, false)
})

test("compact JSON uses unique short references without repeating long paths", t => {
  const f = fixture(t, { "src/finance/transfers/production-approval-handler.js": code })
  const cli = fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))
  const run = (...args) => execFileSync(process.execPath, [cli, "scout", "--task", task, "--json", ...args],
    { cwd: f.repo, env: f.env, encoding: "utf8" })
  const detail = run()
  const compact = run("--compact")
  const r = JSON.parse(compact)
  assert.ok(compact.length < detail.length)
  assert.equal(compact.split(r.sources[0].path).length, 2)
  assert.deepEqual(r.criteria[0].leads, [r.sources[0].id])
  assert.equal(r.sources[0].line, JSON.parse(detail).sources[0].line)
  assert.equal(r.verified, false)
  assert.equal(compact, run("--compact"))
})

test("a syntax failure keeps the original lead and makes the fallback visible", async t => {
  const { repo } = fixture(t, { "bad.js": "function approveTransfer() {\n" })
  const r = await scout({ repo, task })
  assert.equal(r.sources[0].line, 1)
  assert.equal(r.sources[0].syntax, "fallback")
  assert.equal(r.verified, false)
})

test("a comment, a skipped test and an unrelated assertion cannot prove a call", async t => {
  const { repo } = fixture(t, {
    "src/transfer.js": code,
    "test/skip.js": "import {approveTransfer} from '../src/transfer.js'\ntest.skip('x', () => assert.ok(approveTransfer(data)))",
    "test/title.js": "test('approveTransfer', () => assert.ok(other()))",
    "test/fake.js": "import {approveTransfer} from '../mock'\nassert.ok(approveTransfer(data))",
  })
  const r = await scout({ repo, task })
  assert.equal(r.sources.filter(h => h.kind === "test").length, 3)
  assert.ok(!r.sources.some(h => h.role === "assertion"))
})

test("avoid parsing a minified line and preserve lexical discovery for other languages", async t => {
  const { repo } = fixture(t, {
    "one.py": "def approve_transfer(): pass",
    "bad.js": code + "\n//" + "x".repeat(9000),
  })
  const r = await scout({ repo, task })
  assert.ok(r.gaps.includes("Skipped long lines"))
  assert.equal(r.sources.find(h => h.path === "one.py").line, 1)
  assert.equal(r.sources.find(h => h.path === "bad.js").line, 1)
})

test("compact output preserves all linked IDs and history handles", async t => {
  const { compactResult } = await import("../../src/context_scout/render.mjs")
  const { repo } = fixture(t, { "one.js": code, "test/one.js": "approveTransfer(input)" })
  const r = compactResult(await scout({ repo, task: "approveTransfer", history: true }))
  const ids = new Set([...r.sources, ...r.commits].map(h => h.id))
  assert.ok(r.criteria.every(c => c.leads.every(id => ids.has(id))))
  assert.equal(r.sources[1].relatedTo, r.sources[0].id)
  assert.equal(r.sources[0].id, "s1")
})

test("skip shadowed imports, deferred callbacks, and disabled assertions", async t => {
  const line = "import {approveTransfer} from '../src/transfer.js'\n"
  const { repo } = fixture(t, {
    "src/transfer.js": code,
    "test/shadow.js": line + "function fake(approveTransfer) { assert.ok(approveTransfer(data)) }",
    "test/later.js": line + "assert.ok(() => approveTransfer(data))",
    "test/off.js": line + "test('off', { skip: true }, () => assert.equal(approveTransfer(data), false))",
  })
  const r = await scout({ repo, task })
  assert.equal(r.sources.length, 4)
  assert.ok(!r.sources.some(h => h.role === "assertion"))
})

test("trace a single exit to its controlling branch without crossing a sibling", async t => {
  const { repo } = fixture(t, { "worker.js": [
    "function publishReport(input) {",
    "  if (input.flag) {",
    "    throw new Error('publication forbidden')",
    "  }",
    "  return publish(input)",
    "}",
  ].join("\n") })
  const r = await scout({ repo, task: "When is publishReport forbidden?" })
  assert.equal(r.sources[0].line, 2)
  assert.equal(r.sources[0].effectLine, 3)
  assert.equal(r.sources[0].definitionLine, 1)
})

test("disable syntax refinement without changing the amount read", async t => {
  const { repo } = fixture(t, { "transfer.js": code })
  const r = await scout({ repo, task, syntax: false })
  assert.equal(r.sources[0].line, 1)
  assert.equal(r.counts.bytes, Buffer.byteLength(code))
})

test("a bounded declaration window keeps original line numbers inside a large module", async t => {
  const prefix = "// documentation elsewhere\n".repeat(5000)
  const { repo } = fixture(t, { "src/core.mjs": prefix + code + "\nexport const next = 1\n" + prefix })
  const r = await scout({ repo, task })
  assert.equal(r.sources[0].line, 5004)
  assert.equal(r.sources[0].definitionLine, 5001)
})

test("assertion relevance selects the test without taking first place from the definition", async t => {
  const { repo } = fixture(t, {
    "src/parcel.js": "export function releaseParcel() {}",
    "test/parcel.test.js": "import { releaseParcel } from '../src/parcel.js'\nassert.ok(releaseParcel())",
    "test/other.test.js": "test('release parcel', () => assert.ok(true))",
  })
  const r = await scout({ repo, task: "Where is a parcel released?", limit: 2 })
  assert.equal(r.sources[0].kind, "source")
  assert.equal(r.sources[1].role, "assertion")
})

test("identify relevant writes and direct dispatch inside the matched function", async t => {
  const { repo } = fixture(t, { "src/worker.js": [
    "function releaseParcel(input) {",
    "  state.carrierCode = input.carrierCode",
    "  queueDelivery(input)",
    "}",
  ].join("\n") })
  for (const [terms, line] of [["carrier code", 2], ["queue delivery", 3]]) {
    const r = await scout({ repo, task: "Where does releaseParcel set the " + terms + "?" })
    assert.equal(r.sources[0].line, line)
    assert.equal(r.sources[0].definitionLine, 1)
  }
})
