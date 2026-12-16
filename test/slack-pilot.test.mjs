import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { createFakeSlack } from "./helpers/fake-slack.mjs"
import { deliver } from "../src/brain_train/slack/deliver.mjs"
import { writeEntry } from "../src/brain_train/slack/outbox.mjs"
import { deliverAfterCommand } from "../src/brain_train/slack/index.mjs"

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bt-pilot-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const slackDir = path.join(root, ".btrain", "slack")
  const log = path.join(slackDir, "pilot.jsonl")
  const env = { BTRAIN_SLACK_PILOT_ROOT: root, BRAIN_TRAIN_HOME: path.join(root, "home") }
  const token = ["xoxb", "0000", "private", "fake"].join("-")
  let clock = Date.parse("2026-12-01T10:00:00Z")
  const now = () => clock
  const advance = ms => { clock += ms }
  const fake = createFakeSlack({ expectedToken: token, now })
  const channel = "C0000FAKE"
  const readLanes = async () => [{ laneId: "a", claimKey: "private-claim", task: "private-task", status: "in-progress" }]
  const queue = (extra = {}) => writeEntry(slackDir, {
    laneId: "a", claimKey: "private-claim", kind: "claimed", reply: true, mention: true,
    fields: { actor: "private-actor", lane: "a" }, ...extra,
  }, { now })
  const run = (settings = env) => deliver({ slackDir, pilotRoot: settings.BTRAIN_SLACK_PILOT_ROOT, token, channel, readLanes,
    homeDir: env.BRAIN_TRAIN_HOME, repo: { path: root }, fetchImpl: fake.fetch,
    now, sleep: advance, context: { mention: ["U0000FAKE"] } })
  return { root, env, fake, token, channel, now, advance, log, readLanes, run, queue }
}

test("measurements are absent by default and restricted to the opted-in root", async t => {
  const f = await fixture(t)
  for (const env of [{}, { BTRAIN_SLACK_PILOT_ROOT: path.dirname(f.root) }]) {
    await f.queue()
    assert.equal((await f.run(env)).sent, 1)
    await assert.rejects(fs.stat(f.log), { code: "ENOENT" })
  }
})

test("count only actual posts and card updates without persisting message or channel data", async t => {
  const f = await fixture(t)
  const first = await f.queue()
  f.advance(500)
  assert.equal((await f.run()).sent, 1)
  await f.queue({ mention: false })
  assert.equal((await f.run()).sent, 1)
  const log = await fs.readFile(f.log, "utf8")
  assert.doesNotMatch(log, /private|xoxb|C0000FAKE|U0000FAKE/)
  assert.ok(!log.includes(first.entry.id))
  assert.equal((await fs.stat(f.log)).mode & 0o777, 0o600)
  const { pilotReport } = await import("../src/brain_train/slack/pilot.mjs")
  const report = pilotReport(log)
  assert.deepEqual(report.lanes.a, { replies: 2, cards: 1, updates: 1, duplicateReplies: 0 })
  assert.equal(report.mentionsByDay["2026-12-01"], 1)
  assert.equal(report.queueToReplyMs.samples, 2)
  assert.ok(report.queueToReplyMs.p95 >= 500)
  assert.equal(pilotReport(log + log).lanes.a.duplicateReplies, 2)
})

test("failed delivery, retries, drops and collapse remain distinct", async t => {
  const f = await fixture(t)
  await f.queue()
  f.fake.queue("chat.postMessage", { error: "internal_error" })
  assert.equal((await f.run()).sent, 0)
  f.advance(600000)
  assert.equal((await f.run()).sent, 1)
  await f.queue()
  f.fake.queue("chat.postMessage", { error: "msg_too_long" })
  assert.equal((await f.run()).dropped, 1)
  await f.queue()
  await f.queue()
  f.advance(90000000)
  assert.equal((await f.run()).collapsed, 2)
  const { pilotReport } = await import("../src/brain_train/slack/pilot.mjs")
  const report = pilotReport(await fs.readFile(f.log, "utf8"))
  assert.equal(report.retryEntries, 1)
  assert.equal(report.dropped, 1)
  assert.equal(report.collapsed, 2)
  assert.equal(report.lanes.a.replies, 2)
  assert.equal(report.queueToReplyMs.samples, 1)
})

test("an unsafe destination never prevents delivery or modifies the target", async t => {
  const f = await fixture(t)
  await f.queue()
  const target = path.join(f.root, "unrelated")
  await fs.writeFile(target, "unchanged", { mode: 0o600 })
  await fs.symlink(target, f.log)
  assert.equal((await f.run()).sent, 1)
  await fs.unlink(f.log)
  await fs.link(target, f.log)
  await f.queue()
  assert.equal((await f.run()).sent, 1)
  assert.equal(await fs.readFile(target, "utf8"), "unchanged")
})

