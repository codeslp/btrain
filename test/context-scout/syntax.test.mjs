import "../helpers/session-env.mjs"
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

test("prefer the computation over a guard repeating the function name", async t => {
  const { repo } = fixture(t, { "src/delivery.js": [
    "function scheduleDelivery(input) {",
    "  if (input.scheduleDelivery) return null",
    "  const wait = computeBackoff(input.retryCount)",
    "  return wait",
    "}",
  ].join("\n") })
  const options = { repo, task: "Where does scheduleDelivery calculate retry backoff?" }
  const result = await scout(options)
  assert.equal(result.sources[0].line, 3)
  assert.equal(result.sources[0].role, "initializer")
  assert.equal((await scout({ ...options, syntax: false })).sources[0].line, 1)
})

test("locate the relevant operand inside a multiline condition", async t => {
  const { repo } = fixture(t, { "src/transfer.js": [
    "function approveTransfer(input) {",
    "  if (input.invalid ||",
    "      input.amount > input.limit) return false",
    "  return true",
    "}",
  ].join("\n") })
  const r = await scout({ repo, task })
  assert.equal(r.sources[0].line, 3)
  assert.equal(r.sources[0].definitionLine, 1)
})

const imported = "import { approveTransfer as approve } from '../src/transfer.js'\n"

async function checkAssertion(t, body) {
  const { repo } = fixture(t, { "src/transfer.js": code, "test/transfer.test.js": imported + body })
  const r = await scout({ repo, task })
  assert.equal(r.verified, false)
  const hit = r.sources.find(h => h.kind === "test")
  assert.ok(hit)
  return hit
}

test("trace an awaited const result to the assertion checking the requested property", async t => {
  const h = await checkAssertion(t, [
    "test('approveTransfer check amount limit', async () => {",
    "  const response = await approve(input)",
    "  assert.ok(response.id)",
    "  assert.equal(response.amountLimit, 42)",
    "})",
  ].join("\n"))
  assert.equal(h.role, "assertion")
  assert.equal(h.line, 5)
  assert.equal(h.callLine, 3)
  assert.match(h.relatedTo, /transfer.js:/)
})

test("prefer the relevant assertion over the first direct call", async t => {
  const h = await checkAssertion(t, [
    "assert.ok(approve(input).id)",
    "expect(approve(input).amountLimit).toBe(42)",
  ].join("\n"))
  assert.equal(h.role, "assertion")
  assert.equal(h.line, 3)
})

test("ignore messages, expected values, noncalled matchers and out-of-scope results", async t => {
  for (const body of [
    "assert.equal(actual, expected, approve(input))",
    "assert.equal(actual, approve(input))",
    "expect(approve(input)).toBe",
    "test('a', () => { const value = approve(input) }); test('b', () => assert.ok(value))",
    "const value = approve(input); assert.ok(other.value)",
    "let value = approve(input); value = other(); assert.ok(value)",
    "const value = approve(input); test.skip('off', () => assert.ok(value))",
  ]) assert.notEqual((await checkAssertion(t, body)).role, "assertion", body)
})

test("a diagnostic message cannot outweigh the property actually checked", async t => {
  const h = await checkAssertion(t, [
    "assert.equal(approve(input).id, 1, 'amount limit')",
    "assert.ok(approve(input).amountLimit)",
  ].join("\n"))
  assert.equal(h.line, 3)
})

test("comment text inside a guard is not a decisive operand", async t => {
  const { repo } = fixture(t, { "src/transfer.js": [
    "function approveTransfer(input) {",
    "  if (input.invalid ||",
    "      /* amount limit */",
    "      input.amount > input.limit) return false",
    "  return true",
    "}",
  ].join("\n") })
  assert.equal((await scout({ repo, task })).sources[0].line, 4)
})

