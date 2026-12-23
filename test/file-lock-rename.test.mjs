// A machine can change its hostname while a file lock exists. The lock of a
// crashed process must still be recovered, and only on its own machine.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { withFileLock } from "../src/brain_train/core.mjs"
import { machineIdentity } from "../src/brain_train/review/machine-identity.mjs"

const exec = promisify(execFile)
const coreModule = new URL("../src/brain_train/core.mjs", import.meta.url).href
const STOPPED = 2147483647 // above every platform's process-id limit
const UUID = "00000000-0000-4000-8000-000000000000"
const posix = { skip: process.platform === "win32" }

async function lockDir(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-file-lock-rename-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return path.join(root, "state.lock")
}

async function expire(lock) {
  const [name] = await fs.readdir(lock)
  const past = new Date(Date.now() - 31_000)
  await fs.utimes(path.join(lock, name), past, past)
  return name
}

async function writeLock(lock, host, content, pid = STOPPED) {
  await fs.rm(lock, { recursive: true, force: true })
  await fs.mkdir(lock)
  await fs.writeFile(path.join(lock, `owner-${host.slice(0, 16)}-${pid}-${UUID}`), content)
  return expire(lock)
}

async function waits(lock) {
  const [name] = await fs.readdir(lock)
  const content = await fs.readFile(path.join(lock, name), "utf8")
  await assert.rejects(withFileLock(lock, () => assert.fail("entered another owner's lock"), { timeoutMs: 120 }),
    /Timed out waiting for file lock/)
  assert.deepEqual(await fs.readdir(lock), [name])
  assert.equal(await fs.readFile(path.join(lock, name), "utf8"), content)
}

const enters = async lock => {
  assert.equal(await withFileLock(lock, () => "entered", { timeoutMs: 2000 }), "entered")
  await assert.rejects(fs.stat(lock), { code: "ENOENT" })
}

describe("file lock after a hostname change", posix, () => {
  it("recovers the lock of a crashed process", async t => {
    const lock = await lockDir(t)
    await exec(process.execPath, ["--input-type=module", "-e", `
      import os from "node:os"
      os.hostname = () => "name-before-rename.example"
      const { withFileLock } = await import(${JSON.stringify(coreModule)})
      await withFileLock(process.argv[1], () => process.exit(0))
    `, lock])
    await expire(lock)
    await enters(lock)
  })
})

describe("file lock origin", posix, () => {
  it("never removes a lock of another machine or container, even with this hostname", async t => {
    const lock = await lockDir(t)
    const { host } = await machineIdentity()
    const other = "f".repeat(64)
    for (const name of [host, other]) {
      for (const fields of [{ machine: other }, { pidSpace: other }, { pidSpace: other, install: other }]) {
        await writeLock(lock, name, JSON.stringify({ host: name, ...fields }))
        await waits(lock)
      }
    }
  })

  it("keeps the hostname rule for a lock of an older btrain", async t => {
    const lock = await lockDir(t)
    const { host } = await machineIdentity()
    await writeLock(lock, "f".repeat(64), "")
    await waits(lock)
    await writeLock(lock, host, "", process.pid)
    await waits(lock)
    await writeLock(lock, host, "")
    await enters(lock)
  })

  it("leaves a lock with unreadable evidence alone", async t => {
    const lock = await lockDir(t)
    const { host } = await machineIdentity()
    for (const content of ["{", "null", "[]", "\0\0", "{}"]) {
      await writeLock(lock, host, content)
      await waits(lock)
    }
  })

  it("explains a timeout on an expired lock whose owner cannot be checked", async t => {
    const lock = await lockDir(t)
    const { host } = await machineIdentity()
    const timeout = () => withFileLock(lock, () => assert.fail("entered another owner's lock"), { timeoutMs: 120 })
      .then(() => assert.fail("no timeout"), error => error.message)
    const other = "f".repeat(64)
    const hint = /\(cannot check from here whether its owner, process 2147483647, has exited: verify that before removing the lock\)$/
    for (const content of [JSON.stringify({ host, machine: other }), JSON.stringify({ host, pidSpace: other }), "{"]) {
      await writeLock(lock, host, content)
      assert.match(await timeout(), hint)
    }
    await writeLock(lock, other, "")
    assert.match(await timeout(), hint)

    // A holder that still refreshes its lock is ordinary contention, and so
    // is a local process that still runs.
    const [name] = await fs.readdir(lock)
    await fs.utimes(path.join(lock, name), new Date(), new Date())
    assert.equal(await timeout(), `Timed out waiting for file lock: ${lock}`)
    await writeLock(lock, host, JSON.stringify(await machineIdentity()), process.pid)
    assert.equal(await timeout(), `Timed out waiting for file lock: ${lock}`)
  })

  it("keeps the owner name that an older btrain reads", async t => {
    const lock = await lockDir(t)
    await withFileLock(lock, async () => {
      const [name] = await fs.readdir(lock)
      const identity = await machineIdentity()
      assert.match(name, /^owner-([0-9a-f]{16})-([1-9]\d*)-[0-9a-f-]{36}$/)
      assert.ok(name.startsWith(`owner-${identity.host.slice(0, 16)}-${process.pid}-`))
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(lock, name), "utf8")), identity)
    })
  })
})
