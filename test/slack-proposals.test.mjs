import test from "node:test"
import assert from "node:assert/strict"
import { decide, REPLIES } from "../src/brain_train/slack/decide.mjs"
import { classifyInbound } from "../src/brain_train/slack/inbound.mjs"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { createFakeSlack } from "./helpers/fake-slack.mjs"
import { postQueuedProposal } from "../src/brain_train/slack/proposals.mjs"
import { emptyInbox, loadInbox, writeInbox } from "../src/brain_train/slack/inbox.mjs"

const channel = "C0000FAKE"
const operator = "U0000OPER"
const repo = { name: "repo", path: "/work/repo", agents: ["codex"], laneIds: ["a"] }
const settings = { channel, operator, repos: [repo] }
const start = 1700000000000
const ts = (seconds) => (1700000000 + seconds) + ".000001"
const thread = ts(0)
const key = channel + ":" + thread
const command = "btrain> start owner=codex\ntask: write & test\nfiles: src"
function opened() {
  const state = emptyInbox()
  state.threads[key] = { busy: false, pending: null, queued: [], lastOperatorTs: thread, replyCursor: thread }
  return state
}
function typed(state, seconds, text = "approve", extra = {}) {
  const message = { user: operator, type: "message", ts: ts(seconds), text, thread_ts: thread, ...extra }
  const heard = classifyInbound(message, { operator, botUserId: "U0000FAKE", source: "replies", parentTs: thread })
  return decide(state, { kind: "message", heard, channel, threadTs: thread, ts: message.ts }, {}, start + seconds * 1000)
}
const commands = result => result.actions.filter(a => a.type === "command")

test("an invalid stored expiry cannot authorize a command", () => {
  const state = opened()
  state.threads[key].pending = ts(2)
  state.proposals[channel + ":" + ts(2)] = { thread, state: "pending", expiresAt: "damaged", canonical: command, repo: repo.path }
  assert.equal(commands(typed(state, 3)).length, 0)
})

test("a duplicate successful post cannot execute an auto command twice", () => {
  const input = { kind: "proposal", channel, thread, ts: ts(2), sourceTs: ts(1),
    proposal: { verb: "status", canonical: "btrain> status", repo } }
  const first = decide(opened(), input, {}, start + 2000)
  assert.equal(commands(first).length, 1)
  assert.equal(commands(decide(first.state, input, {}, start + 3000)).length, 0)
})

function queue(state = opened(), raw = command, seconds = 1, config = {}) {
  return decide(state, { kind: "queue-proposal", channel, thread, sourceTs: ts(seconds), raw, settings }, config, start + seconds * 1000)
}
function complete(state, seconds, result, opts = {}) {
  const item = opts.item ?? state.outgoing[0]
  return decide(state, { kind: "proposal-result", channel, thread, item, result,
    settings: opts.settings ?? settings }, opts.config ?? {}, start + seconds * 1000)
}
const success = seconds => ({ ok: true, ts: ts(seconds) })
const failure = { ok: false, transient: true }

function crossedThreads() {
  const state = complete(queue().state, 3, success(3)).state
  const other = ts(1)
  state.threads[channel + ":" + other] = { ...state.threads[key], lastOperatorTs: other }
  return { state, other }
}

for (const text of ["approve", "reject"]) {
  test("a stale thread reference cannot " + text + " another thread's proposal", () => {
    const { state, other } = crossedThreads()
    const message = { user: operator, type: "message", ts: ts(4), text, thread_ts: other }
    const heard = classifyInbound(message, { operator, botUserId: "U0000FAKE", source: "replies", parentTs: other })
    const result = decide(state, { kind: "message", heard, channel, threadTs: other, ts: message.ts }, {}, start + 4000)
    assert.deepEqual(commands(result), [])
    assert.equal(result.state.threads[channel + ":" + other].pending, null)
    assert.equal(result.state.proposals[channel + ":" + ts(3)].state, "pending")
    assert.equal(commands(typed(result.state, 5)).length, 1)
  })
}

