import test from "node:test"
import assert from "node:assert/strict"
import { adopt, eligibility, openExample, refresh } from "../../src/brain_train/context/adoption.mjs"

const example = { id: "mirrored-evidence", version: 1, trigger: "mirrored sources", body: "Count one origin once." }
const adoption = extra => adopt(example, { project: "a", approvedBy: "Owner A", publisher: "Pronto", offlineMs: 1000, now: 0, ...extra })
const says = (record, standing, at, extra) => refresh(record, { id: example.id, version: 1, standing, ...extra }, at)
const use = (now, connected = false) => ({ project: "a", trigger: example.trigger, connected, now })

test("a disputed, suspended or withdrawn case stops and names no replacement as adopted", () => {
  for (const standing of ["disputed", "suspended", "withdrawn"]) {
    const record = says(says(adoption(), "current", 100), standing, 200, { successor: 2 })
    assert.deepEqual(openExample(record, example, use(200, true)), { eligible: false, reason: standing, successor: 2 })
    assert.equal(record.version, 1)
    assert.equal(eligibility(record, { ...example, version: 2 }, use(200, true)).eligible, false)
  }
})

test("offline use is marked unconfirmed and ends at the approved expiry", () => {
  const record = says(adoption(), "current", 100)
  assert.deepEqual(eligibility(record, example, use(1099)), { eligible: true, status: "unconfirmed" })
  assert.equal(eligibility(record, example, use(1100)).reason, "offline allowance expired")
  assert.equal(eligibility(record, example, use(99)).reason, "offline allowance expired")
  assert.equal(eligibility(says(adoption({ offlineMs: null }), "current", 100), example, use(101)).reason, "no offline allowance")
  assert.equal(eligibility(adoption(), example, use(1)).reason, "status unconfirmed")
  for (const offlineMs of [0, -1, 1.5, Infinity, "1000"]) assert.throws(() => adoption({ offlineMs }), /whole milliseconds/)
})

test("a claimed connection without a fresh answer counts as offline", () => {
  const record = says(adoption(), "current", 100)
  assert.equal(eligibility(record, example, use(500, true)).status, "unconfirmed")
  assert.equal(eligibility(record, example, use(5000, true)).eligible, false)
})

test("reconnection rechecks, and a withdrawal is final", () => {
  const record = says(adoption(), "current", 100)
  assert.equal(eligibility(says(record, "current", 5000), example, use(5000, true)).status, "confirmed")
  const withdrawn = says(record, "withdrawn", 5000)
  assert.equal(eligibility(withdrawn, example, use(5000, true)).reason, "withdrawn")
  assert.equal(eligibility(says(withdrawn, "current", 6000), example, use(6000, true)).reason, "withdrawn")
})

test("a saved view opens nothing after the case is withdrawn", () => {
  const view = { ...example }, record = says(adoption(), "current", 100)
  assert.ok(openExample(record, view, use(200)).pointer)
  assert.equal(openExample(says(record, "withdrawn", 300), view, use(300)).pointer, undefined)
})
