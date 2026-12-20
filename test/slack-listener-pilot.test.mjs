import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createFakeSlack } from "./helpers/fake-slack.mjs"
import { createReader } from "../src/brain_train/slack/read-client.mjs"
import { listenerPilot, readListenerPilot } from "../src/brain_train/slack/listener-pilot.mjs"

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "listener-pilot-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dir = path.join(root, ".btrain", "slack")
  await fs.mkdir(dir, { recursive: true })
  const clock = { at: Date.UTC(2026, 11, 1) }
  const now = () => clock.at
  return { root, dir, clock, now, pilot: listenerPilot(dir, root, now), file: path.join(dir, "listener-pilot.jsonl") }
}

test("counts actual read attempts, including 429s but excluding budget deferrals", async t => {
  const { dir, pilot, now, clock } = await setup(t)
  const token = ["xoxb", "0000", "fake", "pilot"].join("-")
  const fake = createFakeSlack({ token, now })
  const reader = createReader({ token, now, fetchImpl: fake.fetch, observeRead: pilot.read })
  fake.history("C0000FAKE", [])
  fake.queue("conversations.history", { retryAfter: 30 })
  for (const seconds of [0, 1, 30, 59, 60]) {
    clock.at = Date.UTC(2026, 11, 1) + seconds * 1000
    await reader.readChannel("C0000FAKE", "")
  }
  await pilot.flush()
  await pilot.flush()
  const report = await readListenerPilot(dir)
  assert.deepEqual(report.reads, { attempts: 4, peakPerMinute: 3, rateLimited: 1 })
  assert.equal(report.replyMs.median, null)
})

test("UTC days, reply times, refusals and proposals contain no free text or credentials", async t => {
  const { pilot, clock, dir, file } = await setup(t)
  pilot.record("conversation")
  pilot.record("run")
  pilot.record("reply", { ms: 12, text: "private" })
  clock.at += 86400000
  pilot.record("reply", { ms: 4 })
  pilot.record("limited")
  pilot.record("command", { verb: "flush", outcome: "refused", reason: "limit" })
  pilot.record("command", { verb: "start", outcome: "ok" })
  for (const state of ["posted", "approved", "expired", "malformed", "rejected"]) pilot.record("proposal", { state })
  for (const kind of ["private", "command", "proposal", "reply"]) {
    pilot.record(kind, { state: "private", verb: "private", ms: -1 })
  }
  await pilot.flush()
  const report = await readListenerPilot(dir)
  assert.deepEqual(report.days["2026-12-01"], { conversations: 1, runs: 1, limited: 0 })
  assert.equal(report.days["2026-12-02"].limited, 1)
  assert.deepEqual(report.replyMs, { samples: 2, median: 8, p95: 12 })
  assert.equal(report.commands.flush.refused.limit, 1)
  assert.equal(report.commands.start.ok, 1)
  assert.deepEqual(report.proposals, { posted: 1, approved: 1, expired: 1, malformed: 1, rejected: 1 })
  assert.equal(report.operatorAssessment, null)
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /private/)
  assert.equal((await fs.stat(file)).mode & 0o077, 0)
  await fs.appendFile(file, '{"kind":"private"}\n')
  await assert.rejects(readListenerPilot(dir))
})

test("opt-in matches one root, link replacement cannot affect delivery or publisher", async t => {
  const { pilot, dir, file, root, now } = await setup(t)
  assert.equal(listenerPilot(dir, undefined, now), null)
  assert.equal(listenerPilot(dir, root + "-other", now), null)
  const target = path.join(dir, "pilot.jsonl")
  await fs.writeFile(target, "untouched", { mode: 0o600 })
  await fs.symlink(target, file)
  pilot.record("run")
  await pilot.flush()
  await assert.rejects(readListenerPilot(dir))
  assert.equal(await fs.readFile(target, "utf8"), "untouched")
})

test("throwing and rejecting observers cannot break a read or erase a hold", async () => {
  const token = ["xoxb", "0000", "fake", "pilot"].join("-")
  const now = () => 1700000000000
  const fake = createFakeSlack({ token, now })
  fake.history("C0000FAKE", [])
  let calls = 0
  const reader = createReader({ token, now, fetchImpl: fake.fetch, observeRead() {
    if (++calls === 1) throw Error("offline")
    return Promise.reject(Error("offline"))
  } })
  assert.equal((await reader.readChannel("C0000FAKE", "")).ok, true)
  fake.queue("conversations.history", { retryAfter: 30 })
  assert.equal((await reader.readChannel("C0000FAKE", "")).error, "ratelimited")
  assert.deepEqual(await reader.readChannel("C0000FAKE", ""), { ok: false, deferred: true })
  assert.equal(calls, 2)
})