test("prefer a direct check over a one-hop lead in a different test", async t => {
  const h = await checkAssertion(t, [
    "test('declined', () => assert.equal(approve(input), false))",
    "test('metrics', () => {",
    "  const stats = approve(otherInput)",
    "  assert.ok(stats.amountLimit)",
    "})",
  ].join("\n"))
  assert.equal(h.role, "assertion")
  assert.equal(h.line, 2)
})

test("multiline assertions cite the actual operand and retain the matcher location", async t => {
  const h = await checkAssertion(t, [
    "const result = approve(input)",
    "assert.equal(",
    "  result.amountLimit,",
    "  42",
    ")",
  ].join("\n"))
  assert.equal(h.role, "assertion")
  assert.equal(h.line, 4)
  assert.equal(h.assertionLine, 3)
  assert.equal(h.callLine, 2)
})

test("select a behavior-specific test block before its assertion", async t => {
  const h = await checkAssertion(t, [
    "test('normal transfer', () => assert.ok(approve(data)))",
    "test('amount above limit', () => {",
    "  const result = approve(large)",
    "  assert.equal(result, false)",
    "})",
  ].join("\n"))
  assert.equal(h.line, 5)
  assert.deepEqual(h.block, { kind: "test", start: 3, end: 6 })
  assert.deepEqual(h.span, { start: 3, end: 6 })
  assert.equal(h.callLine, 4)
})

test("bounded spans stop at the function boundary and keep the original anchor", async t => {
  const { repo } = fixture(t, { "src/transfer.js": code + "\nfunction unrelated() {}" })
  const [h] = (await scout({ repo, task })).sources
  assert.equal(h.line, 4)
  assert.deepEqual(h.block, { kind: "function", start: 1, end: 8 })
  assert.ok(h.span.start <= 4 && h.span.end >= 5 && h.span.end <= 8)
  assert.ok(h.span.end - h.span.start < 7)
  for (const opts of [{ syntax: false }, { task: "approveTransfer" }, { task: '"approveTransfer"' }]) {
    assert.equal((await scout({ repo, task, ...opts })).sources[0].span, undefined)
  }
})

test("separate Python test functions and cite the matching assertion", async t => {
  const { repo } = fixture(t, { "test/test_transfer.py": [
    "def test_approve_transfer():",
    "    assert approve(ordinary)",
    "",
    "def test_approve_transfer_amount_limit():",
    "    large = make_amount()",
    "    assert not approve(large)",
  ].join("\n") })
  const [h] = (await scout({ repo, task })).sources
  assert.equal(h.line, 6)
  assert.deepEqual(h.block, { kind: "test", start: 4, end: 6 })
  assert.equal(h.span.start, 4)
  assert.notEqual(h.role, "assertion")
})

test("resolve a generic declaration match using behavior in a sibling function", async t => {
  const { repo } = fixture(t, { "src/transfer.js": [
    "function approveTransferDraft() { return true }",
    "function approveTransferFinal(input) {",
    "  if (input.amount > input.limit) return false",
    "  return true",
    "}",
  ].join("\n") })
  const [h] = (await scout({ repo, task })).sources
  assert.equal(h.line, 3)
  assert.equal(h.symbol, "approveTransferFinal")
  assert.equal(h.definitionLine, 2)
  assert.equal(h.block.start, 2)
})

test("a long block keeps a compact, bounded citation near its end", async t => {
  const f = fixture(t, { "src/transfer.js": code.replace("  if (!input)", "\n".repeat(30) + "  if (!input)") })
  const r = await scout({ repo: f.repo, task })
  const h = r.sources[0]
  assert.equal(h.line, 34)
  assert.ok(h.span.start <= h.line && h.line <= h.span.end)
  assert.ok(h.span.end <= h.block.end && h.span.end - h.span.start < 7)
  const { compactResult, render } = await import("../../src/context_scout/render.mjs")
  assert.deepEqual(compactResult(r).sources[0].span, h.span)
  assert.ok(render(r).includes("lines " + h.span.start + "–" + h.span.end))
  assert.ok(!JSON.stringify(r).includes("return false"))
})

