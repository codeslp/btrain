// Spec 029 part A: the run ledger (T008-T012).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { readCharter } from "../src/brain_train/factory/charter.mjs"
import { appendEvent, foldEvents, readLedger, reservations, runStarted } from "../src/brain_train/factory/ledger.mjs"

const HEAD = (n) => String(n).repeat(40)
const feature = (id, extra = {}) => ({ id, repo: "example", files: [`src/${id}`], slices: 2, builder: "claude", dependsOn: [], ...extra })
const start = (extra = {}) => ({
  type: "run-started", digest: "d".repeat(64), startedAt: "2026-01-10T12:00:00.000Z", permissions: ["allow.same_lab_review"],
  limits: { workers: 2, check_runs: 1, slices_per_feature: 3, fix_rounds: 2 }, features: [feature("one"), feature("two")], ...extra,
})
const plan = (kind, job, extra = {}) => ({ type: "job-planned", job, kind, feature: "one", slice: 1, attempt: 1, head: HEAD(1),
  ...(kind === "review" ? { reviewer: "codex-reviewer", tier: "other-lab", unavailable: [] } : {}), ...extra })
const ended = (job, extra) => ({ type: "job-ended", job, ...extra })
const check = (job, passed, extra = {}) => ({ type: "check-recorded", job, feature: "one", head: HEAD(2), passed, evidence: "jobs/x", ...extra })
const verdict = (job, decision, extra = {}) => ({ type: "verdict-recorded", job, feature: "one", head: HEAD(2), reviewer: "codex-reviewer", tier: "other-lab", lane: "a", decision, ...extra })
const built = (n = 1, from = 1, to = 2) => [plan("build", `b${n}`, { slice: n, head: HEAD(from) }), ended(`b${n}`, { outcome: "completed", head: HEAD(to) })]
const slice = (n, head, extra = {}) => [
  ...built(n, head - 1, head),
  plan("check", `c${n}`, { slice: n, head: HEAD(head) }), check(`c${n}`, true, { head: HEAD(head) }),
  plan("review", `r${n}`, { slice: n, head: HEAD(head), tier: extra.tier ?? "other-lab" }), verdict(`r${n}`, "approved", { head: HEAD(head), ...extra }),
]
const fold = (...events) => foldEvents(events.flat(Infinity).map((event, i) => ({ seq: i + 1, at: new Date(1e12 + i).toISOString(), ...event })))
const one = (...events) => fold(start(), ...events).features.one

const temp = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-ledger-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

describe("the event log", () => {
  it("starts from a real charter", () => {
    const startedAt = Date.parse("2026-01-10T12:00:00Z")
    const charter = readCharter(`version = 1
expires = "2026-01-12T12:00:00Z"
confirmed_by = "Owner"
[repos.app]
path = "/work/app"
base = "main"
builder = "claude"
reviewers = ["codex-reviewer"]
push = true
checks = [["npm", "test"]]
[[features]]
id = "one"
repo = "app"
goal = "Do it"
files = ["./src//one/"]
exclude = []
acceptance = ["Works"]
slices = ["Only"]`, { startedAt })
    const state = fold(runStarted(charter, { digest: "d".repeat(64), startedAt }))
    assert.deepEqual(state.permissions, ["repos.app.push"])
    const { repo, files, slices, builder, state: stage } = state.features.one
    assert.deepEqual({ repo, files, slices, builder, stage }, { repo: "app", files: ["src/one"], slices: 1, builder: "claude", stage: "queued" })
  })

  it("rebuilds state from events and drops a cut-off last write", async (t) => {
    const dir = await temp(t)
    const now = () => 1e12
    await appendEvent(dir, start(), { now })
    await appendEvent(dir, plan("build", "b1"), { now })
    const file = path.join(dir, "events.jsonl")
    await fs.appendFile(file, '{"seq":3,"type":"job-en')
    assert.equal((await readLedger(dir)).features.one.state, "building")
    await appendEvent(dir, ended("b1", { outcome: "completed", head: HEAD(2) }), { now })
    const state = await readLedger(dir)
    assert.equal(state.features.one.state, "checking")
    assert.equal(state.seq, 3)
    assert.equal((await fs.readFile(file, "utf8")).trim().split("\n").length, 3)
  })

  it("stops on damage before the last line", async (t) => {
    const dir = await temp(t)
    await appendEvent(dir, start())
    await appendEvent(dir, plan("build", "b1"))
    const file = path.join(dir, "events.jsonl")
    const lines = (await fs.readFile(file, "utf8")).split("\n")
    await fs.writeFile(file, ["{bad", ...lines.slice(1)].join("\n"))
    await assert.rejects(readLedger(dir), /line 1/)
    await fs.writeFile(file, [lines[0], lines[0], ""].join("\n"))
    await assert.rejects(readLedger(dir), /line 2/)
    await fs.writeFile(file, "{bad}\n")
    await assert.rejects(readLedger(dir), /line 1/)
  })

  it("gives simultaneous writers distinct places and allows only one job", async (t) => {
    const dir = await temp(t)
    await appendEvent(dir, start())
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => appendEvent(dir, plan("build", "b1"))))
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1)
    await Promise.all(["one", "two"].map((id) => appendEvent(dir, { type: "action-refused", feature: id, action: "merge", reason: "not permitted" })))
    assert.equal((await readLedger(dir)).seq, 4)
  })

  it("does not write an event that is not allowed", async (t) => {
    const dir = await temp(t)
    await assert.rejects(appendEvent(dir, plan("build", "b1")), /run-started/)
    await appendEvent(dir, start())
    await assert.rejects(appendEvent(dir, start()), /already started/)
    await assert.rejects(appendEvent(dir, { type: "surprise" }), /surprise/)
    assert.equal((await readLedger(dir)).seq, 1)
  })
})

