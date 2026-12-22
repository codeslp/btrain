// Spec 023 FR-5 and the plan's WS2 step 3 and 4 (task T010): the reviewer's
// pickup and progress signals, and the owner's pickup of a fix-confirmation
// lane. `recordReviewActivity` owns no I/O: these tests pass it an in-memory
// event log, a lane, and a lock, the way `cli.mjs` passes the core functions.
import "./helpers/session-env.mjs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import {
  PROGRESS_MIN_INTERVAL_MS,
  activityKindFor,
  recordReviewActivity,
} from "../src/brain_train/review/activity.mjs"
import { foldReviewRecord } from "../src/brain_train/review/record.mjs"
import { manualVerdictId, verdictAttempt, verifyAttempt, verifyManualVerdict } from "../src/brain_train/review/continuity.mjs"

const HEAD = "a".repeat(40)
const FIX_HEAD = "b".repeat(40)
const T0 = Date.UTC(2026, 10, 25, 12, 0, 0)

function ev(type, { actor = "claude", details, after, at } = {}) {
  return { version: 1, recordedAt: at || new Date(T0).toISOString(), laneId: "e", type, actor, ...(after ? { after } : {}), ...(details ? { details } : {}) }
}

function needsReviewLog({ reviewer = "codex-reviewer" } = {}) {
  return [
    ev("claim", { after: { owner: "claude", reviewer, status: "in-progress" } }),
    ev("review-request", { details: { requestId: "r1", branch: "refs/heads/feat/x", head: HEAD, otherLab: [reviewer], sameLab: [] } }),
    ev("review-attempt", { details: { attemptId: "t1", requestId: "r1", reviewer, previousReviewer: "", reason: "", tier: "other-lab", head: HEAD, opened: "dispatch", by: "btrain-system" } }),
  ]
}

function fixConfirmationLog() {
  return [
    ...needsReviewLog(),
    ev("fix-applied", {
      actor: "codex-reviewer",
      details: { attemptId: "t1", fixBase: HEAD, fixHead: FIX_HEAD, commits: [FIX_HEAD], round: 1, files: ["src/x.mjs"], changedLines: 3 },
    }),
  ]
}

/**
 * An in-memory harness. `events` is the lane's log; `lane` is what
 * `readLane()` returns. The lock records that every read and write happens
 * while it is held.
 */
function harness({ events, lane = { status: "needs-review", owner: "claude", reviewer: "codex-reviewer" }, start = T0 } = {}) {
  const state = { events: [...events], lane: { ...lane }, clock: start, locked: false, lockCalls: 0, unlockedAccess: [] }
  const io = {
    now: () => new Date(state.clock),
    async withLaneLock(fn) {
      state.lockCalls += 1
      assert.equal(state.locked, false, "the lane lock is not re-entered")
      state.locked = true
      try {
        return await fn()
      } finally {
        state.locked = false
      }
    },
    async readLane() {
      if (!state.locked) state.unlockedAccess.push("readLane")
      return { ...state.lane }
    },
    async readEvents() {
      if (!state.locked) state.unlockedAccess.push("readEvents")
      return [...state.events]
    },
    async appendEvent(event) {
      if (!state.locked) state.unlockedAccess.push("appendEvent")
      // appendWorkflowEvent stamps recordedAt; the harness stamps the clock.
      state.events.push({ version: 1, recordedAt: new Date(state.clock).toISOString(), ...event })
    },
  }
  const run = (kind, agentName, { status = "verified", laneId = "e", attemptId } = {}) =>
    recordReviewActivity({ laneId, kind, attemptId, identity: { status, agentName }, ...io })
  const written = () => state.events.slice(events.length)
  return { state, io, run, written, advance: (ms) => (state.clock += ms) }
}

describe("activityKindFor", () => {
  it("maps a bare `btrain handoff` to a pickup and other lane commands to progress", () => {
    assert.equal(activityKindFor("handoff", ""), "pickup")
    assert.equal(activityKindFor("handoff"), "pickup")
    assert.equal(activityKindFor("handoff", "update"), "progress")
    assert.equal(activityKindFor("handoff", "resolve"), "progress")
    assert.equal(activityKindFor("review", "code"), "progress")
    assert.equal(activityKindFor("pr", "poll"), "progress")
    assert.equal(activityKindFor("pr", "create"), "progress")
  })

  it("maps `btrain pr status` and commands that are not lane-scoped handlers to nothing", () => {
    assert.equal(activityKindFor("pr", "status"), "")
    assert.equal(activityKindFor("status", ""), "")
    assert.equal(activityKindFor("loop", ""), "")
    assert.equal(activityKindFor("doctor", ""), "")
    assert.equal(activityKindFor("", ""), "")
  })
})

