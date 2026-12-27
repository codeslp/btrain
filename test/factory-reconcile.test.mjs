// Spec 029 FR-010-FR-012, FR-017, FR-019, FR-024, FR-025, FR-033: every decision, without a process.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { foldEvents } from "../src/brain_train/factory/ledger.mjs"
import { judgeJob, nextStep, STALL_MS } from "../src/brain_train/factory/reconcile.mjs"

const MINUTE = 60_000
const now = Date.parse("2026-01-10T12:00:00Z")
const HEAD = (n) => String(n).repeat(40)
const feature = (id, extra = {}) => ({ id, repo: "app", files: [`src/${id}`], slices: 2, builder: "claude", dependsOn: [], ...extra })
const start = (extra = {}) => ({
  type: "run-started", digest: "d", startedAt: new Date(now).toISOString(), permissions: ["allow.same_lab_review"],
  limits: { workers: 2, check_runs: 1, slices_per_feature: 3, fix_rounds: 2 }, features: [feature("one"), feature("two"), feature("three")], ...extra,
})
const fold = (events) => foldEvents(events.map((event, i) => ({ seq: i + 1, at: new Date(now + i).toISOString(), ...event })))
const config = { agents: { active: ["claude", "codex-reviewer", "claude-reviewer"], runners: { claude: "claude -p", "codex-reviewer": "codex", "claude-reviewer": "claude -p" } } }
const none = { version: 1, providers: {}, changes: [] }
const out = (...names) => ({ ...none, providers: Object.fromEntries(names.map((name) => [name, { status: "out", reason: "quota", observedAt: now, since: now }])) })

/** Apply steps until none is left. `react` returns the events that a planned job leads to. */
function play(events, world = {}, react = () => []) {
  const history = [...events]
  const steps = []
  for (let i = 0; i < 60; i += 1) {
    const next = nextStep({ state: fold(history), configs: { app: config }, record: none, heads: { app: HEAD(1) }, ownerLocks: { app: [] }, results: {}, now, ...world })
    if (!next.event) return { steps, waits: next.waits, state: fold(history), history }
    steps.push(next.event)
    history.push(next.event, ...react(next.event))
  }
  throw new Error("It never stops.")
}
const plans = ({ steps }) => steps.map((event) => (event.type === "job-planned" ? `${event.kind} ${event.feature}` : `${event.type} ${event.feature}`))
let made = 1
const succeed = (event) => {
  if (event.type !== "job-planned") return []
  const { job, kind, feature: id, head } = event
  if (kind === "check") return [{ type: "check-recorded", job, feature: id, head, passed: true }]
  if (kind === "hidden") return [{ type: "hidden-recorded", job, feature: id, head, passed: true }]
  if (kind === "review") return [{ type: "verdict-recorded", job, feature: id, head, reviewer: event.reviewer, tier: event.tier, lane: "a", decision: "approved" }]
  if (kind === "debt") return [{ type: "debt-paid", job, feature: id, head, reviewer: event.reviewer, tier: "other-lab", decision: "approved" }]
  made += 1
  return [{ type: "job-ended", job, outcome: "completed", head: made.toString(16).padStart(40, "0") }]
}
const failing = (failure, extra = {}) => (event) => (event.type === "job-planned" ? [{ type: "job-ended", job: event.job, outcome: "failed", failure, evidence: "It broke.", ...extra }] : [])

