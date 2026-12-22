import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { dispatch } from "../../src/brain_train/context/dispatch.mjs"
import { report, redundantCalls, simulated } from "../../src/brain_train/harness/scout-score.mjs"
import { simulation } from "../../src/brain_train/harness/scout-simulation.mjs"
import { answer, day, hour, minute, provider, start } from "./provider.mjs"

const quota = resetAt => ({ availability: "quota", resetAt })

test("a quota pauses every project on the account until its stated reset", async t => {
  const x = await provider(t)
  x.reply = () => quota(start + 6 * hour)
  assert.equal((await x.ask("q")).reason, "quota")
  for (const at of [1, 5]) {
    x.at = start + at * hour
    const other = await x.ask("other", { scope: x.scope({ project: "two", investigation: "b" }) })
    assert.deepEqual([other.reason, other.next], ["quota", new Date(start + 6 * hour).toISOString()])
  }
  assert.equal(x.calls.length, 1)
  assert.equal(x.status().service, "quota")
})

test("after the reset one request tests recovery, and a new refusal pauses again", async t => {
  const x = await provider(t)
  x.reply = () => quota(start + hour)
  await x.ask("q")
  x.at = start + hour
  x.reply = () => quota()
  const together = await Promise.all(["a", "b", "c"].map(investigation => x.ask("q", { scope: x.scope({ investigation }) })))
  assert.deepEqual([together.map(result => result.reason), x.calls.length], [["quota", "quota", "quota"], 2])
  x.at += hour - 1
  await x.ask("q")
  assert.equal(x.calls.length, 2, "without a stated reset the cooldown applies")
  x.at += 1
  x.reply = () => answer
  assert.equal((await x.ask("q")).status, "ok")
  assert.equal((await x.ask("next", { scope: x.scope({ investigation: "d" }) })).status, "ok")
  assert.equal(x.status().service, "available")
})

test("a recovery attempt that dies still uses up its window", async t => {
  const x = await provider(t)
  x.reply = () => quota(start + hour)
  await x.ask("q")
  x.at = start + hour
  let finish
  const lost = x.ask("q", { send: () => new Promise(done => { finish = () => done({ availability: "unknown" }) }) })
  while (!finish) await new Promise(setImmediate)
  x.at += 30 * minute
  assert.equal((await x.ask("q")).reason, "quota")
  x.at += 30 * minute
  x.reply = () => answer
  assert.equal((await x.ask("q")).status, "ok")
  finish()
  await lost
})

test("a refused request that was never sent gives the recovery back", async t => {
  const x = await provider(t)
  x.reply = () => quota(start + hour)
  await x.ask("q")
  x.at = start + hour
  const permitted = [true, false]
  assert.equal((await x.ask("q", { authorize: async () => permitted.shift() })).reason, "permission withdrawn")
  x.reply = () => answer
  assert.equal((await x.ask("q")).status, "ok")
})

test("a plan or login refusal waits for an owner, and each recheck allows one attempt", async t => {
  for (const reason of ["subscription", "authentication"]) {
    const x = await provider(t)
    x.reply = () => ({ availability: reason })
    await x.ask("q")
    x.at += 400 * day
    x.config.context_provider.monthly_calls = "100"
    assert.equal((await x.ask("q")).reason, reason, "neither time nor a new budget restores access")
    assert.equal(await x.recheck(), true)
    // Requests that arrive together, and one that never reports back.
    let finish
    const send = () => { x.calls.push("q"); return new Promise(done => { finish = () => done({ availability: "unknown" }) }) }
    const trial = x.ask("q", { send })
    while (!finish) await new Promise(setImmediate)
    x.at += day
    for (const investigation of ["b", "c"]) assert.equal((await x.ask("q", { scope: x.scope({ investigation }) })).reason, reason)
    finish()
    await trial
    assert.equal(x.calls.length, 2, reason)
    x.at += hour
    x.reply = () => answer
    await x.recheck()
    assert.equal((await x.ask("q", { scope: x.scope({ investigation: "d" }) })).status, "ok")
    assert.equal(await x.recheck(), false)
  }
})

