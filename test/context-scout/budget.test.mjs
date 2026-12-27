import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { ledger, ledgerBytes, providerPolicy } from "../../src/brain_train/context/budget.mjs"
import { dispatch } from "../../src/brain_train/context/dispatch.mjs"
import { answer, day, minute, provider, table } from "./provider.mjs"

const ask = (x, queries, extra) => Promise.all(queries.map(query => x.ask(query, extra)))
const reasons = results => results.map(result => result.reason ?? "ok")

test("unclear settings leave the provider off, and a missing ceiling means no calls", () => {
  assert.equal(providerPolicy({}).connected, false)
  assert.equal(providerPolicy({ context_provider: { mode: "local" } }).connected, false)
  for (const extra of [{ monthly_calls: "-1" }, { monthly_calls: "1e9" }, { max_charge: "free" }, { tier: "huge" }, { tier: "toString" }, { operations: "all" }, { withhold: "x" }, { cooldown_minutes: "0" }]) {
    assert.equal(providerPolicy(table(extra)).connected, false, JSON.stringify(extra))
  }
  assert.deepEqual([providerPolicy(table()).connected, providerPolicy({ context_provider: { mode: "connected" } }).monthlyCalls], [true, 0])
})

test("overlapping requests never pass the tier, monthly or spending limit", async t => {
  const tier = await provider(t)
  assert.equal(reasons(await ask(tier, ["a", "b", "c", "d", "e"])).filter(reason => reason === "ok").length, 3, "three rounds")
  const calls = await provider(t, { monthly_calls: "2" })
  const many = await Promise.all(["a", "b", "c", "d"].map(investigation => calls.ask("q", { scope: calls.scope({ investigation }) })))
  assert.deepEqual(reasons(many).sort(), ["monthly call limit", "monthly call limit", "ok", "ok"])
  const spend = await provider(t, { max_charge: "0.1", monthly_spend: "0.3" })
  const paid = await Promise.all(["a", "b", "c", "d", "e"].map(investigation => spend.ask("q", { scope: spend.scope({ investigation }) })))
  assert.deepEqual(reasons(paid).sort(), ["ok", "ok", "ok", "spending limit", "spending limit"])
  const one = await provider(t, { max_charge: "0.1", investigation_spend: "0.1" })
  assert.deepEqual(reasons(await ask(one, ["a", "b"])).sort(), ["ok", "spending limit"])
  assert.equal(await one.ask("c", { scope: one.scope({ investigation: "next" }) }).then(result => result.status), "ok")
  for (const x of [tier, calls, spend, one]) assert.equal(x.store.read().entries.length, x.calls.length)
})

test("a zero cap, an unbounded price and an earlier unknown cost all stay local", async t => {
  for (const [settings, reason] of [[{ monthly_calls: "0" }, "monthly call limit"], [{ tier: "none" }, "call limit"], [{ monthly_spend: "5" }, "cost cannot be bounded"],
    [{ investigation_spend: "5" }, "cost cannot be bounded"], [{ monthly_spend: "0", max_charge: "0.01" }, "spending limit"]]) {
    const x = await provider(t, settings)
    assert.deepEqual([(await x.ask("q")).reason, x.calls.length], [reason, 0])
  }
  const x = await provider(t)
  await x.ask("unpriced")
  Object.assign(x.config.context_provider, { max_charge: "0.01", monthly_spend: "5" })
  assert.equal((await x.ask("priced")).reason, "cost cannot be bounded")
})

test("the actual charge replaces the reservation, and an uncertain call keeps it", async t => {
  const x = await provider(t, { max_charge: "0.5", monthly_spend: "2" })
  x.reply = () => ({ ...answer, charge: 0.2 })
  await x.ask("a")
  x.reply = () => { throw new Error("connection lost") }
  assert.equal((await x.ask("b")).reason, "unknown")
  x.at += 2 * minute
  x.reply = () => ({ availability: "timeout", charge: 0 })
  await x.ask("b")
  assert.deepEqual(x.store.read().entries.map(({ charge, state }) => [charge, state]), [[200000, "settled"], [500000, "uncertain"], [500000, "uncertain"]])
  assert.equal(x.status().remaining.calls, 3, "failures and retries count")
})

