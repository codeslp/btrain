import "../helpers/session-env.mjs"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { scout } from "../../src/context_scout/scout.mjs"

const task = "How does transfer approval calculate the overdue penalty?"
test("diverse evidence locations stay bounded and exclude nested helpers and skipped tests", async t => {
  const { repo } = fixture(t, {
    "transfer.js": `export function transferApproval(x) {
  // overdue penalty
  function helper() { return x.overduePenalty }
  if (x.overdue) return x.penalty
  return x.base
}
export function transferPenalty(x) {
  return x.overdue * x.penalty
}`,
    "transfer.test.js": `test.skip("transfer overdue penalty", () => {
  assert.equal(overduePenalty, 8)
})
test("transfer approval", () => {
  assert.equal(approval, 1)
})
test("transfer penalty", () => {
  assert.equal(penalty, 2)
})`,
  })
  const normal = await scout({ repo, task })
  const { sources } = await scout({ repo, task, candidates: true })
  assert.deepEqual(sources.map(({ candidates, ...h }) => h), normal.sources)
  for (const kind of ["source", "test"]) {
    const hit = sources.find(h => h.kind === kind)
    const lines = hit.candidates.map(c => c.line)
    assert.ok(lines.includes(hit.line))
    assert.equal(new Set(lines).size, lines.length)
    assert.ok(lines.length <= 8)
    assert.ok(lines.includes(8) && lines.includes(kind === "test" ? 5 : 4))
    assert.ok(!lines.includes(2) && !lines.includes(3))
    for (const c of hit.candidates) {
      if (c.block) assert.ok(c.block.start <= c.line && c.line <= c.block.end)
      assert.equal(c.text, undefined)
    }
  }
  for (const options of [{ syntax: false }, { task: "transferApproval" }, { task: '"transfer approval"' }]) {
    const result = await scout({ repo, task, candidates: true, ...options })
    assert.ok(result.sources.every(h => !h.candidates))
  }
})

test("Python choices include sibling checks and cap repeated branches", async t => {
  const { repo } = fixture(t, {
    "transfer.py": "def transfer_penalty(x):\n" + "    if x.overdue: return x.penalty\n".repeat(20),
    "test_transfer.py": "def test_transfer_approval():\n    assert approval\ndef test_transfer_penalty():\n    assert penalty",
  })
  const { sources } = await scout({ repo, task, candidates: true })
  assert.equal(sources.find(h => h.kind === "source").candidates.length, 8)
  const checks = sources.find(h => h.kind === "test").candidates.map(c => c.line)
  assert.ok(checks.includes(2) && checks.includes(4))
})

test("distinctive call arguments can locate the effect without changing test selection", async t => {
  const { repo } = fixture(t, {
    "transfer.js": "export function transferApproval(x) {\n  record(x.overduePenalty)\n  return x\n}",
  })
  const hit = (await scout({ repo, task })).sources[0]
  assert.equal(hit.line, 2)
  assert.equal(hit.role, "call")
})

test("candidate CLI requires JSON and leaves compact progressive previews provisional", async t => {
  const { repo } = fixture(t, {
    "transfer.js": "function transferApproval(x) {\n  return x.overduePenalty\n}",
  })
  const cli = fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))
  const args = [cli, "scout", "--task", task, "--candidates"]
  const run = (...flags) => execFileSync(process.execPath, [...args, ...flags],
    { cwd: repo, encoding: "utf8", stdio: "pipe" })
  assert.throws(() => run(), /Use --candidates with --json/)
  const [preview, final] = run("--compact", "--progressive", "--json").trim().split("\n").map(s => JSON.parse(s))
  assert.equal(preview.phase, "preview")
  assert.equal(preview.sources[0].candidates, undefined)
  assert.equal(final.phase, "final")
  assert.equal(final.sources[0].candidates[0].line, final.sources[0].line)
})

test("local production statements retain two slots ahead of unrelated sibling branches", async t => {
  const { repo } = fixture(t, {
    "transfer.js": `function transferApprovalForCustomerAccount(input) {
  if (input.overduePenalty) return false
  const fee = input.penalty
  return fee
}
function calculateOverduePenalty(x) {
  return x.overduePenalty
}
function transferPenalty(x) {
  return x.overduePenalty
}`,
  })
  const [hit] = (await scout({ repo, task: "Where does transferApprovalForCustomerAccount calculate overdue penalty?", candidates: true })).sources
  assert.equal(hit.line, 2)
  assert.deepEqual(hit.candidates.slice(0, 3).map(c => c.line), [2, 3, 4])
  assert.ok(hit.candidates.some(c => c.line === 7))
})

