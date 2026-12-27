// Spec 024: a state file that cannot be read, or that is damaged, is never
// replaced with an almost empty one (src/brain_train/slack/outbox.mjs and
// threads.mjs). A lane keeps its one card and one thread.
import "./helpers/session-env.mjs"
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { clearPause, deliver } from "../src/brain_train/slack/deliver.mjs"
import { listEntries, readDeliveryState, readStateJson, writeDeliveryState, writeEntry } from "../src/brain_train/slack/outbox.mjs"
import {
  boardsPath, deleteThread, getBoard, getThread, holdChannel, placeBoardEntry, readChannelState,
  reserveChannelSend, sendOnChannel, setThread, updateBoard,
} from "../src/brain_train/slack/threads.mjs"
import { createFakeSlack } from "./helpers/fake-slack.mjs"

const CHANNEL = "C0000FAKE"
const FAKE_BOT = ["xoxb", "0000", "fake", "threads"].join("-")
const CUT_OFF = "{\"a@c1\": {\"channel\": \"C0000FAKE\", \"cardTs\": \"SENTINEL-CONTENT"
const asRoot = process.getuid?.() === 0

const roots = []
after(async () => Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true }))))

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-slack-threads-"))
  roots.push(root)
  const slackDir = path.join(root, ".btrain", "slack")
  const home = path.join(root, "home")
  await fs.mkdir(slackDir, { recursive: true })
  await fs.mkdir(path.join(home, "slack"), { recursive: true })
  return { root, slackDir, home, threads: path.join(slackDir, "threads.json"), channels: path.join(home, "slack", "channels.json") }
}

async function unreadable(file, fn) {
  await fs.chmod(file, 0o000)
  try {
    return await fn()
  } finally {
    await fs.chmod(file, 0o600)
  }
}

const damagedCopies = async (file) =>
  (await fs.readdir(path.dirname(file))).filter((name) => name.startsWith(`${path.basename(file)}.damaged-`))

// Every file under `dir` with its bytes.
async function snapshot(dir) {
  const files = {}
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (item.isFile()) files[item.name] = await fs.readFile(path.join(dir, item.name), "utf8")
  }
  return files
}

const WRITERS = {
  setThread: { file: (t) => t.threads, run: (t) => setThread(t.slackDir, "new", "c9", { channel: CHANNEL, cardTs: "9.9" }) },
  deleteThread: { file: (t) => t.threads, run: (t) => deleteThread(t.slackDir, "a", "c1") },
  updateBoard: { file: (t) => boardsPath(t.home), run: (t) => updateBoard(t.home, CHANNEL, { pinned: true }) },
  placeBoardEntry: { file: (t) => boardsPath(t.home), run: (t) => placeBoardEntry(t.home, CHANNEL, "/a", { lanes: [] }) },
  reserveChannelSend: { file: (t) => t.channels, run: (t) => reserveChannelSend(t.home, CHANNEL, { now: 5000, intervalMs: 1000 }) },
  holdChannel: { file: (t) => t.channels, run: (t) => holdChannel(t.home, CHANNEL, 9000) },
  sendOnChannel: { file: (t) => t.channels, run: (t) => sendOnChannel(t.home, CHANNEL, { now: 5000, intervalMs: 1000 }, async () => ({ ok: true })) },
  writeDeliveryState: { file: (t) => path.join(t.slackDir, "delivery-state.json"), run: async (t) => writeDeliveryState(t.slackDir, { entries: {}, lastError: "" }) },
}

