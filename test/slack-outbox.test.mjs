// Spec 024 FR-3 and the plan's "Data model" through src/brain_train/slack/outbox.mjs
// and threads.mjs (plan WS3, T011 and T014).
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  formatStamp,
  listEntries,
  outboxDir,
  readDeliveryState,
  removeEntry,
  writeDeliveryState,
  writeEntry,
  writeJsonAtomic,
} from "../src/brain_train/slack/outbox.mjs"
import { boardsPath, getBoard, getThread, readThreads, setThread, threadKey, updateBoard } from "../src/brain_train/slack/threads.mjs"

const roots = []
after(async () => Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }))))

async function tempDir() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-slack-outbox-"))
  roots.push(root)
  return path.join(root, ".btrain", "slack")
}

describe("outbox", () => {
  it("names an entry <stamp>-<sequence>-<uuid>.json with no colon, sortable by time", async () => {
    assert.equal(formatStamp("2026-11-23T21:45:00.123Z"), "20261123T214500123Z")
    const slackDir = await tempDir()
    let clock = Date.parse("2026-11-23T21:45:00.000Z")
    const { name, entry } = await writeEntry(slackDir, { laneId: "e", claimKey: "c1", kind: "claimed", reply: true, mention: false, fields: { actor: "claude" } }, { now: () => clock })
    assert.match(name, /^20261123T214500000Z-\d{10}-[0-9a-f-]{36}\.json$/)
    assert.ok(!name.includes(":"))
    assert.equal(entry.queuedAt, "2026-11-23T21:45:00.000Z")
    assert.match(entry.id, /^[0-9a-f-]{36}$/)
    clock += 1
    await writeEntry(slackDir, { laneId: "e", kind: "sent-to-review" }, { now: () => clock })
    clock -= 10_000
    await writeEntry(slackDir, { laneId: "f", kind: "claimed" }, { now: () => clock })
    const listed = await listEntries(slackDir)
    assert.deepEqual(listed.map((item) => item.entry.kind + item.entry.laneId), ["claimedf", "claimede", "sent-to-reviewe"])
    const stored = JSON.parse(await fs.readFile(path.join(outboxDir(slackDir), name), "utf8"))
    assert.deepEqual(stored, entry)
  })

  it("keeps queue order for entries queued in the same millisecond", async () => {
    const slackDir = await tempDir()
    const at = Date.parse("2026-11-23T21:45:00.000Z")
    for (let index = 0; index < 50; index += 1) await writeEntry(slackDir, { laneId: "e", kind: `k${index}` }, { now: () => at })
    assert.deepEqual((await listEntries(slackDir)).map((item) => item.entry.kind), Array.from({ length: 50 }, (_, index) => `k${index}`))
  })

  it("leaves out an entry it cannot read now, rather than drop it", async () => {
    const slackDir = await tempDir()
    const { name } = await writeEntry(slackDir, { laneId: "e", kind: "claimed" })
    await fs.chmod(path.join(outboxDir(slackDir), name), 0o000)
    try {
      assert.deepEqual(await listEntries(slackDir), [])
    } finally {
      await fs.chmod(path.join(outboxDir(slackDir), name), 0o600)
    }
    assert.equal((await listEntries(slackDir)).length, 1)
  })

  it("never lists a half-written entry, and lists one that does not parse as broken", async () => {
    const slackDir = await tempDir()
    await fs.mkdir(outboxDir(slackDir), { recursive: true })
    await fs.writeFile(path.join(outboxDir(slackDir), ".tmp-20261123T214500000Z-x.json-1-y"), "{\"id\":", "utf8")
    await fs.writeFile(path.join(outboxDir(slackDir), "notes.txt"), "x", "utf8")
    const brokenName = "20261123T214500000Z-00000000-0000-0000-0000-000000000000.json"
    await fs.writeFile(path.join(outboxDir(slackDir), brokenName), "{\"id\":", "utf8")
    const listed = await listEntries(slackDir)
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, brokenName)
    assert.equal(listed[0].entry, null)
    assert.ok(listed[0].error)
    assert.deepEqual(await listEntries(path.join(slackDir, "missing")), [])
  })

  it("writes through a temporary file and a rename, so a failed write leaves nothing behind", async () => {
    const slackDir = await tempDir()
    const target = path.join(slackDir, "x.json")
    await writeJsonAtomic(target, { a: 1 })
    assert.deepEqual(JSON.parse(await fs.readFile(target, "utf8")), { a: 1 })
    await assert.rejects(writeJsonAtomic(target, { big: 1n }))
    assert.deepEqual(JSON.parse(await fs.readFile(target, "utf8")), { a: 1 })
    assert.deepEqual((await fs.readdir(slackDir)).sort(), ["x.json"])
  })

  it("removes the old temporary files of the same target only", async () => {
    const slackDir = await tempDir()
    const target = path.join(slackDir, "x.json")
    await fs.mkdir(slackDir, { recursive: true })
    const uuid = "00000000-0000-4000-8000-000000000000"
    const HOUR = 60 * 60 * 1000
    const put = async (name, ageMs) => {
      await fs.writeFile(path.join(slackDir, name), "{")
      const at = new Date(Date.now() - ageMs)
      await fs.utimes(path.join(slackDir, name), at, at)
    }
    await put(`.tmp-x.json-1-${uuid}`, 2 * HOUR)
    const kept = [`.tmp-x.json-2-${uuid}`, `.tmp-y.json-1-${uuid}`, `.tmp-xxjson-1-${uuid}`, `.tmp-x.json-notes`, "x.json.damaged-20261123T214500000Z-1", `.tmp-x.json-3-${uuid}`]
    await put(kept[0], HOUR / 6)
    for (const name of kept.slice(1, 5)) await put(name, 2 * HOUR)
    await put(kept[5], -2 * HOUR)
    const directory = `.tmp-x.json-4-${uuid}`
    await fs.mkdir(path.join(slackDir, directory))
    const old = new Date(Date.now() - 2 * HOUR)
    await fs.utimes(path.join(slackDir, directory), old, old)
    const link = `.tmp-x.json-5-${uuid}`
    await fs.symlink(kept[1], path.join(slackDir, link))
    await fs.lutimes(path.join(slackDir, link), old, old)
    await writeJsonAtomic(target, { a: 1 })
    assert.deepEqual((await fs.readdir(slackDir)).sort(), [...kept, directory, link, "x.json"].sort())
  })

  it("leaves no temporary file when the rename fails, and keeps the format and mode", async () => {
    const slackDir = await tempDir()
    await fs.mkdir(path.join(slackDir, "x.json", "full"), { recursive: true })
    await assert.rejects(writeJsonAtomic(path.join(slackDir, "x.json"), { a: 1 }))
    assert.deepEqual(await fs.readdir(slackDir), ["x.json"])
    await writeJsonAtomic(path.join(slackDir, "y.json"), { a: [1, "é"] })
    assert.equal(await fs.readFile(path.join(slackDir, "y.json"), "utf8"), `${JSON.stringify({ a: [1, "é"] }, null, 2)}\n`)
    assert.equal((await fs.stat(path.join(slackDir, "y.json"))).mode & 0o777, 0o600)
  })

  it("syncs the file before the rename, and a sync that fails replaces nothing", async (context) => {
    const slackDir = await tempDir()
    const target = path.join(slackDir, "x.json")
    await writeJsonAtomic(target, { a: 1 })
    const steps = []
    let failSync = false
    const { open, rename } = fs
    context.mock.method(fs, "open", async (...args) => {
      const handle = await open(...args)
      const { sync, close } = handle
      handle.sync = async () => {
        steps.push("sync")
        if (failSync) throw Object.assign(new Error("sync failed"), { code: "EIO" })
        return sync.call(handle)
      }
      handle.close = async () => { steps.push("close"); return close.call(handle) }
      return handle
    })
    context.mock.method(fs, "rename", async (...args) => { steps.push("rename"); return rename(...args) })
    await writeJsonAtomic(target, { a: 2 })
    assert.deepEqual(steps, ["sync", "close", "rename"])
    steps.length = 0
    failSync = true
    await assert.rejects(writeJsonAtomic(target, { a: 3 }), { code: "EIO" })
    assert.deepEqual(steps, ["sync", "close"])
    assert.deepEqual(JSON.parse(await fs.readFile(target, "utf8")), { a: 2 })
    assert.deepEqual(await fs.readdir(slackDir), ["x.json"])
  })

  it("removes a finished entry, and a second removal is not an error", async () => {
    const slackDir = await tempDir()
    const { name } = await writeEntry(slackDir, { laneId: "e", kind: "claimed" })
    await removeEntry(slackDir, name)
    await removeEntry(slackDir, name)
    assert.deepEqual(await listEntries(slackDir), [])
    await assert.rejects(removeEntry(slackDir, "../escape.json"), /Not an outbox entry name/)
  })

  it("reads and writes the delivery state, with defaults for anything missing", async () => {
    const slackDir = await tempDir()
    assert.deepEqual(await readDeliveryState(slackDir), { entries: {}, cards: {}, paused: null, counters: { sent: 0, dropped: 0, collapsed: 0 }, lastError: "" })
    const state = await readDeliveryState(slackDir)
    state.entries.abc = { attempts: 2, nextTryAt: "2026-11-23T22:00:00.000Z", lastError: "ratelimited" }
    state.paused = { error: "channel_not_found", at: "2026-11-23T21:00:00.000Z" }
    state.counters.sent = 3
    await writeDeliveryState(slackDir, state)
    assert.deepEqual(await readDeliveryState(slackDir), state)
    await fs.writeFile(path.join(slackDir, "delivery-state.json"), "not json", "utf8")
    assert.equal((await readDeliveryState(slackDir)).paused, null)
  })
})