for (const kind of ["proposal", "queue-proposal"]) {
  test(kind + " cannot cancel a pending proposal in another thread", () => {
    const { state, other } = crossedThreads()
    const result = decide(state, { kind, channel, thread: other, sourceTs: ts(4), ts: ts(5),
      raw: command, settings, proposal: { verb: "start", repo, canonical: command } }, {}, start + 5000)
    assert.ok(!result.actions.some(action => action.text === REPLIES.cancelled))
    assert.equal(commands(typed(result.state, 6)).length, 1)
  })
}

test("persist a failed post through restart and approve only the retried message", () => {
  const queued = queue()
  assert.equal(queued.state.outgoing.length, 1)
  const item = queued.state.outgoing[0]
  assert.match(item.text, /write &amp; test/)
  assert.match(item.text, /approve/)
  assert.equal(queued.state.threads[key].pending, null)
  const failed = complete(queued.state, 2, failure)
  assert.equal(commands(typed(failed.state, 3)).length, 0)
  const retry = complete(JSON.parse(JSON.stringify(failed.state)), 33, success(33))
  assert.equal(retry.state.outgoing.length, 0)
  assert.equal(retry.state.threads[key].pending, ts(33))
  const record = retry.state.proposals[channel + ":" + ts(33)]
  assert.equal(record.expiresAt, item.proposal.expiresAt)
  assert.equal(record.canonical, item.proposal.canonical)
  assert.equal(commands(typed(retry.state, 30)).length, 0)
  assert.equal(commands(typed(retry.state, 34, "approve", { app_id: "A0000FAKE" })).length, 0)
  assert.equal(commands(typed(retry.state, 34, "approve", { type: "reaction_added" })).length, 0)
  const approved = typed(retry.state, 35)
  assert.equal(commands(approved)[0].canonical, record.canonical)
  assert.equal(commands(approved)[0].proposalTs, ts(33))
  assert.equal(commands(typed(approved.state, 35)).length, 0)
  assert.equal(typed(retry.state, 35, "reject").state.proposals[channel + ":" + ts(33)].state, "rejected")
})

test("a newer proposal retires waiting work and stale callbacks cannot replace it", () => {
  const failed = complete(queue().state, 2, failure)
  const stale = failed.state.outgoing[0]
  const replacement = queue(failed.state, command.replace("write", "read"), 5)
  assert.equal(replacement.state.outgoing.length, 1)
  const next = complete(replacement.state, 6, success(6))
  const old = complete(next.state, 45, success(45), { item: stale })
  assert.equal(old.state.threads[key].pending, ts(6))
  assert.match(old.actions[0].text, /lapsed/)
  assert.match(commands(typed(old.state, 46))[0].canonical, /read & test/)
  const newer = queue(next.state, command, 50)
  assert.equal(newer.state.proposals[channel + ":" + ts(6)].state, "cancelled")
  assert.ok(newer.actions.some(a => a.text === REPLIES.cancelled))
  assert.equal(commands(typed(newer.state, 51)).length, 0)
})

test("retry cannot extend expiry or survive a revoked scope", () => {
  const failed = complete(queue().state, 2, failure)
  for (const [at, context] of [[901, settings], [40, { ...settings, operator: "UOTHER" }],
    [40, { ...settings, repos: [] }], [40, { ...settings, channel: "COTHER" }]]) {
    const result = complete(failed.state, at, success(at), { settings: context })
    assert.equal(result.state.outgoing.length, 0)
    assert.equal(result.state.threads[key].pending, null)
    assert.equal(result.actions.length, 1)
    assert.match(result.actions[0].text, /lapsed/)
    assert.equal(commands(typed(result.state, at + 1)).length, 0)
  }
  const posted = complete(failed.state, 40, success(40))
  assert.equal(commands(typed(posted.state, 901)).length, 0)
})

test("reject changed approval policy, tampering and invalid proposals", () => {
  for (const raw of ["btrain> pause", command.replace("write", "<".repeat(1600)), command.replace("src", "../file")]) {
    assert.equal(queue(opened(), raw).state.outgoing.length, 0)
  }
  assert.equal(queue(opened(), command.replace("write & test", "x".repeat(2000))).state.outgoing.length, 1)
  const queued = queue(opened(), "btrain> status", 1, { repos: { [repo.path]: { auto: [] } } })
  assert.equal(commands(complete(queued.state, 2, success(2))).length, 0)
  const changed = queue(opened(), "btrain> status").state
  changed.outgoing[0].text += " extra"
  assert.equal(commands(complete(changed, 2, success(2))).length, 0)
})