describe("the next step", () => {
  it("starts work in the owner's order up to the limit", () => {
    const { waits, ...rest } = play([start()])
    assert.deepEqual(plans(rest), ["build one", "build two"])
    assert.deepEqual(waits, { three: "every place is in use" })
  })

  it("takes every feature to the owner, finishing work before starting new work", () => {
    const played = play([start()], {}, succeed)
    assert.deepEqual(plans(played).slice(0, 7), ["build one", "check one", "review one", "build one", "check one", "review one", "feature-ready one"])
    assert.ok(Object.values(played.state.features).every((entry) => entry.state === "ready"))
  })

  it("pauses at the slice limit, and continues when the owner says so", () => {
    const long = start({ features: [feature("one", { slices: 5 })] })
    const played = play([long], {}, succeed)
    assert.equal(played.state.features.one.slice, 3)
    const next = play([...played.history, { type: "owner-decision", feature: "one", decision: "continue" }], {}, succeed)
    assert.equal(next.state.features.one.slice, 5)
  })

  it("waits for files that another session holds, and for accepted work", () => {
    const events = [start({ features: [feature("one"), feature("two", { dependsOn: ["one"] })] })]
    for (const lock of ["src/one/a.mjs", "src", ""]) {
      const held = play(events, { ownerLocks: { app: [lock] } })
      assert.deepEqual(plans(held), [])
      assert.match(held.waits.one, /another session/)
      assert.match(held.waits.two, /accept one/)
    }
    assert.match(play(events, { ownerLocks: { app: null } }).waits.one, /cannot be read/)
    const done = play(events, {}, succeed)
    const after = play([...done.history, { type: "owner-decision", feature: "one", decision: "accepted" }])
    assert.deepEqual([after.steps[0].feature, after.steps[0].head], ["two", done.state.features.one.head])
    const changed = play([...done.history, { type: "owner-decision", feature: "one", decision: "changed" }])
    assert.match(changed.waits.two, /new run/)
  })

  it("holds building while the builder's provider is out, but still checks and reviews", () => {
    const built = play([start({ features: [feature("one")] })], {}, (event) => (event.kind === "build" && event.slice === 1 ? succeed(event) : []))
    assert.equal(built.steps.at(-1).kind, "check")
    const history = [...built.history, ...succeed(built.steps.at(-1))]
    const next = play(history, { record: out("claude") }, succeed)
    assert.deepEqual(plans(next), ["review one"])
    assert.match(next.waits.one, /claude is out/)
  })

  it("chooses the same lab only when the others are out and the charter allows it", () => {
    const stopAtReview = (event) => (event.kind === "review" ? [] : succeed(event))
    const one = { features: [feature("one")] }
    assert.equal(play([start(one)], {}, stopAtReview).steps.at(-1).tier, "other-lab")
    assert.equal(play([start(one)], { record: out("codex") }, stopAtReview).steps.at(-1).tier, "same-lab")
    const refused = play([start({ ...one, permissions: [] })], { record: out("codex") }, stopAtReview)
    assert.match(refused.waits.one, /no permitted reviewer/)
  })

  it("reviews one feature at a time in a project", () => {
    const stopAtReview = (event) => (event.kind === "review" ? [] : succeed(event))
    const played = play([start({ features: [feature("one"), feature("two")] })], {}, stopAtReview)
    assert.equal(played.steps.filter((event) => event.kind === "review").length, 1)
    assert.match(Object.values(played.waits).join(), /another review/)
  })

  for (const [failure, tries] of [["crashed", 3], ["stalled", 3], ["overtime", 3], ["denied", 2], ["no-pickup", 2]]) {
    it(`parks one feature after ${tries} attempts that ended as ${failure}`, () => {
      const react = (event) => (event.feature === "one" ? failing(failure)(event) : [])
      const played = play([start()], {}, react)
      assert.equal(played.steps.filter((event) => event.kind === "build" && event.feature === "one").length, tries)
      const { parked } = played.state.features.one
      assert.ok(parked.question && parked.tried && parked.suggestedDefault)
      assert.equal(played.state.features.two.state, "building")
    })
  }

  it("does not count waiting for a provider, and parks a question at once", () => {
    const one = start({ features: [feature("one")] })
    let count = 0
    const flaky = (event) => (event.kind === "build" && (count += 1) < 9 ? failing("quota")(event) : [])
    const played = play([one], {}, flaky)
    assert.deepEqual([played.state.features.one.state, count], ["building", 9])
    const asked = play([one], { results: new Proxy({}, { get: () => ({ question: { question: "Which name?", tried: "Docs", suggestedDefault: "Keep" } }) }) }, failing("question"))
    assert.deepEqual([asked.state.features.one.parked.question, asked.steps.length], ["Which name?", 2])
    // The owner's answer starts the step again instead of asking again.
    const next = play([...asked.history, { type: "owner-decision", feature: "one", decision: "continue", note: "Keep" }])
    assert.deepEqual(plans(next), ["build one"])
  })

  it("fixes as long as a reviewer finds problems", () => {
    let reviews = 0
    const refuse = (event) => (event.kind === "review" && (reviews += 1) < 9 ? [{ ...succeed(event)[0], decision: "changes-requested" }] : succeed(event))
    const played = play([start({ features: [feature("one", { slices: 1 })] })], {}, refuse)
    assert.equal(played.steps.filter((event) => event.kind === "fix").length, 8)
    assert.equal(played.state.features.one.state, "ready")
  })

  it("parks when the checks keep failing or the builder twice finds nothing to change", () => {
    const one = start({ features: [feature("one")] })
    const red = play([one], {}, (event) => (event.kind === "check" ? [{ ...succeed(event)[0], passed: false }] : succeed(event)))
    assert.equal(red.steps.filter((event) => event.kind === "fix").length, 2)
    assert.match(red.state.features.one.parked.question, /checks still fail\. The checks failed 3 times/)
    const refuse = (event) => (event.kind === "review" ? [{ ...succeed(event)[0], decision: "changes-requested" }]
      : event.kind === "fix" ? [{ type: "job-ended", job: event.job, outcome: "completed", head: event.head, unchanged: true }] : succeed(event))
    const idle = play([one], {}, refuse)
    assert.equal(idle.steps.filter((event) => event.kind === "fix").length, 2)
    assert.match(idle.state.features.one.parked.question, /codex-reviewer still asks for changes\. The builder found nothing to change 2 times/)
  })

  it("lets other work go first after many rounds on one slice", () => {
    let rounds = 0
    const refuse = (event) => (event.feature === "one" && event.kind === "review" && (rounds += 1) < 5 ? [{ ...succeed(event)[0], decision: "changes-requested" }] : succeed(event))
    const played = play([start({ features: [feature("one", { slices: 1 }), feature("two", { slices: 1 })], limits: { workers: 1, check_runs: 1, slices_per_feature: 3, fix_rounds: 2 } })], {}, refuse)
    const order = plans(played)
    assert.ok(order.indexOf("feature-ready two") < order.indexOf("feature-ready one"))
    assert.ok(order.indexOf("build two") > order.indexOf("fix one"), "it does not wait before that")
  })

  it("runs hidden scenarios only after the last slice, and allows one fix", () => {
    const one = start({ features: [feature("one", { hasHidden: true })] })
    const good = play([one], {}, succeed)
    assert.deepEqual(plans(good).slice(-3), ["review one", "hidden one", "feature-ready one"])
    const bad = (event) => (event.kind === "hidden" ? [{ ...succeed(event)[0], passed: false, behaviors: ["Greets twice"] }] : succeed(event))
    const played = play([one], {}, bad)
    assert.equal(played.steps.filter((event) => event.kind === "hidden").length, 2)
    assert.match(played.state.features.one.parked.question, /Greets twice/)
    const paused = play([start({ features: [feature("one", { hasHidden: true, slices: 5 })] })], {}, succeed)
    assert.ok(!plans(paused).includes("hidden one"))
  })

  it("still has an accepted feature checked by another lab, but not a rejected one", () => {
    const same = play([start({ features: [feature("one")] })], { record: out("codex") }, succeed)
    const after = (decision) => play([...same.history, { type: "owner-decision", feature: "one", decision }], {}, succeed)
    const accepted = after("accepted")
    assert.deepEqual(plans(accepted), ["debt one", "debt one"])
    assert.equal(accepted.state.features.one.state, "accepted")
    assert.deepEqual(plans(after("rejected")), [])
  })

  it("offers the oldest same-lab approval to another lab that returned, and repairs a finding", () => {
    const same = play([start({ features: [feature("one")] })], { record: out("codex") }, succeed)
    assert.equal(same.state.debt.length, 2)
    const back = play(same.history, {}, succeed)
    assert.deepEqual(back.steps.map((event) => event.head), same.state.debt.map((entry) => entry.head))
    assert.ok(back.state.debt.every((entry) => entry.paidBy === "codex-reviewer"))

    let found = false
    const finds = (event) => {
      if (event.kind !== "debt" || found) return succeed(event)
      found = true
      return [{ ...succeed(event)[0], decision: "changes-requested", finding: "It leaks" }]
    }
    const repaired = play(same.history, {}, finds)
    assert.deepEqual(plans(repaired).slice(0, 5), ["debt one", "repair-started one", "fix one", "check one", "review one"])
    assert.equal(repaired.state.features.one.state, "ready")
    const broken = play(same.history, {}, (event) => (event.kind === "debt" ? failing("crashed")(event) : succeed(event)))
    assert.equal(broken.steps.filter((event) => event.kind === "debt").length, 4, "two attempts for each approval")
  })
})

