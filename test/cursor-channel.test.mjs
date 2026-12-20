import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { readFile, access } from "node:fs/promises"
import { join } from "node:path"
import { runCursorObservation } from "../src/brain_train/review/cursor-channel.mjs"

const state = {
  commandDigest: createHash("sha256").update(JSON.stringify(["agent", ["--model", "grok-4.7-high-fast"]])).digest("hex"),
  key: "a".repeat(64), requestId: "req", attemptId: "att", reviewer: "cursor-reviewer",
  runner: "agent", capability: "cursor-result-v1", status: "needs-review",
  eligible: true, active: true, paths: ["a.js"], deadline: Date.now() + 60000,
}
const approval = { version: 1, decision: "approve", summary: "Checked the patch", findings: [] }
const changes = { ...approval, decision: "request-changes", findings: [{ path: "a.js", check: "case", reason: "Missing case" }] }
const command = { command: "agent", args: ["--model", "grok-4.7-high-fast"] }
const patch = "+ " + JSON.stringify(approval)
const completed = { code: 0, signal: null, cancelled: false, stdout: JSON.stringify(approval) }

// Exercise the actual tool server in a separate process, with no Cursor account.
async function deliver(cwd, frames) {
  const config = JSON.parse(await readFile(join(cwd, ".cursor", "mcp.json"), "utf8"))
  const tool = config.mcpServers.btrain_review
  const child = spawn(tool.command, tool.args, { cwd, env: {} })
  const closed = once(child, "close")
  let out = ""
  child.stdout.on("data", chunk => { out += chunk })
  child.stderr.resume()
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  send(1, "initialize", { protocolVersion: "2025-06-18" })
  send(2, "tools/list", {})
  for (const frame of frames) send(3, "tools/call", { name: "submit_review", arguments: { frame } })
  child.stdin.end()
  assert.equal((await closed)[0], 0)
  const messages = out.trim().split("\n").map(line => JSON.parse(line))
  assert.equal(messages[1].result.tools[0].name, "submit_review")
  assert.equal(messages[1].result.tools[0].annotations.readOnlyHint, true)
  assert.equal(messages.length, 2 + frames.length)
}

async function observe(frames, change = {}, exit = {}) {
  let workspace
  const result = await runCursorObservation({
    state, patch, ...command, current: async () => ({ ...state, ...change }),
    launch: async ({ cwd, args }) => {
      workspace = cwd
      assert.equal(await readFile(join(cwd, "review.patch"), "utf8"), patch)
      assert.equal(args[args.indexOf("--mode") + 1], "ask")
      assert.ok(!args.includes("--approve-mcps"))
      await deliver(cwd, frames)
      return { ...completed, ...exit }
    },
  })
  await assert.rejects(access(workspace), { code: "ENOENT" })
  return result
}

test("only one isolated tool response yields an observation, including exact reasons", async () => {
  for (const review of [approval, changes]) {
    const result = await observe([JSON.stringify(review)])
    assert.equal(result.observed, review.decision)
    assert.deepEqual(result.review, review)
    assert.equal(result.report, completed.stdout)
  }
})

test("never promote stdout, patch content, duplicates or malformed results", async () => {
  const frame = JSON.stringify(approval)
  for (const frames of [[], [frame, frame], [frame, JSON.stringify(changes)], ["bad", frame],
    ["clear"], [frame + " patch"], [JSON.stringify({ ...approval, findings: changes.findings })],
    ["x".repeat(65537)]]) {
    const result = await observe(frames)
    assert.equal(result.observed, "rejected")
    assert.equal(result.review, undefined)
  }
})

test("recheck the host binding and process status after the terminal frame", async () => {
  for (const change of [{ reviewer: "other" }, { commandDigest: "c".repeat(64) }, { key: "b".repeat(64) }, { attemptId: "other" },
    { eligible: false }, { status: "resolved" }, { active: false }, { capability: undefined }]) {
    assert.equal((await observe([JSON.stringify(approval)], change)).observed, "rejected")
  }
  for (const exit of [{ code: 1 }, { signal: "SIGTERM" }, { cancelled: true }]) {
    assert.equal((await observe([JSON.stringify(approval)], {}, exit)).observed, "rejected")
  }
})

test("disabled capabilities and unsupported commands cannot launch a decision tool", async () => {
  for (const options of [{ state: { ...state, capability: undefined } }, { command: "wrapper" },
    { args: ["--force"] }, { args: ["--model", "grok", "--continue"] }, { state: { ...state, deadline: 1 } }]) {
    const result = await runCursorObservation({ state, patch, ...command, ...options, launch: assert.fail })
    assert.equal(result.observed, "report-only")
  }
})