describe("a state file that cannot be read", { skip: asRoot && "root reads every file" }, () => {
  for (const [name, { file, run }] of Object.entries(WRITERS)) {
    it(`${name} rejects and leaves the file as it was`, async () => {
      const t = await setup()
      const target = file(t)
      const before = JSON.stringify({ "a@c1": { channel: CHANNEL, cardTs: "1.1" }, "b@c1": { channel: CHANNEL, cardTs: "2.2" } })
      await fs.writeFile(target, before)
      await unreadable(target, () => assert.rejects(run(t), { code: "EACCES" }))
      assert.equal(await fs.readFile(target, "utf8"), before)
      assert.deepEqual(await damagedCopies(target), [])
    })
  }

  it("a reader does not say that there is no thread or board", async () => {
    const t = await setup()
    await setThread(t.slackDir, "a", "c1", { channel: CHANNEL, cardTs: "1.1" })
    await updateBoard(t.home, CHANNEL, { ts: "9.9" })
    await unreadable(t.threads, () => assert.rejects(getThread(t.slackDir, "a", "c1"), { code: "EACCES" }))
    await unreadable(boardsPath(t.home), () => assert.rejects(getBoard(t.home, CHANNEL), { code: "EACCES" }))
    await writeDeliveryState(t.slackDir, { paused: { error: "x" } })
    const state = path.join(t.slackDir, "delivery-state.json")
    await unreadable(state, () => assert.rejects(readDeliveryState(t.slackDir), { code: "EACCES" }))
  })

  it("sendOnChannel sends nothing, and the log names the file", async () => {
    const t = await setup()
    await holdChannel(t.home, CHANNEL, 1)
    let sends = 0
    await unreadable(t.channels, () => assert.rejects(
      sendOnChannel(t.home, CHANNEL, { now: 5000, intervalMs: 1000 }, async () => { sends += 1; return { ok: true } }),
    ))
    assert.equal(sends, 0)
    assert.match(await fs.readFile(path.join(t.home, "slack", "publisher.log"), "utf8"), /state: channels\.json cannot be read \(EACCES\)\n$/)
  })

  for (const name of ["threads.json", "delivery-state.json", "channels.json"]) {
    it(`deliver with an unreadable ${name} sends nothing and keeps the entry`, async () => {
      const t = await setup()
      const fake = createFakeSlack({ expectedToken: FAKE_BOT })
      await setThread(t.slackDir, "a", "c1", { channel: CHANNEL, cardTs: "1.1" })
      await writeDeliveryState(t.slackDir, { entries: {} })
      await holdChannel(t.home, CHANNEL, 1)
      await writeEntry(t.slackDir, { laneId: "a", claimKey: "c1", kind: "claimed", reply: true, mention: false, fields: { lane: "a", actor: "claude" } })
      const run = () => deliver({
        slackDir: t.slackDir, repo: { name: "fixture-repo", path: t.root }, channel: CHANNEL, token: FAKE_BOT, fetchImpl: fake.fetch,
        readLanes: async () => [{ lane: "a", task: "Task A", owner: "claude", status: "in-progress", lockedFiles: [] }],
        context: { label: "test-dev", mention: [] }, homeDir: t.home, sleep: async () => {},
      })
      const file = name === "channels.json" ? t.channels : path.join(t.slackDir, name)
      const result = await unreadable(file, run)
      assert.equal(result.status, name === "channels.json" ? "budget" : "error")
      assert.equal(fake.calls.length, 0)
      assert.equal((await listEntries(t.slackDir)).length, 1)
    })
  }
})