test("an interruption after the reservation keeps its charge and allows a bounded retry", async t => {
  const x = await provider(t, { max_charge: "0.5", monthly_spend: "1" })
  let alive
  const lost = x.ask("q", { send: () => new Promise(done => { alive = done }) })
  while (!alive) await new Promise(setImmediate)
  assert.equal((await x.ask("q", { wait: async () => { x.at += minute } })).reason, "interrupted")
  assert.equal((await x.ask("q")).status, "ok")
  assert.equal((await x.ask("other")).reason, "spending limit", "both charges stay")
  const [first] = x.store.read().entries
  assert.deepEqual([first.state, first.outcome, first.charge], ["uncertain", "interrupted", 500000])
  alive(answer)
  await lost
  assert.equal(x.store.read().entries.length, 2)
})

test("the wait limit covers the whole investigation, and a pair waits once", async t => {
  const x = await provider(t, { tier: "targeted", operations: ["research", "query-issues", "search-messages"] })
  const pair = ["query-issues", "search-messages"].map(operation => ({ operation, query: "q" }))
  await dispatch(pair, x.options({ send: async () => { x.at += 4000; return answer } }))
  assert.ok(x.status().remaining.waitMs >= 15_000 - 8000)
  const slow = await provider(t, { tier: "targeted" })
  slow.reply = () => { slow.at += 15_000; return { availability: "timeout" } }
  await slow.ask("q")
  slow.at += day
  assert.equal((await slow.ask("q")).reason, "wait limit")
})

test("a new month restores calls, and a clock set back does not", async t => {
  const x = await provider(t, { monthly_calls: "1" })
  const next = n => x.ask("q", { scope: x.scope({ investigation: "i" + n }) })
  assert.equal((await next(1)).status, "ok")
  assert.equal((await next(2)).reason, "monthly call limit")
  x.at = Date.UTC(2027, 0, 31, 23, 59, 59)
  assert.equal((await next(3)).reason, "monthly call limit")
  x.at = Date.UTC(2027, 1, 1)
  assert.equal((await next(4)).status, "ok")
  x.at = Date.UTC(2027, 0, 20)
  assert.equal((await next(5)).reason, "monthly call limit")
  x.at = Date.UTC(2026, 11, 20)
  assert.equal((await next(6)).reason, "monthly call limit")
  assert.equal(x.calls.length, 2)
})

test("a lost, damaged or linked store closes access and is never rebuilt", async t => {
  for (const damage of [
    file => rmSync(file), file => writeFileSync(file, "{}"), file => writeFileSync(file, '{"state":{"schema":1,"entries":[]},"checksum":"x"}'),
    (file, dir) => { renameSync(file, join(dir, "elsewhere")); symlinkSync(join(dir, "elsewhere"), file) },
  ]) {
    const x = await provider(t), dir = join(x.dir, "store")
    damage(join(dir, "ledger.json"), x.dir)
    await assert.rejects(x.ask("q"), /accounting is unavailable/)
    assert.deepEqual(x.calls, [])
  }
  const x = await provider(t)
  await assert.rejects(x.store.create(), /accounting is unavailable/, "an existing store is never reset")
  await assert.rejects(ledger(join(x.dir, "none")).transact(() => {}), /accounting is unavailable/)
  assert.deepEqual(readdirSync(x.dir), ["store"])
})

// --- the ledger's own size ---------------------------------------------------

const sizeOf = x => statSync(join(x.dir, "store/ledger.json")).size
const large = (length, text = "x") => () => ({ ...answer, charge: 0.01, sources: [{ title: text.repeat(length), url: "https://example.invalid/1", sourceType: "doc" }] })
const month = at => new Date(at).toISOString().slice(0, 7)
// Entries without a result, as reserve() makes them.
const plain = (count, at, extra = {}) => Array.from({ length: count }, (_, i) => ({ id: `${month(at)}-${i}`, key: `k${i}`, project: "one", investigation: `old${i}`, round: 1, batch: `b${i}`,
  month: month(at), at, deadline: at + minute, waitMs: 10, charge: 10_000, state: "settled", outcome: "answered", ...extra }))

