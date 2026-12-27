import test from "node:test"
import assert from "node:assert/strict"
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, existsSync, utimesSync,
  writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import os, { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { sweepLock, tryLock } from "../../src/context_scout/lock.mjs"
import { store } from "../../src/context_scout/store.mjs"
import { checkout, digest } from "../../src/context_scout/identity.mjs"
import { budget } from "../../src/context_scout/limits.mjs"
import { setup } from "./continuity.mjs"
import { callers, HOLDS, IDLE, STEP } from "./lock-callers.mjs"

const module = new URL("../../src/context_scout/lock.mjs", import.meta.url).href

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "owner-lock-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, "work.lock") }
}

// Leaves a lock whose holder is gone.
function abandon(c, index) {
  assert.equal(c.finish(index), HOLDS)
  c.die(index)
}

function settle(c, count) {
  for (let index = 0; index < count; index++) while (c.at(index) !== IDLE) c.step(index)
}

test("a caller that is held up at any step never shares a recovered lock", async t => {
  const { dir, path } = home(t)
  const c = await callers(t, 3, path, module)
  let step = 0
  for (let more = true; more; step++) {
    abandon(c, 2)
    c.step(0)
    for (let i = 0; i < step && c.at(0) === STEP; i++) c.step(0)
    more = c.at(0) === STEP
    // The other caller recovers the lock and keeps it. The late one then goes on.
    const other = c.finish(1)
    while (c.at(0) === STEP) c.step(0)
    assert.deepEqual([c.at(0), other].filter(kind => kind === HOLDS).length, 1, `step ${step}`)
    settle(c, 3)
    assert.deepEqual(readdirSync(dir), [], `step ${step}`)
  }
  assert.ok(step > 5, "the late caller made no steps to stop between")
})

test("two late callers and a dead recovery never open the lock for a fourth", async t => {
  const { dir, path } = home(t)
  const c = await callers(t, 4, path, module)
  // B stops in its recovery, A dies in its own, D stops as well, B goes on, E arrives.
  const [a, b, d, e] = [0, 1, 2, 3]
  let rounds = 0
  for (let first = 1; first <= 9; first++) for (let second = 1; second <= 9; second++) {
    abandon(c, a)
    for (let i = 0; i <= first; i++) if (c.at(b) !== HOLDS) c.step(b)
    for (let i = 0; i <= second; i++) if (c.at(a) !== HOLDS) c.step(a)
    c.die(a)
    for (let i = 0; i <= second; i++) if (c.at(d) !== HOLDS) c.step(d)
    while (c.at(b) === STEP) c.step(b)
    c.finish(e)
    while (c.at(d) === STEP) c.step(d)
    settle(c, 4)
    assert.equal(c.finish(e), HOLDS, `the lock stayed taken after ${first} and ${second} steps`)
    settle(c, 4)
    c.sweep(e)
    settle(c, 4)
    assert.deepEqual(readdirSync(dir), [])
    rounds++
  }
  assert.equal(rounds, 81)
})

test("random orders with killed callers keep one holder and always free the lock", async t => {
  const { dir, path } = home(t)
  const count = 4
  const c = await callers(t, count, path, module)
  // A fixed seed, so a failure repeats.
  let seed = 20_26
  const random = limit => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
    return (seed >>> 8) % limit
  }
  let held = 0, killed = 0
  for (let round = 0; round < 40; round++) {
    for (let i = 0; i < 250; i++) {
      const index = random(count)
      const kind = c.at(index)
      if (kind !== IDLE && random(25) === 0) { c.die(index); killed++ }
      else if (kind === IDLE && random(6) === 0) c.sweep(index)
      else if (c.step(index) === HOLDS) held++
    }
    settle(c, count)
    assert.equal(c.finish(0), HOLDS, `round ${round} left the lock taken`)
    settle(c, count)
    c.sweep(0)
    settle(c, count)
    assert.deepEqual(readdirSync(dir), [], `round ${round} left files`)
  }
  assert.ok(held > 100 && killed > 100, `only ${held} locks and ${killed} kills`)
})

test("a held lock is refused, and a release frees only its own", t => {
  const { dir, path } = home(t)
  const lock = tryLock(path)
  assert.equal(tryLock(path), null)
  lock.release()
  const later = tryLock(path)
  lock.release()
  assert.equal(tryLock(path), null, "a second release removed the lock of a later holder")
  later.release()
  assert.deepEqual(readdirSync(dir), [])
})

