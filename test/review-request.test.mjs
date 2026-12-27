// Spec 023 FR-4 to FR-8, plan "Review request loop" and WS5 tests, through
// src/brain_train/review/request.mjs (task T022). Every case runs the loop
// against an in-memory lane and event log with the fake clock, so a
// 15-minute window runs in milliseconds; one case starts the real fake runner
// to show that ending an attempt stops its process.
import { describe, it, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { recordReviewActivity } from "../src/brain_train/review/activity.mjs"
import { runReviewRequest } from "../src/brain_train/review/request.mjs"
import { checkReviewerLab, orderCandidates } from "../src/brain_train/review/labs.mjs"
import { foldReviewRecord } from "../src/brain_train/review/record.mjs"
import { createFakeClock } from "./helpers/fake-clock.mjs"
import { fakeRunnerEnv, installFakeRunner, readFakeRunnerLog, writeFakeRunnerScenario } from "./helpers/fake-runner.mjs"
import { withoutLaneScope } from "./helpers/runner-scope.mjs"

const MIN = 60_000
const POLICY = { otherLabWindowMs: 15 * MIN, silenceLimitMs: 5 * MIN, attemptMaxMs: 45 * MIN }
const OWNER = "claude"
const A = "codex-reviewer"
const B = "gem"
const SAME = "claude-reviewer"
const QUOTA_TAIL = "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 9:30 PM."

/**
 * An in-memory lane, event log, and runner. `behaviors` maps a reviewer to:
 *   "silent"                 runs until aborted, no pickup, no output
 *   "quota" | "fail" | "exit0"  exits at once (codex quota tail, code 2, code 0)
 *   { pickupAtMs, outputUntilMs }  picks up, then prints every minute until outputUntilMs
 *   { verdictAtMs, verdict }      gives a verdict ("resolve" or "request-changes") then exits 0
 */
function createWorld({ clock, reviewer = A, behaviors = {}, prNumber = "", events: extraEvents = [], refuse = null, head = "h1" }) {
  const lane = { status: "needs-review", owner: OWNER, reviewer, prNumber, head, branch: "refs/heads/feat/x", headMovedByReviewer: false }
  const events = [
    { type: "claim", actor: OWNER, recordedAt: clock.iso(), after: { owner: OWNER, reviewer, status: "in-progress" } },
    { type: "review-request", actor: OWNER, recordedAt: clock.iso(), details: { requestId: "r1", branch: lane.branch, head: "h1", requestedAt: clock.iso() } },
    ...extraEvents,
  ]
  const dispatched = []
  const aborted = []
  const starts = []
  return {
    lane,
    events,
    dispatched,
    aborted,
    starts,
    readEvents: async () => events.map((event) => ({ ...event })),
    writeEvent: async (event) => {
      events.push({ recordedAt: clock.iso(), laneId: "a", ...event })
    },
    readLane: async () => ({ ...lane }),
    startAttempt: async (args) => {
      starts.push(args)
      if (refuse && refuse(args)) return { ok: false, reason: "reassignment-refused" }
      lane.reviewer = args.reviewer
      events.push({
        type: "review-attempt", actor: OWNER, recordedAt: clock.iso(), laneId: "a",
        details: { attemptId: args.attemptId, requestId: args.requestId, reviewer: args.reviewer, previousReviewer: args.previousReviewer, reason: args.reason, tier: args.tier, head: args.head, startedAt: args.startedAt, opened: args.opened, by: "btrain-system" },
      })
      // Invariant 4: the recorded reviewer is the active attempt's reviewer.
      const record = foldReviewRecord(events)
      const active = record.attempts.find((attempt) => attempt.id === record.activeAttemptId)
      assert.equal(lane.reviewer, active.reviewer)
      return { ok: true }
    },
    runAttempt: async ({ reviewer: who, attemptId, signal, tier, sameLab }) => {
      dispatched.push({ reviewer: who, attemptId, at: clock.elapsed(), tier, sameLab })
      const behavior = behaviors[who] || "silent"
      const startedAt = clock.now()
      let lastOutputAt = null
      let settle
      const exit = new Promise((resolve) => { settle = resolve })
      signal.addEventListener("abort", () => {
        aborted.push(attemptId)
        settle({ exitCode: null })
      })
      const handle = (tail = "", executable = "codex") => ({ exit, tail: () => tail, lastOutputAt: () => lastOutputAt, executable })
      if (behavior === "session-limit") {
        const sample = await fs.readFile(new URL("./fixtures/runner-signals/claude-session-limit.txt", import.meta.url), "utf8")
        settle({ exitCode: 1 })
        return handle(sample, "claude")
      }
      if (behavior === "quota") { settle({ exitCode: 1 }); return handle(QUOTA_TAIL) }
      if (behavior === "fail") { settle({ exitCode: 2 }); return handle("panic") }
      if (behavior === "exit0") { settle({ exitCode: 0 }); return handle("done") }
      if (behavior && typeof behavior === "object" && typeof behavior.pickupAtMs === "number") {
        clock.atTime(startedAt + behavior.pickupAtMs, () => {
          events.push({ type: "review-pickup", actor: who, recordedAt: clock.iso(), laneId: "a", details: { attemptId, at: clock.iso() } })
          lastOutputAt = clock.now()
        })
        for (let minute = 1; minute * MIN <= (behavior.outputUntilMs ?? 0); minute += 1) {
          clock.atTime(startedAt + minute * MIN, () => { lastOutputAt = clock.now() })
        }
      }
      if (behavior && typeof behavior === "object" && typeof behavior.verdictAtMs === "number") {
        clock.atTime(startedAt + behavior.verdictAtMs, () => {
          const verdict = behavior.verdict || "resolve"
          lane.status = verdict === "resolve" ? "ready-for-pr" : "changes-requested"
          events.push({ type: verdict, actor: who, recordedAt: clock.iso(), laneId: "a", details: { attemptId, tier } })
          settle({ exitCode: 0 })
        })
      }
      return handle()
    },
    now: clock.now,
    // A loop that never returns would run on the fake clock forever and keep
    // the test process alive after its timeout; after six simulated hours the
    // world's sleep throws, so such a loop fails its test (lane review M18).
    sleep: async (ms) => {
      if (clock.elapsed() > 6 * 60 * MIN) throw new Error("runaway request loop: six simulated hours")
      return clock.sleep(ms)
    },
  }
}

let ids = 0
const newId = () => `t${(ids += 1)}`

async function run(world, options = {}) {
  return runReviewRequest({
    candidates: { otherLab: [A, B], sameLab: [SAME] },
    policy: POLICY,
    newId,
    pollIntervalMs: 15_000,
    ...world,
    ...options,
  })
}

const ended = (world) => world.events.filter((event) => event.type === "review-attempt-ended").map((event) => [event.details.outcome, event.details.detail])

// A hung loop fails its test instead of wedging the suite (node --test has no
// default timeout); the lane review's mutants M15 and M18 hung without it.
const TIMEOUT = { timeout: 20_000 }

describe("runReviewRequest", TIMEOUT, () => {
  for (const success of [false, true]) {
    it(`retries independent reviewers after the request changes during a ${success ? "successful" : "failed"} probe`, async () => {
      const clock = createFakeClock()
      const world = createWorld({ clock })
      const probes = []
      const probe = async reviewer => {
        probes.push(reviewer)
        if (probes.length > 1) return true
        const request = world.events.at(-1)
        world.events.push({ ...request, details: { ...request.details, requestId: "r2" } })
        return success
      }
      await run(world, { probe, maxAttempts: 1 })
      assert.deepEqual(probes, [A, A])
      assert.equal(world.starts[0].requestId, "r2")
    })
  }

  it("keeps the original other-lab window across separate single-dispatch calls", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [B]: "fail", [SAME]: "exit0" } })
    const once = () => run(world, { maxAttempts: 1 })
    assert.equal((await once()).outcome, "attempts-done")
    await clock.advance(14 * MIN - clock.elapsed())
    assert.equal((await once()).outcome, "attempts-done")
    assert.deepEqual(world.dispatched.map(d => [d.reviewer, d.at]), [[A, 0], [B, 14 * MIN]])
    await once()
    assert.deepEqual(world.dispatched.map(d => [d.reviewer, d.at]),
      [[A, 0], [B, 14 * MIN], [SAME, POLICY.otherLabWindowMs]])
    assert.equal(world.starts[2].reason, "other-lab-unavailable")
    assert.ok(world.starts.every(start => start.requestId === "r1"))
  })

  it("ignores progress without pickup when deciding whether to stop a silent runner", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    clock.at(4 * MIN, () => world.writeEvent({ type: "review-progress", actor: A,
      details: { attemptId: world.starts[0].attemptId, at: clock.iso() } }))
    assert.equal((await run(world, { maxAttempts: 1 })).outcome, "attempts-done")
    assert.deepEqual(ended(world), [["unresponsive", "no-pickup"]])
    assert.deepEqual(world.aborted, [world.starts[0].attemptId])
    assert.equal(clock.elapsed(), POLICY.silenceLimitMs)
  })

  it("keeps a reviewer whose first signal is a lane command, and still ends an idle or endless one", async () => {
    const attempt = async (behavior) => {
      const clock = createFakeClock()
      const world = createWorld({ clock, behaviors: { [A]: behavior, [B]: { pickupAtMs: MIN, verdictAtMs: 2 * MIN } } })
      const launch = world.runAttempt
      world.runAttempt = async (args) => {
        const handle = await launch(args)
        if (args.reviewer !== A) return handle
        for (const minute of behavior.commandsAt) {
          clock.at(clock.elapsed() + minute * MIN, () => recordReviewActivity({
            laneId: "a", kind: "progress", attemptId: args.attemptId, identity: { status: "verified", agentName: A },
            withLaneLock: (fn) => fn(), readLane: world.readLane, readEvents: world.readEvents,
            appendEvent: world.writeEvent, now: () => new Date(clock.now()),
          }))
        }
        return handle
      }
      await run(world)
      return { reviewers: world.dispatched.map((d) => d.reviewer), ended: ended(world) }
    }
    const silence = POLICY.silenceLimitMs / MIN
    const max = POLICY.attemptMaxMs / MIN
    const every = Array.from({ length: max }, (_, i) => i + 1)
    // Active: commands continue past the limit and the verdict arrives after it.
    assert.deepEqual(await attempt({ commandsAt: every.filter((m) => m <= silence + 1), verdictAtMs: (silence + 1) * MIN + 30_000 }),
      { reviewers: [A], ended: [] })
    // Idle after one command: the silence limit still applies.
    assert.deepEqual(await attempt({ commandsAt: [1] }), { reviewers: [A, B], ended: [["unresponsive", "no-progress"]] })
    // Commands never stop: the hard maximum still applies.
    assert.deepEqual(await attempt({ commandsAt: every }), { reviewers: [A, B], ended: [["stopped-at-max", "attempt_max"]] })
  })

  it("waits a silence limit after output received while stopping a picked-up reviewer", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [SAME]: "exit0" } })
    const launch = world.runAttempt
    let outputAt
    world.runAttempt = async args => {
      if (args.reviewer !== A) return launch(args)
      world.events.push({ type: "review-pickup", actor: A, recordedAt: clock.iso(), laneId: "a",
        details: { attemptId: args.attemptId, at: clock.iso() } })
      const exit = new Promise(resolve => args.signal.addEventListener("abort", () => {
        clock.at(clock.elapsed() + 200, () => {
          outputAt = clock.now()
        })
        clock.at(clock.elapsed() + 500, () => {
          resolve({ exitCode: null, lastOutputAt: outputAt })
        })
      }))
      return { exit, lastOutputAt: () => {
        assert.equal(args.signal.aborted, false)
        return null
      } }
    }
    await run(world, {
      candidates: { otherLab: [A], sameLab: [SAME] },
      policy: { ...POLICY, otherLabWindowMs: POLICY.silenceLimitMs },
    })
    const fallback = world.starts.find(start => start.reviewer === SAME)
    assert.ok(Date.parse(fallback.startedAt) >= outputAt + POLICY.silenceLimitMs)
  })

  it("waits for confirmed exit before replacing a silent reviewer or returning on cancellation", async () => {
    for (const cancel of [false, true]) {
      const clock = createFakeClock()
      const world = createWorld({ clock, behaviors: { [B]: "exit0" } })
      const launch = world.runAttempt
      let alive = false
      world.runAttempt = async args => {
        assert.equal(alive, false, "no overlapping reviewers")
        if (args.reviewer !== A) return launch(args)
        alive = true
        const exit = new Promise(resolve => args.signal.addEventListener("abort", () => {
          clock.at(clock.elapsed() + 500, () => { alive = false; resolve({ exitCode: null }) })
        }))
        return { exit }
      }
      if (cancel) clock.at(MIN, () => { world.lane.status = "in-progress" })
      await run(world, { maxAttempts: 2 })
      assert.equal(alive, false)
      assert.equal(world.starts.length, cancel ? 1 : 2)
      assert.equal(world.dispatched.length, cancel ? 0 : 1)
    }
  })

  it("does not replace a worker of uncertain ownership, even on reattach", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    world.runAttempt = async () => ({ exit: new Promise(() => {}) })
    const options = { maxAttempts: 2 }
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await run(world, options), { outcome: "escalation", reason: "stop-unconfirmed" })
      assert.equal(world.starts.length, 1)
    }
    assert.equal(world.events.filter(event => event.type === "review-escalation").length, 1)
    assert.deepEqual(ended(world), [])
    assert.ok(clock.elapsed() < 6 * MIN)
  })

  it("requires shutdown evidence for the held attempt before resuming", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: "exit0" } })
    const endedEvent = attemptId => world.writeEvent({ type: "review-attempt-ended",
      details: { attemptId, outcome: "failed", detail: "operator-confirmed-stop", reason: "verified worker exit" } })
    await endedEvent("old")
    await world.writeEvent({ type: "review-escalation",
      details: { requestId: "r1", attemptId: "old", reason: "stop-unconfirmed" } })
    await endedEvent("different")
    assert.equal((await run(world, { maxAttempts: 1 })).reason, "stop-unconfirmed")
    assert.equal(world.starts.length, 0)
    await endedEvent("old")
    assert.equal((await run(world, { maxAttempts: 1 })).outcome, "attempts-done")
    assert.equal(world.starts.length, 1)
  })

  it("can verify a retired worker after cancellation or reassignment without reopening its verdict", async () => {
    for (const cancel of [true, false]) {
      const clock = createFakeClock()
      const world = createWorld({ clock, behaviors: { [B]: { verdictAtMs: MIN } } })
      const launch = world.runAttempt
      const shutdown = []
      world.runAttempt = args => {
        if (args.reviewer === A) {
          args.signal.addEventListener("abort", () => shutdown.push("abort"), { once: true })
          return { exit: new Promise(() => {}) }
        }
        shutdown.push("replacement")
        return launch(args)
      }
      clock.at(MIN, () => {
        const before = { ...world.lane }
        world.lane.reviewer = B
        if (cancel) world.lane.status = "in-progress"
        world.events.push({ type: "update", before, after: { ...world.lane }, actor: OWNER, recordedAt: clock.iso() })
      })
      await run(world, { maxAttempts: 1 })
      assert.equal(foldReviewRecord(world.events).activeAttemptId, "")
      const held = world.starts[0].attemptId
      world.lane.status = "needs-review"
      const resume = confirmStopped => run(world, { confirmStopped, candidates: { otherLab: [B] }, maxAttempts: 1 })
      assert.equal((await resume(() => false)).reason, "stop-unconfirmed")
      assert.equal(world.starts.length, 1)
      assert.deepEqual(shutdown, ["abort"])
      const result = await resume(async ({ requestId, attemptId }) => {
        shutdown.push("confirmed")
        return requestId === "r1" && attemptId === held
      })
      assert.deepEqual(shutdown, ["abort", "confirmed", "replacement"])
      assert.equal(result.outcome, "verdict")
      assert.deepEqual(world.starts.map(start => start.reviewer), [A, B])
    }
  })

  it("does not resume or spin when the termination receipt cannot be saved", async () => {
    const world = createWorld({ clock: createFakeClock() })
    await world.writeEvent({ type: "review-escalation",
      details: { requestId: "r1", attemptId: "old", reason: "stop-unconfirmed" } })
    let confirmations = 0
    const result = await run(world, {
      confirmStopped: () => { assert.equal(++confirmations, 1); return true },
      writeEvent: async () => {},
    })
    assert.equal(result.reason, "stop-unconfirmed")
    assert.equal(confirmations, 1)
    assert.equal(world.starts.length, 0)
  })

  it("keeps a committed verdict that races with shutdown", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    world.runAttempt = async ({ signal, attemptId }) => ({
      exit: new Promise(resolve => signal.addEventListener("abort", () => {
        clock.at(clock.elapsed() + 50, () => {
          world.lane.status = "ready-for-pr"
          world.events.push({ type: "resolve", actor: A, recordedAt: clock.iso(), details: { attemptId } })
          resolve({ exitCode: 0 })
        })
      })),
    })
    assert.deepEqual(await run(world, { maxAttempts: 1 }), { outcome: "verdict", status: "ready-for-pr" })
    assert.deepEqual(ended(world), [])
    assert.equal(world.starts.length, 1)
  })

  it("does not reset the hard deadline when observing an attempt with recent progress", async () => {
    const clock = createFakeClock()
    const startedAt = clock.iso()
    const world = createWorld({ clock, events: [
      { type: "review-attempt", recordedAt: startedAt, details: {
        requestId: "r1", attemptId: "prior", reviewer: A, tier: "other-lab", startedAt,
      } },
      { type: "review-pickup", recordedAt: startedAt, details: { attemptId: "prior" } },
    ] })
    await clock.sleep(44 * MIN)
    await world.writeEvent({ type: "review-progress", details: { attemptId: "prior", at: clock.iso() } })
    await run(world, { maxAttempts: 0 })
    assert.deepEqual(ended(world), [["stopped-at-max", "attempt_max"]])
    assert.equal(clock.elapsed(), 45 * MIN)
    assert.equal(world.starts.length, 0)
  })

  it("honors the original deadline across 13 quiet minutes of supervised test progress", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: { pickupAtMs: 1000 } } })
    for (const minute of [4, 8, 12]) {
      clock.at(minute * MIN, () => world.writeEvent({ type: "review-progress", actor: A,
        details: { attemptId: world.starts[0].attemptId, at: clock.iso() } }))
    }
    await run(world, { maxAttempts: 1, policy: { ...POLICY, attemptMaxMs: 13 * MIN } })
    assert.deepEqual(ended(world), [["stopped-at-max", "attempt_max"]])
    assert.equal(clock.elapsed(), 13 * MIN)
    assert.equal(world.aborted.length, 1)
  })

  it("returns the new status once a verdict arrives, without dispatching again", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: { pickupAtMs: 30_000, outputUntilMs: 3 * MIN, verdictAtMs: 3 * MIN } } })
    assert.deepEqual(await run(world), { outcome: "verdict", status: "ready-for-pr" })
    assert.deepEqual(world.dispatched.map((item) => item.reviewer), [A])
    assert.equal(world.starts[0].reason, "", "a review-attempt that keeps the reviewer has no reason")
  })

  it("tries a healthy independent reviewer after a missing executable without holding the lane", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [B]: { verdictAtMs: MIN } } })
    const launch = world.runAttempt
    world.runAttempt = async args => {
      if (args.reviewer === A) throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" })
      return launch(args)
    }
    assert.equal((await run(world)).outcome, "verdict")
    assert.deepEqual(world.starts.map(item => item.reviewer), [A, B])
    assert.deepEqual(ended(world), [["failed", "launch-failed"]])
  })

  it("handles a resolved spawn failure from the CLI launcher", async () => {
    const world = createWorld({ clock: createFakeClock(), behaviors: { [B]: { verdictAtMs: MIN } } })
    const launch = world.runAttempt
    world.runAttempt = args => args.reviewer === A
      ? { exit: Promise.resolve({ status: "failed", exitCode: 1, error: "spawn codex ENOENT" }) }
      : launch(args)
    assert.equal((await run(world)).outcome, "verdict")
    assert.deepEqual(ended(world), [["failed", "launch-failed"]])
  })

  it("holds when exit reporting fails after a handle was returned", async () => {
    const world = createWorld({ clock: createFakeClock() })
    world.runAttempt = async () => ({ exit: Promise.reject(Object.assign(new Error("lost observer"), { code: "ENOENT" })) })
    assert.equal((await run(world, { maxAttempts: 2 })).reason, "stop-unconfirmed")
    assert.equal(world.starts.length, 1)
  })

  it("does not infer worker exit from a missing exit promise or an empty rejection", async () => {
    for (const handle of [() => ({}), () => ({ exit: Promise.reject() })]) {
      const world = createWorld({ clock: createFakeClock() })
      world.runAttempt = handle
      assert.equal((await run(world, { maxAttempts: 2 })).reason, "stop-unconfirmed")
      assert.equal(world.starts.length, 1)
    }
  })

  it("never treats a timeout with stale quota output as a quota exit", async () => {
    for (const timeout of [{ status: "timed-out" }, { timedOut: true }]) {
      const world = createWorld({ clock: createFakeClock() })
      world.runAttempt = async () => ({
        executable: "codex", exit: Promise.resolve({ ...timeout, exitCode: 1 }), tail: () => QUOTA_TAIL,
      })
      await run(world, { maxAttempts: 1 })
      assert.deepEqual(ended(world), [["stopped-at-max", "attempt_max"]])
    }
  })

  it("excludes prior authors and records the fallback only after exhausting independent options", async () => {
    const config = { agents: { runners: {
      [OWNER]: "claude -p", prior: "claude -p", [A]: "codex exec", [SAME]: "claude -p",
    } } }
    const scope = { owner: OWNER, authorHistory: ["PRIOR"] }
    const candidates = orderCandidates(config, scope)
    assert.equal(checkReviewerLab(config, { ...scope, reviewer: SAME }).allowed, false)
    const world = createWorld({ clock: createFakeClock(), behaviors: { [A]: "quota", [SAME]: { verdictAtMs: MIN } } })
    assert.equal((await run(world, { candidates })).outcome, "verdict")
    const record = foldReviewRecord(world.events)
    assert.deepEqual([...new Set(world.dispatched.map(item => item.reviewer))], [A, SAME])
    assert.ok(world.dispatched.at(-1).at >= POLICY.otherLabWindowMs)
    assert.equal(world.dispatched.at(-1).sameLab, true)
    assert.equal(record.fallbackReason, "other-lab-unavailable")
    const none = orderCandidates(config, { owner: OWNER, authorHistory: ["prior", A, SAME] })
    const pending = createWorld({ clock: createFakeClock() })
    assert.deepEqual(await run(pending, { candidates: none }), { outcome: "escalation", reason: "no-reviewer" })
    assert.equal(pending.starts.length, 0)
  })

  it("records an unavailable Claude session without a verdict and tries the next reviewer", async () => {
    const world = createWorld({ clock: createFakeClock(), behaviors: {
      [A]: "session-limit", [B]: { verdictAtMs: MIN },
    } })
    assert.equal((await run(world)).outcome, "verdict")
    assert.deepEqual(ended(world), [["tool_unavailable", "quota"]])
    assert.deepEqual(world.dispatched.map(item => [item.reviewer, item.at]), [[A, 0], [B, 0]])
  })

  it("ends a quota exit as tool_unavailable and dispatches the next other-lab reviewer at once", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: "quota", [B]: { pickupAtMs: 30_000, outputUntilMs: MIN, verdictAtMs: MIN } } })
    assert.equal((await run(world)).outcome, "verdict")
    assert.deepEqual(ended(world), [["tool_unavailable", "quota"]])
    assert.deepEqual(world.dispatched.map((item) => [item.reviewer, item.at]), [[A, 0], [B, 0]])
    assert.equal(world.starts[1].reason, "next-other-lab")
    assert.equal(world.starts[1].previousReviewer, A)
  })

  it("assigns no same-lab reviewer before the window, then one outside the author history with its reason", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    assert.deepEqual(await run(world), { outcome: "same-lab-ended" })
    const sameLab = world.dispatched.filter((item) => item.reviewer === SAME)
    assert.equal(sameLab.length, 1)
    assert.ok(sameLab[0].at >= 15 * MIN, `same-lab at ${sameLab[0].at}`)
    assert.equal(sameLab[0].sameLab, true, "dispatched with the fresh-session flags and the environment allowlist")
    assert.deepEqual(world.dispatched.slice(0, 2).map((item) => item.reviewer), [A, B])
    const record = foldReviewRecord(world.events)
    assert.equal(record.tier, "same-lab")
    assert.equal(record.fallbackReason, "other-lab-unavailable")
    assert.deepEqual(record.attempts.map((attempt) => [attempt.reviewer, attempt.outcome]), [[A, "unresponsive"], [B, "unresponsive"], [SAME, "unresponsive"]])
  })

  it("keeps a progressing reviewer past the window, stops it at attempt_max, and tries the untried one before the same lab", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: { pickupAtMs: 30_000, outputUntilMs: 60 * MIN } } })
    await run(world)
    const at = (name) => world.dispatched.find((item) => item.reviewer === name)?.at
    assert.equal(at(B), 45 * MIN, "B is tried when A stops at attempt_max")
    assert.ok(at(SAME) >= 50 * MIN, `no same-lab reviewer while A progresses or B is untried (at ${at(SAME)})`)
    assert.deepEqual(ended(world).slice(0, 2), [["stopped-at-max", "attempt_max"], ["unresponsive", "no-pickup"]])
  })

  it("does not assign the same lab while a second other-lab reviewer is untried, even past the window", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: { pickupAtMs: 30_000, outputUntilMs: 20 * MIN } } })
    await run(world)
    const order = world.dispatched.map((item) => [item.reviewer, item.at])
    assert.deepEqual(order[0], [A, 0])
    assert.deepEqual(order[1], [B, 25 * MIN], "A goes silent at minute 20 and ends at 25; B is tried next")
    assert.equal(order[2][0], SAME)
    assert.ok(order[2][1] >= 30 * MIN)
  })

  it("ends an attempt with no pickup within the silence limit and aborts its runner", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [B]: { pickupAtMs: 30_000, outputUntilMs: MIN, verdictAtMs: MIN } } })
    await run(world)
    assert.deepEqual(ended(world)[0], ["unresponsive", "no-pickup"])
    assert.deepEqual(world.aborted, [world.dispatched[0].attemptId])
    assert.equal(world.dispatched[1].at, 5 * MIN)
  })

  for (const present of [true, false]) {
    it("probes the assigned same-lab peer before a backup, present=" + present, async () => {
      const clock = createFakeClock()
      const winner = present ? SAME : B
      const world = createWorld({ clock, reviewer: SAME, behaviors: { [winner]: { verdictAtMs: MIN } } })
      const probes = []
      await run(world, { candidates: { otherLab: [], sameLab: [B, SAME] }, maxAttempts: 1,
        probe: async name => { probes.push(name); return name !== SAME || present } })
      assert.deepEqual(probes, present ? [SAME] : [SAME, B])
      assert.deepEqual(world.dispatched.map(item => item.reviewer), [winner])
    })
  }

  it("goes to the same lab at once when no other-lab agent is configured", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, reviewer: SAME, behaviors: { [SAME]: { pickupAtMs: 30_000, outputUntilMs: MIN, verdictAtMs: MIN } } })
    assert.equal((await run(world, { candidates: { otherLab: [], sameLab: [SAME] } })).outcome, "verdict")
    assert.deepEqual(world.dispatched.map((item) => [item.reviewer, item.at]), [[SAME, 0]])
    assert.equal(world.starts[0].reason, "no-other-lab-configured")
    assert.equal(foldReviewRecord(world.events).fallbackReason, "no-other-lab-configured")
  })

  it("escalates a linked window expiring during the only permitted attempt", async () => {
    const world = createWorld({ clock: createFakeClock(), prNumber: "42" })
    const result = await run(world, {
      maxAttempts: 1, policy: { ...POLICY, otherLabWindowMs: POLICY.silenceLimitMs },
    })
    assert.deepEqual(result, { outcome: "escalation", reason: "pr-linked" })
    assert.deepEqual(world.dispatched.map(item => item.reviewer), [A])
    assert.deepEqual(world.events.slice(-2).map(e => e.type), ["review-attempt-ended", "review-escalation"])
  })

  it("with a linked PR, dispatches only the recorded reviewer, again at each silence limit, and escalates at the window's end", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, prNumber: "42" })
    assert.deepEqual(await run(world), { outcome: "escalation", reason: "pr-linked" })
    assert.ok(world.dispatched.every((item) => item.reviewer === A), "no reassignment while a PR is linked")
    assert.deepEqual(world.dispatched.map((item) => item.at), [0, 10 * MIN])
    assert.equal(world.events.at(-1).type, "review-escalation")
    assert.equal(world.events.at(-1).details.reason, "pr-linked")
  })

  it("ends an attempt whose dispatcher was killed as unresponsive (dispatcher-lost) and continues", async () => {
    const clock = createFakeClock()
    const orphan = { type: "review-attempt", actor: OWNER, recordedAt: clock.iso(), details: { attemptId: "orphan", requestId: "r1", reviewer: A, tier: "other-lab", head: "h1", startedAt: clock.iso(), opened: "dispatch" } }
    const world = createWorld({ clock, events: [orphan], behaviors: { [B]: { pickupAtMs: 30_000, outputUntilMs: MIN, verdictAtMs: MIN } } })
    assert.equal((await run(world)).outcome, "verdict")
    assert.deepEqual(ended(world)[0], ["unresponsive", "dispatcher-lost"])
    assert.deepEqual(world.dispatched.map((item) => [item.reviewer, item.at]), [[B, 5 * MIN]])
  })

  it("escalates instead of a third same-lab round after two same-lab requests for changes", async () => {
    const clock = createFakeClock()
    const prior = []
    for (const [index, requestId] of ["p1", "p2"].entries()) {
      prior.push(
        { type: "review-attempt", actor: OWNER, recordedAt: clock.iso(), details: { attemptId: `s${index}`, requestId, reviewer: SAME, tier: "same-lab", reason: "other-lab-unavailable", head: "h0", startedAt: clock.iso() } },
        { type: "request-changes", actor: SAME, recordedAt: clock.iso(), details: { attemptId: `s${index}`, tier: "same-lab" } },
      )
    }
    const world = createWorld({ clock })
    world.events.splice(1, 0, ...prior)
    assert.deepEqual(await run(world), { outcome: "escalation", reason: "same-lab-limit" })
    assert.ok(world.dispatched.every((item) => item.reviewer !== SAME))
    assert.equal(world.events.filter((event) => event.type === "review-escalation").length, 1)
  })

  it("blocks repeated assigned same-lab dispatches once per request and still accepts another lab", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, reviewer: SAME, behaviors: { [SAME]: "exit0", [A]: "exit0" } })
    for (const attemptId of ["one", "two"]) {
      world.events.push(
        { type: "review-attempt", details: { attemptId, reviewer: SAME, tier: "same-lab" } },
        { type: "request-changes", actor: SAME, details: { attemptId } },
      )
    }
    const binding = { key: "current" }
    const assigned = { reviewer: SAME, tier: "same-lab", binding }
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await run(world, { assigned }), { outcome: "escalation", reason: "same-lab-limit" })
    }
    assert.equal(world.starts.length, 0)
    assert.equal(world.lane.status, "needs-review")
    const warnings = world.events.filter(e => e.type === "review-escalation")
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].details.requestId, foldReviewRecord(world.events).request.id)
    world.lane.reviewer = A
    await run(world, { assigned: { reviewer: A, tier: "other-lab", binding } })
    assert.deepEqual(world.dispatched.map(item => item.reviewer), [A])
  })

  it("makes exactly one dispatch with maxAttempts 1", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    assert.deepEqual(await run(world, { maxAttempts: 1 }), { outcome: "attempts-done" })
    assert.equal(world.dispatched.length, 1)
  })

  it("starts a new request when the owner moves the head, and not when the active reviewer commits", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: { pickupAtMs: 30_000, outputUntilMs: 10 * MIN } } })
    clock.at(2 * MIN, () => { world.lane.head = "h2"; world.lane.headMovedByReviewer = true })
    clock.at(3 * MIN, () => { world.lane.head = "h3"; world.lane.headMovedByReviewer = false })
    clock.at(4 * MIN, () => { world.lane.status = "changes-requested" })
    await run(world)
    const requests = world.events.filter((event) => event.type === "review-request")
    assert.deepEqual(requests.map((event) => event.details.head), ["h1", "h3"], "the reviewer's own commit at h2 is no new head")
    assert.deepEqual(ended(world)[0], ["superseded", "new-head"])
    assert.ok(Date.parse(requests[1].details.requestedAt) >= clock.now() - clock.elapsed() + 3 * MIN, "a new window starts")
    assert.equal(world.dispatched.at(-1).reviewer, A, "the new request starts with the lane's other-lab reviewer")
  })

  it("re-probes a tried reviewer at each silence limit until the window ends, then escalates with no same-lab candidate", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: "fail" } })
    assert.deepEqual(await run(world, { candidates: { otherLab: [A], sameLab: [] } }), { outcome: "escalation", reason: "no-reviewer" })
    assert.deepEqual(world.dispatched.map((item) => item.at), [0, 5 * MIN, 10 * MIN])
    assert.ok(ended(world).every(([outcome]) => outcome === "failed"))
  })

  it("retries the available reviewer at each silence limit when another candidate keeps failing its probe", async () => {
    // Lane review (codex-reviewer) repro: the reviewer that failed its probe
    // was picked again on every re-probe and the available one never was.
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: "fail" } })
    const result = await run(world, { candidates: { otherLab: [A, B], sameLab: [] }, probe: async (name) => name !== B })
    assert.deepEqual(result, { outcome: "escalation", reason: "no-reviewer" })
    assert.deepEqual(world.dispatched.map((entry) => [entry.reviewer, entry.at]), [[A, 0], [A, 5 * MIN], [A, 10 * MIN]])
  })

  it("ends a picked-up attempt a silence limit after its output stops", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: { pickupAtMs: 30_000, outputUntilMs: MIN } } })
    assert.deepEqual(await run(world, { maxAttempts: 1 }), { outcome: "attempts-done" })
    assert.deepEqual(ended(world), [["unresponsive", "no-progress"]])
    assert.equal(clock.elapsed(), 6 * MIN)
  })

  it("calls a clean exit with no verdict a failure, never an approval", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: "exit0", [B]: "exit0" } })
    await run(world, { candidates: { otherLab: [A, B], sameLab: [] } })
    assert.equal(world.lane.status, "needs-review")
    assert.deepEqual(ended(world).slice(0, 2), [["failed", "exited without a verdict"], ["failed", "exited without a verdict"]])
  })

  for (const answer of [undefined, null, 0, "false", { status: "excluded" }]) {
    it(`never counts an inconclusive probe (${JSON.stringify(answer)}) as presence or outage`, async () => {
      const world = createWorld({ clock: createFakeClock() })
      const result = await run(world, { probe: async name => name === A ? answer : name === SAME, maxAttempts: 1 })
      assert.deepEqual(world.dispatched, [])
      assert.deepEqual(result, { outcome: "escalation", reason: "no-reviewer" })
    })
  }

  it("names only the reviewers that could not be checked when it escalates", async () => {
    // Lane d, 2026-12-22: the quota exits were recorded, but nothing said that
    // the unchecked reviewer was what held the same-lab fallback back.
    const world = createWorld({ clock: createFakeClock(), behaviors: { [A]: "quota" } })
    const result = await run(world, { probe: async name => name === B ? undefined : true })
    assert.deepEqual(result, { outcome: "escalation", reason: "no-reviewer" })
    assert.ok(world.dispatched.every(item => item.reviewer === A), "the same-lab reviewer stays unselected")
    assert.deepEqual(world.events.at(-1).details.unchecked, [B])
  })

  it("records no unchecked reviewer when every probe was conclusive", async () => {
    const world = createWorld({ clock: createFakeClock() })
    await run(world, { probe: async () => false })
    assert.equal(world.events.at(-1).details.reason, "no-reviewer")
    assert.ok(!("unchecked" in world.events.at(-1).details))
  })

  it("discards a prior failure when a later probe is inconclusive", async () => {
    const world = createWorld({ clock: createFakeClock() })
    const probes = []
    const probe = async name => {
      probes.push(name)
      return name === A && probes.length > 1 ? undefined : name === SAME
    }
    assert.deepEqual(await run(world, { probe }), { outcome: "escalation", reason: "no-reviewer" })
    assert.ok(!probes.includes(SAME))
    assert.deepEqual(world.dispatched, [])
  })

  it("counts a failed probe as tried and records no attempt for it", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [B]: { pickupAtMs: 30_000, outputUntilMs: MIN, verdictAtMs: MIN } } })
    const probe = async (name) => name !== A
    assert.equal((await run(world, { probe })).outcome, "verdict")
    assert.deepEqual(world.dispatched.map((item) => [item.reviewer, item.at]), [[B, 0]])
  })

  it("escalates when the start of an attempt is refused (row 20)", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock, behaviors: { [A]: "quota" }, refuse: (args) => args.reviewer === B })
    assert.deepEqual(await run(world), { outcome: "escalation", reason: "reassignment-refused" })
    assert.equal(world.lane.reviewer, A)
  })

  it("does not dispatch once the request lock is no longer this holder's", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    assert.deepEqual(await run(world, { lock: { stillHeld: async () => false } }), { outcome: "lock-lost" })
    assert.equal(world.dispatched.length, 0)
  })

  it("makes no change while nothing calls it, however long (invariant 2)", async () => {
    const clock = createFakeClock()
    const world = createWorld({ clock })
    const before = JSON.stringify(world.events)
    await clock.advance(60 * MIN)
    assert.equal(JSON.stringify(world.events), before)
    assert.equal(world.lane.reviewer, A)
  })
})