describe("recordReviewActivity: the reviewer of the open attempt", () => {
  it("writes one pickup for the dispatched reviewer's first `btrain handoff`, and none for the second", async () => {
    const h = harness({ events: needsReviewLog() })
    const first = await h.run("pickup", "codex-reviewer")
    assert.equal(first.written, "review-pickup")
    assert.deepEqual(h.written().map((e) => [e.type, e.actor, e.laneId, e.details.attemptId, e.details.at]), [
      ["review-pickup", "codex-reviewer", "e", "t1", new Date(T0).toISOString()],
    ])

    h.advance(5 * 60_000)
    const second = await h.run("pickup", "codex-reviewer")
    assert.equal(second.written, "")
    assert.equal(h.written().length, 1)
    assert.deepEqual(h.state.unlockedAccess, [])
  })

  it("after the pickup, the fold shows in-review while the stored status stays needs-review", async () => {
    const h = harness({ events: needsReviewLog() })
    await h.run("pickup", "codex-reviewer")
    const record = foldReviewRecord(h.state.events, { status: h.state.lane.status })
    assert.equal(record.display, "in-review")
    assert.equal(h.state.lane.status, "needs-review")
  })

  it("writes one progress for `btrain review code`, none again within a minute, and one after it", async () => {
    const h = harness({ events: needsReviewLog() })
    assert.equal((await h.run("progress", "codex-reviewer")).written, "review-progress")
    h.advance(PROGRESS_MIN_INTERVAL_MS - 1)
    assert.equal((await h.run("progress", "codex-reviewer")).written, "")
    h.advance(1)
    assert.equal((await h.run("progress", "codex-reviewer")).written, "review-progress")
    assert.deepEqual(h.written().map((e) => e.type), ["review-progress", "review-progress"])
    assert.equal(PROGRESS_MIN_INTERVAL_MS, 60_000)
  })

  it("counts the minute from the pickup too", async () => {
    const h = harness({ events: needsReviewLog() })
    await h.run("pickup", "codex-reviewer")
    h.advance(30_000)
    assert.equal((await h.run("progress", "codex-reviewer")).written, "")
    h.advance(30_000)
    assert.equal((await h.run("progress", "codex-reviewer")).written, "review-progress")
  })

  it("writes progress when the last signal's time is in the future (a skewed clock never silences the reviewer)", async () => {
    const h = harness({ events: needsReviewLog() })
    await h.run("pickup", "codex-reviewer")
    h.advance(-10 * 60_000)
    assert.equal((await h.run("progress", "codex-reviewer")).written, "review-progress")
  })

  it("matches the attempt's reviewer without regard to case", async () => {
    const h = harness({ events: needsReviewLog({ reviewer: "Codex-Reviewer" }) })
    assert.equal((await h.run("pickup", "codex-reviewer")).written, "review-pickup")
  })

  it("writes progress for a reviewer that has not picked up, and the display stays needs-review", async () => {
    const h = harness({ events: needsReviewLog() })
    assert.equal((await h.run("progress", "codex-reviewer")).written, "review-progress")
    assert.equal(foldReviewRecord(h.state.events, { status: "needs-review" }).display, "")
  })
})

describe("recordReviewActivity: a dispatched session's first action", () => {
  it("records the first command bound to the open attempt as its pickup, then progress", async () => {
    const h = harness({ events: needsReviewLog() })
    assert.equal((await h.run("progress", "codex-reviewer", { attemptId: "t1" })).written, "review-pickup")
    assert.equal(foldReviewRecord(h.state.events, { status: "needs-review" }).display, "in-review")
    h.advance(PROGRESS_MIN_INTERVAL_MS - 1)
    assert.equal((await h.run("progress", "codex-reviewer", { attemptId: "t1" })).written, "")
    h.advance(1)
    assert.equal((await h.run("progress", "codex-reviewer", { attemptId: "t1" })).written, "review-progress")
    assert.equal((await h.run("pickup", "codex-reviewer", { attemptId: "t1" })).written, "")
    assert.deepEqual(h.written().map((e) => e.type), ["review-pickup", "review-progress"])
    assert.deepEqual(h.state.unlockedAccess, [])
  })

  it("does not hold the pickup back for a minute after unbound progress", async () => {
    const h = harness({ events: needsReviewLog() })
    assert.equal((await h.run("progress", "codex-reviewer")).written, "review-progress")
    assert.equal((await h.run("progress", "codex-reviewer", { attemptId: "t1" })).written, "review-pickup")
  })

  it("writes nothing for another agent, an unverified actor, an old attempt, or an ended one", async () => {
    const h = harness({ events: needsReviewLog() })
    assert.equal((await h.run("progress", "claude", { attemptId: "t1" })).written, "")
    assert.equal((await h.run("progress", "codex-reviewer", { attemptId: "t1", status: "ambiguous" })).written, "")
    assert.equal((await h.run("progress", "codex-reviewer", { attemptId: "t0" })).written, "")
    assert.equal(h.written().length, 0)
    const ended = harness({ events: [...needsReviewLog(), ev("review-attempt-ended", { details: { attemptId: "t1", outcome: "unresponsive" } })] })
    assert.equal((await ended.run("progress", "codex-reviewer", { attemptId: "t1" })).written, "")
  })
})

describe("recordReviewActivity: writes nothing", () => {
  it("for another agent, the lane's owner included", async () => {
    for (const agent of ["claude-reviewer", "claude", "gemini"]) {
      const h = harness({ events: needsReviewLog() })
      assert.equal((await h.run("pickup", agent)).written, "", agent)
      assert.equal((await h.run("progress", agent)).written, "", agent)
      assert.equal(h.written().length, 0, agent)
    }
  })

  it("for an unverified actor, and does not take the lane lock", async () => {
    for (const status of ["unknown", "ambiguous", "unconfigured", ""]) {
      const h = harness({ events: needsReviewLog() })
      const result = await h.run("pickup", "codex-reviewer", { status })
      assert.equal(result.written, "", status)
      assert.equal(h.state.lockCalls, 0, status)
    }
    const h = harness({ events: needsReviewLog() })
    assert.equal((await recordReviewActivity({ laneId: "e", kind: "pickup", ...h.io })).written, "")
    assert.equal((await h.run("pickup", "", { status: "verified" })).written, "")
    assert.equal(h.state.lockCalls, 0)
  })

  it("for `btrain pr status` and other untracked commands, and for no lane, without the lock", async () => {
    const h = harness({ events: needsReviewLog() })
    assert.equal((await h.run(activityKindFor("pr", "status"), "codex-reviewer")).written, "")
    assert.equal((await h.run("pickup", "codex-reviewer", { laneId: "" })).written, "")
    assert.equal((await h.run("bogus", "codex-reviewer")).written, "")
    assert.equal(h.state.lockCalls, 0)
    assert.equal(h.written().length, 0)
  })

  it("when the lane has no open attempt", async () => {
    const ended = [...needsReviewLog(), ev("review-attempt-ended", { details: { attemptId: "t1", outcome: "unresponsive", detail: "" } })]
    const h = harness({ events: ended })
    assert.equal((await h.run("pickup", "codex-reviewer")).written, "")
    assert.equal((await h.run("progress", "codex-reviewer")).written, "")
    assert.equal(foldReviewRecord(h.state.events, { status: "needs-review" }).display, "")

    const none = harness({ events: needsReviewLog().slice(0, 1) })
    assert.equal((await none.run("pickup", "codex-reviewer")).written, "")
  })

  it("when the lane is no longer in needs-review", async () => {
    for (const status of ["ready-for-pr", "changes-requested", "in-progress", "pr-review"]) {
      const h = harness({ events: needsReviewLog(), lane: { status, owner: "claude", reviewer: "codex-reviewer" } })
      assert.equal((await h.run("pickup", "codex-reviewer")).written, "", status)
      assert.equal((await h.run("progress", "codex-reviewer")).written, "", status)
    }
  })

  it("for an attempt from before the lane's last claim", async () => {
    const reclaimed = [...needsReviewLog(), ev("claim", { after: { owner: "claude", reviewer: "codex-reviewer", status: "in-progress" } })]
    const h = harness({ events: reclaimed })
    assert.equal((await h.run("pickup", "codex-reviewer")).written, "")
  })

  it("for the previous reviewer once a lane agent changed the reviewer", async () => {
    const changed = [...needsReviewLog(), ev("update", { details: {}, after: { reviewer: "gemini" } })]
    changed[changed.length - 1].before = { reviewer: "codex-reviewer" }
    const h = harness({ events: changed, lane: { status: "needs-review", owner: "claude", reviewer: "gemini" } })
    assert.equal((await h.run("pickup", "codex-reviewer")).written, "")
    assert.equal((await h.run("pickup", "gemini")).written, "")
  })
})