describe("feature states", () => {
  it("moves through build, check and review to the owner", () => {
    assert.equal(one().state, "queued")
    assert.equal(one(plan("build", "b1")).state, "building")
    assert.equal(one(built()).state, "checking")
    const done = one(slice(1, 2))
    assert.equal(done.state, "building")
    assert.equal(done.slice, 2)
    const finished = [slice(1, 2), slice(2, 3)]
    assert.equal(one(...finished).state, "finishing")
    assert.equal(one(...finished, { type: "feature-ready", feature: "one", head: HEAD(3) }).state, "ready")
  })

  it("pauses after the slice limit and continues on the owner's word", () => {
    const begin = start({ limits: { workers: 2, check_runs: 1, slices_per_feature: 1, fix_rounds: 2 } })
    const ready = [begin, slice(1, 2), { type: "feature-ready", feature: "one", head: HEAD(2) }]
    assert.equal(fold(...ready).features.one.state, "ready")
    const more = fold(...ready, { type: "owner-decision", feature: "one", decision: "continue" }).features.one
    assert.equal(more.state, "building")
    assert.equal(more.slice, 2)
    assert.throws(() => fold(start(), slice(1, 2), slice(2, 3), { type: "feature-ready", feature: "one", head: HEAD(3) },
      { type: "owner-decision", feature: "one", decision: "continue" }), /no slice/)
  })

  it("stops fixes when the checks keep failing, and never because a reviewer keeps finding problems", () => {
    const failed = (n, head) => [plan("check", `c${n}`, { head: HEAD(head) }), check(`c${n}`, false, { head: HEAD(head) })]
    const fix = (n, head) => [plan("fix", `f${n}`, { head: HEAD(head) }), ended(`f${n}`, { outcome: "completed", head: HEAD(head + 1) })]
    assert.equal(one(built(), failed(1, 2)).state, "fixing")
    const twice = [built(), failed(1, 2), fix(1, 2), failed(2, 3), fix(2, 3)]
    assert.equal(one(...twice).fixRounds, 2)
    assert.throws(() => one(...twice, failed(3, 4), plan("fix", "f3", { head: HEAD(4) })), /checks failed 3 times/)
    const refused = (n) => [plan("check", `c${n}`, { head: HEAD(n + 1) }), check(`c${n}`, true, { head: HEAD(n + 1) }), plan("review", `r${n}`, { head: HEAD(n + 1) }), verdict(`r${n}`, "changes-requested", { head: HEAD(n + 1) }), fix(n, n + 1)]
    const long = one(built(), ...[1, 2, 3, 4, 5, 6].map(refused))
    assert.deepEqual([long.fixRounds, long.state], [6, "checking"])
    const reviewed = [built(), plan("check", "c1", { head: HEAD(2) }), check("c1", true), plan("review", "r1", { head: HEAD(2) }), verdict("r1", "changes-requested")]
    assert.equal(one(...reviewed).state, "fixing")
  })

  it("does not spend a retry on a usage limit, lost connection or sign-out", () => {
    const fail = (n, failure) => [plan("build", `b${n}`, { attempt: n }), ended(`b${n}`, { outcome: "failed", failure })]
    assert.equal(one(fail(1, "quota"), fail(2, "connection"), fail(3, "auth")).retries, 0)
    assert.equal(one(fail(1, "crashed"), fail(2, "stalled")).retries, 2)
    assert.equal(one(fail(1, "crashed"), plan("build", "b2", { attempt: 2 }), ended("b2", { outcome: "completed", head: HEAD(2) })).retries, 0)
    assert.throws(() => one(fail(1, "tired")), /tired/)
  })

  it("resumes from the last commit of a crashed builder", () => {
    const crash = [plan("build", "b1"), ended("b1", { outcome: "failed", failure: "crashed", head: HEAD(2) })]
    const retry = plan("build", "b2", { attempt: 2, head: HEAD(2) })
    assert.equal(one(...crash).head, HEAD(2))
    // The crash can come after the last commit of the slice.
    assert.equal(one(...crash, retry, ended("b2", { outcome: "completed", head: HEAD(2) })).state, "checking")
    const park = { type: "feature-parked", feature: "one", reason: "retries", question: "Go on?", tried: "Two runs", suggestedDefault: "Yes" }
    const go = { type: "owner-decision", feature: "one", decision: "continue" }
    assert.equal(one(...crash, park, go, retry, ended("b2", { outcome: "completed", head: HEAD(2) })).state, "checking")
    assert.throws(() => one(plan("build", "b1"), ended("b1", { outcome: "failed", failure: "crashed", head: "x" })), /commit/)
  })

  it("accepts a result only for the current commit and the job that produced it", () => {
    const checking = [built(), plan("check", "c1", { head: HEAD(2) })]
    assert.throws(() => one(...checking, check("c1", true, { head: HEAD(3) })), /commit/)
    assert.throws(() => one(built(), check("c9", true)), /c9/)
    assert.throws(() => one(plan("build", "b1"), ended("b1", { outcome: "completed", head: HEAD(1) })), /new commit/)
    assert.throws(() => one(plan("build", "b1"), ended("b1", { outcome: "completed" })), /commit/)
    assert.throws(() => one(built(), plan("review", "r1", { head: HEAD(2) })), /checking/)
    assert.throws(() => one(built(), plan("check", "c1", { head: HEAD(1) })), /commit/)
    assert.throws(() => one(plan("build", "b1"), plan("build", "b2")), /b1/)
    assert.throws(() => one(built(), plan("check", "b1", { head: HEAD(2) })), /already/)
    assert.throws(() => one(...checking, ended("c1", { outcome: "completed", head: HEAD(3) })), /check-recorded/)
  })

  it("refuses the author as reviewer and lists every same-lab approval as debt", () => {
    const review = [built(), plan("check", "c1", { head: HEAD(2) }), check("c1", true), plan("review", "r1", { head: HEAD(2) })]
    assert.throws(() => one(...review, verdict("r1", "approved", { reviewer: "Claude" })), /author/)
    const other = review.pop()
    assert.throws(() => one(...review, { ...other, reviewer: "Claude" }), /author/)
    assert.throws(() => one(...review, { ...other, unavailable: ["codex-reviewer"] }, verdict("r1", "approved")), /not available/)
    review.push({ ...other, reviewer: "claude-reviewer", tier: "same-lab" })
    assert.throws(() => one(...review, verdict("r1", "approved")), /tier/)
    const same = verdict("r1", "approved", { reviewer: "claude-reviewer", tier: "same-lab" })
    assert.throws(() => fold(start({ permissions: [] }), ...review), /charter/)
    const state = fold(start(), ...review, same)
    assert.deepEqual(state.permissionsUsed.map((use) => [use.action, use.digest, use.feature]), [["same-lab-review", "d".repeat(64), "one"]])
    assert.deepEqual(state.debt.map((d) => [d.feature, d.head, d.paidBy]), [["one", HEAD(2), null]])
    const debtJob = plan("debt", "d1", { head: HEAD(2), reviewer: "codex-reviewer", tier: "other-lab", unavailable: [] })
    const paid = { type: "debt-paid", job: "d1", feature: "one", head: HEAD(2), reviewer: "codex-reviewer", tier: "other-lab", decision: "approved" }
    assert.equal(fold(start(), ...review, same, debtJob, paid).debt[0].paidBy, "codex-reviewer")
    assert.throws(() => fold(start(), ...review, same, debtJob, { ...paid, reviewer: "claude-reviewer" }), /same reviewer/)
    assert.throws(() => fold(start(), ...review, same, debtJob, { ...paid, reviewer: "claude" }), /author/)
    assert.throws(() => fold(start(), ...review, same, debtJob, { ...paid, tier: "same-lab" }), /another lab/)
    assert.throws(() => fold(start(), ...review, same, debtJob, { ...paid, decision: undefined }), /decision/)
    assert.throws(() => fold(start(), ...review, debtJob, paid), /debt/)
  })

  it("accepts a recovered verdict only from an earlier failed review of the same commit", () => {
    const again = (extra = {}) => plan("review", "r2", { head: HEAD(2), attempt: 2, reviewer: "claude-reviewer", tier: "same-lab", unavailable: ["codex-reviewer"], ...extra })
    const events = [built(), plan("check", "c1", { head: HEAD(2) }), check("c1", true), plan("review", "r1", { head: HEAD(2) }), ended("r1", { outcome: "failed", failure: "crashed" }), again()]
    assert.equal(one(...events, verdict("r2", "approved", { recoveredFrom: "r1" })).slice, 2)
    assert.throws(() => one(...events, verdict("r2", "approved")), /tier/)
    for (const recoveredFrom of ["c1", "nothing", "toString"]) assert.throws(() => one(...events, verdict("r2", "approved", { recoveredFrom })), /earlier review/)
  })

  it("runs one review at a time in each project", () => {
    const ready = (id) => [plan("build", `b-${id}`, { feature: id }), ended(`b-${id}`, { outcome: "completed", head: HEAD(2) }),
      plan("check", `c-${id}`, { feature: id, head: HEAD(2) }), check(`c-${id}`, true, { feature: id }), plan("review", `r-${id}`, { feature: id, head: HEAD(2) })]
    assert.throws(() => fold(start(), ...ready("one"), ...ready("two")), /Another review/)
    fold(start({ features: [feature("one"), { ...feature("two"), repo: "other" }] }), ...ready("one"), ...ready("two"))
  })

  it("parks one question without stopping other features, then resumes the same step", () => {
    const park = { type: "feature-parked", feature: "one", reason: "question", question: "Which name?", tried: "Read the docs", suggestedDefault: "Keep it" }
    const state = fold(start(), built(), park, plan("build", "other", { feature: "two" }))
    assert.equal(state.features.one.state, "parked")
    assert.equal(state.features.one.parked.question, "Which name?")
    assert.equal(state.features.two.state, "building")
    assert.throws(() => one(built(), { ...park, suggestedDefault: "" }), /suggestedDefault/)
    assert.throws(() => one(plan("build", "b1"), park), /b1/)
    assert.throws(() => one(built(), park, plan("check", "c1", { head: HEAD(2) })), /parked/)
    const resumed = one(built(), park, { type: "owner-decision", feature: "one", decision: "continue", note: "Rename" })
    assert.equal(resumed.state, "checking")
    assert.equal(resumed.answer, "Rename")
  })

  it("starts nothing while paused, after the end or before a dependency is accepted", () => {
    assert.throws(() => one({ type: "run-paused", reason: "owner" }, plan("build", "b1")), /paused/)
    assert.equal(one({ type: "run-paused", reason: "owner" }, { type: "run-resumed" }, plan("build", "b1")).state, "building")
    assert.equal(one(plan("build", "b1"), { type: "run-ended", reason: "expired" }, ended("b1", { outcome: "completed", head: HEAD(2) })).state, "checking")
    assert.throws(() => one({ type: "run-ended", reason: "expired" }, plan("build", "b1")), /ended/)
    const linked = start({ features: [feature("one"), feature("two", { dependsOn: ["one"] })] })
    const two = plan("build", "x", { feature: "two" })
    assert.throws(() => fold(linked, two), /one/)
    assert.equal(fold(linked, slice(1, 2), slice(2, 3), { type: "feature-ready", feature: "one", head: HEAD(3) },
      { type: "owner-decision", feature: "one", decision: "changed" }, two).features.two.state, "building")
  })

  it("records charter use only for a permission the charter holds", () => {
    const use = { type: "permission-used", feature: "one", action: "same-lab-review", charterKey: "allow.same_lab_review", digest: "d".repeat(64) }
    const state = fold(start(), use)
    assert.equal(state.permissionsUsed.length, 1)
    assert.ok(state.permissionsUsed[0].at)
    assert.throws(() => fold(start(), { ...use, charterKey: "repos.example.push" }), /charter/)
    assert.throws(() => fold(start(), { ...use, digest: "e".repeat(64) }), /charter/)
  })
})