describe("what reviewers broke", () => {
  it("lets a slice finish before it repairs an earlier one", () => {
    // Another lab answers for slice 1 while slice 2 is in work.
    const same = play([start({ features: [feature("one")] })], { record: out("codex") }, (event) => (event.slice === 1 ? succeed(event) : []))
    const [debt] = same.state.debt
    const found = [
      { type: "job-planned", job: "d", kind: "debt", feature: "one", slice: 1, attempt: 1, head: debt.head, reviewer: "codex-reviewer", tier: "other-lab", unavailable: [] },
      { type: "debt-paid", job: "d", feature: "one", head: debt.head, reviewer: "codex-reviewer", tier: "other-lab", decision: "changes-requested", finding: "It leaks" },
    ]
    const rest = play([...same.history, ...found, ...succeed(same.steps.at(-1))], {}, succeed)
    assert.deepEqual(plans(rest).slice(0, 6), ["check one", "review one", "repair-started one", "fix one", "check one", "review one"])
    assert.equal(rest.state.features.one.state, "ready")
    assert.equal(rest.state.debt[0].handled, true)
  })

  it("keeps a repair and the owner's answer after a pause", () => {
    const one = start({ features: [feature("one", { slices: 1 })] })
    const same = play([one], { record: out("codex") }, succeed)
    const broken = (event) => (event.kind === "debt" ? [{ ...succeed(event)[0], decision: "changes-requested", finding: "It leaks" }] : event.kind === "fix" ? failing("crashed")(event) : succeed(event))
    const parked = play(same.history, {}, broken)
    assert.equal(parked.state.features.one.state, "parked")
    const next = play([...parked.history, { type: "owner-decision", feature: "one", decision: "continue" }], {}, succeed)
    assert.deepEqual(plans(next).slice(0, 2), ["fix one", "check one"])

    const refuse = (event) => (event.kind === "review" ? [{ ...succeed(event)[0], decision: "changes-requested" }] : succeed(event))
    const refused = play([one], {}, (event) => (event.kind === "fix" ? [{ type: "job-ended", job: event.job, outcome: "completed", head: event.head, unchanged: true }] : refuse(event)))
    const answered = play([...refused.history, { type: "owner-decision", feature: "one", decision: "continue", note: "Do it so" }], {}, succeed)
    assert.equal(plans(answered)[0], "fix one")
    // A failed check can be the computer's fault, so the same commit is checked again.
    const red = play([one], {}, (event) => (event.kind === "check" ? [{ ...succeed(event)[0], passed: false }] : succeed(event)))
    assert.equal(plans(play([...red.history, { type: "owner-decision", feature: "one", decision: "continue" }], {}, succeed))[0], "check one")
  })

  it("does not wait for ever on a provider that works in between", () => {
    const one = start({ features: [feature("one")] })
    for (const [failure, tries] of [["connection", 6], ["model", 6], ["quota", 20]]) {
      const played = play([one], {}, failing(failure))
      assert.equal(played.steps.filter((event) => event.kind === "build").length, tries, failure)
      assert.match(played.state.features.one.parked.question, /interrupted/)
    }
  })

  it("parks a question with empty fields, and skips a feature whose event was refused", () => {
    const blank = new Proxy({}, { get: () => ({ question: { question: " ", tried: " ", suggestedDefault: "\n" } }) })
    const asked = play([start({ features: [feature("one")] })], { results: blank }, failing("question"))
    assert.equal(asked.state.features.one.parked.suggestedDefault, "Reject the feature.")
    assert.deepEqual(plans(play([start()], { skip: new Set(["one"]) })), ["build two", "build three"])
  })

  it("waits for another lab after the same lab refused twice", () => {
    const limit = new Proxy({}, { get: () => ({ question: { otherLab: true, question: "Continue?", tried: "Two rounds.", suggestedDefault: "Wait." } }) })
    const world = { record: out("codex"), results: limit }
    const waiting = play([start({ features: [feature("one")] })], world, (event) => (event.kind === "review" ? failing("question")(event) : succeed(event)))
    assert.equal(plans(waiting).at(-1), "other-lab-needed one")
    assert.equal(waiting.waits.one, "waits for a reviewer from another lab")
    assert.equal(play(waiting.history, {}, succeed).steps[0].tier, "other-lab")
  })
})