test("large results never make the ledger too large to read, and no charge is lost", async t => {
  const x = await provider(t, { monthly_calls: "100", max_charge: "0.5", monthly_spend: "50" })
  x.reply = large(400_000)
  const ask = n => x.ask("q", { scope: x.scope({ investigation: "i" + n }) })
  for (let n = 0; n < 30; n += 1) {
    x.at += minute
    assert.equal((await ask(n)).status, "ok")
    assert.ok(sizeOf(x) <= ledgerBytes, `${sizeOf(x)} bytes after ${n + 1} results`)
  }
  const { entries } = x.store.read()
  assert.deepEqual([entries.length, entries.reduce((total, entry) => total + entry.charge, 0)], [30, 300_000])
  const kept = entries.map(entry => Boolean(entry.result))
  assert.ok(kept.filter(Boolean).length > 10, "only as many as needed are dropped")
  assert.deepEqual(kept, [...kept].sort(), "the oldest go first")
  assert.equal((await ask(29)).shared, true)
  assert.equal((await ask(0)).shared, false, "a dropped result is a miss")
  assert.equal(x.store.read().entries.length, 31, "and its new call is charged too")
})

test("space is measured in bytes, and a result too large to keep still leaves its charge", async t => {
  const x = await provider(t, { max_charge: "0.5" }), maxBytes = 20_000
  const store = ledger(join(x.dir, "store"), { maxBytes })
  const ask = (query, extra) => x.ask(query, { store, scope: x.scope({ investigation: query }), ...extra })
  x.reply = large(5000, "\u00e9")
  await ask("a")
  await ask("b")
  assert.deepEqual(store.read().entries.map(entry => Boolean(entry.result)), [false, true], "two of these fit in characters, not in bytes")
  x.reply = large(30_000)
  assert.equal((await ask("c")).status, "ok", "the caller still gets the answer")
  assert.deepEqual(store.read().entries.map(({ result, charge, state }) => [Boolean(result), charge, state]), Array(3).fill([false, 10_000, "settled"]))
  assert.ok(sizeOf(x) <= maxBytes)
})

test("results go before any record, and old records still count for their investigation", async t => {
  const x = await provider(t), maxBytes = 30_000, store = ledger(join(x.dir, "store"), { maxBytes })
  const lastMonth = x.at - 31 * day
  await store.transact(state => {
    state.entries.push(...plain(10, lastMonth), ...plain(1, lastMonth, { id: "open", state: "reserved", deadline: x.at + day }), ...plain(1, lastMonth, { id: "unknown", state: "uncertain" }),
      ...plain(1, x.at - 2 * minute, { id: "older", result: { summary: "x".repeat(9000), sources: [] } }), ...plain(1, x.at - minute, { id: "newer", result: { summary: "x".repeat(9000), sources: [] } }))
  })
  x.reply = large(9000)
  await x.ask("q", { store })
  const { entries } = store.read()
  assert.equal(entries.length, 15, "no record is dropped")
  assert.deepEqual(entries.filter(entry => entry.result).map(entry => entry.id), ["newer", entries.at(-1).id])
  assert.equal(entries.find(entry => entry.id === "open").state, "reserved")
})

test("a ledger full of records refuses a new call before it is sent, and settles an open one", async t => {
  const x = await provider(t, { monthly_calls: "1000" }), maxBytes = 40_000, store = ledger(join(x.dir, "store"), { maxBytes })
  let finish
  const running = x.ask("open", { store, send: () => new Promise(done => { finish = () => done({ ...answer, charge: 0.02 }) }) })
  while (!finish) await new Promise(setImmediate)
  await store.transact(state => { state.entries.unshift(...plain(100, x.at)) })
  const file = join(x.dir, "store/ledger.json")
  let full, sent, refused
  for (let n = 0; n < 200 && !refused; n += 1) {
    full = readFileSync(file)
    sent = x.calls.length
    await x.ask("q", { store, scope: x.scope({ investigation: "i" + n }) }).catch(error => { refused = error })
  }
  assert.match(String(refused), /accounting is unavailable/)
  assert.ok(sent > 10, "calls went on until the ledger was full")
  assert.equal(x.calls.length, sent, "the refused request was not sent")
  assert.deepEqual(readFileSync(file), full, "and it changed nothing")
  finish()
  assert.equal((await running).status, "ok")
  const open = store.read().entries.find(entry => entry.investigation === "task")
  assert.deepEqual([open.state, open.charge], ["settled", 20_000])
  assert.ok(sizeOf(x) <= maxBytes)
})

test("a ledger that is already too large stays closed and is not changed", async t => {
  const x = await provider(t)
  await x.store.transact(state => { state.entries.push(...plain(100, x.at)) })
  const file = join(x.dir, "store/ledger.json"), before = readFileSync(file)
  await assert.rejects(ledger(join(x.dir, "store"), { maxBytes: before.length - 1 }).transact(() => {}), /accounting is unavailable/)
  assert.deepEqual(readFileSync(file), before)
})