describe("a fix that changes nothing", () => {
  const nothing = (n) => [plan("fix", `f${n}`, { head: HEAD(2) }), ended(`f${n}`, { outcome: "completed", head: HEAD(2), unchanged: true })]
  const red = (n) => [plan("check", `c${n}`, { head: HEAD(2) }), check(`c${n}`, false)]
  const refused = (n) => [plan("review", `r${n}`, { head: HEAD(2) }), verdict(`r${n}`, "changes-requested")]
  const green = [built(), plan("check", "c0", { head: HEAD(2) }), check("c0", true)]

  it("runs the failed checks again, and goes on when they pass", () => {
    assert.equal(one(built(), red(1), nothing(1)).state, "checking")
    assert.equal(one(built(), red(1), nothing(1), plan("check", "c2", { head: HEAD(2) }), check("c2", true)).state, "reviewing")
  })

  it("goes back to the reviewer who asked, and stops after two in a row", () => {
    assert.equal(one(green, refused(1), nothing(1)).state, "reviewing")
    const twice = [green, refused(1), nothing(1), refused(2), nothing(2), refused(3)]
    assert.throws(() => one(...twice, plan("fix", "f3", { head: HEAD(2) })), /nothing to change 2 times/)
    const moved = [green, refused(1), nothing(1), refused(2), plan("fix", "f2", { head: HEAD(2) }), ended("f2", { outcome: "completed", head: HEAD(3) })]
    assert.equal(one(...moved).unchanged, 0)
  })

  it("is accepted only from a fix, on the same commit", () => {
    assert.throws(() => one(plan("build", "b1"), ended("b1", { outcome: "completed", head: HEAD(1), unchanged: true })), /Only a fix/)
    assert.throws(() => one(green, refused(1), plan("fix", "f1", { head: HEAD(2) }), ended("f1", { outcome: "completed", head: HEAD(3), unchanged: true })), /Only a fix/)
    assert.throws(() => one(green, refused(1), plan("fix", "f1", { head: HEAD(2) }), ended("f1", { outcome: "completed", head: HEAD(2) })), /new commit/)
  })
})

