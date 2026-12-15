// Spec 025 T016: the read client. No test calls Slack: every call goes to the
// fake of test/helpers/fake-slack.mjs, with an injected clock.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  createReadBudget,
  createReader,
  overlapTs,
  readErrorAction,
  CHANNEL_READS_PER_MINUTE,
  METHOD_READS_PER_MINUTE,
  READ_PAGE_LIMIT,
} from "../src/brain_train/slack/read-client.mjs"
import { createFakeSlack } from "./helpers/fake-slack.mjs"

const FAKE_BOT = ["xoxb", "0000", "fake", "bot", "reads"].join("-")
const CHANNEL = "C0000FAKE"
const OTHER = "C0000FAKF"
const BASE = 1_700_000_000

const ts = (seconds, micro = 0) => `${BASE + seconds}.${String(micro).padStart(6, "0")}`
const message = (seconds, micro = 0) => ({ type: "message", user: "UOPER", text: `m${seconds}.${micro}`, ts: ts(seconds, micro) })

function setup() {
  const clock = { at: (BASE + 1_000) * 1000 }
  const now = () => clock.at
  const fake = createFakeSlack({ expectedToken: FAKE_BOT, now })
  const reader = createReader({ token: FAKE_BOT, fetchImpl: fake.fetch, now })
  const reads = () => fake.calls.filter((call) => call.method.startsWith("conversations."))
  return { clock, fake, reader, reads }
}

describe("overlapTs", () => {
  it("moves a Slack ts back 60 seconds and keeps its fraction", () => {
    assert.equal(overlapTs("1700000100.000123"), "1700000040.000123")
    assert.equal(overlapTs("1700000100"), "1700000040.000000")
    assert.equal(overlapTs("30.5"), "0.500000")
    assert.equal(overlapTs(""), "")
  })
})

describe("readChannel", () => {
  it("reads with GET from 60 seconds before the cursor and returns messages oldest first", async () => {
    const t = setup()
    t.fake.history(CHANNEL, [message(10), message(70), message(95), message(130), message(200)])
    const result = await t.reader.readChannel(CHANNEL, ts(100))
    assert.equal(result.ok, true)
    // 70 and 95 are within 60 seconds before the cursor: a late-listed message is still seen.
    assert.deepEqual(result.messages.map((item) => item.ts), [ts(70), ts(95), ts(130), ts(200)])
    const [call] = t.reads()
    assert.equal(call.httpMethod, "GET")
    assert.equal(call.body.oldest, ts(40))
    assert.equal(call.body.channel, CHANNEL)
  })

  it("pages with the cursor until has_more is false", async () => {
    const t = setup()
    t.fake.history(CHANNEL, Array.from({ length: 450 }, (_, index) => message(index)))
    const result = await t.reader.readChannel(CHANNEL, "")
    assert.equal(result.ok, true)
    assert.equal(result.messages.length, 450)
    assert.equal(result.messages[0].ts, ts(0))
    assert.equal(result.messages.at(-1).ts, ts(449))
    assert.equal(t.reads().length, 3)
    assert.equal(t.reads()[0].body.cursor, undefined)
    assert.ok(t.reads()[1].body.cursor)
  })

  it("returns no messages when a later page fails, and says what to do", async () => {
    const t = setup()
    t.fake.history(CHANNEL, Array.from({ length: 250 }, (_, index) => message(index)))
    t.fake.queue("conversations.history", { body: undefined })
    t.fake.queue("conversations.history", { error: "not_in_channel" })
    const result = await t.reader.readChannel(CHANNEL, "")
    assert.equal(result.ok, false)
    assert.equal(result.messages, undefined)
    assert.equal(result.error, "not_in_channel")
    assert.equal(result.action, "stop-channel")
  })
})

