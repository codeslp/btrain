import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, existsSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sweepLock, tryLock } from "../../src/context_scout/lock.mjs"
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
  assert.ok(lock.held())
  assert.equal(tryLock(path), null)
  lock.release()
  assert.equal(lock.held(), false)
  const later = tryLock(path)
  lock.release()
  assert.ok(later.held(), "a second release removed the lock of a later holder")
  later.release()
  assert.deepEqual(readdirSync(dir), [])
})

test("a holder on another host and an old lock file are judged by age", t => {
  const { dir, path } = home(t)
  const past = new Date(Date.now() - 11 * 60 * 1000)
  const elsewhere = join(path, `${process.pid}-${"0".repeat(16)}-${"a".repeat(32)}`)
  mkdirSync(path)
  writeFileSync(elsewhere, "")
  assert.equal(tryLock(path), null)
  utimesSync(elsewhere, past, past)
  tryLock(path).release()
  writeFileSync(path, "")
  assert.equal(tryLock(path), null)
  utimesSync(path, past, past)
  tryLock(path).release()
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
  assert.ok(lock.held())
  assert.ok(existsSync(join(running, name)))
})
