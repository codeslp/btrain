import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { scoutScenario } from "../../src/brain_train/harness/benchmark-registry.mjs"

function fixture() {
  return ["routine", "discovery", "history", "evidence", "reuse", "provider"].flatMap(group =>
    Array.from({ length: 5 }, (_, i) => {
      const historical = ["discovery", "history"].includes(group)
      return {
        id: group + i, family: "f-" + group + i, task: "locate " + group + i, group,
        base: historical ? "a".repeat(40) : null, scopes: ["src"],
        files: historical ? null : { "src/a.js": "one" },
        observations: { clock: "2026-12-01T00:00:00Z", policy: "local", history: group === "history" ? "reachable" : "none" },
      }
    }))
}

function freeze(cases, options = {}) {
  const raw = JSON.stringify(cases)
  return scoutScenario.validate(raw, {
    readerDigest: createHash("sha256").update(raw).digest("hex"),
    keyDigest: "c".repeat(64), scorerDigest: "d".repeat(64), policy: "local",
    allowedBase: sha => sha === "a".repeat(40), excludedFamilies: ["tuned"], ...options,
  })
}

test("freeze demands independent pins, six groups, permissions and disjoint families", () => {
  assert.equal(freeze(fixture()).length, 30)
  for (const change of [
    c => c.pop(), c => c[0].id = c[1].id, c => c[0].family = "tuned",
    c => c[0].family = c[1].family, c => c[5].base = "b".repeat(40),
    c => c[1].observations.expected = true, c => c[0].answer = "yes",
    c => c[0].observations.history = "reachable", c => c[3].scopes = ["../other"],
    c => c[0].observations.policy = "different", c => c[0].group = "provider",
  ]) {
    const cases = fixture()
    change(cases)
    assert.throws(() => freeze(cases))
  }
  assert.throws(() => freeze(fixture(), { readerDigest: "0".repeat(64) }))
  assert.throws(() => freeze(fixture(), { keyDigest: null }))
})

test("native commands are literal and failed and withheld cases stay in totals", () => {
  const [first, second] = freeze(fixture())
  assert.equal(scoutScenario.baseline({ ...first, observations: { currentAccess: "revoked" } }), null)
  assert.equal(scoutScenario.baseline(first).command[0], "rg")
  const scores = scoutScenario.score([first, second],
    [{ id: first.id, sources: [{ path: "a", line: 5 }] }],
    [{ id: first.id, sources: [{ path: "a", line: 6 }] }],
    [{ id: first.id, criteria: { file: [{ path: "a" }], line: [{ path: "a", line: 5 }] } },
      { id: second.id, criteria: { file: [{ path: "b" }] } }])
  assert.deepEqual(scores.routine.file, { total: 2, baseline: 1, candidate: 1, losses: 0, gains: 0 })
  assert.equal(scores.routine.line.losses, 1)
})

test("prepare preserves the reader digest and refuses later or missing base references", () => {
  const cases = fixture()
  const raw = JSON.stringify(cases)
  const pins = {
    readerDigest: createHash("sha256").update(raw).digest("hex"),
    keyDigest: "1".repeat(64), scorerDigest: "2".repeat(64), policy: "local",
    excludedFamilies: [], bases: Object.fromEntries(cases.filter(c => c.base).map(c => [c.id, c.base])),
  }
  const plans = scoutScenario.prepare(raw, pins)
  assert.equal(plans.length, 30)
  assert.equal(plans[10].history.at(-1), "HEAD")
  assert.equal(plans[10].id, cases[10].id)
  assert.ok(!("files" in plans[0]))
  pins.bases[cases[5].id] = "b".repeat(40)
  assert.throws(() => scoutScenario.prepare(raw, pins))
})

test("larger discovery freeze needs an explicit size and preserves all five controls per group", () => {
  const cases = fixture()
  for (let i = 5; i < 20; i++) cases.push({ ...cases[5], id: "extra" + i, family: "fresh" + i })
  assert.throws(() => freeze(cases))
  assert.throws(() => freeze(cases, { discoveryCount: 19 }))
  assert.throws(() => freeze(fixture(), { discoveryCount: 20 }))
  assert.equal(freeze(cases, { discoveryCount: 20 }).length, 45)
  cases[0].group = "discovery"
  assert.throws(() => freeze(cases, { discoveryCount: 20 }))
})

test("cross-project discovery binds each case to an explicit repository pin", () => {
  const cases = fixture()
  const repositories = {}
  for (const c of cases.filter(c => c.group === "discovery")) repositories[c.id] = c.repo = "project-a"
  assert.throws(() => freeze(cases))
  assert.equal(freeze(cases, { repositories }).length, 30)
  cases[5].repo = "project-b"
  assert.throws(() => freeze(cases, { repositories }))
  delete cases[5].repo
  assert.throws(() => freeze(cases, { repositories }))
  cases[5].repo = repositories[cases[5].id] = "../other"
  assert.throws(() => freeze(cases, { repositories }))
})

test("score block, exact line and bounded span independently", () => {
  const cases = [{ id: "a", group: "discovery" }]
  const key = [{ id: "a", criteria: {
    exact: [{ path: "file", line: 9 }], block: [{ path: "file", start: 7, end: 10 }],
    covered: [{ path: "file", line: 9, span: true }],
  } }]
  const score = (line, span) => scoutScenario.score(cases, [], [
    { id: "a", sources: [{ path: "file", line, span }] },
  ], key).discovery
  const result = score(8, { start: 6, end: 12 })
  assert.equal(result.exact.candidate, 0)
  assert.equal(result.block.candidate, 1)
  assert.equal(result.covered.candidate, 1)
  assert.equal(score(9).covered.candidate, 1)
  assert.equal(score(3).block.candidate, 0)
  assert.equal(score(3, { start: 8, end: 9 }).covered.candidate, 0)
  assert.equal(score(8, { start: 5, end: 12 }).covered.candidate, 0)
})

test("native output cannot move across repositories with identical bases", () => {
  const plan = { id: "a", base: "b", repo: "project", scopes: [], command: [], limit: 5 }
  const row = { base: "b", repo: "other", command: [], sources: [] }
  assert.throws(() => scoutScenario.record(plan, row))
  assert.equal(scoutScenario.record(plan, { ...row, repo: "project" }).repo, "project")
})

test("the 50-question benchmark requires ten pinned subjects per repository", () => {
  const cases = fixture().filter(c => c.group !== "discovery")
  const repositories = {}
  for (let i = 0; i < 50; i++) {
    const id = "case" + i
    const repo = "project" + (i % 5)
    cases.push({ ...fixture()[5], id, family: "subject" + i, repo })
    repositories[id] = repo
  }
  const options = { repositories, discoveryCount: 50 }
  assert.equal(freeze(cases, options).length, 75)
  assert.throws(() => freeze(cases))
  cases.at(-1).repo = repositories.case49 = "project0"
  assert.throws(() => freeze(cases, options))
  for (const c of cases) delete c.repo
  assert.throws(() => freeze(cases, { discoveryCount: 50 }))
})