describe("recordReviewActivity: the owner's pickup of a fix-confirmation lane", () => {
  const lane = { status: "fix-confirmation", owner: "claude", reviewer: "codex-reviewer" }

  it("writes one pickup naming the fix head, and the fold shows confirming-fix", async () => {
    const h = harness({ events: fixConfirmationLog(), lane })
    assert.equal((await h.run("pickup", "claude")).written, "review-pickup")
    const [pickup] = h.written()
    assert.equal(pickup.actor, "claude")
    assert.equal(pickup.details.fixHead, FIX_HEAD)
    assert.equal(pickup.details.attemptId, "t1")
    assert.equal(pickup.details.at, new Date(T0).toISOString())
    assert.equal(foldReviewRecord(h.state.events, { status: "fix-confirmation" }).display, "confirming-fix")

    assert.equal((await h.run("pickup", "claude")).written, "")
    assert.equal(h.written().length, 1)
  })

  it("writes nothing for the fix author, another agent, or a progress command", async () => {
    const h = harness({ events: fixConfirmationLog(), lane })
    assert.equal((await h.run("pickup", "codex-reviewer")).written, "")
    assert.equal((await h.run("pickup", "gemini")).written, "")
    assert.equal((await h.run("progress", "claude")).written, "")
    assert.equal(h.written().length, 0)
  })

  it("writes nothing for an owner who is also the fix author (the fold would never count it)", async () => {
    const h = harness({ events: fixConfirmationLog(), lane: { ...lane, owner: "codex-reviewer" } })
    assert.equal((await h.run("pickup", "codex-reviewer")).written, "")
    assert.equal(h.written().length, 0)
  })

  it("writes nothing once the fix is confirmed, or when the lane is not in fix-confirmation", async () => {
    const confirmed = [...fixConfirmationLog(), ev("fix-confirmed", { details: { how: "confirm-fix", fixHead: FIX_HEAD } })]
    assert.equal((await harness({ events: confirmed, lane }).run("pickup", "claude")).written, "")
    const elsewhere = harness({ events: fixConfirmationLog(), lane: { ...lane, status: "in-progress" } })
    assert.equal((await elsewhere.run("pickup", "claude")).written, "")
  })

  it("omits the attempt id when the fix has none, and the fold still counts the pickup", async () => {
    const log = fixConfirmationLog()
    delete log[log.length - 1].details.attemptId
    log.splice(2, 1) // no attempt at all: a fix recorded before the request loop
    const h = harness({ events: log, lane })
    assert.equal((await h.run("pickup", "claude")).written, "review-pickup")
    const [pickup] = h.written()
    assert.equal("attemptId" in pickup.details, false)
    assert.equal(pickup.details.fixHead, FIX_HEAD)
    assert.equal(foldReviewRecord(h.state.events, { status: "fix-confirmation" }).display, "confirming-fix")
  })
})

