import test from "node:test"
import assert from "node:assert/strict"
import { fixture } from "./repo.mjs"
import { connect, direct } from "./mcp.mjs"

const files = {
  "src/retry.js": "export function retryWork(job) {\n  return job()\n}\n",
  "src/queue.js": "import { retryWork } from './retry.js'\nexport const drain = jobs => jobs.map(retryWork)\n",
  "test/retry.test.js": "import { retryWork } from '../src/retry.js'\ntest('retryWork runs the job', () => retryWork(() => 1))\n",
  "docs/retry.md": "# Retry\nretryWork must run a job once.\n",
}

async function open(t) {
  const f = fixture(t, files)
  const server = connect(t, f, ["--allow-save"])
  const { result } = await server.start()
  assert.deepEqual([result.serverInfo.name, result.protocolVersion], ["context-scout", "2025-06-18"])
  return { f, server }
}

test("the four searches return the CLI report unchanged", async t => {
  const { f, server } = await open(t)
  const task = "retryWork"
  for (const [name, args, cli] of [
    ["investigate", { task }, []],
    ["investigate", { task: "where does the queue retry work", kind: "review", limit: 2, scope: ["src"] }, ["--kind", "review", "--limit", "2", "--scope", "src"]],
    ["investigate", { task: "fix a typo in the readme" }, []],
    ["investigate", { task, criterion: ["callers", "specification"], history: true, mode: "exact" }, ["--criterion", "callers", "--criterion", "specification", "--history", "--mode", "exact"]],
    ["find_implementation", { task }, ["--criterion", "implementation"]],
    ["find_tests", { task }, ["--criterion", "verification"]],
    ["trace_history", { task }, ["--criterion", "history"]],
    ["find_tests", { task: "absentIdentifier" }, ["--criterion", "verification"]],
  ]) {
    const expected = direct(f, ["scout", "--task", args.task, ...cli]), result = await server.call(name, args)
    assert.deepEqual(result.structuredContent, expected, name)
    assert.deepEqual(JSON.parse(result.content[0].text), expected)
    assert.equal(result.isError, false)
  }
})

test("a saved investigation reads the same through either interface", async t => {
  const { f, server } = await open(t)
  const args = ["--task", "retryWork", "--criterion", "implementation", "--scope", "src"]
  const saved = await server.report("investigate", { task: "retryWork", criterion: ["implementation"], scope: ["src"], save: true })
  const twin = direct(f, ["scout", "--save", ...args])
  const same = ({ id, expiresAt, ...rest }) => rest
  assert.deepEqual(same(saved), same(twin))
  const { id } = saved
  const reads = [["explain_evidence", ["show", id, "--detail", "audit"]], ["check_freshness", ["show", id]], ["list_gaps", ["gaps", id]]]
  const compare = async () => {
    for (const [name, cli] of reads) assert.deepEqual(await server.report(name, { id }), direct(f, cli), name)
  }
  await compare()
  const asked = await server.report("follow_up", { id, question: "drain", revision: 1 })
  assert.deepEqual(same(asked), same(direct(f, ["ask", twin.id, "drain", "--revision", "1"])))
  f.write("src/retry.js", "export function retryWork() {}\n")
  await compare()
  const checked = await server.report("check_freshness", { id })
  assert.equal(checked.stale.length > 0, true, "a changed source is stale")
  assert.equal(checked.revision, 2, "a freshness check saves nothing")
})

test("impact matches for a base, staged changes and a file", async t => {
  const { f, server } = await open(t)
  f.write("src/retry.js", "export function retryWork(job, times) {\n  return job(times)\n}\n")
  for (const [args, cli] of [[{ base: "HEAD" }, ["--base", "HEAD"]], [{ file: "src/retry.js", limit: 1 }, ["--file", "src/retry.js", "--limit", "1"]],
    [{ staged: true }, ["--staged"]], [{ base: "missing", co_change: true }, ["--base", "missing", "--co-change"]]]) {
    assert.deepEqual(await server.report("impact", args), direct(f, ["impact", ...cli]), cli.join(" "))
  }
  f.git("add", "-A")
  const staged = await server.report("impact", { staged: true, scope: ["src"] })
  assert.deepEqual(staged, direct(f, ["impact", "--staged", "--scope", "src"]))
  assert.equal(staged.counts.changed, 1)
})

test("a refusal carries the CLI's own error", async t => {
  const { f, server } = await open(t)
  const id = "0".repeat(32)
  for (const [name, args, cli] of [
    ["explain_evidence", { id }, ["show", id]],
    ["impact", { base: "HEAD", staged: true }, ["impact", "--base", "HEAD", "--staged"]],
    ["impact", { file: "src/none.js" }, ["impact", "--file", "src/none.js"]],
    ["investigate", { task: "retryWork", scope: ["../other"] }, ["scout", "--task", "retryWork", "--scope", "../other"]],
  ]) {
    const result = await server.call(name, args)
    assert.equal(result.isError, true, name)
    assert.deepEqual(result.structuredContent, direct(f, cli))
  }
})
