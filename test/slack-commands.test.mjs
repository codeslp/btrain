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

// WS6. Keep attribution support opt-in until the claim CLI implements it.
function startFixture(task = "write tests") {
  const { calls, deps } = fixture()
  const request = { ...action("start"), thread: "1.000001",
    canonical: "btrain> start owner=alpha\ntask: " + task + "\nfiles: src" }
  const scope = { ...repo, agents: ["alpha", "beta"] }
  const state = { repos: [scope], features: { loop: true }, maxActive: 3, loops: [],
    maxRounds: 4, lanesEnabled: true }
  deps.read = async () => state
  deps.start = {
    supportsRequestedVia: true,
    readAllLaneStates: async () => [{ _laneId: "a", status: "idle" }],
    findAvailableLane: rows => rows.find(row => row.status === "idle")?._laneId,
    authorize: async (_, phase) => phase === "claim" || phase === "loop",
    detach: deps.detachWithStatusGuard,
  }
  return { request, deps, calls, state }
}

test("start keeps literal task arguments and launches only the claimed lane", async () => {
  const task = "write $(echo hello); `id` 'quoted'"
  const { request, deps, calls } = startFixture(task)
  request.canonical += "\nreviewer: beta\nobjective: test"
  const result = await runCommand(request, deps)
  assert.deepEqual(calls, [
    ["handoff", "claim", "--lane", "a", "--owner", "alpha", "--task", task, "--files", "src",
      "--reviewer", "beta", "--objective", "test", "--requested-via", "slack C1 1.000001 operator"],
    ["loop", "--lane", "a", "--max-rounds", "4"],
  ])
  assert.equal(result.loop.lane, "a")
  assert.equal(result.loop.pid, 123)
  await assert.rejects(runCommand(request, deps))
  assert.equal(calls.length, 2)
})

test("start in single-lane mode records the approved proposal timestamp and omits --lane", async () => {
  const { request, state, deps, calls } = startFixture("a".repeat(2000))
  state.lanesEnabled = false
  state.repos[0].laneIds = []
  deps.start.readAllLaneStates = () => assert.fail("no lane pool")
  Object.assign(request, { source: "orchestrator", proposalTs: "2.000001", ts: "3.000001" })
  deps.start.approved = async a => a.canonical === request.canonical
  await runCommand(request, deps)
  assert.equal(calls[0].at(-1), "slack C1 2.000001 orchestrator")
  assert.ok(calls.every(args => !args.includes("--lane")))
})

test("start fails closed on stale scope, full capacity, unsupported attribution and unapproved proposals", async () => {
  for (const change of [
    f => { f.deps.start.supportsRequestedVia = false },
    f => { f.deps.start.readAllLaneStates = async () => [] },
    f => { f.deps.start.authorize = async () => false },
    f => { f.state.features.loop = false },
    f => { f.state.loops = Array(3).fill({ repo: repo.path }) },
    f => { f.state.maxRounds = 0 },
    f => { f.state.repos[0].agents = [] },
    f => { f.request.canonical += "\nreviewer: unknown" },
    f => { f.request.canonical += "/../secret" },
    f => { f.request.source = "orchestrator"; f.request.proposalTs = "1.000000" },
    f => { f.request.canonical = startFixture("a".repeat(2001)).request.canonical },
  ]) {
    const f = startFixture()
    change(f)
    await assert.rejects(runCommand(f.request, f.deps))
    assert.deepEqual(f.calls, [])
  }
})

test("lost claim and revoked lease after claim never launch a loop", async () => {
  for (const code of [0, 1]) {
    const { request, calls, deps } = startFixture()
    deps.short = async argv => { calls.push(argv); return { code, stdout: "private" } }
    deps.start.authorize = async (_, phase) => phase === "claim"
    const result = await runCommand(request, deps)
    assert.equal(result.claimed, code === 0)
    assert.equal(result.code, 1)
    assert.equal(calls.length, 1)
    assert.ok(!JSON.stringify(result).includes("private"))
  }
})

test("start respects host authorization and checks available lanes again before claim", async () => {
  for (const deny of ["scope", "lane"]) {
    const { request, deps, calls } = startFixture()
    let reads = 0
    deps.start.readAllLaneStates = async () => ++reads === 2 && deny === "lane" ? [] : [{ _laneId: "a", status: "idle" }]
    deps.authorize = async () => { throw new Error("scope revoked") }
    await assert.rejects(runCommand(request, deps), deny === "lane" ? /free lane/ : /scope revoked/)
    assert.equal(reads, 2)
    assert.deepEqual(calls, [])
  }
})

test("start passes literal values through execFile and the detached tracker to a local CLI fixture", async t => {
  const fs = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { createLoopTracker } = await import("../src/brain_train/slack/loops.mjs")
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "bt-start-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const task = "test $(echo hello); `id` 'literal'"
  const { request, state, deps } = startFixture(task)
  request.repo = state.repos[0].path = root
  const tracker = createLoopTracker()
  deps.start.detach = tracker.launch
  deps.env = { BTRAIN_AGENT: "forbidden" }
  deps.slackDir = root
  deps.cli = path.join(root, "fixture.mjs")
  delete deps.short
  await fs.writeFile(deps.cli, `
    import fs from "node:fs"
    if (process.env.BTRAIN_AGENT) process.exit(2)
    const args = process.argv.slice(2)
    if (args[0] === "loop" && !fs.existsSync("handoff.json")) process.exit(3)
    fs.writeFileSync(args[0] + ".json", JSON.stringify(args))
  `)
  const { loop } = await runCommand(request, deps)
  let outcome
  for (let i = 0; i < 200 && !outcome; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    outcome = await tracker.completed(loop)
  }
  assert.equal(outcome?.code, 0)
  const read = async name => JSON.parse(await fs.readFile(path.join(root, name + ".json"), "utf8"))
  const claim = await read("handoff")
  assert.equal(claim[claim.indexOf("--task") + 1], task)
  assert.deepEqual(await read("loop"), ["loop", "--lane", "a", "--max-rounds", "4"])
})