describe("thread and board maps", () => {
  it("keys a thread by lane and claim, so a new claim starts a new thread", async () => {
    const slackDir = await tempDir()
    assert.equal(threadKey("e", "2026-11-23T21:00:00.000Z"), "e@2026-11-23T21:00:00.000Z")
    assert.equal(await getThread(slackDir, "e", "c1"), null)
    await setThread(slackDir, "e", "c1", { channel: "C0000FAKE", cardTs: "1.1" })
    await setThread(slackDir, "e", "c2", { channel: "C0000FAKE", cardTs: "2.2" })
    assert.deepEqual(await getThread(slackDir, "e", "c1"), { channel: "C0000FAKE", cardTs: "1.1" })
    assert.deepEqual(await getThread(slackDir, "e", "c2"), { channel: "C0000FAKE", cardTs: "2.2" })
    assert.deepEqual(Object.keys(await readThreads(slackDir)).sort(), ["e@c1", "e@c2"])
  })

  it("gives concurrent senders to one channel distinct slots a second apart, and holds the channel after a 429", async () => {
    const { reserveChannelSend, holdChannel, readChannelState } = await import("../src/brain_train/slack/threads.mjs")
    const home = path.dirname(path.dirname(await tempDir()))
    const now = Date.parse("2026-11-23T21:00:00.000Z")
    const slots = await Promise.all(Array.from({ length: 10 }, () => reserveChannelSend(home, "C0000FAKE", { now, intervalMs: 1000 })))
    const times = slots.map((slot) => slot.slotAt).sort((a, b) => a - b)
    assert.equal(new Set(times).size, 10)
    for (let index = 1; index < times.length; index += 1) assert.ok(times[index] - times[index - 1] >= 1000)
    await holdChannel(home, "C0000FAKE", now + 60_000)
    assert.deepEqual(await reserveChannelSend(home, "C0000FAKE", { now: now + 1000, intervalMs: 1000 }), { blockedUntil: now + 60_000 })
    assert.equal((await readChannelState(home, "C0000FAKE")).retryUntil, now + 60_000)
    assert.ok((await reserveChannelSend(home, "C0000OTHR", { now, intervalMs: 1000 })).slotAt === now, "another channel is not held")
  })

  it("does not send when its home lock was taken over before the send (pins mutant S2)", async (t) => {
    const { sendOnChannel } = await import("../src/brain_train/slack/threads.mjs")
    const home = path.dirname(path.dirname(await tempDir()))
    const homeLock = path.join(home, "slack", "home.lock.99")
    const readFile = fs.readFile
    let displaced = false
    // While the holder reads the channel state, another process supersedes
    // its lock with a higher generation.
    fs.readFile = async (...args) => {
      if (!displaced && String(args[0]).endsWith(path.join("slack", "channels.json"))) {
        displaced = true
        await fs.writeFile(homeLock, "another-process", "utf8")
      }
      return readFile(...args)
    }
    t.after(() => { fs.readFile = readFile })
    let sends = 0
    const outcome = await sendOnChannel(home, "C0000FAKE", { now: Date.now, intervalMs: 1000 }, async () => { sends += 1; return { ok: true } })
    assert.deepEqual([outcome, sends], [{ busy: true }, 0])
    assert.equal(await readFile(homeLock, "utf8"), "another-process", "the other holder's lock is left alone")
  })

  it("lets one sender at a time hold the home lock, however many contend", async () => {
    const { sendOnChannel } = await import("../src/brain_train/slack/threads.mjs")
    const home = path.dirname(path.dirname(await tempDir()))
    let active = 0
    let maximum = 0
    let at = Date.parse("2026-11-23T21:00:00.000Z")
    const send = async () => {
      active += 1
      maximum = Math.max(maximum, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      return { ok: true }
    }
    // A clock that jumps a second per read, so the one-a-second pace never
    // makes a sender wait: only the lock keeps them apart.
    const now = () => (at += 1000)
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => sendOnChannel(home, "C0000FAKE", { now, intervalMs: 1000, waitMs: 5000 }, send)))
    assert.equal(maximum, 1)
    assert.equal(outcomes.filter((outcome) => outcome.result?.ok).length, 10)
    const left = (await fs.readdir(path.join(home, "slack"))).filter((name) => name.startsWith("home.lock"))
    assert.equal(left.length, 1, "only the highest generation is left")
    assert.equal(await fs.readFile(path.join(home, "slack", left[0]), "utf8"), "released")
    assert.equal(left[0], "home.lock.10", "ten holders took ten generations, never one twice")
  })

  it("supersedes a stale lock with the next generation, leaving no live lock moved or deleted", async () => {
    const { sendOnChannel } = await import("../src/brain_train/slack/threads.mjs")
    const home = path.dirname(path.dirname(await tempDir()))
    const dir = path.join(home, "slack")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "home.lock.7"), "dead-holder", "utf8")
    const old = new Date(Date.now() - 60_000)
    await fs.utimes(path.join(dir, "home.lock.7"), old, old)
    let seen = []
    const outcome = await sendOnChannel(home, "C0000FAKE", { now: Date.now, intervalMs: 1000, waitMs: 500 }, async () => {
      seen = (await fs.readdir(dir)).filter((name) => name.startsWith("home.lock"))
      return { ok: true }
    })
    assert.deepEqual(outcome, { result: { ok: true } })
    assert.deepEqual(seen, ["home.lock.8"], "the stale generation 7 was superseded by 8")
  })

  it("does not send when its generation was re-created by another holder (pins mutant G4)", async (t) => {
    const { sendOnChannel } = await import("../src/brain_train/slack/threads.mjs")
    const home = path.dirname(path.dirname(await tempDir()))
    const dir = path.join(home, "slack")
    const readFile = fs.readFile
    let replaced = false
    // While the holder reads the channel state, its generation file is
    // deleted and created again by another process: same name, another nonce.
    fs.readFile = async (...args) => {
      if (!replaced && String(args[0]).endsWith(path.join("slack", "channels.json"))) {
        replaced = true
        const own = (await fs.readdir(dir)).find((name) => /^home\.lock\.\d+$/.test(name))
        await fs.rm(path.join(dir, own))
        await fs.writeFile(path.join(dir, own), "another-holder", "utf8")
      }
      return readFile(...args)
    }
    t.after(() => { fs.readFile = readFile })
    let sends = 0
    const outcome = await sendOnChannel(home, "C0000FAKE", { now: Date.now, intervalMs: 1000 }, async () => { sends += 1; return { ok: true } })
    assert.deepEqual([outcome, sends], [{ busy: true }, 0])
  })

  it("forgets a thread whose card is gone", async () => {
    const { deleteThread } = await import("../src/brain_train/slack/threads.mjs")
    const slackDir = await tempDir()
    await setThread(slackDir, "e", "c1", { channel: "C0000FAKE", cardTs: "1.1" })
    await deleteThread(slackDir, "e", "c1")
    await deleteThread(slackDir, "e", "c1")
    assert.equal(await getThread(slackDir, "e", "c1"), null)
  })

  it("keeps the board map in the btrain home, one record per channel, merging repositories", async () => {
    const home = path.dirname(path.dirname(await tempDir()))
    assert.equal(boardsPath(home), path.join(home, "slack", "boards.json"))
    assert.equal(await getBoard(home, "C0000FAKE"), null)
    await updateBoard(home, "C0000FAKE", { ts: "9.9", repos: { "/a": { lines: ["x"] } } })
    await updateBoard(home, "C0000FAKE", { pinned: true, repos: { "/b": { lines: ["y"] } } })
    assert.deepEqual(await getBoard(home, "C0000FAKE"), { ts: "9.9", pinned: true, repos: { "/a": { lines: ["x"] }, "/b": { lines: ["y"] } } })
  })
})