test("a publication replaces the target once, frees the lock and needs the holder", t => {
  const { dir, path } = home(t)
  const target = join(dir, "record")
  writeFileSync(target, "before")
  const lock = tryLock(path)
  assert.equal(lock.publish("after", target), true)
  assert.equal(readFileSync(target, "utf8"), "after")
  const next = tryLock(path)
  assert.ok(next, "a publication left the lock taken")
  assert.equal(lock.publish("late", target), false)
  assert.equal(readFileSync(target, "utf8"), "after")
  // A failure before the final step publishes nothing.
  assert.throws(() => next.publish("lost", join(target, "no-folder")), { code: "ENOTDIR" })
  next.release()
  assert.equal(readFileSync(target, "utf8"), "after")
  assert.deepEqual(readdirSync(dir), ["record"])
})

test("only a holder on another host is judged by age, and a lock without an owner never", t => {
  const { dir, path } = home(t)
  const past = new Date(Date.now() - 11 * 60 * 1000)
  const elsewhere = join(path, `${process.pid}-${"0".repeat(16)}-${"a".repeat(32)}`)
  mkdirSync(path)
  writeFileSync(elsewhere, "")
  assert.equal(tryLock(path), null)
  utimesSync(elsewhere, past, past)
  tryLock(path).release()
  // On one computer, a changed host name must not make a running holder old.
  mkdirSync(path)
  writeFileSync(elsewhere, "")
  utimesSync(elsewhere, past, past)
  assert.equal(tryLock(path, { sameHost: true }), null)
  assert.ok(existsSync(elsewhere))
  rmSync(path, { recursive: true })
  writeFileSync(path, "")
  utimesSync(path, past, past)
  for (const options of [{}, { sameHost: true }]) {
    assert.throws(() => tryLock(path, options), error => error.code === "UNOWNED_LOCK" && error.message.includes(path))
  }
  assert.deepEqual(readdirSync(dir), ["work.lock"])
  // With the same host rule, a dead process number is enough.
  rmSync(path)
  const gone = spawnSync(process.execPath, ["-e", ""]).pid
  mkdirSync(path)
  writeFileSync(join(path, `${gone}-${"0".repeat(16)}-${"a".repeat(32)}`), "")
  tryLock(path, { sameHost: true }).release()
  assert.deepEqual(readdirSync(dir), [])
})

test("a link in place of the lock is refused and its target stays", t => {
  const { dir, path } = home(t)
  const target = join(dir, "target")
  mkdirSync(target)
  symlinkSync(target, path)
  assert.equal(tryLock(path), null)
  assert.throws(() => tryLock(path, { verify() { throw new Error("unsafe") } }), /unsafe/)
  assert.deepEqual(readdirSync(dir).sort(), ["target", "work.lock"])
})

test("a sweep keeps the folder of a running caller and other files", t => {
  const { dir, path } = home(t)
  const lock = tryLock(path)
  const name = readdirSync(path)[0]
  const running = path + "." + "b".repeat(32)
  mkdirSync(running)
  writeFileSync(join(running, name), "")
  mkdirSync(path + "." + "c".repeat(32))
  mkdirSync(path + ".other")
  sweepLock(path)
  assert.deepEqual(readdirSync(dir).sort(), ["work.lock", "work.lock." + "b".repeat(32), "work.lock.other"])
  assert.deepEqual(readdirSync(path), [name])
  lock.release()
  assert.ok(existsSync(join(running, name)))
})