describe("readThread", () => {
  it("reads replies with GET (no JSON body), parent first, from 60 seconds before the cursor", async () => {
    const t = setup()
    t.fake.replies(CHANNEL, ts(0), [message(0), message(30), message(90), message(150)])
    const result = await t.reader.readThread(CHANNEL, ts(0), ts(120))
    assert.equal(result.ok, true)
    assert.deepEqual(result.messages.map((item) => item.ts), [ts(0), ts(90), ts(150)])
    const [call] = t.reads()
    assert.equal(call.method, "conversations.replies")
    assert.equal(call.httpMethod, "GET")
    assert.equal(call.body.ts, ts(0))
    assert.equal(call.body.oldest, ts(60))
  })

  it("maps a gone thread to close-thread", async () => {
    const t = setup()
    const result = await t.reader.readThread(CHANNEL, ts(5), "")
    assert.equal(result.error, "thread_not_found")
    assert.equal(result.action, "close-thread")
  })
})

describe("read budget", () => {
  it(`allows ${CHANNEL_READS_PER_MINUTE} reads a minute on one channel, then defers without a call`, async () => {
    const t = setup()
    t.fake.history(CHANNEL, [message(1)])
    for (let index = 0; index < CHANNEL_READS_PER_MINUTE; index += 1) {
      assert.equal((await t.reader.readChannel(CHANNEL, "")).ok, true)
      t.clock.at += 1000
    }
    const deferred = await t.reader.readChannel(CHANNEL, "")
    assert.deepEqual(deferred, { ok: false, deferred: true })
    assert.equal(t.reads().length, CHANNEL_READS_PER_MINUTE)
    t.clock.at += 31_000
    assert.equal((await t.reader.readChannel(CHANNEL, "")).ok, true, "the window slides")
  })

  it(`holds each method to ${METHOD_READS_PER_MINUTE} reads a minute over all channels`, async () => {
    const t = setup()
    const channels = ["C0000FAA", "C0000FAB", "C0000FAC"]
    for (const channel of channels) t.fake.history(channel, [message(1)])
    let ok = 0
    for (let index = 0; index < 45; index += 1) {
      const result = await t.reader.readChannel(channels[index % 3], "")
      if (result.ok) ok += 1
    }
    assert.equal(ok, METHOD_READS_PER_MINUTE)
    assert.equal(t.reads().length, METHOD_READS_PER_MINUTE)
  })

  it("defers a read the budget cuts short between pages, returning no messages", async () => {
    const t = setup()
    const budget = createReadBudget({ now: () => t.clock.at, channelPerMinute: 2 })
    const reader = createReader({ token: FAKE_BOT, fetchImpl: t.fake.fetch, now: () => t.clock.at, budget })
    t.fake.history(CHANNEL, Array.from({ length: 450 }, (_, index) => message(index)))
    assert.deepEqual(await reader.readChannel(CHANNEL, ""), { ok: false, deferred: true })
    assert.equal(t.reads().length, 2)
  })

  it("gives six open threads on one channel turns, inside 30 reads a minute", async () => {
    const t = setup()
    t.fake.history(CHANNEL, [message(1)])
    const threads = Array.from({ length: 6 }, (_, index) => {
      const parent = ts(100 + index)
      t.fake.replies(CHANNEL, parent, [message(100 + index)])
      return { threadTs: parent, cursorTs: parent }
    })
    const readCount = new Map(threads.map((thread) => [thread.threadTs, 0]))
    // Two minutes of 10-second cycles: the channel first, then the threads.
    for (let cycle = 0; cycle < 12; cycle += 1) {
      const channelRead = await t.reader.readChannel(CHANNEL, "")
      assert.equal(channelRead.ok, true, "a channel read comes before thread reads")
      const { results } = await t.reader.readThreads(CHANNEL, threads)
      for (const { threadTs, result } of results) {
        assert.equal(result.ok, true)
        readCount.set(threadTs, readCount.get(threadTs) + 1)
      }
      t.clock.at += 10_000
    }
    const counts = [...readCount.values()]
    assert.ok(Math.min(...counts) >= Math.max(...counts) - 1, `threads take turns: ${counts}`)
    assert.ok(Math.min(...counts) > 0, "no thread is starved")
    // No 60-second window holds more than 30 reads of the channel.
    const times = t.reads().map((call) => call.at)
    for (const start of times) {
      const inWindow = times.filter((at) => at >= start && at < start + 60_000).length
      assert.ok(inWindow <= CHANNEL_READS_PER_MINUTE, `${inWindow} reads in one minute`)
    }
  })

  it("gives a thread the budget cut short between pages the first turn next time", async () => {
    const t = setup()
    const budget = createReadBudget({ now: () => t.clock.at, channelPerMinute: 3 })
    const reader = createReader({ token: FAKE_BOT, fetchImpl: t.fake.fetch, now: () => t.clock.at, budget, channelReserve: 0 })
    const [a, b, c] = [ts(500), ts(600), ts(700)]
    t.fake.replies(CHANNEL, a, [message(500)])
    t.fake.replies(CHANNEL, b, Array.from({ length: 450 }, (_, index) => ({ ...message(600), ts: ts(600, index) })))
    t.fake.replies(CHANNEL, c, [message(700)])
    const threads = [a, b, c].map((threadTs) => ({ threadTs, cursorTs: "" }))
    const first = await reader.readThreads(CHANNEL, threads)
    assert.deepEqual(first.results.map((item) => item.threadTs), [a], "b ran out of budget on its third page")
    t.clock.at += 60_000
    const second = await reader.readThreads(CHANNEL, threads)
    assert.equal(second.results[0]?.threadTs, b, "b goes first")
    assert.equal(second.results[0].result.messages.length, 450)
  })

  it("does not retry a method before a 429's Retry-After", async () => {
    const t = setup()
    t.fake.history(CHANNEL, [message(1)])
    t.fake.history(OTHER, [message(1)])
    t.fake.queue("conversations.history", { retryAfter: 30 })
    const limited = await t.reader.readChannel(CHANNEL, "")
    assert.equal(limited.ok, false)
    assert.equal(limited.error, "ratelimited")
    assert.equal(limited.action, "skip")
    t.clock.at += 29_000
    assert.deepEqual(await t.reader.readChannel(OTHER, ""), { ok: false, deferred: true }, "the hold is for the method, on every channel")
    assert.equal(t.reads().length, 1)
    t.clock.at += 1_000
    assert.equal((await t.reader.readChannel(CHANNEL, "")).ok, true)
    assert.equal(t.reads().length, 2)
  })

  // A 429 is a wait, not a failure: the method is held for its Retry-After
  // and the caller is told to try again, as the budget's own deferral does.
  // Before this, a caller that waits on `deferred` saw a plain error and gave
  // up on a read Slack had only asked it to repeat later (PR #159 review).
  it("defers a read Slack rate-limited, rather than failing it", async () => {
    const t = setup()
    t.fake.history(CHANNEL, [message(1)])
    t.fake.queue("conversations.history", { retryAfter: 30 })
    const limited = await t.reader.readChannel(CHANNEL, "")
    assert.equal(limited.ok, false)
    assert.equal(limited.deferred, true, "a rate limit is a deferral")
    assert.equal(limited.error, "ratelimited", "the caller can still log what happened")
    assert.equal(limited.action, "skip")
    assert.equal(limited.messages, undefined, "no messages, so no cursor moves")
  })

  it("keeps the pages read before a 429 and resumes that read from its cursor", async () => {
    const t = setup()
    t.fake.history(CHANNEL, Array.from({ length: 450 }, (_, index) => message(index)))
    // The first page is answered; the second is rate-limited.
    t.fake.queue("conversations.history", { ok: true }, { retryAfter: 30 })
    const limited = await t.reader.readChannel(CHANNEL, "")
    assert.equal(limited.deferred, true)
    assert.equal(t.reads().length, 2)
    t.clock.at += 31_000
    const resumed = await t.reader.readChannel(CHANNEL, "")
    assert.equal(resumed.ok, true)
    assert.equal(resumed.messages.length, 450, "the pages before the 429 were kept")
    assert.equal(resumed.messages[0].ts, ts(0))
    assert.equal(resumed.messages.at(-1).ts, ts(449))
    assert.equal(t.reads().length, 4, "only the rate-limited page and the one after it are read again")
  })

  it("stops a thread batch on a 429 and gives that thread the first turn next time", async () => {
    const t = setup()
    const [a, b] = [ts(500), ts(600)]
    t.fake.replies(CHANNEL, a, [message(500)])
    t.fake.replies(CHANNEL, b, [message(600)])
    t.fake.queue("conversations.replies", { ok: true }, { retryAfter: 30 })
    const threads = [a, b].map((threadTs) => ({ threadTs, cursorTs: "" }))
    const first = await t.reader.readThreads(CHANNEL, threads)
    assert.deepEqual(first.results.map((item) => item.threadTs), [a], "the batch stops at the rate-limited read")
    assert.equal(first.waiting?.threadTs, b)
    assert.equal(first.waiting?.error, "ratelimited")
    t.clock.at += 31_000
    const second = await t.reader.readThreads(CHANNEL, threads)
    assert.equal(second.results[0]?.threadTs, b, "the rate-limited thread goes first")
    assert.equal(second.results[0].result.ok, true)
  })
})