describe("checks that the owner changes during the run", () => {
  const amended = { type: "charter-amended", from: "d".repeat(64), digest: "e".repeat(64), rechecked: ["example"], permissions: [], limits: { workers: 2, check_runs: 1, slices_per_feature: 3, fix_rounds: 2 }, features: [] }
  const checks = (n) => plan("check", `c${n}`, { head: HEAD(2) })
  const review = plan("review", "r1", { head: HEAD(2) })
  const passed = [built(), checks(1), check("c1", true)]

  it("must pass before a review or the next slice", () => {
    assert.equal(one(...passed, amended).state, "checking")
    assert.equal(one(...passed, { ...amended, rechecked: ["other"] }).state, "reviewing")
    // A check of the old list ends: its result does not count, good or bad.
    for (const result of [true, false]) {
      const old = one(built(), checks(1), amended, check("c1", result))
      assert.deepEqual([old.state, old.check, old.failedChecks], ["checking", undefined, 0])
    }
  })

  it("holds an approval of a running review until they pass", () => {
    const approved = [...passed, review, amended, verdict("r1", "approved")]
    assert.deepEqual([one(...approved).state, one(...approved).slice], ["checking", 1])
    assert.deepEqual([one(...approved, checks(2), check("c2", true)).state, one(...approved, checks(2), check("c2", true)).slice], ["building", 2])
    const red = one(...approved, checks(2), check("c2", false))
    assert.deepEqual([red.state, red.slice, red.approval], ["fixing", 1, null])
    // A fix that changes nothing cannot bring the old approval back.
    const later = one(...approved, checks(2), check("c2", false), plan("fix", "f1", { head: HEAD(2) }), ended("f1", { outcome: "completed", head: HEAD(2), unchanged: true }), checks(3), check("c3", true))
    assert.deepEqual([later.state, later.slice], ["reviewing", 1])
  })

  it("run again after a refusal or a pause, and leave approved work alone", () => {
    const refused = one(...passed, review, amended, verdict("r1", "changes-requested"), plan("fix", "f1", { head: HEAD(2) }), ended("f1", { outcome: "completed", head: HEAD(2), unchanged: true }))
    assert.equal(refused.state, "checking")
    const park = { type: "feature-parked", feature: "one", reason: "crashed", question: "Again?", tried: "Three times", suggestedDefault: "Yes" }
    assert.equal(one(...passed, park, amended, { type: "owner-decision", feature: "one", decision: "continue" }).state, "checking")
    assert.equal(one(slice(1, 2), amended).state, "building")
  })
})

