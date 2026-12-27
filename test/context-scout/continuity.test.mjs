import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { join } from "node:path"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync,
  writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { guard } from "./guards.mjs"
import { setup } from "./continuity.mjs"
import { store } from "../../src/context_scout/store.mjs"
import { tryLock } from "../../src/context_scout/lock.mjs"
import { checkout } from "../../src/context_scout/identity.mjs"
import { budget } from "../../src/context_scout/limits.mjs"

// Every fixture keeps its private storage inside the temporary home, never the caller's own.
function privately(t) {
  const f = setup(t)
  const home = join(f.base, ".context-scout")
  f.env.CONTEXT_SCOUT_HOME = home
  const { id } = f.save()
  return { f, home, id, lock: join(home, id + ".json.lock"), file: join(home, id + ".json") }
}

const modules = new URL("../../src/context_scout/", import.meta.url).href
const opens = id => `
  import { store } from "${modules}store.mjs"
  import { checkout } from "${modules}identity.mjs"
  import { budget } from "${modules}limits.mjs"
  const storage = store(await checkout(process.argv[1], budget(60000)), "${id}")
  const record = storage.load()
  record.revision++
`
// The getter runs inside the lock, so the child blocks there until it is killed.
const holds = id => opens(id) + `
  const block = new Int32Array(new SharedArrayBuffer(4))
  storage.save(record, { get aborted() { Atomics.wait(block, 0, 0); return false } })
`
// A contender reports the lock it found, waits for the release and only then publishes.
const contends = id => `
  import { existsSync, readdirSync, writeFileSync } from "node:fs"
` + opens(id) + `
  const [,, searches, ready, go, lock] = process.argv
  writeFileSync(ready, JSON.stringify(readdirSync(lock)))
  // A spin, not a sleep: both contenders must wake within microseconds of each other.
  const deadline = Date.now() + 30000
  while (!existsSync(go) && Date.now() < deadline) { /* wait for the release */ }
  record.spend.searches = Number(searches)
  storage.save(record)
`
// Waiting for a file without the event loop, in short naps that leave the processor free.
const naps = `
  const nap = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  const awaits = file => { const deadline = Date.now() + 30000
    while (!existsSync(file) && Date.now() < deadline) nap() }
`
// A holder that keeps the lock until it is released, then publishes its own revision.
const holdsUntil = id => `
  import { existsSync, writeFileSync } from "node:fs"
` + opens(id) + naps + `
  const [,, held, release] = process.argv
  record.spend.searches = 7
  storage.save(record, { get aborted() { writeFileSync(held, ""); awaits(release); return false } })
`
// A writer that judges the lock and then waits, just before it removes the
// holder it judged. The wait sits in the file call itself, patched before the
// store is loaded.
const judges = id => `
  import { createRequire, syncBuiltinESMExports } from "node:module"
  const fs = createRequire(process.argv[1] + "/package.json")("fs")
  const { existsSync, writeFileSync } = fs
` + naps + `
  const [,, judged, resume] = process.argv
  const real = fs.unlinkSync
  let waited = false
  fs.unlinkSync = (...args) => {
    if (!waited && args[0].includes(".json.lock")) { waited = true; writeFileSync(judged, ""); awaits(resume) }
    return real(...args)
  }
  syncBuiltinESMExports()
  const { store } = await import("${modules}store.mjs")
  const { checkout } = await import("${modules}identity.mjs")
  const { budget } = await import("${modules}limits.mjs")
  const storage = store(await checkout(process.argv[1], budget(60000)), "${id}")
  const record = storage.load()
  record.revision++
  record.spend.searches = 5
  storage.save(record)
`
const child = (f, script, ...args) =>
  spawn(process.execPath, ["--input-type=module", "-e", script, f.repo, ...args],
    { cwd: f.repo, env: f.env, stdio: ["ignore", "ignore", "pipe"] })
const exited = process => new Promise(resolve => {
  let stderr = ""
  process.stderr.on("data", chunk => { stderr += chunk })
  process.once("exit", code => resolve({ code, stderr }))
})
// Leaves the lock of a process that was killed while it held it.
async function abandon(t, f, id, home) {
  const holder = child(f, holds(id))
  t.after(() => holder.kill("SIGKILL"))
  const stopped = exited(holder)
  await until(() => existsSync(join(home, id + ".json.lock")))
  holder.kill("SIGKILL")
  await stopped
}
const leftovers = (home, id) =>
  readdirSync(home).filter(name => new RegExp(`^${id}\\.json(?:\\.lock)?\\.[a-f0-9]{32}$`).test(name))