test("an owner recheck cannot lift a quota", async t => {
  const x = await provider(t)
  x.reply = () => quota(start + 40 * day)
  await x.ask("q")
  assert.equal(await x.recheck(), false)
  x.at = Date.UTC(2027, 1, 2)
  assert.equal((await x.ask("q")).reason, "quota", "nor does a new month")
})

test("a login refusal covers every operation, a quota only its own", async t => {
  for (const [reason, expected] of [["authentication", "authentication"], ["quota", undefined]]) {
    const x = await provider(t, { operations: ["research", "search-code"] })
    x.reply = () => ({ availability: reason })
    await x.ask("q")
    x.reply = () => answer
    const [other] = await dispatch([{ operation: "search-code", query: "q" }], x.options())
    assert.equal(other.reason, expected)
  }
})

test("an unconfirmed failure backs off here and never pauses another project", async t => {
  for (const reason of ["outage", "timeout", "malformed", "unknown", "made up"]) {
    const x = await provider(t)
    x.reply = () => ({ availability: reason })
    await x.ask("q")
    assert.equal((await x.ask("q")).status, "gap")
    assert.equal(x.calls.length, 1, reason)
    x.reply = () => answer
    assert.equal((await x.ask("q", { scope: x.scope({ project: "two" }) })).status, "ok", reason)
  }
  const x = await provider(t)
  x.reply = () => ({ availability: "outage" })
  for (const wait of [1, 2, 4]) {
    await x.ask("q")
    const calls = x.calls.length
    x.at += wait * minute - 1
    await x.ask("q")
    assert.equal(x.calls.length, calls, wait + " minute backoff")
    x.at += 1
  }
})

test("a late answer to an earlier request does not lift a newer pause", async t => {
  const x = await provider(t)
  let finish
  const early = x.ask("early", { send: () => new Promise(done => { finish = () => done(answer) }) })
  while (!finish) await new Promise(setImmediate)
  x.at += 1000
  x.reply = () => quota(start + hour)
  await x.ask("late", { scope: x.scope({ investigation: "b" }) })
  finish()
  assert.equal((await early).status, "ok")
  assert.equal(x.status().service, "quota")
})

test("a disabled provider is never probed, also at a reset", async t => {
  const x = await provider(t)
  x.reply = () => quota(start + hour)
  await x.ask("q")
  x.config.context_provider.mode = "local"
  for (let i = 0; i < 31; i++) {
    x.at += day
    assert.deepEqual(await x.ask("q"), { status: "gap", reason: "disabled" })
  }
  assert.equal(x.calls.length, 1)
})

test("a missing program costs nothing and starts no pause", async t => {
  const x = await provider(t, { monthly_calls: "1" })
  x.reply = () => ({ availability: "missing-tool" })
  for (let i = 0; i < 3; i++) assert.equal((await x.ask("q")).reason, "missing-tool")
  assert.deepEqual([x.store.read().entries, x.status().remaining.monthlyCalls], [[], 1])
})

test("the five simulated cases pass and stay apart from local scores", async () => {
  const result = await simulation()
  assert.deepEqual([result.passed, result.total, result.simulated], [5, 5, true], JSON.stringify(result.cases))
  assert.deepEqual(result.redundant, { baseline: 12, candidate: 0, eliminated: 1 })
  assert.throws(() => report([], [], [], []), /five routine/)
})

test("scoring names a failed case, and no redundancy means no reduction", () => {
  const rows = ["a", "b", "c", "d", "e"].map(id => ({ id, outcomes: ["answered"], baseline: [], candidate: [] }))
  const key = rows.map(({ id }) => ({ id, outcomes: [id === "a" ? "quota" : "answered"], calls: id === "b" ? 1 : 0 }))
  const result = simulated(rows, key)
  assert.deepEqual([result.passed, result.redundant.eliminated, result.cases[0].outcomes, result.cases[1].calls], [3, null, false, false])
  assert.throws(() => simulated(rows.slice(1), key), /five simulated/)
  const call = (at, extra) => ({ at, key: "k", availability: "available", ...extra })
  assert.equal(redundantCalls([call(0), call(1), call(day + 2)]), 1)
  assert.equal(redundantCalls([call(0, { availability: "quota", resetAt: 5 }), call(4, { key: "j" }), call(6)]), 1)
  assert.equal(redundantCalls([call(0, { availability: "outage" }), call(1)]), 0)
})