describe("runReviewRequest with a real runner process", TIMEOUT, () => {
  const roots = []
  const children = []
  // A runner the loop failed to stop (lane review M15) is killed here, so the
  // test fails at its timeout instead of keeping the process alive.
  after(async () => {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL")
    await Promise.all(roots.map((root) => fs.rm(root, { recursive: true, force: true })))
  })

  it("stops a silent runner's process when its attempt ends", async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-request-runner-")))
    roots.push(root)
    const shim = await installFakeRunner(path.join(root, "bin"), "codex")
    const logPath = path.join(root, "log.jsonl")
    const scenarioPath = await writeFakeRunnerScenario(path.join(root, "scenario.json"), { default: [{ do: "silent" }] })
    const clock = { now: () => Date.now(), iso: () => new Date().toISOString(), elapsed: () => 0 }
    const world = createWorld({ clock: { ...clock, sleep: async () => {}, atTime: () => {} } })
    world.runAttempt = async ({ reviewer, signal }) => {
      const child = spawn(shim, [], { env: { ...withoutLaneScope(), ...fakeRunnerEnv({ scenarioPath, logPath }), BTRAIN_AGENT: reviewer }, stdio: "ignore" })
      children.push(child)
      const exit = new Promise((resolve) => child.on("close", (code) => resolve({ exitCode: code })))
      signal.addEventListener("abort", () => child.kill("SIGTERM"))
      return { exit, tail: () => "", lastOutputAt: () => null, executable: "codex" }
    }
    const result = await runReviewRequest({
      ...world,
      candidates: { otherLab: [A], sameLab: [] },
      policy: { otherLabWindowMs: 1_000, silenceLimitMs: 300, attemptMaxMs: 5_000 },
      pollIntervalMs: 20,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: () => Date.now(),
      newId,
    })
    assert.deepEqual(result, { outcome: "escalation", reason: "no-reviewer" })
    assert.ok(children.every(child => child.exitCode !== null || child.signalCode), "all children stopped before return")
    assert.ok(children.length >= 2, `re-probed at the silence limit: ${children.length} starts`)
    // Each runner ended by the abort's SIGTERM: a slow machine may kill it
    // before node has installed its handler (signal SIGTERM) or after (the
    // fake logs it and exits 143). None stayed silent until the test ended.
    for (const child of children) {
      assert.ok(child.signalCode === "SIGTERM" || child.exitCode === 143, `ended by the abort: ${child.signalCode} ${child.exitCode}`)
    }
    const exits = (await readFakeRunnerLog(logPath)).filter((entry) => entry.kind === "exit")
    assert.ok(exits.every((entry) => entry.reason === "SIGTERM"), "no runner ended for another reason")
  })
})