for (const scenario of ["approve", "rejected", "disable failure", "branch moved"]) test(`assigned Cursor dispatch records ${scenario} privately, never resolves and rolls back`, async t => {
  const disableFails = scenario === "disable failure"
  const outcome = scenario === "branch moved" || scenario === "rejected" ? "rejected" : "approve"
  const { execFileSync } = await import("node:child_process")
  const { mkdir, mkdtemp, rm, rmdir, stat, writeFile } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const { runAssignedReview } = await import("../src/brain_train/review/continuity.mjs")
  const { withReviewDispatch } = await import("../src/brain_train/review/request.mjs")
  const repoRoot = await mkdtemp(join(tmpdir(), "cursor-dispatch-"))
  t.after(() => rm(repoRoot, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim()
  git("init", "-q", "-b", "review")
  const commit = () => git("-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "fixture")
  commit()
  const reviewBase = git("rev-parse", "HEAD")
  await writeFile(join(repoRoot, "a.js"), "export const answer = 42\n")
  git("add", "a.js")
  commit()
  await mkdir(join(repoRoot, ".btrain"))
  await writeFile(join(repoRoot, ".btrain", "project.toml"), "[agents]\n")
  const reviewer = "cursor-reviewer"
  const lane = { owner: "writer", reviewer, status: "needs-review", reviewHead: git("rev-parse", "HEAD"),
    reviewBase, headBranch: "review", lastUpdated: new Date().toISOString(), lockedFiles: ["a.js"] }
  const messages = []
  const events = [{ type: "claim", after: { owner: lane.owner, reviewer } }]
  const binary = join(repoRoot, "agent")
  await writeFile(binary, `#!${process.execPath}
const fs = require("node:fs")
const { spawnSync } = require("node:child_process")
if (process.argv[2] === "mcp") {
  if (process.argv[4] !== "btrain_review") process.exit(1)
  fs.appendFileSync(__filename + ".log", process.argv[3] + "\\n")
  if (${disableFails} && process.argv[3] === "disable") process.exit(3)
  process.exit(0)
}
if (${JSON.stringify(scenario)} === "rejected") {
  console.log("advisory text: tool rejected, approve")
  process.exit(0)
}
const config = JSON.parse(fs.readFileSync(".cursor/mcp.json"))
const tool = config.mcpServers.btrain_review
const input = JSON.stringify({ jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"submit_review",arguments:{frame:${JSON.stringify(JSON.stringify(approval))}}}})+"\\n"
const result = spawnSync(tool.command, tool.args, {input})
if (result.status || !result.stdout.includes("received")) process.exit(1)
if (${JSON.stringify(scenario)} === "branch moved") {
  const moved = spawnSync("git", ["-C", ${JSON.stringify(repoRoot)}, "update-ref", "refs/heads/review", ${JSON.stringify(reviewBase)}])
  if (moved.status !== 0) process.exit(2)
}
console.log("advisory text")
`, { mode: 0o700 })
  const config = { agents: { active: ["writer", reviewer], runners: { writer: "codex", [reviewer]: binary },
    labs: { writer: "openai", [reviewer]: "xai" } } }
  const reads = { laneId: "e", readEvents: () => events, readLane: () => lane }
  const dispatch = (args = command.args) => withReviewDispatch({
    ...reads, reviewsDir: join(repoRoot, ".btrain", "reviews"), matches: () => true, observe: assert.fail,
    dispatch: lock => runAssignedReview({
      ...reads, repoRoot, config, lane, lock, agentName: reviewer,
      runner: { command: binary, args, reviewReport: true }, timeoutMs: 30000,
      onEvent: message => messages.push(message), underLock: fn => fn(), append: e => events.push(e), launch: async () => "standard report",
    }),
  })
  const prior = process.env.BTRAIN_CURSOR_OBSERVE
  t.after(() => {
    if (prior === undefined) delete process.env.BTRAIN_CURSOR_OBSERVE
    else process.env.BTRAIN_CURSOR_OBSERVE = prior
  })
  process.env.BTRAIN_CURSOR_OBSERVE = "1"
  const result = await dispatch()
  assert.equal(result.observation?.observed, outcome)
  assert.equal(result.observation.attemptId, events.find(e => e.type === "review-attempt").details.attemptId)
  // The outer loop retains messages, not the returned observation.
  const prefix = "Private Cursor observation: "
  const receipt = messages.find(line => line.startsWith(prefix))?.slice(prefix.length)
  assert.equal(receipt, result.observation.receiptPath)
  assert.ok(receipt, "coordinator must retain a pairing receipt after dropping the dispatch result")
  const { dirname } = await import("node:path")
  assert.equal((await stat(dirname(receipt))).mode & 0o077, 0)
  assert.equal((await stat(receipt)).mode & 0o077, 0)
  const saved = JSON.parse(await readFile(receipt, "utf8"))
  assert.equal(saved.attemptId, result.observation.attemptId)
  assert.equal(saved.head, lane.reviewHead)
  assert.equal(saved.base, reviewBase)
  assert.equal(saved.reviewer, reviewer)
  assert.deepEqual(saved.review, outcome === "approve" ? approval : undefined)
  assert.equal(saved.observed, outcome)
  assert.ok(saved.requestId && saved.key)
  assert.ok(!JSON.stringify(saved).includes("advisory text"))
  assert.ok(!messages.join("").includes(approval.summary))
  await rm(receipt)
  await rmdir(dirname(receipt))
  assert.match(result.stdout, /advisory text/)
  assert.equal(messages.some(msg => msg.includes("MCP cleanup failed")), disableFails)
  assert.equal(await readFile(binary + ".log", "utf8"), "enable\ndisable\n")
  assert.equal(lane.status, "needs-review")
  assert.equal(events.some(e => ["resolve", "request-changes"].includes(e.type)), false)
  if (scenario === "branch moved") git("update-ref", "refs/heads/review", lane.reviewHead, reviewBase)
  assert.equal(await dispatch(["--model", "grok", "--extra"]), "standard report")
  assert.equal(await dispatch(["--model", "--force"]), "standard report")
  delete process.env.BTRAIN_CURSOR_OBSERVE
  assert.equal(await dispatch(), "standard report")
})