test("after-command measurement covers only opted-in, enabled delivery", async t => {
  const f = await fixture(t)
  await fs.mkdir(f.env.BRAIN_TRAIN_HOME)
  await fs.writeFile(path.join(f.env.BRAIN_TRAIN_HOME, "slack.json"),
    JSON.stringify({ botToken: f.token, channels: { [f.root]: f.channel } }), { mode: 0o600 })
  await f.queue()
  const options = { env: f.env, fetchImpl: f.fake.fetch, now: () => { f.advance(1100); return f.now() }, readLanes: f.readLanes,
    resolveRepo: () => f.root, readConfig: () => ({ features: { slack: false } }) }
  await deliverAfterCommand(options)
  await assert.rejects(fs.stat(f.log), { code: "ENOENT" })
  options.readConfig = () => { f.advance(112); return { features: { slack: true }, slack: { inline_timeout_ms: 60000 } } }
  await deliverAfterCommand(options)
  const { pilotReport } = await import("../src/brain_train/slack/pilot.mjs")
  const { commandMs, lanes } = pilotReport(await fs.readFile(f.log, "utf8"))
  assert.equal(lanes.a.replies, 1)
  assert.equal(commandMs.samples, 1)
  assert.ok(commandMs.median >= 112)
})

test("the report is read-only, rejects unsafe rows and preserves missing measurements", async t => {
  const f = await fixture(t)
  const { execFileSync } = await import("node:child_process")
  const { fileURLToPath } = await import("node:url")
  const script = fileURLToPath(new URL("../scripts/slack-pilot-report.mjs", import.meta.url))
  const run = () => execFileSync(process.execPath, [script], {
    cwd: f.root, env: { HOME: f.root }, encoding: "utf8", stdio: "pipe",
  })
  assert.throws(run, error => error.stderr.includes("No local pilot observations"))
  await f.queue({ laneId: "private-id" })
  await f.run()
  const before = await fs.readFile(f.log, "utf8")
  const report = JSON.parse(run())
  assert.equal(report.lanes.other.replies, 1)
  assert.equal(report.commandMs.median, null)
  assert.doesNotMatch(before, /private-id/)
  assert.equal(await fs.readFile(f.log, "utf8"), before)
  await fs.appendFile(f.log, "private-data")
  assert.throws(run, error => error.status === 1 && !error.stderr.includes("private-data"))
})

test("duplicate IDs count once per extra reply and latency uses nearest rank", async () => {
  const { pilotReport } = await import("../src/brain_train/slack/pilot.mjs")
  const log = Array.from({ length: 20 }, (_, i) => JSON.stringify({
    kind: "reply", at: 1000, lane: "a", key: "b".repeat(64), ms: 20 - i, mentions: 2,
  })).join("\n")
  const report = pilotReport(log)
  assert.deepEqual(report.queueToReplyMs, { samples: 20, median: 10.5, p95: 19 })
  assert.equal(report.lanes.a.duplicateReplies, 19)
  assert.equal(report.mentionsByDay["1970-01-01"], 40)
  assert.throws(() => pilotReport(log.replace('"a"', '"__proto__"')), /Invalid pilot row/)
})

test("concurrent pilot batches with room for only one preserve the readable journal", async t => {
  const f = await fixture(t)
  const { pilotBatch, readPilot } = await import("../src/brain_train/slack/pilot.mjs")
  const dir = path.dirname(f.log)
  await fs.mkdir(dir, { recursive: true })
  const line = JSON.stringify({ kind: "command", at: f.now(), lane: "other", key: null, mentions: 0, ms: 10 }) + "\n"
  const limit = 8 * 1024 * 1024
  const size = limit - Buffer.byteLength(line)
  await fs.writeFile(f.log, line.padStart(size), { mode: 0o600 })
  const write = () => {
    const batch = pilotBatch(dir, f.root, f.now)
    batch.record("command", null, null, { start: f.now() - 10 })
    return batch.flush()
  }
  await Promise.all(Array.from({ length: 16 }, write))
  assert.equal((await fs.stat(f.log)).size, limit)
  assert.equal((await readPilot(dir)).commandMs.samples, 2)
  await write()
  assert.equal((await readPilot(dir)).commandMs.samples, 2)
})

test("a busy journal skips the sample without delaying or replaying delivery", async t => {
  const f = await fixture(t)
  await f.queue()
  const lock = f.log + ".lock"
  await fs.mkdir(lock)
  assert.equal((await f.run()).sent, 1)
  await assert.rejects(fs.stat(f.log), { code: "ENOENT" })
  await fs.rmdir(lock)
  assert.equal((await f.run()).sent, 0)
  await f.queue()
  assert.equal((await f.run()).sent, 1)
  await fs.access(f.log)
})