describe("limits and owner answers", () => {
  it("never runs more jobs at once than the charter allows", () => {
    const three = start({ features: ["one", "two", "three"].map((id) => feature(id)) })
    const build = (id) => plan("build", id, { feature: id })
    assert.throws(() => fold(three, build("one"), build("two"), build("three")), /2 workers/)
    const both = [three, build("one"), ended("one", { outcome: "completed", head: HEAD(2) }), build("two"), ended("two", { outcome: "completed", head: HEAD(2) })]
    const checking = (id) => plan("check", `c-${id}`, { feature: id, head: HEAD(2) })
    assert.throws(() => fold(...both, checking("one"), checking("two")), /1 check/)
    assert.ok(fold(...both, checking("one"), build("three")))
  })

  it("can run a failed check again on the same commit after the owner says continue", () => {
    const park = { type: "feature-parked", feature: "one", reason: "check-failed", question: "Is the tool installed?", tried: "Two runs", suggestedDefault: "Install it" }
    const failed = [built(), plan("check", "c1", { head: HEAD(2) }), check("c1", false)]
    const again = plan("check", "c2", { head: HEAD(2) })
    assert.throws(() => one(...failed, again), /fixing/)
    const go = [...failed, park, { type: "owner-decision", feature: "one", decision: "continue" }]
    assert.equal(one(...go, again, check("c2", true)).state, "reviewing")
    assert.equal(one(...go, plan("fix", "f1", { head: HEAD(2) })).job, "f1")
    assert.throws(() => one(...go, again, check("c2", false), plan("check", "c3", { head: HEAD(2) })), /fixing/)
  })
})

describe("file reservations", () => {
  it("last from the first job until the owner accepts or rejects", () => {
    assert.deepEqual(reservations(fold(start())), [])
    const held = [{ feature: "one", repo: "example", files: ["src/one"] }]
    const ready = [slice(1, 2), slice(2, 3), { type: "feature-ready", feature: "one", head: HEAD(3) }]
    assert.deepEqual(reservations(fold(start(), plan("build", "b1"))), held)
    assert.deepEqual(reservations(fold(start(), ...ready, { type: "run-ended", reason: "expired" })), held)
    for (const decision of ["accepted", "changed", "rejected"]) {
      assert.deepEqual(reservations(fold(start(), ...ready, { type: "owner-decision", feature: "one", decision })), [])
    }
    assert.throws(() => fold(start(), { type: "owner-decision", feature: "one", decision: "accepted" }), /queued/)
  })
})