describe("readErrorAction", () => {
  it("maps the plan's read errors", () => {
    for (const error of ["invalid_auth", "token_revoked", "missing_scope", "not_authed"]) assert.equal(readErrorAction(error), "stop-all", error)
    for (const error of ["channel_not_found", "not_in_channel"]) assert.equal(readErrorAction(error), "stop-channel", error)
    assert.equal(readErrorAction("thread_not_found"), "close-thread")
    for (const error of ["ratelimited", "timeout", "internal_error", "something_new"]) assert.equal(readErrorAction(error), "skip", error)
  })
})

// codex-reviewer, lane f at 651da9d: its attacks, ported (the first two fail
// until paging keeps its progress across budget windows), and pins for the
// five mutants that survived its round.
describe("codex-reviewer round on 651da9d", () => {
  const msg = (i) => ({ type: "message", user: "UOPER", ts: `${1700000000 + i}.000000`, text: "fixture" })
  const review = () => {
    let at = 1800000000000
    const now = () => at
    const fake = createFakeSlack({ expectedToken: FAKE_BOT, now })
    const reader = createReader({ token: FAKE_BOT, fetchImpl: fake.fetch, now })
    return { fake, reader, now, advance: (ms) => { at += ms }, nextWindow: () => { at += 60000 } }
  }

  it("eventually completes a channel backlog larger than one minute of calls", async () => {
    const t = review()
    t.fake.history(CHANNEL, Array.from({ length: 6001 }, (_, i) => msg(i)))
    let result
    for (let cycle = 0; cycle < 3; cycle++) {
      result = await t.reader.readChannel(CHANNEL, "")
      if (result.ok) break
      t.nextWindow()
    }
    assert.equal(result.ok, true, "three full budgets must allow a 31-page history to complete")
    assert.equal(result.messages.length, 6001)
    assert.equal(result.messages[0].ts, msg(0).ts)
    assert.equal(result.messages.at(-1).ts, msg(6000).ts)
  })

  it("does not starve a short thread behind a thread larger than the thread budget", async () => {
    const t = review()
    const long = msg(0).ts
    const short = msg(9000).ts
    t.fake.replies(CHANNEL, long, Array.from({ length: 4801 }, (_, i) => msg(i)))
    t.fake.replies(CHANNEL, short, [msg(9000)])
    const seen = new Set()
    for (let cycle = 0; cycle < 3; cycle++) {
      const { results } = await t.reader.readThreads(CHANNEL, [{ threadTs: long }, { threadTs: short }])
      for (const { threadTs } of results) seen.add(threadTs)
      t.nextWindow()
    }
    assert.ok(seen.has(short), "the short thread must get a turn")
  })

  it("caps 50 concurrent reads at 30 network calls", async () => {
    const t = review()
    t.fake.history(CHANNEL, [msg(0)])
    const results = await Promise.all(Array.from({ length: 50 }, () => t.reader.readChannel(CHANNEL)))
    assert.equal(results.filter((r) => r.ok).length, 30)
    assert.equal(t.fake.calls.length, 30)
  })

  it("holds a channel to 30 reads a minute and each method to 40 (the spec's literals, M1 and M2)", () => {
    const t = review()
    const budget = t.reader.budget
    for (let i = 0; i < 30; i++) { assert.equal(budget.allows("CA", "conversations.history"), true); budget.spend("CA", "conversations.history") }
    assert.equal(budget.allows("CA", "conversations.history"), false, "call 31 on one channel waits")
    for (let i = 0; i < 10; i++) { assert.equal(budget.allows("CB", "conversations.history"), true); budget.spend("CB", "conversations.history") }
    assert.equal(budget.allows("CC", "conversations.history"), false, "call 41 of one method waits on any channel")
    assert.equal(budget.allows("CC", "conversations.replies"), true, "another method is not held")
  })

  it("holds a method for 1 second after a 429 with no usable Retry-After (M12)", () => {
    const t = review()
    t.reader.budget.hold("conversations.history", 0)
    t.advance(999)
    assert.equal(t.reader.budget.allows(CHANNEL, "conversations.history"), false)
    t.advance(1)
    assert.equal(t.reader.budget.allows(CHANNEL, "conversations.history"), true)
  })

  it("never shortens a longer hold already in place (M13)", () => {
    const t = review()
    t.reader.budget.hold("conversations.history", 90_000)
    t.reader.budget.hold("conversations.history", 5_000)
    t.advance(89_999)
    assert.equal(t.reader.budget.allows(CHANNEL, "conversations.history"), false)
    t.advance(1)
    assert.equal(t.reader.budget.allows(CHANNEL, "conversations.history"), true)
  })

  it("restarts a saved read when its cursor moved, and after an error", async () => {
    const t = review()
    const budget = createReadBudget({ now: t.now, channelPerMinute: 2 })
    const reader = createReader({ token: FAKE_BOT, fetchImpl: t.fake.fetch, now: t.now, budget })
    t.fake.history(CHANNEL, Array.from({ length: 450 }, (_, i) => msg(i)))
    assert.equal((await reader.readChannel(CHANNEL, "")).deferred, true)
    t.nextWindow()
    // Another cursor is another read: its first page carries no saved cursor.
    await reader.readChannel(CHANNEL, msg(400).ts)
    const moved = t.fake.calls.at(-1)
    assert.equal(moved.body.oldest, msg(340).ts)
    assert.equal(moved.body.cursor, undefined, "a read with another oldest starts at its first page")

    t.nextWindow()
    // The first read kept its own pages while the other cursor's read ran: it
    // continues where the budget stopped it, and completes.
    const resumed = await reader.readChannel(CHANNEL, "")
    assert.ok(t.fake.calls.at(-1).body.cursor, "a read another cursor did not displace continues")
    assert.equal(resumed.ok, true)
    assert.equal(resumed.messages.length, 450)

    t.nextWindow()
    assert.equal((await reader.readChannel(CHANNEL, "")).deferred, true)
    t.nextWindow()
    t.fake.queue("conversations.history", { error: "internal_error" })
    assert.equal((await reader.readChannel(CHANNEL, "")).error, "internal_error")
    t.nextWindow()
    await reader.readChannel(CHANNEL, "")
    assert.equal(t.fake.calls.at(-2).body.cursor, undefined, "an error drops the saved pages")
  })

  it("keeps the pages of a full snapshot read and of incremental polling apart on one thread", async () => {
    const t = review()
    const parent = msg(0).ts
    // 25 pages: more than one minute of a thread's budget (30 reads a minute
    // less the channel's reserve of 6), so the read spans minute windows.
    t.fake.replies(CHANNEL, parent, Array.from({ length: 25 * READ_PAGE_LIMIT }, (_, i) => msg(i)))
    // The cursor incremental polling reads from: near the end of the thread,
    // so that read is short once the budget leaves it room.
    const pollCursor = msg(25 * READ_PAGE_LIMIT - 1).ts
    let full = null
    let incremental = null
    // Several minute windows, each with one full snapshot read (a turn's
    // input, cursor "") and one incremental poll of the same thread.
    for (let window = 0; window < 6 && !(full && incremental); window += 1) {
      const snapshot = await t.reader.readThread(CHANNEL, parent, "")
      if (snapshot.ok) full = snapshot
      const poll = await t.reader.readThread(CHANNEL, parent, pollCursor)
      if (poll.ok) incremental = poll
      t.nextWindow()
    }
    assert.ok(full, "the full snapshot read must complete: polling the same thread must not restart its paging")
    assert.equal(full.messages.length, 25 * READ_PAGE_LIMIT)
    assert.equal(full.messages[0].ts, msg(0).ts)
    assert.equal(full.messages.at(-1).ts, msg(25 * READ_PAGE_LIMIT - 1).ts)
    assert.ok(incremental, "the incremental poll must complete too")
    // The parent, then the minute of overlap before the poll's cursor.
    assert.equal(incremental.messages[0].ts, parent)
    assert.equal(incremental.messages.at(-1).ts, pollCursor)
    assert.ok(incremental.messages.length < READ_PAGE_LIMIT, "the poll reads its own short window, not the whole thread")
  })

  it("bounds the saved pages of one thread to the newest two reads", async () => {
    const t = review()
    const parent = msg(0).ts
    t.fake.replies(CHANNEL, parent, Array.from({ length: 25 * READ_PAGE_LIMIT }, (_, i) => msg(i)))
    // Three reads of one thread, each with its own `oldest`, each cut short.
    const cursors = ["", msg(10).ts, msg(20).ts]
    const budget = createReadBudget({ now: t.now, channelPerMinute: 2 })
    const reader = createReader({ token: FAKE_BOT, fetchImpl: t.fake.fetch, now: t.now, budget, channelReserve: 0 })
    for (const cursorTs of cursors) {
      assert.equal((await reader.readThread(CHANNEL, parent, cursorTs)).deferred, true)
      t.nextWindow()
    }
    // The two newest kept their pages; the oldest was evicted and starts over.
    await reader.readThread(CHANNEL, parent, cursors[2])
    assert.ok(t.fake.calls.at(-2).body.cursor, "the newest read continues")
    t.nextWindow()
    await reader.readThread(CHANNEL, parent, cursors[0])
    assert.equal(t.fake.calls.at(-2).body.cursor, undefined, "the third-newest read was dropped")
  })

  it("stops all reading on an expired token (M17)", async () => {
    const t = review()
    t.fake.queue("conversations.history", { error: "token_expired" })
    const result = await t.reader.readChannel(CHANNEL, "")
    assert.equal(result.action, "stop-all")
  })
})