describe("checks that change at any step", () => {
  const amended = { type: "charter-amended", from: "d", digest: "e", rechecked: ["app"], permissions: ["allow.same_lab_review"], limits: { workers: 2, check_runs: 1, slices_per_feature: 3, fix_rounds: 2 }, features: [] }
  // What goes wrong once, by the kind of job that it happens to.
  const answers = {
    "all is well": {},
    "a review crashes": { review: failing("crashed") },
    "a review is out of tokens": { review: failing("quota") },
    "a check fails": { check: (event) => [{ ...succeed(event)[0], passed: false }] },
    "a check crashes": { check: failing("crashed") },
    "a reviewer finds a problem": { review: (event) => [{ ...succeed(event)[0], decision: "changes-requested" }] },
    "a reviewer finds a problem and the fix changes nothing": {
      review: (event) => [{ ...succeed(event)[0], decision: "changes-requested" }],
      fix: (event) => [{ type: "job-ended", job: event.job, outcome: "completed", head: event.head, unchanged: true }],
    },
  }
  for (const [name, odd] of Object.entries(answers)) it(`never skips the new checks and never gets stuck when ${name}`, () => {
    let points = 0
    // The change comes before or after the answer of step `at`, and the odd answer at step `wrong`.
    for (let at = 1; at <= 9; at += 1) for (let wrong = 1; wrong <= 9; wrong += 1) for (const first of [true, false]) {
      let step = 0
      const played = play([start({ features: [feature("one")] })], {}, (event) => {
        if (event.type !== "job-planned") return []
        step += 1
        const answer = (step >= wrong && step < wrong + 2 && odd[event.kind] ? odd[event.kind] : succeed)(event)
        if (step !== at) return answer
        points += 1
        return first ? [amended, ...answer] : [...answer, amended]
      })
      const where = `change at ${at}${first ? " before" : " after"} the answer, odd answer from ${wrong}: ${plans(played).join(", ")}`
      assert.equal(played.state.features.one.state, "ready", where)
      const begin = played.history.indexOf(amended)
      if (begin === -1) continue
      const passed = new Set()
      for (let i = begin + 1; i < played.history.length; i += 1) {
        const event = played.history[i]
        if (event.type === "check-recorded" && event.passed && played.history.findIndex(({ type, job }) => type === "job-planned" && job === event.job) > begin) passed.add(event.head)
        // review.mjs refuses to start without this.
        if (event.type === "job-planned" && event.kind === "review") assert.ok(passed.has(event.head), `a review without the new checks: ${where}`)
        const [before, after] = [fold(played.history.slice(0, i)).features.one, fold(played.history.slice(0, i + 1)).features.one]
        const approved = after.slice > before.slice || (after.state === "finishing" && before.state !== "finishing")
        if (approved) assert.ok(passed.has(after.head), `approved without the new checks: ${where}`)
      }
    }
    assert.ok(points > 50, `${points} points`)
  })
})

describe("one open job", () => {
  const judge = (kind, seen, extra = {}) => judgeJob({ kind, plannedAt: new Date(now).toISOString() }, { progressAt: now, ...seen }, { now, limitMs: 80 * MINUTE, ...extra })
  it("is recorded, started, ended or left alone", () => {
    assert.equal(judge("build", { claim: "dead", result: {} }), "record")
    assert.equal(judge("build", { claim: "none" }), "start")
    assert.equal(judge("build", { claim: "none" }, { ended: true }), "abandon")
    assert.equal(judge("build", { claim: "none" }, { now: now + 16 * MINUTE }), "abandon")
    assert.equal(judge("build", { claim: "dead" }), "lost")
    assert.equal(judge("build", { claim: "alive" }), "")
    assert.equal(judge("build", { claim: "alive" }, { now: now + STALL_MS + 1 }), "stop")
    assert.equal(judge("check", { claim: "alive" }, { now: now + STALL_MS + 1 }), "")
    assert.equal(judge("build", { claim: "alive", stopAskedAt: now }, { now: now + STALL_MS + 1 }), "kill")
    assert.equal(judge("check", { claim: "alive" }, { now: now + 81 * MINUTE }), "kill")
  })
})
