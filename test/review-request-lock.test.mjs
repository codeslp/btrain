// Spec 023 plan "Request lock" through src/brain_train/review/request-lock.mjs
// (task T021).
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { setTimeout as delay } from "node:timers/promises"
import os from "node:os"
import path from "node:path"
import { acquireRequestLock, exited, reconcileStopped, REQUEST_LOCK_HEARTBEAT_MS, REQUEST_LOCK_STALE_MS } from "../src/brain_train/review/request-lock.mjs"
import { withReviewDispatch } from "../src/brain_train/review/request.mjs"

const roots = []
after(async () => {
  for (const root of roots) {
    await fs.chmod(root, 0o700).catch(() => {})
    await fs.rm(root, { recursive: true, force: true })
  }
})

async function lockPath() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-request-lock-"))
  roots.push(root)
  return path.join(root, ".btrain", "reviews", "lane-a.lock")
}

async function age(file, ms) {
  const date = new Date(Date.now() - ms)
  await fs.utimes(file, date, date)
}

describe("live review dispatch", () => {
  async function fixture() {
    return {
      reviewsDir: path.dirname(await lockPath()),
      laneId: "a",
      readLane: async () => ({ status: "needs-review", reviewHead: "current" }),
      readEvents: async () => [],
      matches: lane => lane.reviewHead === "current",
      observe: (_lane, reason) => reason,
      dispatch: async () => assert.fail("unexpected reviewer"),
    }
  }

  it("keeps separate lanes independent and releases after runner errors", async () => {
    const args = await fixture()
    const launch = async () => "launched"
    await assert.rejects(withReviewDispatch({
      ...args,
      dispatch: async () => {
        assert.match(await withReviewDispatch(args), /already in progress/)
        assert.equal(await withReviewDispatch({ ...args, laneId: "b", dispatch: launch }), "launched")
        throw new Error("runner unavailable")
      },
    }), /runner unavailable/)
    assert.equal(await withReviewDispatch({ ...args, dispatch: launch }), "launched")
  })

  if (process.platform !== "win32") it("holds the lane after a reviewer exits while a descendant survives", async () => {
    const args = await fixture()
    args.serialize = (_path, fn) => fn()
    // The descendant closes inherited pipes. The dispatcher's close event
    // proves only that the direct child is gone.
    const leader = spawn(process.execPath, ["-e", [
      'const { spawn } = require("node:child_process")',
      'spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" }).unref()',
    ].join(";")], { detached: true, stdio: "ignore" })
    const closed = once(leader, "close")
    const group = -leader.pid
    try {
      assert.equal((await closed)[0], 0)
      assert.ok(exited(leader.pid))
      assert.ok(!exited(group))
      await withReviewDispatch({ ...args, dispatch: async lock => {
        await lock.setWorker("starting")
        await lock.setWorker(leader.pid)
      } })
      assert.match(await withReviewDispatch(args), /reviewer process group/i)
      const file = path.join(args.reviewsDir, "lane-a.lock")
      await age(file, 120_000)
      assert.match(await withReviewDispatch(args), /reviewer process group/i)
      const legacy = await acquireRequestLock(file, { heartbeatMs: 0 })
      assert.equal(legacy.acquired, false, "age alone cannot clear a retired process group")
      assert.equal(await withReviewDispatch({ ...args, laneId: "b", dispatch: async () => "independent" }), "independent")
    } finally {
      if (leader.pid > 1 && !exited(group)) process.kill(group, "SIGTERM")
    }
    for (let i = 0; i < 100 && !exited(group); i++) await delay(20)
    assert.ok(exited(group))
    assert.equal(await withReviewDispatch({ ...args, dispatch: async () => "resumed" }), "resumed")
  })

  if (process.platform !== "win32") it("blocks a backup from replacing an unconfirmed group within one dispatch", async () => {
    const args = await fixture()
    args.serialize = (_path, fn) => fn()
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" })
    const closed = once(child, "close")
    try {
      await assert.rejects(withReviewDispatch({ ...args, dispatch: async lock => {
        await lock.setWorker(child.pid)
        await assert.rejects(lock.setWorker("starting"), /reviewer process group/i)
        await assert.rejects(lock.setWorker("untracked"), /reviewer process group/i)
        throw Error("runner failed")
      } }), { message: "runner failed" })
      assert.match(await withReviewDispatch(args), /reviewer process group/i)
    } finally {
      child.kill()
      await closed
    }
  })

  it("does not steal a stale lock while a detached reviewer could still be running", async () => {
    const args = await fixture()
    const file = path.join(args.reviewsDir, "lane-a.lock")
    const holder = await acquireRequestLock(file, { heartbeatMs: 0 })
    await age(file, 120_000)
    assert.match(await withReviewDispatch(args), /ownership uncertain/)
    assert.equal(await holder.stillHeld(), true)
    await holder.release()
  })

  it("checks the lane snapshot and a recorded attempt, ignoring attempts before the last claim", async () => {
    const args = await fixture()
    assert.match(await withReviewDispatch({ ...args, matches: () => false }), /changed before dispatch/)
    const events = [{ type: "review-attempt", details: { attemptId: "peer" } }]
    args.readEvents = async () => events
    assert.match(await withReviewDispatch(args), /already in progress/)
    events.push({ type: "claim" })
    assert.equal(await withReviewDispatch({ ...args, dispatch: async () => "launched" }), "launched")
  })
})

