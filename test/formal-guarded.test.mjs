import { it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { machineDraft } from "../src/brain_train/formal/machine.mjs"
import { runFormal } from "../src/brain_train/formal/index.mjs"
import { jar, jarHash } from "../src/brain_train/formal/model.mjs"
import { hash } from "../src/brain_train/formal/storage.mjs"

const publish = {
  schemaVersion: 2,
  actors: ["author", "publisher"],
  variables: { approved: [false, true], sent: [false, true], archived: [false, true] },
  initial: { approved: false, sent: false, archived: false },
  actions: [
    { id: "approve", actor: "author", when: { sent: false }, set: { approved: true } },
    { id: "publish", actor: "publisher", when: { approved: true }, set: { sent: true } },
    { id: "archive", actor: "author", when: { sent: true }, set: { archived: true } },
  ],
  rules: [
    {
      id: "Approval",
      action: "publish",
      forbidden: { sent: true, approved: false },
      fault: { approved: false },
      observation: "Only publish approved versions",
    },
    {
      id: "Retention",
      action: "archive",
      forbidden: { archived: true, sent: false },
      fault: { sent: false },
      observation: "Keep a publication receipt",
    },
  ],
  assumptions: ["Atomic operations"],
  bounds: "One document and two actors",
  exclusions: ["Delivery progress"],
}

it("derives reachable states and rule-specific shortest examples without input syntax in TLA", () => {
  const draft = machineDraft(publish)
  assert.equal(draft.expectedStates, 4)
  assert.deepEqual(draft.adapter[1].witness, ["approve", "publish", "archive"])
  assert.equal(draft.adapter[0].expected.sent, true)
  assert.equal(draft.adapter[0].counterexample.approved, false)
  assert.doesNotMatch(draft.model, /publisher|approved|Retention/)
  assert.deepEqual(machineDraft(JSON.parse(JSON.stringify(publish))), draft)
})

it("models independent interleavings, typed values and retry self-loops", () => {
  const machine = {
    ...publish,
    variables: { used: [0, 1, 2], flag: ["0", 0] },
    initial: { used: 0, flag: "0" },
    actions: [
      { id: "consume", actor: "author", when: { used: 0 }, set: { used: 1 } },
      { id: "retry", actor: "author", when: { used: 1 }, set: { used: 1 } },
      { id: "flip", actor: "publisher", when: {}, set: { flag: 0 } },
    ],
    rules: [
      { id: "Once", action: "retry", forbidden: { used: 2 }, fault: { used: 2 }, observation: "No duplicate" },
    ],
  }
  assert.equal(machineDraft(machine).expectedStates, 4)
  assert.deepEqual(machineDraft(machine).adapter[0].witness, ["consume", "retry"])
})

it("accepts 32 domain values and rejects the 33rd with a complete initial state", () => {
  const machine = (length) => ({
    ...publish,
    variables: { ...publish.variables, sequence: Array.from({ length }, (_, i) => i) },
    initial: { ...publish.initial, sequence: 0 },
  })
  assert.equal(machineDraft(machine(32)).expectedStates, 4)
  assert.throws(() => machineDraft(machine(33)), /Invalid finite domain/)
})

it("accepts 32 distinct actors and rejects the 33rd", () => {
  const actors = [...publish.actors, ...Array.from({ length: 30 }, (_, i) => "observer" + i)]
  assert.equal(machineDraft({ ...publish, actors }).expectedStates, 4)
  assert.throws(() => machineDraft({ ...publish, actors: [...actors, "extra"] }), /bounded/)
})

it("rejects mixed domain objects, unsafe numbers and strings over 256 units", () => {
  const machine = (value) => ({
    ...publish,
    variables: { ...publish.variables, label: [value] },
    initial: { ...publish.initial, label: value },
  })
  assert.equal(machineDraft(machine("x".repeat(256))).expectedStates, 4)
  for (const value of ["x".repeat(257), "", null, {}, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => machineDraft(machine(value)), /Invalid finite domain/)
})

it("refuses conflicting, unsafe, unbounded, vacuous or misspelled input", () => {
  const bad = (part) => assert.throws(() => machineDraft({ ...publish, ...part }))
  bad({ conflicts: ["ambiguous"] })
  bad({ progress: true })
  bad({ initial: { sent: false } })
  bad({ actors: ["author"] })
  bad({ actions: [{ ...publish.actions[0], unless: { sent: true } }, ...publish.actions.slice(1)] })
  bad({
    actions: [
      ...publish.actions,
      { id: "dead", actor: "author", when: { archived: true, sent: false }, set: { sent: true } },
    ],
  })
  for (const part of [
    { fault: { approved: true } },
    { forbidden: { sent: true } },
    { fault: { approved: "false" } },
    { fault: { typo: false } },
    { action: "unknown" },
  ]) {
    bad({ rules: [{ ...publish.rules[0], ...part }] })
  }
})

function rejects(name, part, message) {
  it(name, () => assert.throws(() => machineDraft({ ...publish, ...part }), message))
}

// M1. The missing actor case did not cover duplicates.
rejects("M1 duplicate actor", { actors: [...publish.actors, "author"] }, /bounded/)
// M5. A conflict failed before missing bounds mattered.
rejects("M5 missing bounds", { bounds: undefined }, /bounded/)
// M6. Every fixture supplied assumptions.
rejects("M6 missing assumptions", { assumptions: undefined }, /bounded/)
// M7. Every fixture listed exclusions.
rejects("M7 missing exclusions", { exclusions: undefined }, /bounded/)
// M8. Adding a new variable without an initial value masked its duplicate domain.
rejects(
  "M8 duplicate domain",
  { variables: { ...publish.variables, sent: [false, true, true] } },
  /Invalid finite domain/,
)
// M10. The previous action error was an unreachable guard.
rejects("M10 duplicate action", { actions: [...publish.actions, { ...publish.actions[0] }] }, /Invalid action/)
const [approval, retention] = publish.rules
// M11. Two valid rules can have the same label.
rejects("M11 duplicate rule", { rules: [approval, { ...retention, id: approval.id }] }, /Invalid safety rule/)
// M12. The observation was present even in invalid examples.
rejects(
  "M12 missing observation",
  { rules: [{ ...approval, observation: undefined }, retention] },
  /Invalid safety rule/,
)

const make = (variableCount, actionCount, ruleCount) => {
  const names = Array.from({ length: variableCount }, (_, i) => "flag" + i)
  const input = {
    ...publish,
    variables: Object.fromEntries(names.map((k) => [k, [false, true]])),
    initial: Object.fromEntries(names.map((k) => [k, false])),
    actions: Array.from({ length: actionCount }, (_, i) => ({
      id: "step" + i,
      actor: "author",
      when: {},
      set: { flag0: false },
    })),
    rules: Array.from({ length: ruleCount }, (_, i) => ({
      id: "protect" + i,
      action: "step" + i,
      observation: "Remains unset",
      forbidden: { [names[i]]: true },
      fault: { [names[i]]: true },
    })),
  }
  return machineDraft(input)
}
it("accepts exactly 16 variables, 64 actions and 12 independent rules", () => {
  assert.equal(make(16, 64, 12).controls.length, 12)
})
// M2. Extra variables previously lacked initial values.
it("M2 rejects 17 variables", () => {
  assert.throws(() => make(17, 64, 12), /bounded/)
})
// M3. Extra actions must all be reachable.
it("M3 rejects 65 actions", () => {
  assert.throws(() => make(16, 65, 12), /bounded/)
})
// M4. Repeated controls can also fail the isolation check.
it("M4 rejects 13 independent rules", () => {
  assert.throws(() => make(16, 64, 13), /bounded/)
})

// M15. Single-rule failures did not exercise overlap.
it("M15 requires a fault that violates only its intended invariant", () => {
  const [first, second] = publish.rules
  const overlapping = { ...second, forbidden: { archived: true, approved: false }, fault: { approved: false } }
  // After archive, clearing approval violates both retention and approval.
  assert.throws(
    () => machineDraft({ ...publish, rules: [first, overlapping] }),
    /No isolated negative control for Retention/,
  )
})

// M13. A 512-state machine failed at either cutoff.
it("M13 refuses state explosion without dropping actions or shrinking bounds", () => {
  const variables = {},
    initial = {},
    actions = []
  for (let i = 0; i < 8; i++) {
    const bit = "bit" + i
    variables[bit] = [false, true]
    initial[bit] = false
    actions.push({ id: "flip" + i, actor: "author", when: {}, set: { [bit]: true } })
  }
  const input = {
    ...publish,
    variables,
    initial,
    actions,
    rules: [
      {
        id: "Never",
        action: "flip0",
        forbidden: { bit0: true, bit1: true },
        fault: { bit1: true },
        observation: "test",
      },
    ],
  }
  assert.throws(() => machineDraft(input), /Reachable forbidden state/)
  variables.invalid = [false, true]
  initial.invalid = false
  input.rules[0].forbidden = input.rules[0].fault = { invalid: true }
  assert.equal(machineDraft(input).expectedStates, 256)
  // Add one terminal state from the all-zero initial state.
  variables.done = [false, true]
  initial.done = false
  for (const action of actions) action.when = { done: false }
  actions.push({ id: "finish", actor: "author", when: { ...initial }, set: { done: true } })
  assert.throws(() => machineDraft(input), /256 reachable/)
})

it("compiles only the confirmed Markdown block and checks both real mutants", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "guarded-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  git("init", "-q")
  const block = ["```btrain-machine", JSON.stringify(publish), "```"].join("\n")
  await fs.writeFile(
    path.join(root, "rules.md"),
    ["# Publish", "Only after approval.", block, "# Other", block, block].join("\n"),
  )
  git("add", "rules.md")
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "rules")
  const head = git("rev-parse", "HEAD")
  const call = (command, opts = {}) =>
    runFormal({
      root,
      config: {},
      command,
      options: { lane: "a", contract: "Publish", head, ...opts },
      actor: "writer",
      lane: { owner: "writer", status: "in-progress", task: "publish" },
    })
  await call("init", { mode: "advisory", apply: true })
  const intent = { action: "model", source: "rules.md", machine: "@source" }
  await assert.rejects(call("decide", { ...intent, heading: "Other" }), /exactly one/)
  await call("decide", { ...intent, heading: "Publish" })
  const out = await call("draft")
  const saved = JSON.parse(await fs.readFile(out.draft, "utf8"))
  await assert.rejects(call("draft"), /already staged/)
  assert.equal(await fs.readFile(out.draft + ".tla", "utf8"), saved.bundle.model)
  assert.match(saved.bundle.model, /Pinned-hash:/)
  assert.equal(saved.bundle.mapping.schemaVersion, 2)
  assert.equal(saved.bundle.expectedStates, 4)
  if (
    !(await fs.readFile(jar()).then(
      (bytes) => hash(bytes) === jarHash,
      () => false,
    )) ||
    saved.model.status === "policy_blocked"
  ) {
    assert.equal(out.status, "review")
    t.skip("Real TLC controls unavailable: " + saved.model.status + " (check the pinned jar and sandbox)")
    return
  }
  assert.equal(out.status, "candidate")
  assert.equal(saved.model.status, "pass")
  assert.equal(Number(saved.model.distinct), 4)
  t.diagnostic(`TLC pass: ${saved.model.distinct} distinct states, depth ${saved.model.depth}`)
  for (const control of saved.controls) {
    assert.equal(control.status, "counterexample")
    assert.ok(control.witness.length)
    t.diagnostic(`TLC mutant: ${control.invariant} violated, ${control.witness.length} witness steps`)
  }
  assert.deepEqual(
    saved.controls.map((c) => c.invariant),
    ["Safety0", "Safety1"],
  )
})
