// A machine can change its hostname while a review lock exists: macOS takes
// a new one from the network when `scutil --get HostName` is not set. The
// lock must still be recognized as local, and only as local.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { spawn } from "node:child_process"
import { once } from "node:events"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { lockOrigin, machineIdentity, readStableIdentity } from "../src/brain_train/review/machine-identity.mjs"
import { acquireRequestLock, reconcileStopped } from "../src/brain_train/review/request-lock.mjs"

const lockModule = new URL("../src/brain_train/review/request-lock.mjs", import.meta.url).href
const cwd = fileURLToPath(new URL("..", import.meta.url))
const serialize = (_file, fn) => fn()
const posix = { skip: process.platform === "win32" }

async function lockPath(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-lock-rename-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return path.join(root, "reviews", "lane-a.lock")
}

// A real dispatcher that saw a different hostname. It registers a reviewer
// group that has exited, then crashes without a release or stays alive.
async function dispatcher(t, file, { crash }) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import os from "node:os"
    import { spawn } from "node:child_process"
    import { once } from "node:events"
    os.hostname = () => "name-before-rename.example"
    const { acquireRequestLock } = await import(${JSON.stringify(lockModule)})
    const holder = await acquireRequestLock(process.argv[1], { heartbeatMs: 0 })
    const worker = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" })
    await once(worker, "close")
    await holder.setWorker(worker.pid)
    process.stdout.write(holder.nonce)
    if (process.argv[2] === "stay") setInterval(() => {}, 1000)
  `, file, crash ? "crash" : "stay"], { cwd, stdio: ["ignore", "pipe", "inherit"] })
  const closed = once(child, "close")
  t.after(async () => {
    child.kill()
    await closed
  })
  const [nonce] = await once(child.stdout, "data")
  if (crash) await closed
  return { nonce: String(nonce), stop: async () => { child.kill(); await closed } }
}

describe("review lock after a hostname change", posix, () => {
  it("recovers the lock of a crashed dispatcher", async t => {
    const file = await lockPath(t)
    const { nonce } = await dispatcher(t, file, { crash: true })
    const lock = await acquireRequestLock(file, { serialize, heartbeatMs: 0 })
    assert.equal(lock.reason, undefined)
    assert.equal(lock.acquired, true)
    assert.equal(lock.recoveredNonce, nonce)
    await lock.release()
  })

  it("refuses to reconcile an attempt while its dispatcher still runs", async t => {
    const file = await lockPath(t)
    const { nonce, stop } = await dispatcher(t, file, { crash: false })
    let ended = 0
    const reconcile = () => reconcileStopped(file, nonce, () => { ended++ })
    await assert.rejects(reconcile(), /still running/)
    assert.equal(ended, 0)
    assert.equal(JSON.parse(await fs.readFile(file, "utf8")).nonce, nonce)
    await stop()
    await reconcile()
    assert.equal(ended, 1)
    await assert.rejects(fs.stat(file), { code: "ENOENT" })
  })
})

const STOPPED = 2147483647 // above every platform's process-id limit

async function writeLock(file, fields) {
  const owner = { nonce: "prior", pid: STOPPED, createdAt: new Date().toISOString(), worker: "idle", ...fields }
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(owner))
  const day = new Date(Date.now() - 24 * 60 * 60 * 1000)
  await fs.utimes(file, day, day)
  return owner
}

describe("review lock origin", posix, () => {
  it("never recovers a lock of another machine, even with this hostname", async t => {
    const file = await lockPath(t)
    const { host, machine } = await machineIdentity()
    const foreign = [{ host: "other", machine: "other" }, { host: "other", pidSpace: "other" }, { host: "other" }]
    if (machine) foreign.push({ host, machine: "other" })
    for (const fields of foreign) {
      const owner = await writeLock(file, fields)
      assert.deepEqual(await acquireRequestLock(file, { serialize }), { acquired: false, reason: "uncertain" })
      assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), owner)
    }
  })

  it("still recovers a lock of an older btrain with this hostname", async t => {
    const file = await lockPath(t)
    const { host } = await machineIdentity()
    await writeLock(file, { host })
    const lock = await acquireRequestLock(file, { serialize, heartbeatMs: 0 })
    assert.equal(lock.recoveredNonce, "prior")
    await lock.release()
  })

  it("lets the operator end an attempt of another machine or an old hostname", async t => {
    const file = await lockPath(t)
    let ended = 0
    const reconcile = () => reconcileStopped(file, "prior", () => { ended++ })
    await writeLock(file, { host: "old-name" })
    await reconcile()
    await writeLock(file, { host: "old-name", retired: true, worker: STOPPED })
    await reconcile()
    assert.equal(ended, 2)
    // An old lock cannot show whether this machine was renamed. A process
    // here with the recorded id may be the dispatcher.
    await writeLock(file, { host: "old-name", pid: process.pid })
    await assert.rejects(reconcile(), /still running on this machine/)
    assert.equal(ended, 2)
    if ((await machineIdentity()).machine) {
      await writeLock(file, { host: "old-name", machine: "other", pid: process.pid })
      await reconcile()
      assert.equal(ended, 3)
    }
  })

  it("writes only hashes to the lock", async t => {
    const file = await lockPath(t)
    const lock = await acquireRequestLock(file, { heartbeatMs: 0 })
    const { host, machine, pidSpace } = JSON.parse(await fs.readFile(file, "utf8"))
    await lock.release()
    for (const value of [host, machine, pidSpace].filter(value => value !== undefined)) assert.match(value, /^[0-9a-f]{64}$/)
    if (process.platform === "darwin") assert.ok(machine)
    if (process.platform === "linux") assert.ok(pidSpace)
  })
})

describe("machine identity", () => {
  const uuid = "01234567-89AB-CDEF-0123-456789ABCDEF"
  const linux = (boot, namespace) => readStableIdentity({
    platform: "linux", readFile: async () => boot + "\n", readlink: async () => namespace,
  })

  it("uses the hardware UUID on macOS and falls back when it is unavailable", async () => {
    const found = await readStableIdentity({ platform: "darwin", platformUuid: async () => `  "IOPlatformUUID" = "${uuid}"\n` })
    assert.match(found.machine, /^[0-9a-f]{64}$/)
    assert.deepEqual(await readStableIdentity({ platform: "darwin", platformUuid: async () => "" }), {})
    assert.deepEqual(await readStableIdentity({ platform: "darwin", platformUuid: async () => { throw new Error("no ioreg") } }), {})
    assert.deepEqual(await readStableIdentity({ platform: "win32" }), {})
  })

  it("separates Linux containers that share a kernel", async () => {
    const one = { host: "a", ...await linux("boot", "pid:[1]") }
    const renamed = { host: "b", ...await linux("boot", "pid:[1]") }
    const container = { host: "b", ...await linux("boot", "pid:[2]") }
    const restarted = { host: "a", ...await linux("next-boot", "pid:[1]") }
    assert.equal(lockOrigin(one, renamed), "local")
    assert.equal(lockOrigin(one, container), "foreign")
    assert.equal(lockOrigin(one, restarted), "local", "the hostname rule still covers a restart")
  })

  it("lets the hardware UUID decide over the hostname and falls back without it", () => {
    const self = { host: "a", machine: "m" }
    assert.equal(lockOrigin({ host: "b", machine: "m" }, self), "local")
    assert.equal(lockOrigin({ host: "a", machine: "n" }, self), "foreign")
    assert.equal(lockOrigin({ host: "a" }, self), "local")
    assert.equal(lockOrigin({ host: "b" }, self), "unknown")
    assert.equal(lockOrigin({ host: "a", machine: "m" }, { host: "a" }), "local")
    assert.equal(lockOrigin(null, self), "unknown")
  })
})
