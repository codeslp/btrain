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