describe("acquireRequestLock", () => {
  // Another machine differs in every field. A different hostname alone can
  // be this machine after a rename (test/review-lock-rename.test.mjs).
  const elsewhere = { host: "another-host", machine: "another-machine", pidSpace: "another-pid-space" }

  it("requires a local process identity and a known worker group before recovery", async () => {
    const file = await lockPath()
    const serialize = (_file, fn) => fn()
    const holder = await acquireRequestLock(file, { serialize, heartbeatMs: 0 })
    const meta = JSON.parse(await fs.readFile(file, "utf8"))
    for (const item of [
      { ...meta, ...elsewhere, pid: 2147483647 },
      { ...meta, pid: 2147483647, worker: "starting" },
      { ...meta, pid: 2147483647, worker: "untracked" },
      { ...meta, worker: "idle" },
    ]) {
      await fs.writeFile(file, JSON.stringify(item))
      await age(file, 120_000)
      const blocked = await acquireRequestLock(file, { serialize })
      assert.equal(blocked.reason, "uncertain")
      assert.equal(await holder.stillHeld(), true)
    }
    await holder.release()
  })

  it("does not advise waiting on a foreign or malformed retired group", async () => {
    const file = await lockPath()
    const serialize = (_path, fn) => fn()
    const lock = await acquireRequestLock(file, { serialize, heartbeatMs: 0 })
    const original = JSON.parse(await fs.readFile(file, "utf8"))
    for (const changed of [elsewhere, { pid: 0 }, { worker: "starting" }, { nonce: "" }]) {
      const entry = { ...original, retired: true, worker: 2147483647, ...changed }
      await fs.writeFile(file, JSON.stringify(entry))
      assert.deepEqual(await acquireRequestLock(file, { serialize }), { acquired: false, reason: "uncertain" })
      assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), entry)
    }
    await lock.release()
  })

  if (process.platform !== "win32") it("manual recovery checks the retired group even with a live parent", async () => {
    const file = await lockPath()
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" })
    const closed = once(child, "close")
    const lock = await acquireRequestLock(file, { guardReviewGroup: true, heartbeatMs: 0 })
    let ended = 0
    const reconcile = () => reconcileStopped(file, lock.nonce, () => { ended++ })
    try {
      await lock.setWorker(child.pid)
      await lock.release()
      await assert.rejects(reconcile(), /still running/)
      assert.equal(ended, 0)
    } finally {
      child.kill()
      await closed
    }
    await reconcile()
    assert.equal(ended, 1)
    await assert.rejects(fs.stat(file), { code: "ENOENT" })
  })

  it("rechecks an empty Linux group after the last member was reaped during enumeration", async () => {
    const proc = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-reap-"))
    roots.push(proc)
    await fs.writeFile(path.join(proc, "mounts"), "proc /proc proc rw 0 0\n")
    for (const code of ["ESRCH", "EPERM", "EIO"]) {
      const calls = []
      const signal = (pid, sig) => {
        calls.push([pid, sig])
        if (calls.length > 1) throw Object.assign(new Error(code), { code })
      }
      assert.equal(exited(-32, { platform: "linux", proc, signal }), code === "ESRCH")
      assert.deepEqual(calls, [[-32, 0], [-32, 0]])
    }
  })

  it("recovers Linux zombies only when the whole reviewer group has stopped", async () => {
    const proc = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-proc-"))
    roots.push(proc)
    // kill(0) still finds unreaped children. A command name can contain ')'.
    const options = { platform: "linux", proc, signal: () => true }
    async function member(pid, state, group) {
      await fs.mkdir(path.join(proc, String(pid)), { recursive: true })
      await fs.writeFile(path.join(proc, String(pid), "stat"), `${pid} (test) runner) ${state} 1 ${group} 42 0`)
    }
    await fs.writeFile(path.join(proc, "mounts"), "proc /proc proc rw,nosuid 0 0\n")
    await member(32, "Z", 32)
    await member(33, "Z", 32)
    await member(34, "R", 35)
    assert.equal(exited(32, options), true)
    assert.equal(exited(-32, options), true)
    assert.equal(exited(-35, options), false)
    assert.equal(exited(34, options), false)
    assert.equal(exited(-99, options), false)
    assert.equal(exited(-32, { ...options, platform: "darwin" }), false)
    await member(33, "S", 32)
    assert.equal(exited(-32, options), false)
    await member(33, "Z", 32)
    await fs.writeFile(path.join(proc, "mounts"), "proc /proc proc rw,hidepid=2 0 0\n")
    assert.equal(exited(-32, options), false)
    await fs.rm(path.join(proc, "mounts"))
    assert.equal(exited(-32, options), false)
  })

  it("uses the plan's bounds: 60 s liveness and a 15 s heartbeat", () => {
    assert.equal(REQUEST_LOCK_STALE_MS, 60_000)
    assert.equal(REQUEST_LOCK_HEARTBEAT_MS, 15_000)
  })

  it("creates the lock with a nonce, and a second process finds it live and does not dispatch", async () => {
    const file = await lockPath()
    const first = await acquireRequestLock(file, { heartbeatMs: 0 })
    assert.equal(first.acquired, true)
    assert.match(first.nonce, /^[0-9a-f-]{36}$/)
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).nonce, first.nonce)
    assert.equal(await first.stillHeld(), true)

    const second = await acquireRequestLock(file, { heartbeatMs: 0 })
    assert.deepEqual(second, { acquired: false, reason: "live" })
    await first.release()
  })

  it("takes over a lock older than 60 seconds, and the old holder's nonce check fails", async () => {
    const file = await lockPath()
    const old = await acquireRequestLock(file, { heartbeatMs: 0 })
    await age(file, 61_000)
    const fresh = await acquireRequestLock(file, { heartbeatMs: 0 })
    assert.equal(fresh.acquired, true)
    assert.equal(await fresh.stillHeld(), true)
    assert.equal(await old.stillHeld(), false, "the old holder stops at its next dispatch")
    await old.release()
    assert.equal(await fresh.stillHeld(), true, "the old holder's release leaves the new lock alone")
    await fresh.release()
    await assert.rejects(fs.stat(file), { code: "ENOENT" })
  })

  it("keeps a lock under 60 seconds old live", async () => {
    const file = await lockPath()
    const holder = await acquireRequestLock(file, { heartbeatMs: 0 })
    await age(file, 59_000)
    assert.equal((await acquireRequestLock(file, { heartbeatMs: 0 })).reason, "live")
    await holder.release()
  })

  it("skips when a stale lock cannot be removed", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs a non-root POSIX user" : false }, async () => {
    const file = await lockPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ nonce: "someone-else" }))
    await age(file, 120_000)
    await fs.chmod(path.dirname(file), 0o500)
    try {
      assert.deepEqual(await acquireRequestLock(file, { heartbeatMs: 0 }), { acquired: false, reason: "contended" })
    } finally {
      await fs.chmod(path.dirname(file), 0o700)
    }
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).nonce, "someone-else")
  })

  it("ends the first process at its next dispatch when two both judged one lock stale", async () => {
    const file = await lockPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ nonce: "gone" }))
    await age(file, 120_000)
    const first = await acquireRequestLock(file, { heartbeatMs: 0 })
    assert.equal(first.acquired, true)
    // The second process judged the same stale lock before the first replaced
    // it, so its removal deletes the first one's new lock and creates its own.
    await fs.rm(file)
    await fs.writeFile(file, JSON.stringify({ nonce: "second" }), { flag: "wx" })
    assert.equal(await first.stillHeld(), false)
    await first.release()
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).nonce, "second", "release removes only its own lock")
  })

  it("touches the lock on its heartbeat, so a long attempt never looks abandoned", async () => {
    const file = await lockPath()
    let fakeNow = Date.now()
    const holder = await acquireRequestLock(file, { heartbeatMs: 0, now: () => fakeNow })
    // Ten minutes of an attempt with steady output: the loop's heartbeat
    // touches the lock every 15 seconds.
    for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += REQUEST_LOCK_HEARTBEAT_MS) {
      fakeNow += REQUEST_LOCK_HEARTBEAT_MS
      assert.equal(await holder.touch(), true)
    }
    const other = await acquireRequestLock(file, { heartbeatMs: 0, now: () => fakeNow })
    assert.deepEqual(other, { acquired: false, reason: "live" })
    assert.equal(await holder.stillHeld(), true)
    await holder.release()
  })

  it("runs the heartbeat on a timer for the life of the holder", async () => {
    const file = await lockPath()
    const holder = await acquireRequestLock(file, { heartbeatMs: 20 })
    await age(file, 50_000)
    const before = (await fs.stat(file)).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.ok((await fs.stat(file)).mtimeMs > before + 40_000, "the timer touched the lock")
    await holder.release()
    assert.equal(await holder.touch(), false, "a released holder no longer touches")
  })
})
