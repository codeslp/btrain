// Spec 026 T29. Offline doubles only. Synthetic inputs and labels follow
// Pronto f3ff4ba, specs/001-knowledge-base-studio/qualifier-case.json v1.
import test from "node:test"
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"

const question = "What delivery estimate does this schedule support for phase one?"
const page1 = "Delivery estimate | 14 weeks *"
const inputs = ["* Applies to phase one only.", "* Applies to phase two only."].map(page2 =>
  Object.freeze({ question, page1, page2 }))

// A region retriever joins the marker to a region on the next page.
function regionObserved({ question, page1, page2 }) {
  const [, value, marker] = /\| (.+) (\*)$/.exec(page1)
  const phase = question.match(/phase \w+/)[0]
  if (!page2.startsWith(marker + " ") || !page2.includes(phase + " only.")) {
    return { decision: "abstain", value: null, requiredPages: [2] }
  }
  return { decision: "answer", value, requiredPages: [1, 2] }
}

// A table reader resolves a scoped cell before projecting its value.
function tableObserved({ question, page1, page2 }) {
  const [column, cell] = page1.split(" | ")
  const [key, ...words] = page2.split(" ")
  const qualifier = words.join(" ").match(/^Applies to (.+) only\.$/)?.[1]
  const applicable = cell.endsWith(" " + key) && question.includes(column.toLowerCase()) &&
    question.endsWith("for " + qualifier + "?")
  return applicable
    ? { decision: "answer", value: cell.slice(0, -key.length).trim(), requiredPages: [1, 2] }
    : { decision: "abstain", value: null, requiredPages: [2] }
}

const expected = [
  { decision: "answer", value: "14 weeks", requiredPages: [1, 2] },
  { decision: "abstain", value: null, requiredPages: [2] },
]
const misses = results => results.flatMap((actual, i) => isDeepStrictEqual(actual, expected[i]) ? [] : [i])

for (const adapter of [regionObserved, tableObserved]) {
  test(adapter.name + " distinguishes the footnotes and detects lost scope", () => {
    const observed = inputs.map(input => adapter(input))
    const broken = inputs.map(input => adapter({ ...input, page2: "" }))
    assert.deepEqual(misses(observed), [])
    assert.deepEqual(misses(broken), [0])
    // A changed target flips the decision without flipping the input order.
    const reversed = inputs.map(input => adapter({ ...input, question: question.replace("one", "two") }))
    assert.deepEqual(reversed, [...expected].reverse())
  })
}

test("constant answer and constant abstention each lose exactly one case", () => {
  assert.deepEqual(misses(inputs.map(() => ({ decision: "answer", value: "14 weeks", requiredPages: [1, 2] }))), [1])
  assert.deepEqual(misses(inputs.map(() => ({ decision: "abstain", value: null, requiredPages: [2] }))), [0])
})

// In-memory publication model. The only recipient is a test-local inbox.
// No provider, network, real lesson store or live authorization is involved.
function rehearsal(enabled = false) {
  const nominations = new Set()
  const inbox = new Map()
  const receipts = new Set()
  const stopped = []
  const reviews = new Set()
  const grants = new Set()
  const binding = draft => JSON.stringify([draft.id, draft.content, draft.destination, draft.expires, draft.corrects])
  function nominate(id) {
    if (enabled) nominations.add(id)
  }
  function review(draft, actor) {
    if (!enabled || actor !== "independent" || !nominations.has(draft.id)) return false
    reviews.add(binding(draft))
    return true
  }
  function authorize(draft, actor, allow) {
    const key = binding(draft)
    if (!enabled || actor !== "owner" || !reviews.has(key)) return false
    if (allow === true) grants.add(key)
    else grants.delete(key)
    return grants.has(key)
  }
  function deliver(draft, now, interrupt = false) {
    if (!enabled) return
    const key = binding(draft)
    if (!reviews.has(key)) return stopped.push("review")
    if (!grants.has(key)) return stopped.push("sharing")
    if (draft.expires <= now) return stopped.push("expired")
    if (draft.corrects && !receipts.has(draft.corrects)) return stopped.push("missing-original")
    if (!inbox.has(key)) inbox.set(key, { content: draft.content, destination: draft.destination })
    if (interrupt) return stopped.push("acknowledgment")
    receipts.add(key)
    return key
  }
  return { nominations, inbox, receipts, stopped, nominate, review, authorize, deliver }
}

const draft = Object.freeze({ id: "fixture", content: "Preserve the qualifier", destination: "offline", expires: 20 })

test("disabled rehearsal creates no record or delivery", () => {
  const run = rehearsal()
  run.nominate(draft.id)
  run.review(draft, "independent")
  run.authorize(draft, "owner", true)
  run.deliver(draft, 10)
  assert.equal(run.nominations.size + run.receipts.size + run.inbox.size + run.stopped.length, 0)
})

test("independent review, exact grants, retry and correction stay local", () => {
  const run = rehearsal(true)
  const local = { ...draft, privateNote: "private-marker" }
  run.nominate(local.id)
  run.nominate(local.id)
  assert.equal(run.nominations.size, 1)
  assert.equal(run.review(local, "writer"), false)
  assert.equal(run.authorize(local, "owner", true), false)
  run.deliver(local, 1)
  assert.ok(run.review(local, "independent"))
  assert.equal(run.authorize(local, "owner", false), false)
  run.deliver(local, 1)
  assert.ok(run.authorize(local, "owner", true))
  run.deliver({ ...local, content: "Changed" }, 1)
  run.deliver({ ...local, destination: "different" }, 1)
  assert.deepEqual(run.stopped, ["review", "sharing", "review", "review"])
  assert.equal(run.inbox.size, 0)
  run.deliver(local, 2, true)
  assert.equal(run.inbox.size, 1)
  assert.equal(run.receipts.size, 0)
  const original = run.deliver(local, 3)
  assert.equal(run.deliver(local, 4), original)
  assert.equal(run.inbox.size, 1)
  assert.equal(run.receipts.size, 1)
  const correction = { ...local, content: "Preserve the phase qualifier", corrects: original }
  assert.equal(run.authorize(correction, "owner", true), false)
  assert.ok(run.review(correction, "independent"))
  run.deliver(correction, 5)
  assert.equal(run.stopped.at(-1), "sharing")
  assert.equal(run.inbox.size, 1)
  assert.ok(run.authorize(correction, "owner", true))
  assert.notEqual(run.deliver(correction, 6), original)
  assert.equal(run.inbox.size, 2)
  assert.equal(run.receipts.size, 2)
  assert.ok(!JSON.stringify([inputs, [...run.inbox], [...run.receipts], run.stopped]).includes(local.privateNote))
})

test("expiry and revocation block retries even after an independent review", () => {
  const run = rehearsal(true)
  run.nominate(draft.id)
  assert.ok(run.review(draft, "independent"))
  assert.ok(run.authorize(draft, "owner", true))
  assert.equal(run.authorize(draft, "owner", false), false)
  run.deliver(draft, 19)
  assert.ok(run.authorize(draft, "owner", true))
  run.deliver(draft, 20)
  assert.deepEqual(run.stopped, ["sharing", "expired"])
  assert.equal(run.inbox.size + run.receipts.size, 0)
})
