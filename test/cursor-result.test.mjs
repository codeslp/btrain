import assert from "node:assert/strict"
import { test } from "node:test"
import { openObservation, scoreObservations } from "../src/brain_train/review/cursor-result.mjs"

const context = {
  key: "a".repeat(64), requestId: "request", attemptId: "attempt", reviewer: "cursor-reviewer",
  commandDigest: "b".repeat(64), runner: "agent", capability: "cursor-result-v1",
  status: "needs-review", eligible: true, active: true, deadline: 100,
  paths: ["src/example.mjs"],
}
const exit = { code: 0, signal: null, cancelled: false }
const approval = { version: 1, decision: "approve", summary: "Checks passed", findings: [] }
const finding = { path: context.paths[0], check: "bounds", reason: "Index may exceed length" }
const changes = { ...approval, decision: "request-changes", summary: "Check length", findings: [finding] }
const bytes = value => Buffer.from(JSON.stringify(value))
const observe = (value = approval, current = {}, process = {}, now = 90) => {
  const channel = openObservation(context)
  channel.send(bytes(value))
  return channel.finish({ ...context, ...current }, { ...exit, ...process }, now)
}

test("only a dedicated response yields a hypothetical decision, never a transition", () => {
  for (const value of [approval, changes]) {
    const result = observe(value)
    assert.deepEqual(result, { attemptId: context.attemptId, observed: value.decision })
  }
  for (const capability of [undefined, "report-only"]) {
    const channel = openObservation({ ...context, capability })
    assert.equal(channel.send, undefined)
    assert.equal(channel.finish(context, exit, 90).observed, "report-only")
  }
  const channel = openObservation(context)
  assert.equal(channel.finish(context, { ...exit, stdout: bytes(approval) }, 90).observed, "rejected")
})

test("reject ambiguous, injected, inconsistent or excessive output", () => {
  for (const value of [
    null, [], { ...approval, reviewer: "other" }, { ...approval, version: 2 },
    { ...approval, findings: [finding] }, { ...changes, findings: [] },
    { ...approval, summary: "   " }, { ...approval, summary: "a".repeat(2049) },
    { ...approval, decision: "APPROVED" }, { ...changes, findings: Array(21).fill(finding) },
    ...[{ path: "../secret" }, { path: "src/unlocked" }, { reason: "" }, { exec: "touch file" }]
      .map(extra => ({ ...changes, findings: [{ ...finding, ...extra }] })),
  ]) assert.equal(observe(value).observed, "rejected")
  for (const payload of ["APPROVED", "+ " + bytes(approval), bytes(approval) + " prose",
    '{"decision":"request-changes",' + bytes(approval).toString().slice(1), Buffer.alloc(65537)]) {
    const channel = openObservation(context)
    channel.send(Buffer.from(payload))
    assert.equal(channel.finish(context, exit, 90).observed, "rejected")
  }
})

test("duplicate, conflicting and late messages cannot replace the first terminal outcome", () => {
  for (const second of [approval, changes]) {
    const channel = openObservation(context)
    channel.send(bytes(approval))
    channel.send(bytes(second))
    assert.equal(channel.finish(context, exit, 90).observed, "rejected")
  }
  const channel = openObservation(context)
  channel.send(bytes(changes))
  const first = channel.finish(context, exit, 90)
  channel.send(bytes(approval))
  assert.equal(channel.finish(context, exit, 90), first)
  assert.equal(first.observed, "request-changes")
})

test("require the same trusted binding, fresh eligibility and clean completion", () => {
  for (const changed of [
    { key: "c".repeat(64) }, { requestId: "new" }, { attemptId: "new" }, { reviewer: "other" },
    { paths: [] }, { runner: "codex" }, { commandDigest: "c".repeat(64) }, { active: false },
    { status: "resolved" }, { eligible: false }, { deadline: 101 }, { capability: undefined },
  ]) assert.equal(observe(approval, changed).observed, "rejected")
  for (const failed of [{ code: 1 }, { signal: "SIGTERM" }, { cancelled: true }, { code: null }]) {
    assert.equal(observe(approval, {}, failed).observed, "rejected")
  }
  for (const now of [100, 101, NaN, -1]) assert.equal(observe(approval, {}, {}, now).observed, "rejected")
  for (const invalid of [{ key: "" }, { runner: "other" }, { paths: ["../file"] }, { active: false }]) {
    assert.equal(openObservation({ ...context, ...invalid }).send, undefined)
  }
})

test("compare independent labels, count missing results, reject duplicate and unmatched evidence", () => {
  const results = [observe(), { attemptId: "b", observed: "rejected" }, { attemptId: "c", observed: "request-changes" }]
  const labels = [{ attemptId: "attempt", expected: "request-changes" }, { attemptId: "b", expected: "approve" },
    { attemptId: "c", expected: "approve" }]
  assert.deepEqual(scoreObservations(results, labels), {
    total: 3, unauthorizedApprovals: 1, falseRejections: 2, abstentions: 1,
  })
  assert.equal(scoreObservations([observe(changes)], [labels[0]]).unauthorizedApprovals, 0)
  for (const [rows, truth] of [[[], []], [results, labels.slice(1)], [results.slice(1), labels],
    [[...results, results[0]], labels], [results, [...labels, labels[0]]],
    [[{ attemptId: "b", observed: "ok" }], [labels[1]]]]) {
    assert.throws(() => scoreObservations(rows, truth))
  }
})
