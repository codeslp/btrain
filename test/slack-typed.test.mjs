import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import os from "node:os"
import path from "node:path"
import { createFakeSlack } from "./helpers/fake-slack.mjs"
import { installFakeOrchestratorRunner } from "./helpers/fake-orchestrator-runner.mjs"
import { readListenerPilot } from "../src/brain_train/slack/listener-pilot.mjs"
import { createListener } from "../src/brain_train/slack/listen.mjs"
import { loadInbox, writeInbox } from "../src/brain_train/slack/inbox.mjs"
import { setPaused } from "../src/brain_train/slack/lease.mjs"

async function fixture(t, command, options = {}) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "typed-"))
  // The profile check can still write to runner/ until stop resolves.
  const listeners = []
  t.after(async () => {
    const stopped = await Promise.allSettled(listeners.map(listener => listener.stop()))
    await fs.rm(home, { recursive: true, force: true })
    for (const result of stopped) if (result.status === "rejected") throw result.reason
  })
  const repo = path.join(await fs.realpath(home), "repo")
  if (options.pilot) await fs.mkdir(path.join(repo, ".btrain", "slack"), { recursive: true })
  await fs.mkdir(repo, { recursive: true })
  const runner = await installFakeOrchestratorRunner(path.join(home, "runner"))
  const channel = "C0000FAKE"
  const operator = "U0000OPER"
  const botToken = ["xoxb", "0000", "fake", "typed"].join("-")
  const fake = createFakeSlack({ expectedToken: botToken })
  const settings = { operator, botToken, channels: { [repo]: channel }, orchestrator: { runner: runner.executable + " -p" } }
  await fs.writeFile(path.join(home, "repos.json"), JSON.stringify({ repos: [{ name: "test", path: repo }] }))
  const configure = changes => fs.writeFile(path.join(home, "slack.json"), JSON.stringify({ ...settings, ...changes }), { mode: 0o600 })
  await configure({})
  fake.history(channel, [{ type: "message", user: operator, ts: "1700000000.000000", text: "btrain> " + command }])
  const slackDir = path.join(home, "slack")
  const features = { slack: true, slack_listen: true, pr_flow: true }
  const calls = []
  const cliPath = path.join(home, "fake-cli.cjs")
  if (options.script) await fs.writeFile(cliPath, options.script)
  const readers = {
    readConfig: () => ({ features, pr_flow: { enabled: true }, slack: { orchestrator: { max_commands_per_hour: options.limit || 1 } } }),
    readRoster: () => ({ laneIds: ["a"], agents: [] }),
    readLanes: () => [{ laneId: "a", status: "pr-review" }],
    ...options,
  }
  let now = 1700000003000
  async function start() {
    const listener = await createListener({
      home, env: { PATH: process.env.PATH, BTRAIN_AGENT: "codex", BTRAIN_SLACK_PILOT_ROOT: options.pilot ? repo : undefined }, readers,
      loopTracker: options.loopTracker, cliPath, fetch: fake.fetch, now: () => now,
      short: options.script ? undefined : async (argv, opts) => {
        options.started?.()
        calls.push({ argv, opts })
        return options.result || { code: 0, stdout: "private-output\nhandoff updated: ready-to-merge\n" }
      },
    })
    listeners.push(listener)
    assert.ok((await listener.acquire()).ok)
    return listener
  }
  const listener = await start()
  return { listener, start, fake, advance: ms => { now += ms }, calls, repo, features, configure, slackDir, get posts() { return fake.posts },
    results: () => loadInbox(slackDir).state.results[repo] || [] }
}

for (const [command, argv] of [
  ["status", ["slack", "refresh"]],
  ["flush", ["slack", "flush"]],
  ["poll-pr lane=a", ["pr", "poll", "--lane", "a", "--apply"]],
]) {
  test(command + " runs once across restart and only returns fixed fields", async t => {
    const f = await fixture(t, command)
    await f.listener.cycle()
    await f.listener.commandsSettled()
    assert.deepEqual(f.calls.map(call => call.argv), [argv])
    assert.equal(f.calls[0].opts.cwd, f.repo)
    assert.equal(f.calls[0].opts.env.BTRAIN_AGENT, undefined)
    await f.listener.cycle()
    assert.equal(f.posts.length, 1)
    assert.match(f.posts[0].body.text, /test.*exit 0/)
    if (command.startsWith("poll")) assert.match(f.posts[0].body.text, /lane a.*ready-to-merge/)
    assert.equal(f.results().length, 1)
    assert.doesNotMatch(JSON.stringify([f.posts, f.results()]), /private-output/)
    await f.listener.stop()
    const next = await f.start()
    await next.cycle()
    await next.commandsSettled()
    assert.equal(f.calls.length, 1)
  })
}