test("an unrelated sibling cannot replace an explicit function name", async t => {
  const { repo } = fixture(t, { "src/transfer.js": [
    "function approveTransfer() { return true }",
    "function approveTransferDraft(input) {",
    "  if (input.amount > input.limit) return false",
    "}",
  ].join("\n") })
  const [h] = (await scout({ repo, task })).sources
  assert.equal(h.symbol, "approveTransfer")
  assert.equal(h.line, 1)
})

test("Python block refinement skips a decorated disabled check", async t => {
  const { repo } = fixture(t, { "test/test_transfer.py": [
    "def test_approve_transfer():",
    "    assert approve(ordinary)",
    "",
    "@pytest.mark.skip(reason='pending')",
    "def test_approve_transfer_amount_limit():",
    "    assert not approve(large)",
  ].join("\n") })
  const [h] = (await scout({ repo, task })).sources
  assert.equal(h.line, 2)
})

test("a Python definition yields to the relevant branch, excluding helper bodies and comments", async t => {
  const { repo } = fixture(t, { "src/fees.py": [
    "def calculate_shipping_fee(order):",
    "    # waive remote surcharge",
    "    def helper():",
    "        if order.waive_remote_surcharge: return 0",
    "    if order.remote_surcharge:",
    "        return order.total + 9",
    "    return order.total",
  ].join("\n") })
  const task = "Where does calculate_shipping_fee apply remote surcharge?"
  const [hit] = (await scout({ repo, task })).sources
  assert.equal(hit.line, 5)
  assert.equal(hit.definitionLine, 1)
  assert.equal(hit.role, "guard")
  assert.equal((await scout({ repo, task, syntax: false })).sources[0].line, 1)
  assert.equal((await scout({ repo, task: "calculate_shipping_fee" })).sources[0].line, 1)
})

test("trace assignment values and awaited calls in the selected JS function", async t => {
  const { repo } = fixture(t, { "src/delivery.js": [
    "async function updateDeliveryRecord(input) {",
    "  state.value = calculateCarrierRate(input)",
    "  await persistInvoice(input)",
    "}",
  ].join("\n") })
  for (const [terms, line] of [["carrier rate", 2], ["persist invoice", 3]]) {
    const [hit] = (await scout({ repo, task: "Where does updateDeliveryRecord handle " + terms + "?" })).sources
    assert.equal(hit.line, line)
    assert.equal(hit.definitionLine, 1)
  }
})

test("weak name-only Python evidence leaves the declaration intact", async t => {
  const { repo } = fixture(t, { "src/data.py": "def process_item(item):\n    return item" })
  const [hit] = (await scout({ repo, task: "Where does process_item handle an item?" })).sources
  assert.equal(hit.line, 1)
})

test("Python statement selection ignores docstrings, comments and nested helpers", async t => {
  const { repo } = fixture(t, { "fees.py": [
    "def calculate_shipping_fee(order):",
    "    \"\"\"Documentation:",
    "    if order.remote_surcharge: return 1",
    "    \"\"\"",
    "    def helper():",
    "        return order.remote_surcharge",
    "    return 0  # remote surcharge",
  ].join("\n") })
  const [hit] = (await scout({ repo, task: "Where does calculate_shipping_fee apply remote surcharge?" })).sources
  assert.equal(hit.line, 1)
})

test("JavaScript assignment and dispatch evidence cannot leak from a nested callback", async t => {
  const { repo } = fixture(t, { "delivery.js": [
    "async function updateDeliveryRecord(input) {",
    "  each(async entry => {",
    "    cache.value = calculateCarrierRate(entry)",
    "    await persistInvoice(entry)",
    "  })",
    "}",
  ].join("\n") })
  const [hit] = (await scout({ repo, task: "Where does updateDeliveryRecord calculate carrier rate?" })).sources
  assert.equal(hit.line, 1)
})