test("local Python candidates keep returns and ignore docstrings and nested definitions", async t => {
  const { repo } = fixture(t, {
    "transfer.py": `def transfer_approval_for_customer_account(x):
    """return overdue penalty"""
    if x.overdue_penalty:
        raise ValueError()
    def nested():
        return x.overdue_penalty
    return x.penalty

def calculate_overdue_penalty(x):
    return x.penalty`,
  })
  const [hit] = (await scout({ repo, task: "Where does transfer_approval_for_customer_account handle overdue penalty?", candidates: true })).sources
  assert.equal(hit.line, 3)
  assert.deepEqual(hit.candidates.slice(0, 3).map(c => c.line), [3, 7, 4])
  assert.ok(hit.candidates.every(c => ![2, 5, 6].includes(c.line)))
})

test("sparse discovery fills free slots from nearby terms and named counterparts only", async t => {
  const { repo } = fixture(t, {
    "src/export.py": "def publish_receipt():\n    return build()",
    "tests/test_export.py": "def test_empty():\n    assert receipt()",
    "tests/test_other.py": "def test_extra():\n    assert receipt()",
    "src/helper.py": "def publish():\n    return receipt()",
    "src/notes.py": "# publish\nvalue = receipt()",
    "src/far.py": "def publish():\n" + "\n".repeat(14) + "receipt()",
  })
  const params = { repo, task: "Where do we publish a receipt?" }
  const result = await scout(params)
  assert.deepEqual(result.sources.map(h => h.path), ["src/export.py", "src/helper.py", "tests/test_export.py"])
  assert.equal(result.counts.matches, 3)
  assert.equal(result.sources[2].basis, "counterpart")
  assert.equal(result.sources[1].basis, "nearby")
  assert.equal((await scout({ ...params, limit: 1 })).sources[0].path, "src/export.py")
  assert.deepEqual((await scout({ ...params, scope: ["tests"] })).sources, [])
  assert.deepEqual((await scout({ ...params, task: '"publish receipt"' })).sources, [])
  assert.equal((await scout({ ...params, task: "publish_receipt" })).sources.length, 1)
})

test("unsupported source syntax offers nearby lexical leads without widening the citation", async t => {
  const { repo } = fixture(t, {
    "transfer.tsx": [
      "export function transferApprovalForCustomerAccount(x) {",
      "  // return overdue penalty",
      "  if (x.overdue) return <Penalty/>",
      "  return <Approval/>",
      "}", ...Array(14).fill(""), "return x.penalty",
    ].join("\n"),
  })
  const params = { repo, task: "Where does transferApprovalForCustomerAccount use overdue penalty?" }
  const [normal] = (await scout(params)).sources
  const [{ candidates, ...hit }] = (await scout({ ...params, candidates: true })).sources
  assert.deepEqual(hit, normal)
  assert.deepEqual(candidates.map(c => c.line), [1, 3, 4])
  assert.equal(candidates[1].role, "lexical")
  assert.equal(candidates[1].block, undefined)
  assert.equal(hit.span, undefined)
  const disabled = await scout({ ...params, candidates: true, syntax: false })
  assert.equal(disabled.sources[0].candidates, undefined)
})

test("a counterpart needs a unique same-language source and cannot replace a direct result", async t => {
  const { repo } = fixture(t, {
    "one/export.py": "def publish_receipt(): pass",
    "two/export.py": "def publish_receipt(): pass",
    "tests/test_export.py": "def test_basic():\n    assert receipt()",
    "one/export.test.js": "test('receipt', () => {})",
    "tests/test_direct.py": "def test_publish_receipt(): pass",
  })
  const params = { repo, task: "How to publish a receipt?" }
  const { sources } = await scout(params)
  assert.equal(sources.length, 3)
  assert.ok(sources.every(h => h.basis !== "counterpart"))
  const scoped = { ...params, scope: ["one", "tests"] }
  const full = await scout(scoped)
  assert.equal(full.sources.at(-1).path, "tests/test_export.py")
  assert.deepEqual((await scout({ ...scoped, limit: 2 })).sources, full.sources.slice(0, 2))
})