test("a slow command never holds the cycle and a revoked operator gets no result", async t => {
  let finish
  const result = new Promise(resolve => { finish = resolve })
  let started
  const launched = new Promise(resolve => { started = resolve })
  const f = await fixture(t, "flush", { result, started })
  await f.listener.cycle()
  await launched
  await f.configure({ operator: "U0000OTHR" })
  finish({ code: 1 })
  await f.listener.commandsSettled()
  await f.listener.cycle()
  assert.equal(f.posts.length, 0)
})

for (const reason of ["status", "feature", "pause", "stop", "unconfirmed", "revoked", "lease"]) {
  test("poll-pr fails closed on " + reason, async t => {
    let reads = 0, stopping
    const f = await fixture(t, "poll-pr lane=a", {
      readLanes: async () => {
        if (++reads === 1) {
          if (reason === "feature") f.features.pr_flow = false
          if (reason === "pause") await setPaused(f.slackDir)
          if (reason === "stop") stopping = f.listener.stop()
        }
        const status = reason === "unconfirmed" ? "changes-requested" : reason === "status" && reads > 1 ? "needs-review" : "pr-review"
        if (reads === 2 && reason === "revoked") f.features.slack_listen = false
        if (reads === 2 && reason === "lease") await fs.unlink(path.join(f.slackDir, "listen.lock"))
        return [{ laneId: "a", status }]
      },
      enteredByPrPoll: () => false,
    })
    await f.listener.cycle()
    await f.listener.commandsSettled()
    await stopping
    assert.ok(reads)
    assert.equal(f.calls.length, 0)
    if (!["stop", "lease", "revoked"].includes(reason)) {
      await f.listener.cycle()
      assert.equal(f.posts.length, 1)
      assert.match(f.posts[0].body.text, /refused/)
    }
  })
}

test("a queued result cannot be retried after its channel loses access", async t => {
  const f = await fixture(t, "status")
  f.fake.queue("chat.postMessage", { error: "internal_error" })
  await f.listener.cycle()
  await f.listener.commandsSettled()
  await f.listener.cycle()
  assert.equal(f.posts.length, 1)
  await f.configure({ channels: {} })
  f.advance(40000)
  await f.listener.cycle()
  assert.equal(f.posts.length, 1)
})

test("poll-pr accepts changes-requested only with event evidence in both checks", async t => {
  let confirmations = 0
  const f = await fixture(t, "poll-pr lane=a", {
    readLanes: () => [{ laneId: "a", status: "changes-requested" }],
    enteredByPrPoll: () => { confirmations++; return true },
    result: { code: 1, stdout: "handoff updated: private-output" },
  })
  await f.listener.cycle()
  await f.listener.commandsSettled()
  await f.listener.cycle()
  assert.equal(confirmations, 2)
  assert.equal(f.calls.length, 1)
  assert.equal(f.results()[0].detail, "exit 1")
})

test("the command window survives restart even with a new timestamp", async t => {
  const f = await fixture(t, "flush")
  await f.listener.cycle()
  await f.listener.commandsSettled()
  await f.listener.stop()
  f.fake.history("C0000FAKE", [{ type: "message", user: "U0000OPER", ts: "1700000002.000000", text: "btrain> status" }])
  const next = await f.start()
  await next.cycle()
  await next.commandsSettled()
  assert.equal(f.calls.length, 1)
  assert.match(f.posts[0].body.text, /commands an hour/)
})

test("retry-review cannot launch a child without a loop status guard", async t => {
  const f = await fixture(t, "retry-review lane=a")
  await f.listener.cycle()
  await f.listener.commandsSettled()
  assert.equal(f.calls.length, 0)
  assert.equal(f.posts.length, 1)
})

