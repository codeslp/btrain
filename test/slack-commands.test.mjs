import test from "node:test"
import assert from "node:assert/strict"
import { runCommand, childEnvironment } from "../src/brain_train/slack/commands.mjs"

const repo = { path: "/tmp/project", name: "project", laneIds: ["a"], agents: ["alpha"] }
const action = (verb, lane = "") => ({ verb, source: "operator", repo: repo.path, channel: "C1", ts: "1.000001",
  canonical: "btrain> " + verb + (lane ? " lane=" + lane : "") })
function fixture(...statuses) {
  const calls = []
  const deps = { read: async () => ({ repos: [repo], features: { loop: true, pr_flow: true },
    status: statuses.shift(), maxActive: 2, loops: [], maxRounds: 3 }),
    cli: "/cli", slackDir: "/tmp", enteredByPrPoll: async () => false,
    short: async argv => { calls.push(argv); return { code: 0, stdout: "private" } },
    detach: async argv => { calls.push(argv); return { pid: 123, log: "file" } } }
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
  const names = ["BTRAIN_SLACK_BOT_TOKEN", "BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LANE", "BTRAIN_LANE_LOCKED", "BTRAIN_REPO", "BTRAIN_LOOP_ACTIVE"]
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
