import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { join } from "node:path"
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync,
  writeFileSync } from "node:fs"
import { hostname } from "node:os"
import { fileURLToPath } from "node:url"
import { guard } from "./guards.mjs"
import { setup } from "./continuity.mjs"
import { store } from "../../src/context_scout/store.mjs"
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
  import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
` + opens(id) + `
  const [,, searches, ready, go, lock] = process.argv
  writeFileSync(ready, JSON.stringify({ text: readFileSync(lock, "utf8"),
    age: Date.now() - statSync(lock).mtimeMs }))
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
// A writer that judges the lock and then waits, both before and after the first move it makes
// on the lock file, so that the holder can take the lock over in between and a third writer
// can try the moment after. The waits sit in the file calls themselves, patched before the
// store is loaded, because the judgement and the move are only microseconds apart.
const judges = id => `
  import { createRequire, syncBuiltinESMExports } from "node:module"
  const fs = createRequire(process.argv[1] + "/package.json")("fs")
  const { existsSync, writeFileSync } = fs
` + naps + `
  const [,, lock, judged, acted, resume, go] = process.argv
  let stage = 0
  // The private folder is reached by its real path, so the lock is recognized by its name.
  const isLock = argument => typeof argument === "string" && argument.endsWith("/" + lock)
  for (const name of ["linkSync", "renameSync", "unlinkSync", "rmSync"]) {
    const real = fs[name]
    fs[name] = (...args) => {
      if (stage === 0 && isLock(args[0])) { stage = 1; writeFileSync(judged, name); awaits(resume) }
      const result = real(...args)
      if (stage === 1) { stage = 2; writeFileSync(acted, name); awaits(go) }
      return result
    }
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
  await until(() => leftovers(home, id).length === 1)
  const held = JSON.parse(readFileSync(lock, "utf8"))
  assert.equal(held.pid, holder.pid)
  assert.equal(held.host, hostname())
  assert.match(f.run(["ask", id, "uniqueBeta"], 1).error, /busy/)
  assert.deepEqual(JSON.parse(readFileSync(lock, "utf8")), held)
  holder.kill("SIGKILL")
  await stopped
  assert.ok(existsSync(lock))
  assert.equal(f.run(["ask", id, "uniqueBeta"]).revision, 2)
  assert.equal(f.run(["refresh", id]).revision, 2)
  assert.equal(leftovers(home, id).length, 1)
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("an old lock is taken over, a running or linked one is not", t => {
  const { f, home, id, lock, file } = privately(t)
  writeFileSync(lock, "", { mode: 0o600 })
  assert.match(f.run(["ask", id, "uniqueBeta"], 1).error, /busy/)
  // A living process on this host keeps its lock however old the file is.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), nonce: "a".repeat(32) }), { mode: 0o600 })
  utimesSync(lock, stale(), stale())
  assert.match(f.run(["ask", id, "uniqueBeta"], 1).error, /busy/)
  // Another host is only judged by age.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: "elsewhere", nonce: "a".repeat(32) }), { mode: 0o600 })
  assert.match(f.run(["ask", id, "uniqueBeta"], 1).error, /busy/)
  utimesSync(lock, stale(), stale())
  assert.equal(f.run(["ask", id, "uniqueBeta"]).revision, 2)
  assert.equal(existsSync(lock), false)
  symlinkSync(file, lock)
  assert.match(f.run(["forget", id], 2).error, /unavailable or invalid/)
  assert.ok(existsSync(file))
  rmSync(lock)
  // An empty lock left by a killed process is taken over once it is old enough.
  writeFileSync(lock, "", { mode: 0o600 })
  utimesSync(lock, stale(), stale())
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("two contenders for one abandoned lock publish a single revision", async t => {
  const { f, home, id, lock, file } = privately(t)
  writeFileSync(lock, "", { mode: 0o600 })
  utimesSync(lock, stale(), stale())
  const go = join(f.base, "release")
  const contenders = ["7", "9"].map(searches => ({ searches, ready: join(f.base, "ready." + searches) }))
  for (const one of contenders) one.run = child(f, contends(id), one.searches, one.ready, go, lock)
  t.after(() => { for (const one of contenders) one.run.kill("SIGKILL") })
  const stopped = contenders.map(one => exited(one.run))
  // Neither may publish before both hold revision 1 and have seen the one abandoned lock.
  await until(() => contenders.every(one => existsSync(one.ready)))
  for (const one of contenders) {
    const seen = JSON.parse(readFileSync(one.ready, "utf8"))
    assert.equal(seen.text, "")
    assert.ok(seen.age > 10 * 60 * 1000)
  }
  writeFileSync(go, "")
  const results = await Promise.all(stopped)
  assert.equal(results.filter(result => result.code === 0).length, 1)
  assert.match(results.find(result => result.code !== 0).stderr, /busy|Revision changed/)
  const { record } = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(record.revision, 2)
  assert.ok([7, 9].includes(record.spend.searches))
  // The loser leaves the lock it moved aside exactly where it found it.
  assert.equal(existsSync(lock), false)
  assert.deepEqual(leftovers(home, id), [])
})

test("a writer that judged a stale lock never displaces the holder that replaced it", async t => {
  const { f, home, id, lock, file } = privately(t)
  writeFileSync(lock, "", { mode: 0o600 })
  utimesSync(lock, stale(), stale())
  const at = name => join(f.base, name)
  const late = child(f, judges(id), id + ".json.lock", at("judged"), at("acted"), at("resume"), at("go"))
  t.after(() => late.kill("SIGKILL"))
  const lateStopped = exited(late)
  // The late writer has judged the abandoned lock and has not yet touched it.
  await until(() => existsSync(at("judged")))
  const holder = child(f, holdsUntil(id), at("held"), at("release"))
  t.after(() => holder.kill("SIGKILL"))
  const holderStopped = exited(holder)
  // The holder recovers the same lock and waits inside it, just short of publishing.
  await until(() => existsSync(at("held")))
  const held = readFileSync(lock, "utf8")
  assert.equal(JSON.parse(held).pid, holder.pid)
  writeFileSync(at("resume"), "")
  // The late writer has now made its single move on the lock, which must leave it in place.
  await until(() => existsSync(at("acted")))
  assert.ok(existsSync(lock), "the late writer took the holder's lock away")
  assert.equal(readFileSync(lock, "utf8"), held)
  // A third writer finds the holder, not an opening left by the late one.
  assert.match(f.run(["ask", id, "uniqueGamma"], 1).error, /busy/)
  writeFileSync(at("go"), "")
  const abandonedAttempt = await lateStopped
  assert.notEqual(abandonedAttempt.code, 0)
  assert.match(abandonedAttempt.stderr, /busy/)
  assert.equal(readFileSync(lock, "utf8"), held)
  writeFileSync(at("release"), "")
  const published = await holderStopped
  assert.equal(published.code, 0, published.stderr)
  // Only the holder published, and its revision 2 is the one that survived.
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
  for (const name of [id + ".json." + "c".repeat(32), id + ".json.lock." + "d".repeat(32), kept]) {
    writeFileSync(join(home, name), "leftover", { mode: 0o600 })
  }
  assert.equal(f.run(["forget", id]).forgotten, true)
  assert.deepEqual(leftovers(home, id), [])
  assert.equal(existsSync(file), false)
  assert.ok(existsSync(join(home, other + ".json")))
  assert.deepEqual(leftovers(home, other), [kept])
  // A killed save can leave a temporary file behind with no record at all.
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