test("automatic retry-review runs at most three times per hour across restarts", () => {
  let state = opened()
  for (let i = 1; i <= 4; i++) {
    const queued = queue(state, "btrain> retry-review lane=a", 2 * i)
    const posted = complete(queued.state, 2 * i + 1, success(2 * i + 1))
    assert.equal(commands(posted).length, i < 4 ? 1 : 0)
    if (i === 4) assert.match(posted.actions[0].text, /Refused/)
    state = JSON.parse(JSON.stringify(posted.state))
  }
})

test("drop permanent errors and stop on the fifth failed post", () => {
  let state = queue().state
  assert.equal(complete(state, 2, { ok: false }).state.outgoing.length, 0)
  for (const at of [2, 32, 92, 182, 302]) state = complete(state, at, failure).state
  assert.equal(state.outgoing.length, 0)
  assert.equal(state.threads[key].pending, null)
})

test("real inbox restart and simulated Slack post preserve the message and retry deadline", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "btrain-proposals-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const token = ["xoxb", "0000", "fake", "proposal"].join("-")
  const fake = createFakeSlack({ expectedToken: token })
  fake.queue("chat.postMessage", { retryAfter: 70 }, success(73))
  const queued = queue().state
  writeInbox(dir, queued)
  const send = async (seconds, scope = settings) => {
    const state = loadInbox(dir).state
    const item = state.outgoing[0]
    const now = start + seconds * 1000
    const result = await postQueuedProposal(state, item, { settings: scope, now, token, fetchImpl: fake.fetch })
    if (!result) return
    const next = complete(state, seconds, result, { item, settings: scope })
    writeInbox(dir, next.state)
  }
  await send(2)
  await send(34)
  assert.equal(fake.calls.length, 1)
  await send(73)
  assert.equal(fake.calls.length, 2)
  for (const call of fake.calls) {
    assert.equal(call.auth, "match")
    assert.equal(call.body.text, queued.outgoing[0].text)
    assert.equal(call.body.thread_ts, thread)
  }
  const state = loadInbox(dir).state
  assert.equal(state.threads[key].pending, ts(73))
  assert.doesNotMatch(JSON.stringify(state), new RegExp(token))
  assert.equal(commands(typed(state, 74))[0].canonical, queued.outgoing[0].proposal.canonical)
  writeInbox(dir, queued)
  await send(2, { ...settings, operator: "UREVOKED" })
  assert.equal(fake.calls.length, 2)
  assert.equal(loadInbox(dir).state.outgoing.length, 0)
})

test("post refusal cannot revive a stale or duplicate command", async () => {
  const state = queue(opened(), "btrain> status").state
  const item = state.outgoing[0]
  const fake = createFakeSlack()
  fake.queue("chat.postMessage", { channel: "COTHER", ts: ts(2) })
  const result = await postQueuedProposal(state, item, { settings, now: start + 2000,
    fetchImpl: fake.fetch, token: "dummy" })
  assert.equal(result.ok, false)
  const settled = complete(state, 2, result)
  assert.equal(commands(settled).length, 0)
  assert.deepEqual(settled.state.proposals, {})
  assert.equal(settled.state.outgoing.length, 0)
})

test("a retry due at or beyond expiry lapses without a timer overflow", () => {
  for (const retryAfterMs of [899000, Number.MAX_VALUE, Infinity]) {
    const result = complete(queue().state, 2, { ...failure, retryAfterMs })
    assert.equal(result.state.outgoing.length, 0)
    assert.match(result.actions[0].text, /lapsed/)
  }
})

test("a new operator cannot inherit a delivered proposal", () => {
  const posted = complete(queue().state, 2, success(2))
  const user = "UOTHER"
  const message = { user, type: "message", ts: ts(3), text: "approve", thread_ts: thread }
  const heard = classifyInbound(message, { operator: user, botUserId: "U0000FAKE", source: "replies", parentTs: thread })
  assert.equal(heard.heard, "approval")
  const result = decide(posted.state, { kind: "message", heard, channel, threadTs: thread, ts: message.ts }, {}, start + 3000)
  assert.equal(commands(result).length, 0)
  assert.equal(result.state.threads[key].pending, null)
})
