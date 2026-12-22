import test from "node:test"
import assert from "node:assert/strict"
import { managed, reviewFields } from "./lane.mjs"

// The same gate checks run in both repositories, so any difference is a leak.
function gates(x) {
  const line = out => [out.code, out.text.split("\n").find(row => row.includes("✖")) ?? ""]
  const update = ["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude", "--no-dispatch"]
  const resolve = actor => x.btrain(["handoff", "resolve", "--lane", "a", "--summary", "Done", "--actor", actor], { BTRAIN_AGENT: actor })
  x.write("src/delivery.js", "export function retryDelivery() { return 2 }\n")
  return [
    x.btrain(["handoff", "claim", "--lane", "a", "--task", "Other", "--owner", "claude", "--reviewer", "codex", "--files", "docs/"]),
    x.btrain(["context", "attach", "f".repeat(32), "--lane", "a"]),
    x.btrain(["context", "recheck", "--lane", "a", "--failed", "src/delivery.js"]),
    x.btrain(["review", "context", "--lane", "a", "--local"]),
    x.btrain([...update, ...reviewFields], { BTRAIN_AGENT: "gemini" }),
    x.btrain([...update, ...reviewFields]), resolve("claude"),
    x.btrain(["handoff", "--lane", "a"], { BTRAIN_AGENT: "codex" }), resolve("codex"),
  ].map(line)
}

test("disabling the feature mid-run restores the previous behavior and every gate", t => {
  const x = managed(t, { features: "context_scout,slack" })
  const plain = managed(t, { features: "slack" })
  for (const repo of [x, plain]) repo.claim()
  const { id } = x.save()
  x.ok(["context", "attach", id, "--lane", "a", "--task", x.task])
  x.ok(["handoff", "update", "--lane", "a", "--actor", "claude", ...reviewFields])
  plain.ok(["handoff", "update", "--lane", "a", "--actor", "claude", ...reviewFields])
  assert.match(x.handoff(), /\[scout\]/)

  const queued = x.slackEntries()
  x.ok(["features", "disable", "context_scout"])
  assert.deepEqual(x.slackEntries(), queued, "disabling queues nothing")
  x.ok(["handoff", "update", "--lane", "a", "--actor", "claude", "--next", "Continue"])
  assert.match(x.handoff(), /\[scout\]/, "an update to another field leaves the review text alone")
  x.ok(["handoff", "update", "--lane", "a", "--actor", "claude", "--gap", "Manual gap"])
  assert.doesNotMatch(x.handoff(), /\[scout\]/, "references that can no longer refresh are dropped")
  for (const text of ["Manual preflight", "Manual gap", "Manual why", "Manual ask"]) assert.match(x.handoff(), new RegExp(text))

  const contextEvents = () => x.log().filter(event => event.type.startsWith("context-")).length
  const before = contextEvents()
  const rolledBack = gates(x)
  assert.deepEqual(rolledBack, gates(plain))
  // Handoff by the owner, pickup and verdict by the peer. Everything else is refused.
  assert.deepEqual(rolledBack.map(([code]) => code === 0), [false, false, false, false, false, true, false, true, true])
  assert.equal(contextEvents(), before, "nothing was attached or replayed")
  assert.equal(x.scout("show", id, "--json").code, 0, "the private investigation still opens")
})

test("enabling again rereads the existing receipt and replays nothing", t => {
  const x = managed(t)
  x.claim()
  x.ok(["context", "attach", x.save().id, "--lane", "a", "--task", x.task])
  x.ok(["features", "disable", "context_scout"])
  assert.notEqual(x.local().code, 0)
  x.write("src/delivery.js", "export function retryDelivery() { return 2 }\n")
  const unfilled = x.btrain(["handoff", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude", "--no-dispatch"])
  assert.notEqual(unfilled.code, 0, "required review fields still apply")
  const events = x.log().length
  x.ok(["features", "enable", "context_scout"])
  const { json } = x.local()
  assert.equal(json.receipts.length, 1)
  assert.ok(!json.receipts[0].sources.some(source => source.path === "src/delivery.js"), "changed while off, so still rechecked")
  assert.equal(x.log().length, events)
})