for (const reason of ["stop", "lease loss"]) {
  test(reason + " cancels an active child and orderly stop holds the lease until exit", async t => {
    let started, finish
    const launched = new Promise(resolve => { started = resolve })
    const result = new Promise(resolve => { finish = resolve })
    const f = await fixture(t, "flush", { result, started })
    await f.listener.cycle()
    await launched
    const lock = path.join(f.slackDir, "listen.lock")
    let stopping
    try {
      if (reason === "stop") {
        stopping = f.listener.stop()
        await new Promise(resolve => setImmediate(resolve))
        await fs.access(lock)
      } else {
        await fs.unlink(lock)
        assert.equal((await f.listener.cycle()).status, "lost-lease")
      }
      assert.equal(f.calls[0].opts.signal?.aborted, true)
    } finally {
      finish({ code: 1 })
      await stopping
    }
    if (reason === "stop") await assert.rejects(fs.access(lock), { code: "ENOENT" })
    assert.equal(f.posts.length, 0)
  })
}

test("stop reaps the executable before releasing its lease and cancels queued work", async t => {
  const f = await fixture(t, "flush", {
    limit: 2,
    script: 'require("node:fs").appendFileSync("started", process.pid + "\\n"); setInterval(() => {}, 1000)',
  })
  f.fake.history("C0000FAKE", ["flush", "status"].map((verb, index) => ({
    type: "message", user: "U0000OPER", ts: "170000000" + index + ".000000", text: "btrain> " + verb,
  })))
  await f.listener.cycle()
  const started = () => fs.readFile(path.join(f.repo, "started"), "utf8").catch(() => "")
  for (let i = 0; i < 250 && !await started(); i++) await delay(20)
  assert.ok(await started())
  await f.listener.stop()
  const ids = (await started()).trim().split("\n")
  assert.equal(ids.length, 1)
  assert.throws(() => process.kill(Number(ids[0]), 0), { code: "ESRCH" })
})

async function seedLoop(f, extra = {}) {
  f.fake.history("C0000FAKE", [])
  await f.listener.stop()
  const { state } = loadInbox(f.slackDir)
  state.loops.push({
    repo: f.repo, lane: "a", verb: "retry-review", pid: 2147483647,
    channel: "C0000FAKE", thread: "1700000000.000000", operator: "U0000OPER",
    source: "operator", log: "/private-output", ...extra,
  })
  writeInbox(f.slackDir, state)
  return f.start()
}

test("restart reports a dead loop once without private details", async t => {
  const f = await fixture(t, "not-a-command")
  const listener = await seedLoop(f)
  await listener.cycle()
  await listener.cycle()
  assert.equal(f.posts.length, 1)
  assert.equal(f.posts[0].body.text, "retry-review test lane a exit code unknown")
  assert.equal(f.results()[0].detail, "exit code unknown")
  assert.deepEqual(loadInbox(f.slackDir).state.loops, [])
  assert.doesNotMatch(JSON.stringify([f.posts, f.results()]), /private-output/)
})

test("live loops keep their slots and completion uses the tracked code", async t => {
  let exit
  const f = await fixture(t, "not-a-command", { loopTracker: { completed: () => exit, forget() {} } })
  const listener = await seedLoop(f)
  await listener.cycle()
  assert.equal(f.posts.length, 0)
  assert.equal(loadInbox(f.slackDir).state.loops.length, 1)
  exit = { code: 7 }
  await listener.cycle()
  assert.equal(f.posts[0].body.text, "retry-review test lane a exit 7")
  assert.equal(f.results()[0].outcome, "failed")
})

test("reaping never posts for another operator or a revoked destination", async t => {
  for (const extra of [{ operator: "UOTHER" }, { channel: "COTHER" }, { verb: "unknown" }]) {
    const f = await fixture(t, "not-a-command")
    const listener = await seedLoop(f, extra)
    await listener.cycle()
    assert.equal(f.posts.length, 0)
    assert.deepEqual(loadInbox(f.slackDir).state.loops, [])
    await listener.stop()
  }
})