// Two saved investigations, and a way to stop a caller just before one file
// call on the first record. Everything else runs for real.
async function records(t) {
  const f = setup(t)
  const home = join(f.base, ".context-scout")
  const before = process.env.CONTEXT_SCOUT_HOME
  process.env.CONTEXT_SCOUT_HOME = f.env.CONTEXT_SCOUT_HOME = home
  const real = { renameSync: fs.renameSync, rmSync: fs.rmSync, hostname: os.hostname }
  t.after(() => {
    fs.renameSync = real.renameSync
    fs.rmSync = real.rmSync
    os.hostname = real.hostname
    syncBuiltinESMExports()
    if (before === undefined) delete process.env.CONTEXT_SCOUT_HOME
    else process.env.CONTEXT_SCOUT_HOME = before
  })
  const { id } = f.save()
  const other = f.save().id
  const context = await checkout(f.repo, budget(5000))
  const file = join(home, id + ".json")
  // Publication is the rename onto the record, deletion is its removal.
  function suspendBefore(name, during) {
    const isRecord = args => String(args[name === "renameSync" ? 1 : 0]).endsWith(id + ".json")
    fs[name] = (...args) => {
      if (isRecord(args)) {
        fs[name] = real[name]
        syncBuiltinESMExports()
        // The other caller can let the stopped call happen at a moment of its own.
        if (during(() => real[name](...args)) === "done") return
      }
      return real[name](...args)
    }
    syncBuiltinESMExports()
  }
  // Eleven minutes pass, and the next caller runs on another host.
  function onAnotherHostLater(action) {
    const lock = file + ".lock"
    const past = new Date(Date.now() - 11 * 60 * 1000)
    utimesSync(join(lock, readdirSync(lock)[0]), past, past)
    os.hostname = () => "another-host"
    syncBuiltinESMExports()
    try { return action() }
    finally {
      os.hostname = real.hostname
      syncBuiltinESMExports()
    }
  }
  function revise(searches) {
    const record = store(context, id).load()
    record.revision++
    record.spend.searches = searches
    return () => store(context, id).save(record)
  }
  return { file, home, other: join(home, other + ".json"), storage: store(context, id), suspendBefore, onAnotherHostLater, revise }
}
const saved = file => JSON.parse(readFileSync(file, "utf8")).record

test("a holder that was replaced just before publication cannot overwrite its successor", async t => {
  const c = await records(t)
  const late = c.revise(5)
  c.suspendBefore("renameSync", () => c.onAnotherHostLater(() => c.revise(7)()))
  assert.throws(late, /busy/)
  assert.deepEqual([saved(c.file).revision, saved(c.file).spend.searches], [2, 7])
  assert.equal(existsSync(c.file + ".lock"), false)
})

test("a forget that was replaced deletes no newer data and does not claim success", async t => {
  for (const step of ["renameSync", "rmSync"]) {
    const c = await records(t)
    const kept = readFileSync(c.other)
    let saves = 0
    // Before its one deciding step the forget can lose, after it nobody can save.
    c.suspendBefore(step, () => {
      if (step === "renameSync") c.onAnotherHostLater(() => c.revise(7)())
      else assert.throws(() => c.revise(7)(), /unavailable or invalid/)
      saves++
    })
    if (step === "renameSync") {
      assert.throws(() => c.storage.forget(), /busy/)
      assert.deepEqual([saved(c.file).revision, saved(c.file).spend.searches], [2, 7])
    } else c.storage.forget()
    assert.equal(saves, 1)
    assert.deepEqual(readFileSync(c.other), kept)
    c.storage.forget()
    assert.deepEqual(readdirSync(c.home), [basename(c.other)])
  }
})

test("a save that read the record before a forget cannot bring it back", async t => {
  const c = await records(t)
  const late = c.revise(7)
  // The forget is stopped after its deciding step, as if it was killed there.
  c.suspendBefore("rmSync", () => { throw new Error("killed") })
  assert.throws(() => c.storage.forget(), /killed/)
  assert.throws(late, /unavailable or invalid/)
  c.storage.forget()
  assert.throws(late, /Revision changed/)
  assert.deepEqual(readdirSync(c.home), [basename(c.other)])
})

test("a paused save of the previous version cannot overwrite a newer record", async t => {
  const c = await records(t)
  const lock = realpathSync(c.home) + "/" + basename(c.file) + ".lock"
  // The previous version makes an empty lock file, writes a temporary file and
  // renames it without a last check. It stops before that rename.
  const previous = JSON.parse(readFileSync(c.file, "utf8")).record
  previous.revision++
  previous.spend.searches = 5
  const text = JSON.stringify({ record: previous, checksum: digest(JSON.stringify(previous)) })
  const temporary = c.file + "." + "a".repeat(32)
  writeFileSync(lock, "", { flag: "wx", mode: 0o600 })
  writeFileSync(temporary, text, { mode: 0o600 })
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000)
  utimesSync(lock, past, past)
  for (const change of [c.revise(7), () => c.storage.forget()]) {
    assert.throws(change, error => error.status === 1 && /^Investigation busy\b/.test(error.message) &&
      error.message.includes(lock) && /delete/i.test(error.message))
  }
  fs.renameSync(temporary, c.file)
  rmSync(lock)
  assert.deepEqual([saved(c.file).revision, saved(c.file).spend.searches], [2, 5])
  // The person can also remove the lock of a stopped writer, as the message says.
  writeFileSync(lock, "", { mode: 0o600 })
  assert.throws(c.revise(8), /busy/)
  rmSync(lock)
  c.revise(8)()
  assert.equal(saved(c.file).revision, 3)
})