const stale = () => (Date.now() - 11 * 60 * 1000) / 1000
async function until(ready) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (ready()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error("The child never reached the expected state.")
}

test("a killed lock holder is recovered with its leftovers while a live one stays busy", async t => {
  const { f, home, id, lock, file } = privately(t)
  const holder = child(f, holds(id))
  t.after(() => holder.kill("SIGKILL"))
  const stopped = exited(holder)
  await until(() => existsSync(lock))
  const held = readdirSync(lock)
  assert.equal(held.length, 1)
  assert.ok(held[0].startsWith(holder.pid + "-"))
  assert.match(f.run(["ask", id, "uniqueBeta"], 1).error, /busy/)
  assert.deepEqual(readdirSync(lock), held)
  holder.kill("SIGKILL")
  await stopped
  assert.ok(existsSync(lock))
  assert.equal(f.run(["ask", id, "uniqueBeta"]).revision, 2)
  assert.equal(f.run(["refresh", id]).revision, 2)
  assert.deepEqual(leftovers(home, id), [])
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("a lock of an earlier version, a running holder and a link are never taken over", t => {
  const { f, home, id, lock, file } = privately(t)
  // Earlier versions made an empty lock file. It names nobody, so its age proves nothing.
  writeFileSync(lock, "", { mode: 0o600 })
  utimesSync(lock, stale(), stale())
  const { error } = f.run(["ask", id, "uniqueBeta"], 1)
  assert.match(error, /busy.*delete/i)
  assert.ok(error.includes(id + ".json.lock"))
  assert.match(f.run(["forget", id], 1).error, /busy/)
  rmSync(lock)
  assert.equal(f.run(["ask", id, "uniqueBeta"]).revision, 2)
  // A living process on this host keeps its lock however old it is. The new
  // question matters: a repeated one is answered without a save.
  const mine = tryLock(lock)
  const name = join(lock, readdirSync(lock)[0])
  utimesSync(name, stale(), stale())
  assert.match(f.run(["ask", id, "uniqueGamma"], 1).error, /busy/)
  assert.ok(existsSync(name))
  // A lock that other users can reach is refused, as an unsafe record is.
  chmodSync(lock, 0o755)
  assert.match(f.run(["ask", id, "uniqueGamma"], 2).error, /unavailable or invalid/)
  chmodSync(lock, 0o700)
  mine.release()
  symlinkSync(file, lock)
  assert.match(f.run(["forget", id], 2).error, /unavailable or invalid/)
  assert.ok(existsSync(file))
  rmSync(lock)
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("two contenders for one abandoned lock publish a single revision", async t => {
  const { f, home, id, lock, file } = privately(t)
  await abandon(t, f, id, home)
  const dead = readdirSync(lock)
  assert.equal(dead.length, 1)
  const go = join(f.base, "release")
  const contenders = ["7", "9"].map(searches => ({ searches, ready: join(f.base, "ready." + searches) }))
  for (const one of contenders) one.run = child(f, contends(id), one.searches, one.ready, go, lock)
  t.after(() => { for (const one of contenders) one.run.kill("SIGKILL") })
  const stopped = contenders.map(one => exited(one.run))
  // Neither may publish before both hold revision 1 and have seen the one abandoned lock.
  await until(() => contenders.every(one => existsSync(one.ready)))
  for (const one of contenders) {
    assert.deepEqual(JSON.parse(readFileSync(one.ready, "utf8")), dead)
  }
  writeFileSync(go, "")
  const results = await Promise.all(stopped)
  assert.equal(results.filter(result => result.code === 0).length, 1)
  assert.match(results.find(result => result.code !== 0).stderr, /busy|Revision changed/)
  const { record } = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(record.revision, 2)
  assert.ok([7, 9].includes(record.spend.searches))
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("a writer that judged a dead holder never displaces the one that replaced it", async t => {
  const { f, home, id, lock, file } = privately(t)
  await abandon(t, f, id, home)
  const at = name => join(f.base, name)
  const late = child(f, judges(id), at("judged"), at("resume"))
  t.after(() => late.kill("SIGKILL"))
  const lateStopped = exited(late)
  await until(() => existsSync(at("judged")))
  const holder = child(f, holdsUntil(id), at("held"), at("release"))
  t.after(() => holder.kill("SIGKILL"))
  const holderStopped = exited(holder)
  // The holder recovers the same lock and waits inside it, just short of publishing.
  await until(() => existsSync(at("held")))
  const held = readdirSync(lock)
  assert.ok(held[0].startsWith(holder.pid + "-"))
  // The late writer now removes what it judged, which must not be the holder's lock.
  writeFileSync(at("resume"), "")
  const refused = await lateStopped
  assert.notEqual(refused.code, 0)
  assert.match(refused.stderr, /busy/)
  assert.deepEqual(readdirSync(lock), held)
  assert.match(f.run(["ask", id, "uniqueGamma"], 1).error, /busy/)
  writeFileSync(at("release"), "")
  const published = await holderStopped
  assert.equal(published.code, 0, published.stderr)
  const { record } = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(record.revision, 2)
  assert.equal(record.spend.searches, 7)
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("forget clears this investigation's leftovers, keeps other records and repeats safely", t => {
  const { f, home, id, file } = privately(t)
  const other = f.save().id
  const kept = other + ".json." + "e".repeat(32)
  for (const name of [id + ".json." + "c".repeat(32), kept]) {
    writeFileSync(join(home, name), "leftover", { mode: 0o600 })
  }
  mkdirSync(join(home, id + ".json.lock." + "d".repeat(32)), { mode: 0o700 })
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.deepEqual(leftovers(home, id), [])
  assert.equal(existsSync(file), false)
  assert.ok(existsSync(join(home, other + ".json")))
  assert.deepEqual(leftovers(home, other), [kept])
  // A killed save of an earlier version can leave a temporary file behind with no record at all.
  writeFileSync(join(home, id + ".json." + "f".repeat(32)), "leftover", { mode: 0o600 })
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.deepEqual(leftovers(home, id), [])
  assert.equal(f.run(["forget", id]).forgotten, true)
})

test("installed offline CLI restarts, reuses without discovery and withholds revoked references", t => {
  const f = setup(t)
  f.env.CONTEXT_SCOUT_HOME = join(f.base, ".context-scout")
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const npm = (...args) => execFileSync("npm", [...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"],
    { cwd: f.base, env: f.env, encoding: "utf8" })
  const [{ filename }] = JSON.parse(npm("pack", root, "--json"))
  npm("install", "--prefix", f.base, join(f.base, filename))
  const trip = guard(f)
  const run = (...args) => JSON.parse(execFileSync(join(f.base, "node_modules/.bin/context-scout"), [...args, "--json"],
    { cwd: f.repo, env: trip.env, encoding: "utf8", timeout: 5000 }))
  run("scout", "--task", "uniqueAlpha")
  assert.ok(!existsSync(join(f.base, ".context-scout")))
  const saved = run("scout", "--task", "uniqueAlpha", "--save")
  for (const detail of ["briefing", "sources", "audit"]) {
    const view = run("show", saved.id, "--detail", detail)
    assert.deepEqual(view.sources, saved.sources)
    assert.equal(view.counts.scanned, 0)
    assert.equal(view.spend.externalCalls, 0)
    assert.deepEqual(view.gaps, saved.gaps)
  }
  const refreshed = run("refresh", saved.id)
  assert.equal(refreshed.revision, saved.revision)
  assert.equal(refreshed.counts.scanned, 0)
  assert.equal(run("ask", saved.id, "uniqueAlpha").spend.searches, 1)
  trip.verify()
  f.git("rm", "--cached", "-q", "src/one.js")
  assert.doesNotMatch(JSON.stringify(run("show", saved.id, "--detail", "audit")), /one\.js|privateBody/)
  assert.equal(run("forget", saved.id).forgotten, true)
})

test("cancel before publish retains prior revision, expiration and exhausted allowance fail closed", async t => {
  const f = setup(t)
  const { id } = f.save()
  const home = join(f.base, ".context-scout")
  const previous = process.env.CONTEXT_SCOUT_HOME
  process.env.CONTEXT_SCOUT_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.CONTEXT_SCOUT_HOME
    else process.env.CONTEXT_SCOUT_HOME = previous
  })
  const context = await checkout(f.repo, budget(5000))
  const storage = store(context, id)
  const record = storage.load()
  const path = join(home, id + ".json")
  const before = readFileSync(path)
  record.revision++
  assert.throws(() => storage.save(record, AbortSignal.abort()), /cancelled/)
  assert.deepEqual(readFileSync(path), before)
  record.spend.searches = 16
  storage.save(record)
  f.run(["ask", id, "uniqueBeta"], 1)
  assert.equal(f.run(["show", id]).revision, 2)
  record.revision++
  record.expiresAt = 1
  storage.save(record)
  f.run(["show", id], 2)
  chmodSync(home, 0o755)
  f.run(["forget", id], 2)
  chmodSync(home, 0o700)
  f.run(["forget", id])
})
