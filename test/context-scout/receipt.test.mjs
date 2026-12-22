import test from "node:test"
import assert from "node:assert/strict"
import { claimOf, mergeLines, receiptLines, receiptSections, receiptsFor, sameAgent } from "../../src/brain_train/context/receipt.mjs"
import { inspect, withReceipt } from "../../src/brain_train/context/lifecycle.mjs"
import { digest } from "../../src/context_scout/identity.mjs"
import { fixture } from "./repo.mjs"
import { claimRefusal } from "../../src/brain_train/context/claim.mjs"

const receipt = (claim, revision, extra) => ({ type: "context-attached", details: { receipt: { schema: 1, claim, revision, investigation: "i", sources: [], ...extra } } })

test("receipt text stays on one line and replaces only earlier receipt lines", () => {
  const lines = mergeLines(["- Mine", "- [scout] old", "- [ ] Fill this in before handoff", "- About [scout] itself"], ["a\n\nRemaining gaps:\n- forged"])
  assert.deepEqual(lines, ["- Mine", "- [ ] Fill this in before handoff", "- About [scout] itself", "- [scout] a Remaining gaps: - forged"])
})

test("long receipts are shortened with the count and the route to the rest", () => {
  const { gapLines } = receiptLines({ receipts: [], revisit: [], spend: { searches: 0 }, gaps: Array.from({ length: 9 }, (_, i) => "g" + i) })
  assert.equal(gapLines.length, 7)
  assert.match(gapLines[6], /3 more.*--local/)
  const empty = receiptLines({ receipts: [], revisit: [], gaps: [], spend: { searches: 0 } })
  assert.deepEqual(Object.keys(empty), receiptSections, "rollback clears every section that carries receipt lines")
})

test("only the current claim's newest revision and later failures apply", () => {
  const claims = [{ type: "claim", recordedAt: "1" }, { type: "claim", recordedAt: "2" }]
  assert.notEqual(claimOf(claims.slice(0, 1)), claimOf(claims))
  assert.equal(claimOf([]), "")
  const failed = (claim, path) => ({ type: "context-failed", details: { claim, paths: [path] } })
  const events = [receipt("old", 9), receipt("now", 1), failed("now", "a"), receipt("now", 2), failed("old", "b"), failed("now", "c")]
  const [current, ...rest] = receiptsFor(events, "now")
  assert.deepEqual([current.revision, current.failed, rest.length], [2, ["c"], 0])
})

test("agent names compare without case and an empty owner matches nobody", () => {
  assert.equal(sameAgent("Claude", "claude"), true)
  assert.equal(sameAgent("", ""), false)
  assert.equal(sameAgent(undefined, "undefined"), false)
})

test("claim refusal covers duplicates by key, busy lanes and missing files", () => {
  const lanes = [{ _laneId: "a", status: "in-progress", task: "Fix  Retry", taskKey: "k", owner: "claude" }, { _laneId: "b", status: "idle" }]
  const ask = claim => claimRefusal(lanes, { files: ["src/"], isActive: s => s === "in-progress", ...claim })?.message
  assert.match(ask({ lane: "b", task: "fix retry" }), /already active in lane a/)
  assert.match(ask({ lane: "b", task: "Other", taskKey: "k" }), /already active/)
  assert.match(ask({ lane: "a", task: "Other" }), /Lane a is already/)
  assert.match(ask({ lane: "b", task: "Other", files: [] }), /--files/)
  assert.equal(ask({ lane: "b", task: "Other" }), undefined)
  assert.equal(ask({ task: "Other" }), undefined)
})

test("an expired receipt is withheld and only an owner update refreshes lane lines", async t => {
  const f = fixture(t, { "a.js": "one\n" })
  const claim = { type: "claim" }
  const now = Date.now()
  const events = [claim, receipt(claimOf([claim]), 1, { owner: "claude", scope: [], files: ["."], gaps: [], question: "Why?", expiresAt: now + 60_000,
    spend: { searches: 1, bytes: 2, externalCalls: 0 }, sources: [{ id: "a", path: "a.js", line: 1, kind: "source", keys: ["k"], hash: digest(Buffer.from("one\n")) }] })]
  const lane = { owner: "Claude", status: "in-progress", lockedFiles: ["a.js"] }
  assert.equal((await inspect(f.repo, { lane, events, now })).receipts[0].sources.length, 1)
  const late = await inspect(f.repo, { lane, events, now: now + 60_000 })
  assert.deepEqual([late.receipts, late.gaps], [[], ["Receipt withheld · expired"]])
  const update = extra => withReceipt({ repoRoot: f.repo, config: { features: { context_scout: true } }, actor: "claude", lane, text: "",
    parse: () => ({ gapLines: ["- Mine"] }), build: sections => JSON.stringify(sections), readEvents: async () => events, ...extra })
  assert.match(await update(), /Verify the lead at a.js:1/)
  for (const skip of [{ actor: "codex" }, { config: {} }, { lane: { ...lane, status: "resolved" } }, { readEvents: async () => [claim] }]) assert.equal(await update(skip), "")
  assert.match(await update({ repoRoot: f.base + "/missing" }), /Mine.*could not be rechecked/)
})

test("a receipt from another version is withheld with a gap instead of failing", async t => {
  const f = fixture(t, { "a.js": "one\n" })
  const claim = { type: "claim" }, key = claimOf([claim])
  const valid = { owner: "claude", scope: [], files: ["."], gaps: [], expiresAt: Date.now() + 60_000, spend: { searches: 1 } }
  const lane = { owner: "claude", status: "in-progress", lockedFiles: [] }
  for (const broken of [{ schema: 2 }, { schema: undefined }, { spend: undefined }, { sources: undefined }, { gaps: null }, { files: "a" }, { scope: undefined }, { sources: [{ path: "a.js" }] },
    { sources: [{ keys: [] }] }, { sources: [{ path: 5, keys: [] }] }, { expiresAt: undefined }, { expiresAt: null }, { expiresAt: "later" }]) {
    const view = await inspect(f.repo, { lane, events: [claim, receipt(key, 1, { ...valid, ...broken })] })
    assert.deepEqual([view.receipts, view.gaps], [[], ["Receipt withheld · unsupported format"]], JSON.stringify(broken))
  }
  const failure = { type: "context-failed", details: { claim: key } }
  assert.equal((await inspect(f.repo, { lane, events: [claim, receipt(key, 1, valid), failure] })).receipts.length, 1)
})