describe("a damaged state file", () => {
  for (const [name, { file, run }] of Object.entries(WRITERS)) {
    it(`${name} keeps the old bytes under a new name and names both files in the log`, async () => {
      const t = await setup()
      const target = file(t)
      await fs.writeFile(target, CUT_OFF)
      await run(t)
      const copies = await damagedCopies(target)
      assert.equal(copies.length, 1)
      assert.match(copies[0].slice(path.basename(target).length), /^\.damaged-\d{8}T\d{9}Z-\d+$/)
      assert.equal(await fs.readFile(path.join(path.dirname(target), copies[0]), "utf8"), CUT_OFF)
      if (name !== "deleteThread") assert.equal(typeof JSON.parse(await fs.readFile(target, "utf8")), "object")
      const logFile = path.join(path.dirname(target), "publisher.log")
      const log = await fs.readFile(logFile, "utf8")
      assert.match(log, /^\d{4}-\d\d-\d\dT[\d:.]+Z state: /)
      assert.equal(log.split("\n").length, 2, "one line")
      assert.ok(log.includes(copies[0]))
      assert.ok(!log.includes("SENTINEL"))
      assert.equal((await fs.stat(logFile)).mode & 0o777, 0o600)
    })
  }

  for (const [label, text] of [["an array", "[]"], ["null", "null"], ["a number", "7"], ["no bytes", ""]]) {
    it(`${label} counts as damaged, not as empty`, async () => {
      const t = await setup()
      await fs.writeFile(t.threads, text)
      await setThread(t.slackDir, "new", "c9", { channel: CHANNEL, cardTs: "9.9" })
      assert.equal((await damagedCopies(t.threads)).length, 1)
      assert.deepEqual(await getThread(t.slackDir, "new", "c9"), { channel: CHANNEL, cardTs: "9.9" })
    })
  }

  it("the error of readStateJson has the path and a code, and no content", async () => {
    const t = await setup()
    await fs.writeFile(t.threads, CUT_OFF)
    await assert.rejects(readStateJson(t.threads, {}), (error) => {
      assert.equal(error.code, "BTRAIN_STATE_DAMAGED")
      assert.equal(error.path, t.threads)
      assert.ok(!`${error.stack}${JSON.stringify(error)}${error.cause || ""}`.includes("SENTINEL"))
      return true
    })
    assert.equal(await readStateJson(path.join(t.root, "missing.json"), "fallback"), "fallback")
  })

  it("a reader changes nothing on disk", async () => {
    const t = await setup()
    await fs.writeFile(t.threads, CUT_OFF)
    await fs.writeFile(path.join(t.slackDir, "delivery-state.json"), CUT_OFF)
    await fs.writeFile(boardsPath(t.home), CUT_OFF)
    await fs.writeFile(t.channels, CUT_OFF)
    const before = [await snapshot(t.slackDir), await snapshot(path.join(t.home, "slack"))]
    assert.equal(await getThread(t.slackDir, "a", "c1"), null)
    assert.equal(await getBoard(t.home, CHANNEL), null)
    assert.deepEqual(await readChannelState(t.home, CHANNEL), { lastSentAt: 0, retryUntil: 0 })
    assert.equal((await readDeliveryState(t.slackDir)).lastError, "delivery-state.json is damaged")
    assert.deepEqual([await snapshot(t.slackDir), await snapshot(path.join(t.home, "slack"))], before)
  })

  it("the last error keeps the name of the old delivery state through later writes", async () => {
    const t = await setup()
    const file = path.join(t.slackDir, "delivery-state.json")
    await fs.writeFile(file, CUT_OFF)
    const state = await readDeliveryState(t.slackDir)
    await writeDeliveryState(t.slackDir, state)
    await writeDeliveryState(t.slackDir, state)
    const [copy] = await damagedCopies(file)
    assert.equal((await readDeliveryState(t.slackDir)).lastError, `delivery-state.json was damaged; the old copy is ${copy}`)
    await clearPause(t.slackDir)
    assert.equal((await damagedCopies(file)).length, 1)
  })

  it("a rename that fails writes nothing and keeps the file", async (context) => {
    const t = await setup()
    await fs.writeFile(t.threads, CUT_OFF)
    context.mock.method(fs, "rename", async () => { throw Object.assign(new Error("no rename"), { code: "EIO" }) })
    await assert.rejects(setThread(t.slackDir, "new", "c9", { channel: CHANNEL, cardTs: "9.9" }), { code: "EIO" })
    context.mock.restoreAll()
    assert.deepEqual(await snapshot(t.slackDir), { "threads.json": CUT_OFF })
  })

  it("reads again when another process moved the file first", async (context) => {
    const t = await setup()
    await fs.writeFile(t.threads, CUT_OFF)
    const rename = fs.rename
    let moved = false
    context.mock.method(fs, "rename", async (from, to) => {
      if (!moved && from === t.threads) {
        moved = true
        await rename(from, `${t.threads}.damaged-other`)
        await fs.writeFile(t.threads, JSON.stringify({ "b@c1": { channel: CHANNEL, cardTs: "2.2" } }))
        throw Object.assign(new Error("gone"), { code: "ENOENT" })
      }
      return rename(from, to)
    })
    await setThread(t.slackDir, "new", "c9", { channel: CHANNEL, cardTs: "9.9" })
    assert.deepEqual(await getThread(t.slackDir, "b", "c1"), { channel: CHANNEL, cardTs: "2.2" })
    assert.deepEqual(await damagedCopies(t.threads), ["threads.json.damaged-other"])
  })

  it("never moves over an older damaged copy made in the same millisecond", async (context) => {
    const t = await setup()
    // Not mock.timers: its options differ between Node 18 and later versions.
    const at = Date.parse("2026-12-27T10:00:00.000Z")
    context.mock.method(Date, "now", () => at)
    for (const text of ["first", "second", "third"]) {
      await fs.writeFile(t.threads, text)
      await setThread(t.slackDir, "new", "c9", { channel: CHANNEL, cardTs: "9.9" })
    }
    const kept = await Promise.all((await damagedCopies(t.threads)).map((name) => fs.readFile(path.join(t.slackDir, name), "utf8")))
    assert.deepEqual(kept.sort(), ["first", "second", "third"])
  })

  it("a send that Slack accepted is reported as sent when its record cannot be written", async () => {
    const t = await setup()
    const outcome = await sendOnChannel(t.home, CHANNEL, { now: 5000, intervalMs: 1000 }, async () => {
      await fs.mkdir(t.channels)
      return { ok: true }
    })
    assert.deepEqual(outcome, { result: { ok: true } }, "an error here would send the same reply again")
  })
})