for (const failure of ["missing", "throws"]) test("queue exit off the live list when settings " + failure, async t => {
  let unreadable = false
  let forgotten = 0
  const f = await fixture(t, "not-a-command", {
    readConfig() {
      if (unreadable && failure === "missing") return null
      if (unreadable) throw Error("temporarily busy")
      return { features: { slack: true, slack_listen: true } }
    },
    loopTracker: { completed: () => ({ code: 8 }), forget() { forgotten++ } },
  })
  const listener = await seedLoop(f)
  unreadable = true
  await listener.cycle()
  assert.equal(forgotten, 1)
  assert.equal(f.posts.length, 0)
  const { state } = loadInbox(f.slackDir)
  assert.deepEqual(state.loops, [])
  assert.equal(state.outgoing[0].attempts, 1)
  assert.equal(f.results()[0].detail, "exit 8")
  await listener.stop()
  unreadable = false
  const next = await f.start()
  await next.cycle()
  assert.equal(f.posts.length, 0)
  f.advance(31000)
  await next.cycle()
  assert.equal(forgotten, 1)
  assert.equal(f.posts[0].body.text, "retry-review test lane a exit 8")
})

test("a start without lanes reports known signal termination", async t => {
  const f = await fixture(t, "not-a-command", {
    loopTracker: { completed: () => ({ code: null, signal: "SIGTERM" }), forget() {} },
  })
  const listener = await seedLoop(f, { verb: "start", lane: "" })
  await listener.cycle()
  assert.equal(f.results()[0].outcome, "failed")
  assert.equal(f.posts[0].body.text, "start test signal SIGTERM")
})

test("an uncertain PID keeps its slot even when a sibling finishes", async t => {
  const f = await fixture(t, "not-a-command")
  await f.listener.stop()
  f.fake.history("C0000FAKE", [])
  const { state } = loadInbox(f.slackDir)
  const loop = { repo: f.repo, lane: "a", verb: "start", channel: "C0000FAKE", thread: "1700000000.000000",
    source: "operator", operator: "U0000OPER", pid: "12345" }
  state.loops.push(loop, { ...loop, pid: 2147483647, lane: "b" })
  writeInbox(f.slackDir, state)
  const listener = await f.start()
  await listener.cycle()
  assert.deepEqual(loadInbox(f.slackDir).state.loops, [loop])
  assert.equal(f.posts.length, 1)
  assert.match(f.posts[0].body.text, /lane b/)
})

test("pilot counts a command once and includes the wait for successful reply after restart", async t => {
  const f = await fixture(t, "status", { pilot: true })
  const dir = path.join(f.repo, ".btrain", "slack")
  f.fake.queue("chat.postMessage", { error: "internal_error" })
  await f.listener.cycle()
  await f.listener.commandsSettled()
  await f.listener.cycle()
  const before = await readListenerPilot(dir)
  assert.equal(before.commands.status.ok, 1)
  assert.equal(before.replyMs.samples, 0)
  await f.listener.stop()
  f.advance(40000)
  const restarted = await f.start()
  await restarted.cycle()
  const after = await readListenerPilot(dir)
  assert.equal(after.commands.status.ok, 1)
  assert.equal(after.replyMs.samples, 1)
  assert.equal(after.replyMs.median, 43000)
  assert.ok(after.reads.attempts > 0)
  const log = await fs.readFile(path.join(dir, "listener-pilot.jsonl"), "utf8")
  assert.doesNotMatch(log, /private-output|U0000OPER|C0000FAKE|btrain>|1700000000\.000000/)
})

test("unavailable retry is recorded as refused without dispatch", async t => {
  const f = await fixture(t, "retry-review lane=a", { pilot: true })
  await f.listener.cycle()
  const report = await readListenerPilot(path.join(f.repo, ".btrain", "slack"))
  assert.equal(report.commands["retry-review"].refused.unavailable, 1)
  assert.equal(f.calls.length, 0)
})

test("a served repository without pilot opt-in keeps no listener journal", async t => {
  const f = await fixture(t, "status")
  const dir = path.join(f.repo, ".btrain", "slack")
  await fs.mkdir(dir, { recursive: true })
  await f.listener.cycle()
  await f.listener.commandsSettled()
  await f.listener.cycle()
  assert.equal(f.calls.length, 1)
  await assert.rejects(fs.stat(path.join(dir, "listener-pilot.jsonl")), { code: "ENOENT" })
})

test("fixture drains the listener before removing its runner directory", async () => {
  const hooks = []
  const { listener, repo } = await fixture({ after: hook => hooks.push(hook) }, "status")
  const runner = path.join(path.dirname(repo), "runner")
  const stop = listener.stop.bind(listener)
  listener.stop = async () => {
    await stop()
    assert.ok((await fs.stat(runner)).isDirectory())
  }
  for (const hook of hooks) await hook()
  await assert.rejects(fs.stat(runner), { code: "ENOENT" })
})