// T022: a turn's snapshot read is cancelled when the listener stops. Without
// a signal of its own the read ran on to its call timeout, and `stop()` waited
// it out with the lease still held (PR #159 review).
describe("a cancelled read", () => {
  const waitFor = async (check) => {
    for (let i = 0; i < 500; i += 1) {
      if (check()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    throw new Error("wait timed out")
  }

  it("makes no call at all when its signal is already aborted", async () => {
    const t = setup()
    t.fake.replies(CHANNEL, ts(10), [message(10)])
    const controller = new AbortController()
    controller.abort()
    const result = await t.reader.readThread(CHANNEL, ts(10), "", { signal: controller.signal })
    assert.equal(result.ok, false)
    assert.equal(result.cancelled, true)
    assert.deepEqual(t.reads(), [], "no call, so none of the budget is spent either")
  })

  it("ends a read in flight at the abort, not at the call timeout", async () => {
    const t = setup()
    t.fake.queue("conversations.replies", { hang: true })
    const controller = new AbortController()
    const pending = t.reader.readThread(CHANNEL, ts(10), "", { signal: controller.signal })
    await waitFor(() => t.reads().length === 1)
    const at = Date.now()
    controller.abort()
    const result = await pending
    assert.ok(Date.now() - at < 2000, `the read ended after ${Date.now() - at}ms`)
    assert.equal(result.cancelled, true)
    assert.equal(result.messages, undefined)
  })

  it("stops paging once the abort lands", async () => {
    const t = setup()
    t.fake.replies(CHANNEL, ts(0), Array.from({ length: 450 }, (_, index) => message(index)))
    const controller = new AbortController()
    const pending = t.reader.readThread(CHANNEL, ts(0), "", { signal: controller.signal })
    await waitFor(() => t.reads().length >= 1)
    controller.abort()
    const result = await pending
    assert.equal(result.cancelled, true)
    assert.ok(t.reads().length < 3, `${t.reads().length} pages were read`)
  })

  it("an ordinary read with no signal is untouched", async () => {
    const t = setup()
    t.fake.replies(CHANNEL, ts(10), [message(10)])
    const result = await t.reader.readThread(CHANNEL, ts(10), "")
    assert.equal(result.ok, true)
    assert.equal(result.cancelled, undefined)
  })
})
