import test from "node:test"
import assert from "node:assert/strict"
import { runCommand, childEnvironment } from "../src/brain_train/slack/commands.mjs"

const repo = { path: "/tmp/project", name: "project", laneIds: ["a"], agents: ["alpha"] }
const action = (verb, lane = "") => ({ verb, source: "operator", repo: repo.path, channel: "C1", ts: "1.000001",
  canonical: "btrain> " + verb + (lane ? " lane=" + lane : "") })
function fixture(...statuses) {
  const calls = []
  const deps = { read: async () => ({ repos: [repo], features: { loop: true, pr_flow: true },
    maxActive: 2, loops: [], maxRounds: 3 }),
    readLane: async (_, laneId) => ({ laneId, status: statuses.shift() }),
    cli: "/cli", slackDir: "/tmp", enteredByPrPoll: async () => false,
    short: async argv => { calls.push(argv); return { code: 0, stdout: "private" } },
    detachWithStatusGuard: async argv => { calls.push(argv); return { pid: 123, log: "file" } } }
  return { deps, calls }
}
test("reject stale status, manual feedback and out-of-scope lanes before launch", async () => {
  for (const [verb, a, b] of [["poll-pr", "changes-requested"], ["retry-review", "needs-review", "in-progress"], ["poll-pr", "pr-review", "resolved"]]) {
    const { calls, deps } = fixture(a, b)
    await assert.rejects(runCommand(action(verb, "a"), deps))
    assert.deepEqual(calls, [])
  }
})
test("typed actions use fixed argument arrays, never expose raw output", async () => {
  const { deps, calls } = fixture("pr-review", "ready-to-merge", "needs-review", "needs-review")
  const result = await runCommand(action("poll-pr", "a"), deps)
  assert.ok(!JSON.stringify(result).includes("private"))
  assert.deepEqual(calls[0], ["pr", "poll", "--lane", "a", "--apply"])
  const { loop } = await runCommand(action("retry-review", "a"), deps)
  assert.equal(loop.pid, 123)
  assert.deepEqual(calls[1], ["loop", "--lane", "a", "--max-rounds", "1", "--expect-status", "needs-review"])
  for (const verb of ["status", "flush"]) await runCommand(action(verb), deps)
  assert.deepEqual(calls.slice(2), [["slack","refresh"], ["slack","flush"]])
  await assert.rejects(runCommand(action("poll-pr", "other"), deps))
  await assert.rejects(runCommand(action("merge"), deps))
})
test("children drop credentials and inherited agent scope", () => {
  const names = [
    "BTRAIN_SLACK_BOT_TOKEN", // btrain-allow: env-var-required
    "BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LANE", "BTRAIN_LANE_LOCKED", "BTRAIN_REPO", "BTRAIN_LOOP_ACTIVE"]
  const env = Object.fromEntries(names.map(k => [k, "private"]))
  assert.deepEqual(childEnvironment({ ...env, PATH: "ok" }), { PATH: "ok" })
})
test("only PR-poll feedback qualifies and a canonical action cannot switch repositories", async () => {
  const { calls, deps } = fixture("changes-requested", "changes-requested")
  deps.enteredByPrPoll = async (repoPath, lane) => repoPath === repo.path && lane === "a"
  await runCommand(action("poll-pr", "a"), deps)
  assert.equal(calls.length, 1)
  await assert.rejects(runCommand({ ...action("status"), repo: "/tmp/other" }, deps))
  await assert.rejects(runCommand({ ...action("flush"), canonical: "btrain> status" }, deps))
  assert.equal(calls.length, 1)
})
test("the listener supplies child home, lane-specific reads and a per-repository cap", async () => {
  const { deps } = fixture()
  const reads = []
  deps.read = async () => ({ repos: [repo], loops: [{ repo: "/other" }], maxActive: 1, features: { loop: true } })
  deps.readLane = async (root, id) => { reads.push([root, id]); return { laneId: id, status: "needs-review" } }
  deps.env = { BRAIN_TRAIN_HOME: "/listener" }
  deps.detachWithStatusGuard = async (_, options) => {
    assert.equal(options.env.BRAIN_TRAIN_HOME, "/listener")
    return { pid: 456 }
  }
  const { acceptCommand } = await import("../src/brain_train/slack/commands.mjs")
  const accepted = await acceptCommand(action("retry-review", "a"), deps)
  assert.equal(reads.length, 1)
  await runCommand(accepted, deps)
  await assert.rejects(runCommand(accepted, deps), /consumed/)
  assert.deepEqual(reads, [[repo.path, "a"], [repo.path, "a"]])
  deps.readLane = async () => ({ laneId: "other", status: "needs-review" })
  await assert.rejects(runCommand(action("retry-review", "a"), deps))
})

test("short child receives the listener home and its raw output stays private", async t => {
  const fs = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const dir = await fs.mkdtemp(path.join(tmpdir(), "bt-child-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const cli = path.join(dir, "child.mjs")
  await fs.writeFile(cli, `
    if (process.env.BRAIN_TRAIN_HOME !== process.cwd() || process.env.BTRAIN_AGENT) process.exit(2)
    console.log("private output")
    console.log("handoff updated: pr-review")
  `)
  const root = await fs.realpath(dir)
  const deps = {
    cli, env: { BRAIN_TRAIN_HOME: root, BTRAIN_AGENT: "fixture" }, slackDir: root,
    read: async () => ({ repos: [{ ...repo, path: root }], maxActive: 1, loops: [], features: { loop: true, pr_flow: true } }),
    readLane: async (_, laneId) => ({ laneId, status: "pr-review" }),
  }
  const result = await runCommand({ ...action("poll-pr", "a"), repo: root }, deps)
  assert.equal(result.code, 0)
  assert.equal(result.status, "pr-review")
  assert.doesNotMatch(JSON.stringify(result), /private output/)
  deps.readLane = async (_, laneId) => ({ laneId, status: "needs-review" })
  await assert.rejects(runCommand({ ...action("retry-review", "a"), repo: root }, deps), /status guard/)
})

test("raw actions are single use even across concurrent calls", async () => {
  const { deps, calls } = fixture()
  const first = action("status")
  await runCommand(first, deps)
  await assert.rejects(runCommand(first, deps), /consumed/)
  const second = action("flush")
  const results = await Promise.allSettled([runCommand(second, deps), runCommand(second, deps)])
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1)
  assert.equal(calls.length, 2)
})
test("no loop until a launcher can enforce the requested status", async () => {
  const { deps, calls } = fixture("needs-review", "needs-review")
  delete deps.detachWithStatusGuard
  deps.detach = async argv => { calls.push(argv); return { pid: 42 } }
  await assert.rejects(runCommand(action("retry-review", "a"), deps), /status guard/)
  assert.deepEqual(calls, [])
})