describe("manual pickup under the handoff lock", () => {
  async function fixture(t, reviewer = "peer", branch = "review") {
    const { execFileSync } = await import("node:child_process")
    const { mkdtemp, rm } = await import("node:fs/promises")
    const { tmpdir } = await import("node:os")
    const { join } = await import("node:path")
    const { bindingFor } = await import("../src/brain_train/review/continuity.mjs")
    const repoRoot = await mkdtemp(join(tmpdir(), "pickup-"))
    t.after(() => rm(repoRoot, { recursive: true, force: true }))
    const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim()
    git("init", "-q", "-b", "review")
    const commit = () => git("-c", "user.email=test@example.invalid", "-c", "user.name=Test",
      "commit", "--allow-empty", "-qm", "fixture")
    commit()
    const lane = { owner: "writer", reviewer, status: "needs-review", reviewHead: git("rev-parse", "HEAD"),
      headBranch: branch, lastUpdated: new Date(T0).toISOString(), lockedFiles: ["src/"] }
    const config = { agents: { active: ["writer", "peer", "local", "unknown"],
      runners: { writer: "codex", peer: "claude", local: "notify", unknown: "notify" },
      labs: { writer: "openai", peer: "anthropic", local: "openai" } } }
    const events = [ev("claim", { after: { owner: "writer", reviewer } })]
    const request = () => events.push(ev("review-request", { actor: lane.owner, details: { by: "btrain-system",
      ...bindingFor(repoRoot, config, lane, events, "e"), requestId: "r" + events.length,
    } }))
    request()
    let locked = false
    const run = (opts = {}) => recordReviewActivity({
      kind: "pickup", laneId: "e", identity: { status: "verified", agentName: reviewer },
      withLaneLock: async fn => {
        assert.equal(locked, false)
        locked = true
        try { return await fn() } finally { locked = false }
      },
      readLane: () => lane, readEvents: () => events,
      appendEvent: event => { assert.ok(locked); events.push(event) },
      now: () => new Date(T0 + 1000), manualPickup: { repoRoot, config }, ...opts,
    })
    return { repoRoot, lane, config, events, request, run, git, commit }
  }

  it("checks the dispatched request and attempt against the lane before accepting evidence", async t => {
    const { repoRoot, lane, config, events, git, commit } = await fixture(t)
    const by = "btrain-system"
    events[1].actor = lane.owner
    events[1].details.by = by
    events.push(ev("review-attempt", { actor: lane.owner, details: {
      by, schema: 1, attemptId: "a1", requestId: "r1", reviewer: "peer", nonce: "generation",
      opened: "dispatch", tier: "other-lab", lab: "anthropic", head: lane.reviewHead,
      startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60000).toISOString(),
    } }))
    for (const [key, value] of Object.entries({
      BTRAIN_PEER_REVIEW: "1",
      BTRAIN_PEER_REVIEW_ROUND: JSON.stringify({ id: "a1", nonce: "generation", updated: lane.lastUpdated }),
    })) {
      const old = process.env[key]
      t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old })
      process.env[key] = value
    }
    const verify = history => verifyAttempt({ repoRoot, lane, laneId: "e", config, events: history, actor: "peer" })
    git("branch", "alias")
    git("switch", "-qc", "other")
    commit()
    assert.equal((await verify(events)).attemptId, "a1")
    for (const mutate of [
      log => { log[1].details.branch = "alias" },
      log => { log[1].actor = "peer" },
      log => { log[1].details.head = "" },
      log => { log[2].details.head = "" },
      log => { log[2].actor = "peer" },
      log => { log[2].details.by = "peer" },
      log => { log[2].details.lab = "openai" },
      log => { log[2].laneId = "b" },
      log => { log.push(log[2]) },
    ]) {
      const history = structuredClone(events)
      mutate(history)
      await assert.rejects(verify(history), /attempt ended or its inputs changed/, String(mutate))
    }
    git("update-ref", "refs/heads/review", "HEAD")
    await assert.rejects(verify(events), /review head changed/)
  })

  it("opens one attempt at the request branch and records pickup after the attempt", async t => {
    const { run, git, commit, events, lane } = await fixture(t)
    git("switch", "-qc", "other")
    commit()
    assert.equal((await run()).written, "review-pickup")
    assert.equal((await run()).written, "")
    assert.deepEqual(events.slice(2).map(e => e.type), ["review-attempt", "review-pickup"])
    const attempt = events[2].details
    assert.equal(attempt.head, lane.reviewHead)
    assert.equal(attempt.opened, "pickup")
    assert.equal(attempt.requestId, "r1")
    assert.equal(attempt.tier, "other-lab")
    assert.ok(Date.parse(attempt.deadline) > T0 + 1000)
    assert.equal(attempt.attemptId, events[3].details.attemptId)
  })

  it("rechecks the recorded request and policy before launching the selected worker", async t => {
    const { runAssignedReview } = await import("../src/brain_train/review/continuity.mjs")
    for (const change of ["none", "policy", "removed", "actor", "nonce", "lock", "ended", "replaced", "linked", "binding", "lab", "same", "unauthorized"]) {
      const { lane, config, repoRoot, events } = await fixture(t)
      events.pop()
      const same = change === "same" || change === "unauthorized"
      if (same) {
        config.agents.labs.peer = "openai"
        config.agents.runners.local = "gemini"
        config.agents.labs.local = "google"
        if (change === "same") {
          events[0].details = { sameLabReviewOverride: "id" }
          events.unshift(receipt())
        }
      }
      let live = config
      let held = true
      const launches = []
      const dispatch = () => runAssignedReview({
        repoRoot, config, lane, laneId: "e", agentName: "peer", runner: { command: "claude" },
        timeoutMs: 60000, now: () => T0, lock: { nonce: "lease", stillHeld: async () => held },
        readLane: () => change === "linked" && events.length >= 3 ? { ...lane, prNumber: 12 } : lane,
        readEvents: () => events, underLock: fn => fn(), readPolicy: () => live,
        append: event => events.push(event), onEvent() {},
        publishAttempt: async (details, validate) => {
          await validate(lane, events)
          events.push({ type: "review-attempt", laneId: "e", actor: lane.owner,
            details: { ...details, schema: 1, by: "btrain-system", nonce: "lease", lab: config.agents.labs.peer } })
          if (change === "binding") events[1].details.key = "stale"
          if (change === "lab") events[2].details.lab = "other"
          if (change === "policy") live = { ...config, review: { attempt_max: "30m" } }
          if (change === "removed") events[1].details.otherLab = []
          if (change === "actor") events[2].details.reviewer = "writer"
          if (change === "nonce") events[2].details.nonce = "another"
          if (change === "lock") held = false
          if (change === "ended") events.push(ev("review-attempt-ended", { details: { attemptId: details.attemptId, outcome: "failed" } }))
          if (change === "replaced") events.push(ev("review-attempt", { details: { ...details, attemptId: "another" } }))
        },
        resolveWorker: (name, policy) => {
          assert.equal(name, "peer")
          assert.equal(policy, config)
          return { type: "cli", command: "claude", peerReview: true, args: ["selected"] }
        },
        launch: async (state, options) => {
          assert.equal(options.abortSignal.aborted, false)
          launches.push({ state, options })
          return "launched"
        },
      })
      if (change !== "none" && change !== "same") {
        await assert.rejects(dispatch(), change === "unauthorized" ? /same-lab-review/ : /changed before dispatch|worker changed/, change)
        assert.equal(launches.length, 0)
        continue
      }
      assert.equal(await dispatch(), "launched")
      assert.deepEqual(launches[0].options.worker.args, ["selected"])
      assert.equal(launches[0].options.abortSignal.aborted, true)
      assert.equal(launches[0].options.sameLabReview, same)
      assert.equal(launches[0].state.attemptId, events.at(-2).details.attemptId)
    }
  })

  it("refuses interrupted reassignment before pickup, evidence, verdict or launch", async t => {
    const { repoRoot, config, events, lane, run } = await fixture(t)
    const { runAssignedReview, verifyAttempt, verifyManualVerdict, openManualAttempt } =
      await import("../src/brain_train/review/continuity.mjs")
    const before = structuredClone(events)
    lane.lastUpdated = "btrain-system review=unpublished " + new Date(T0).toISOString()
    const base = { repoRoot, config, lane, laneId: "e", actor: "peer", events }
    const readEvents = () => events
    await assert.rejects(run(), /publication is incomplete/)
    await assert.rejects(openManualAttempt({ ...base, readEvents, now: new Date(T0 + 1) }), /publication is incomplete/)
    await assert.rejects(verifyAttempt(base), /publication is incomplete/)
    await assert.rejects(verifyManualVerdict(base), /publication is incomplete/)
    await assert.rejects(runAssignedReview({
      ...base, agentName: "peer", readEvents, readLane: () => lane,
      underLock: fn => fn(), lock: { stillHeld: async () => true }, runner: { command: "fake" },
      append: event => events.push(event), launch: () => assert.fail("started worker"), onEvent() {},
    }), /publication is incomplete/)
    assert.deepEqual(events, before)
  })

  it("checks live policy before writing the first request", async t => {
    const { runAssignedReview } = await import("../src/brain_train/review/continuity.mjs")
    const { repoRoot, config, lane, events } = await fixture(t)
    events.pop()
    await assert.rejects(runAssignedReview({
      repoRoot, config, lane, laneId: "e", agentName: "peer", runner: { command: "fake" },
      timeoutMs: 60000, now: () => T0, lock: { stillHeld: async () => true },
      readLane: () => lane, readEvents: () => events, underLock: fn => fn(),
      readPolicy: async () => ({ ...config, review: { attempt_max: "30m" } }),
      append: event => events.push(event), onEvent() {}, launch: () => assert.fail("launched"),
    }), /changed before dispatch/)
    assert.deepEqual(events.map(event => event.type), ["claim"])
  })

  for (const change of ["policy", "reviewer"]) {
    it("refuses assigned dispatch after a concurrent " + change + " change", async t => {
      const { runAssignedReview } = await import("../src/brain_train/review/continuity.mjs")
      const { repoRoot, config, lane, events } = await fixture(t)
      const latest = change === "reviewer" ? { ...lane, reviewer: "local" } : lane
      let publications = 0
      const launches = []
      await assert.rejects(runAssignedReview({
        repoRoot, config, lane, laneId: "e", agentName: "peer", runner: { command: "fake" },
        timeoutMs: 60000, now: () => T0, lock: { stillHeld: async () => true },
        readLane: () => latest, readEvents: () => events, underLock: fn => fn(),
        append: event => events.push(event), onEvent() {},
        readPolicy: () => change === "policy" ? { ...config, review: { attempt_max: "30m" } } : config,
        publishAttempt: async (details, validate) => {
          publications++
          assert.equal(details.reviewer, "peer")
          assert.equal(details.requestId, "r1")
          assert.equal(details.runner, "fake")
          assert.equal(details.opened, "dispatch")
          await validate(latest, events)
        },
        launch: async state => { launches.push(state.attemptId) },
      }), change === "policy" ? /changed before dispatch/ : /cannot dispatch a replacement reviewer/)
      assert.equal(publications, change === "policy" ? 1 : 0)
      assert.equal(launches.length, 0)
      assert.equal(events.length, 2)
    })
  }

  it("verifyManualVerdict accepts a picked-up manual attempt with fresh binding and policy", async t => {
    const { run, events, lane, config, repoRoot } = await fixture(t)
    await run()
    const now = new Date(T0 + 5000)
    const out = await verifyManualVerdict({ repoRoot, config, lane, laneId: "e", events, actor: "peer", now })
    assert.equal(out.attemptId, events[2].details.attemptId)
    assert.equal(out.tier, "other-lab")
    assert.equal(out.requestId, "r1")
    assert.equal(out.deadline, events[2].details.deadline)
  })

  it("tracks the active reviewer, head and request for verdict transitions", async t => {
    const { lane, events, run } = await fixture(t)
    const interrupted = events.slice(0, 1)
    assert.equal(verdictAttempt(interrupted, lane, "peer").matches, false)
    const single = interrupted.map(event => ({ ...event, laneId: "" }))
    assert.equal(verdictAttempt(single, lane, "peer").matches, false)
    assert.equal(verdictAttempt(interrupted, { ...lane, reviewHead: "" }, "peer"), undefined)
    assert.equal(verdictAttempt(events, lane, "peer").matches, false)
    await run()
    const { attemptId } = events.at(-2).details
    const check = (history = events, current = lane, actor = "peer") => verdictAttempt(history, current, actor)
    assert.deepEqual(check(), { id: attemptId, pickup: true, matches: true })
    assert.equal(check(events, lane, "writer").matches, false)
    assert.equal(check(events, { ...lane, reviewHead: "b".repeat(40) }).matches, false)
    assert.equal(check(events, { ...lane, reviewer: "local" }).matches, false)
    const ended = ev("review-attempt-ended", { details: { attemptId, outcome: "stopped-at-max" } })
    assert.equal(check([...events, ended]).matches, false)
    const next = structuredClone(events.at(-2))
    next.details.attemptId = "next"
    const replacement = check([...events, next])
    assert.equal(replacement.id, "next")
    assert.notEqual(replacement.id, attemptId)
    next.details.requestId = "old-request"
    assert.equal(check([...events, next]).matches, false)
  })

  it("separates manual attempts by round and rejects stale event order", async t => {
    const { run, events, lane, config, repoRoot } = await fixture(t)
    await run()
    const [claim, request, start, pickup] = events
    const id = start.details.attemptId
    assert.equal(manualVerdictId(events), id)
    assert.equal(manualVerdictId([...events, ev("review-attempt-ended", { details: { attemptId: id } })]), id)
    assert.equal(manualVerdictId([...events, ev("update", { after: { status: "needs-review" } })]), "")
    assert.equal(manualVerdictId([...events, claim]), "")
    for (const history of [
      [claim, request, pickup, start],
      [...events, request],
      [...events, start, pickup],
      [...events.slice(0, -1), { ...pickup, actor: "writer" }],
    ]) {
      await assert.rejects(verifyManualVerdict({
        repoRoot, config, lane, laneId: "e", events: history, actor: "peer", now: new Date(T0 + 5000),
      }), /Recheck the lane|btrain handoff/)
    }
  })

  it("verifyManualVerdict refuses before review-pickup is recorded", async t => {
    const { run, events, lane, config, repoRoot } = await fixture(t)
    await assert.rejects(run({ appendEvent(event) {
      if (event.type === "review-pickup") throw new Error("interrupted")
      events.push(event)
    } }), /interrupted/)
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now: new Date(T0 + 5000),
    }), /handoff/)
  })

  it("verifyManualVerdict rejects dispatch round env and nonce dispatch attempts", async t => {
    const { run, events, lane, config, repoRoot } = await fixture(t)
    await run()
    const now = new Date(T0 + 5000)
    const prevReview = process.env.BTRAIN_PEER_REVIEW
    const prevRound = process.env.BTRAIN_PEER_REVIEW_ROUND
    process.env.BTRAIN_PEER_REVIEW = "1"
    process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({ id: events[2].details.attemptId, nonce: "n", updated: lane.lastUpdated })
    try {
      await assert.rejects(verifyManualVerdict({ repoRoot, config, lane, laneId: "e", events, actor: "peer", now }), /Recheck the lane/)
    } finally {
      if (prevReview === undefined) delete process.env.BTRAIN_PEER_REVIEW
      else process.env.BTRAIN_PEER_REVIEW = prevReview
      if (prevRound === undefined) delete process.env.BTRAIN_PEER_REVIEW_ROUND
      else process.env.BTRAIN_PEER_REVIEW_ROUND = prevRound
    }
    events[2].details.opened = "dispatch"
    events[2].details.nonce = "dispatched"
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now,
    }), /Recheck the lane/)
  })

  it("verifyManualVerdict refuses a switched reviewer, stale claim, or policy drift", async t => {
    const { run, events, lane, config, repoRoot, request } = await fixture(t)
    await run()
    const now = new Date(T0 + 5000)
    const base = { repoRoot, config, lane, laneId: "e", events, actor: "peer", now }
    lane.reviewer = "local"
    await assert.rejects(verifyManualVerdict(base), /Recheck the lane/)
    lane.reviewer = "peer"
    config.review = { attempt_max: "10m" }
    await assert.rejects(verifyManualVerdict(base), /Recheck the lane/)
    delete config.review
    events.push(ev("claim", { after: { owner: "writer", reviewer: "peer" } }))
    request()
    await assert.rejects(verifyManualVerdict(base), /btrain handoff/)
  })

  it("verifyManualVerdict refuses expired, ended, or head-moved attempts", async t => {
    const { run, events, lane, config, repoRoot, commit } = await fixture(t)
    await run()
    const attempt = events[2].details
    const deadline = Date.parse(attempt.deadline)
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now: new Date(deadline),
    }), /Recheck the lane/)
    events.push(ev("review-attempt-ended", { details: { attemptId: attempt.attemptId, outcome: "stopped-at-max" } }))
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now: new Date(deadline - 1),
    }), /handoff/)
    events.pop()
    attempt.deadline = "not-a-deadline"
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now: new Date(T0 + 5000),
    }), /Recheck the lane/)
    attempt.deadline = new Date(deadline).toISOString()
    commit()
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now: new Date(T0 + 5000),
    }), /review head changed/)
  })

  it("verifyManualVerdict refuses a tier drifted attempt and propagates same-lab refusal", async t => {
    const { run, events, lane, config, repoRoot, request } = await fixture(t, "unknown")
    events.unshift(receipt())
    const claim = events.find(e => e.type === "claim")
    claim.details = { sameLabReviewOverride: "id" }
    request()
    await run()
    const now = new Date(T0 + 5000)
    const bound = await verifyManualVerdict({ repoRoot, config, lane, laneId: "e", events, actor: "unknown", now })
    assert.equal(bound.tier, "same-lab")
    events.at(-2).details.tier = "other-lab"
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "unknown", now,
    }), /Recheck the lane/)
    events.at(-2).details.tier = "same-lab"
    events.shift()
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "unknown", now,
    }), /same-lab-review/)
  })

  it("verifyManualVerdict refuses after dispatch replaces the manual attempt", async t => {
    const { join } = await import("node:path")
    const { withReviewDispatch } = await import("../src/brain_train/review/request.mjs")
    const { runAssignedReview, verifyManualVerdict } = await import("../src/brain_train/review/continuity.mjs")
    const { run, events, lane, config, repoRoot } = await fixture(t)
    await run()
    const manual = events[2].details
    let time = Date.parse(manual.deadline) - 1
    const now = () => time
    const reads = { laneId: "e", readEvents: () => events, readLane: () => lane }
    await withReviewDispatch({
      ...reads, now, reviewsDir: join(repoRoot, ".btrain", "reviews"), matches: () => true,
      observe: () => "watch",
      dispatch: lock => runAssignedReview({
        ...reads, repoRoot, config, lane, lock, now, agentName: "peer", runner: { command: "fake" },
        timeoutMs: 60000, onEvent() {}, underLock: fn => fn(), append: event => events.push(event),
        launch: async () => "launched",
      }),
    })
    time++
    await withReviewDispatch({
      ...reads, now, reviewsDir: join(repoRoot, ".btrain", "reviews"), matches: () => true,
      observe: () => "watch",
      dispatch: lock => runAssignedReview({
        ...reads, repoRoot, config, lane, lock, now, agentName: "peer", runner: { command: "fake" },
        timeoutMs: 60000, onEvent() {}, underLock: fn => fn(), append: event => events.push(event),
        launch: async () => "launched",
      }),
    })
    await assert.rejects(verifyManualVerdict({
      repoRoot, config, lane, laneId: "e", events, actor: "peer", now: new Date(time),
    }), /btrain handoff/)
  })

  it("refuses wrong-lane or wrong-owner attempts and deadline extensions", async t => {
    const { run, events, lane, config, repoRoot } = await fixture(t)
    await run()
    for (const edit of [
      start => { start.laneId = "other" },
      start => { start.actor = "peer" },
      start => { start.details.deadline = new Date(Date.parse(start.details.deadline) + 1).toISOString() },
    ]) {
      const copy = structuredClone(events)
      edit(copy[2])
      await assert.rejects(verifyManualVerdict({
        repoRoot, config, lane, laneId: "e", events: copy, actor: "peer", now: new Date(T0 + 5000),
      }), /Recheck the lane/)
    }
  })

  it("retires an abandoned manual attempt only at its deadline before dispatching once", async t => {
    const { join } = await import("node:path")
    const { withReviewDispatch } = await import("../src/brain_train/review/request.mjs")
    const { runAssignedReview } = await import("../src/brain_train/review/continuity.mjs")
    const { repoRoot, config, lane, events, run } = await fixture(t)
    await run()
    const manual = events[2].details
    let time = Date.parse(manual.deadline) - 1
    const now = () => time
    const reads = { laneId: "e", readEvents: () => events, readLane: () => lane }
    const launches = []
    const attempt = () => withReviewDispatch({
      ...reads, now, reviewsDir: join(repoRoot, ".btrain", "reviews"),
      matches: () => true, observe: () => "watch",
      dispatch: lock => runAssignedReview({
        ...reads, repoRoot, config, lane, lock, now, agentName: "peer", runner: { command: "fake" },
        timeoutMs: 60000, onEvent() {}, underLock: fn => fn(), append: event => events.push(event),
        launch: async state => { launches.push(state.attemptId); return "launched" },
      }),
    })
    assert.equal(await attempt(), "watch")
    time++
    manual.nonce = "dispatched"
    assert.equal(await attempt(), "watch")
    delete manual.nonce
    assert.equal(await attempt(), "launched")
    assert.equal(launches.length, 1)
    assert.notEqual(launches[0], manual.attemptId)
    assert.equal(events[4].type, "review-attempt-ended")
    assert.equal(events[4].details.attemptId, manual.attemptId)
    assert.equal(events[4].details.outcome, "stopped-at-max")
    assert.equal(events[5].details.attemptId, launches[0])
  })

  it("a notify reviewer can pick up again after expiry, even after an interrupted first pickup", async t => {
    const { run, config, events, request } = await fixture(t, "local")
    config.agents.runners.peer = "notify"
    request()
    await assert.rejects(run({ appendEvent(event) {
      if (event.type === "review-pickup") throw new Error("interrupted")
      events.push(event)
    } }), /interrupted/)
    const previous = events.at(-1).details
    const now = () => new Date(previous.deadline)
    const { event } = await run({ now })
    assert.notEqual(event.details.attemptId, previous.attemptId)
    assert.equal(events.at(-3).details.outcome, "stopped-at-max")
    assert.equal(events.at(-3).details.attemptId, previous.attemptId)
    assert.equal((await run({ now })).written, "")
  })

  it("reports a deleted branch as a changed review head", async t => {
    const { run, git, events } = await fixture(t)
    git("switch", "-q", "--detach")
    git("branch", "-D", "review")
    await assert.rejects(run(), /review head changed/)
    assert.equal(events.length, 2)
  })

  it("requires a matching detached checkout and rejects a moved branch", async t => {
    const detached = await fixture(t, "peer", "")
    detached.commit()
    await assert.rejects(detached.run(), /head changed/)
    assert.equal(detached.events.length, 2)
    detached.git("switch", "-q", "--detach", detached.lane.reviewHead)
    assert.equal((await detached.run()).written, "review-pickup")
    const moved = await fixture(t)
    moved.commit()
    await assert.rejects(moved.run(), /head changed/)
    assert.equal(moved.events.length, 2)
  })

  it("ignores stale rounds, progress, disabled pickup, invalidated scope and previous owners", async t => {
    const { lane, run, events, request } = await fixture(t)
    for (const opts of [{ attemptId: "stale" }, { kind: "progress" }, { manualPickup: undefined },
      { identity: { agentName: "writer", status: "verified" } }]) assert.equal((await run(opts)).written, "")
    lane.lockedFiles.push("docs/")
    assert.equal((await run()).written, "")
    events.push(ev("update", { after: { owner: lane.reviewer } }))
    request()
    assert.equal((await run()).written, "")
    assert.equal(events.length, 4)
  })

  const receipt = () => ev("override-consumed", { actor: "writer", details: {
    action: "same-lab-review", overrideId: "id", confirmedBy: "owner",
  } })

  it("honors the matched receipt preceding a notify reviewer's claim", async t => {
    for (const reviewer of ["local", "unknown"]) {
      const { run, events, request } = await fixture(t, reviewer)
      const claim = events[0]
      events.unshift(receipt())
      claim.details = { sameLabReviewOverride: "different" }
      request()
      await assert.rejects(run(), /same-lab-review/)
      claim.details.sameLabReviewOverride = "id"
      request()
      assert.equal((await run()).written, "review-pickup")
      assert.equal(events.at(-2).details.tier, "same-lab")
    }
  })

  it("requires the receipt of the latest reviewer assignment", async t => {
    const { run, events, request } = await fixture(t, "unknown")
    const assign = (from, reviewer) => ({ ...ev("update", { actor: "writer", after: { reviewer } }), before: { reviewer: from } })
    events.push(receipt(), assign("peer", "local"), assign("local", "unknown"), receipt())
    request()
    await assert.rejects(run(), /same-lab-review/)
    events.push(assign("unknown", "peer"), receipt(), assign("peer", "unknown"))
    request()
    assert.equal((await run()).written, "review-pickup")
  })

  it("binds reviewer self-replacement to the initiator, not the responsible owner", async t => {
    const { run, events, request } = await fixture(t, "unknown")
    const consumed = receipt()
    const update = ev("update", { actor: "writer", details: { actingAgent: "Peer" },
      after: { owner: "writer", reviewer: "unknown" } })
    events.push(consumed, { ...update, before: { owner: "writer", reviewer: "peer" } })
    request()
    await assert.rejects(run(), /same-lab-review/)
    consumed.actor = "peer"
    assert.equal((await run()).written, "review-pickup")
  })

  it("backs off while dispatch owns the request lock", async t => {
    const { repoRoot, run, events } = await fixture(t)
    const { join } = await import("node:path")
    const { acquireRequestLock, requestLockPath } = await import("../src/brain_train/review/request-lock.mjs")
    const lock = await acquireRequestLock(requestLockPath(join(repoRoot, ".btrain", "reviews"), "e"))
    try {
      assert.equal((await run()).written, "")
      assert.equal(events.length, 2)
    } finally { await lock.release() }
    assert.equal((await run()).written, "review-pickup")
  })

  it("accepts a full branch ref and refuses pickup while a prior worker might still run", async t => {
    const { run, events } = await fixture(t, "peer", "refs/heads/review")
    events.push(ev("review-escalation", { details: {
      requestId: "previous", attemptId: "old", reason: "stop-unconfirmed",
    } }))
    assert.equal((await run()).written, "")
    events.push(ev("review-attempt-ended", { details: {
      requestId: "previous", attemptId: "old", detail: "worker-exit-verified", outcome: "failed",
    } }))
    assert.equal((await run()).written, "review-pickup")
  })

  async function afterTwoSameLabChanges(t, runner) {
    const state = await fixture(t, "local")
    const { config, run, request, events } = state
    config.agents.runners.local = runner
    config.agents.runners.peer = "notify"
    request()
    for (let i = 0; i < 2; i++) {
      const { event } = await run()
      assert.equal(event.type, "review-pickup")
      events.push(ev("request-changes", { details: { attemptId: event.details.attemptId } }))
      request()
    }
    return state
  }

  it("permits notify without an eligible other lab, but stops after two same-lab change requests", async t => {
    const { run, request, events } = await afterTwoSameLabChanges(t, "notify")
    const requestId = events.at(-1).details.requestId
    for (let i = 0; i < 2; i++) await assert.rejects(run(), /escalation required/i)
    assert.deepEqual(events.filter(e => e.type === "review-escalation").map(e => e.details),
      [{ requestId, reason: "same-lab-limit", by: "btrain-system" }])
    assert.equal(events.filter(e => e.type === "review-attempt").length, 2)
    events.push(ev("claim", { after: { owner: "writer", reviewer: "local" } }))
    request()
    assert.equal((await run()).written, "review-pickup")
  })

  it("shares one escalation across an assigned launch and manual pickup for the same request", async t => {
    const { runAssignedReview } = await import("../src/brain_train/review/continuity.mjs")
    const { repoRoot, config, lane, events, request, run } = await afterTwoSameLabChanges(t, "codex")
    await assert.rejects(runAssignedReview({
      repoRoot, config, lane, laneId: "e", agentName: "local", runner: { command: "fake" },
      readEvents: () => events, readLane: () => lane, lock: { stillHeld: () => true },
      underLock: fn => fn(), append: event => events.push(event), onEvent() {},
      launch: async () => assert.fail("must not launch"),
    }), /escalation required/i)
    await assert.rejects(run(), /escalation required/i)
    assert.equal(events.filter(e => e.type === "review-escalation").length, 1)
    request()
    await assert.rejects(run(), /escalation required/i)
    assert.equal(events.filter(e => e.type === "review-escalation").length, 2)
  })

  it("limits a system fallback to the reviewer and request it actually selected", async t => {
    const { run, events, lane, request } = await fixture(t, "local")
    const details = { requestId: "r1", attemptId: "selection", head: lane.reviewHead,
      opened: "dispatch", changesReviewer: true, previousReviewer: "peer", reviewer: "local",
      by: "btrain-system", reason: "other-lab-unavailable", tier: "same-lab" }
    events.push(ev("review-attempt", { details }), ev("review-attempt-ended", {
      details: { attemptId: details.attemptId, outcome: "failed" },
    }))
    assert.equal((await run()).written, "review-pickup")
    request()
    await assert.rejects(run(), /same-lab-review/)
  })

  it("recovers a missing pickup without creating a second attempt or reopening a verdict", async t => {
    const { events, run } = await fixture(t)
    await assert.rejects(run({ appendEvent(event) {
      if (event.type === "review-pickup") throw new Error("interrupted")
      events.push(event)
    } }), /interrupted/)
    const result = await run()
    assert.equal(result.event.details.attemptId, events[2].details.attemptId)
    assert.equal(events.filter(e => e.type === "review-attempt").length, 1)
    events.push(ev("resolve", { details: { attemptId: result.event.details.attemptId } }))
    assert.equal((await run()).written, "")
  })

  it("uses the normalized attempt deadline despite policy diagnostics", async t => {
    for (const [attemptMax, minutes] of [["invalid", 45], ["12m", 12]]) {
      const { config, request, run, events } = await fixture(t)
      config.pr_flow = { bot_pending_timeout: "invalid" }
      config.review = { attempt_max: attemptMax }
      request()
      assert.equal((await run()).written, "review-pickup")
      const { startedAt, deadline } = events.at(-2).details
      assert.equal(Date.parse(deadline) - Date.parse(startedAt), minutes * 60_000)
    }
  })

  it("uses fresh policy inside the lock and refuses stale or incomplete requests", async t => {
    const { repoRoot, lane, config, events, run } = await fixture(t)
    let locked = false
    let reads = 0
    const manualPickup = { repoRoot, config, readConfig: async () => {
      assert.equal(locked, true)
      reads++
      return { ...config, review: { attempt_max: "12m" } }
    } }
    const withLaneLock = async fn => {
      locked = true
      try { return await fn() } finally { locked = false }
    }
    assert.equal((await run({ manualPickup, withLaneLock })).written, "")
    assert.equal(reads, 1)
    assert.equal((await run({ manualPickup: { repoRoot, config, readConfig: () => null } })).written, "")
    const request = events[1]
    for (const mutate of [
      e => { e.actor = "peer" },
      e => { e.details.by = "peer" },
      e => { e.details.scope = "old" },
    ]) {
      events[1] = structuredClone(request)
      mutate(events[1])
      assert.equal((await run()).written, "")
    }
    events[1] = request
    events.push(ev("update", { before: { status: "in-progress" }, after: { ...lane } }))
    assert.equal((await run()).written, "")
    assert.equal(verdictAttempt(events, lane, "peer").matches, false)
    assert.equal(events.length, 3)
  })

  it("invalidates a binding after a policy change or a new claim", async t => {
    const { events, run, config } = await fixture(t)
    config.review = { attempt_max: "10m" }
    assert.equal((await run()).written, "")
    delete config.review
    events.push(ev("claim", { after: { owner: "writer", reviewer: "peer" } }))
    assert.equal((await run()).written, "")
    assert.equal(events.length, 3)
  })
})
