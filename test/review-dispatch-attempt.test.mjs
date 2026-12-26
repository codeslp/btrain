// spec 023 T024: dispatch-attempt transaction (precondition, row 20, no nested lock).
import "./helpers/session-env.mjs"
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { applyTransition } from "../src/brain_train/transitions.mjs"
import { checkReviewerLab } from "../src/brain_train/review/labs.mjs"
import {
  REVIEW_SYSTEM_ACTOR,
  assertReviewerPublication,
  checkReviewerWrite,
  buildReviewAttemptPrecondition,
  isReviewerChange,
  writeReviewDispatchAttempt,
} from "../src/brain_train/review/dispatch-attempt.mjs"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import os, { tmpdir } from "node:os"
import { setTimeout as delay } from "node:timers/promises"
import { acquireRequestLock, exited, requestLockPath } from "../src/brain_train/review/request-lock.mjs"
import { loadRunner } from "./helpers/review-core.mjs"
import { execFileSync } from "node:child_process"
import {
  verifyLateRecovery, verifyAttempt, verdictAttempt, reviewRound, bindingFor, launchCoordinatorWorker, runAssignedReview,
  runCoordinatorReviewRound, restoreLateRecoveredReviewer, withRecoveredReviewVerdict,
  stageLateCancellationRequest, transitionReviewRequest,
} from "../src/brain_train/review/continuity.mjs"
import {
  readCancellationSignal, lateRecoverySourceConsumed, lateRecoveryVerdictMatches,
  LATE_RECOVERY_CANCEL_SCHEMA,
} from "../src/brain_train/review/late.mjs"
import { ESCALATION_REASONS, FALLBACK_REASONS, runReviewRequest } from "../src/brain_train/review/request.mjs"
import { eventsSinceLastClaim, foldReviewRecord } from "../src/brain_train/review/record.mjs"

// The lock identifies this machine by its hostname, read as the module loads.
// macOS can rename the machine during a run (DHCP, a Bonjour conflict), so the
// child dispatcher below is given the name this process used.
const HOSTNAME = os.hostname()
const OWNER = "claude"
const A = "codex-reviewer"
const B = "gem"
const normalizeAgentName = (name) => (typeof name === "string" ? name.trim() : "")

function authorHistorySinceClaim(events, current) {
  const authors = new Set()
  const add = (name) => {
    const key = normalizeAgentName(name).toLowerCase()
    if (key) authors.add(key)
  }
  for (const event of events) {
    if (event.type === "update" && event.after?.owner) add(event.after.owner)
  }
  const lastClaim = [...events].reverse().find((event) => event.type === "claim")
  if (lastClaim) add(lastClaim.after?.owner)
  add(current?.owner)
  return authors
}

const CONFIG = {
  agents: {
    runners: { [A]: "codex exec", [B]: "gemini" },
    labs: { [OWNER]: "anthropic", [A]: "openai", [B]: "google" },
  },
}
const getConfiguredAgentNames = () => [OWNER, A, B]

function baseLane(overrides = {}) {
  return {
    status: "needs-review",
    owner: OWNER,
    reviewer: A,
    prNumber: "",
    reviewHead: "abc123",
    lastUpdated: "btrain 2026-01-01",
    ...overrides,
  }
}

function baseEvents(requestId = "r1") {
  return [
    { type: "claim", actor: OWNER, after: { owner: OWNER, reviewer: A, status: "in-progress" } },
    { laneId: "a", type: "review-request", actor: OWNER, details: { requestId, head: "abc123", branch: "refs/heads/x" } },
  ]
}

async function runPrecondition({ lane, events, details, updates = {} }) {
  const precondition = buildReviewAttemptPrecondition({
    details,
    config: CONFIG,
    readEvents: async () => events,
    lock: { stillHeld: async () => true },
    getConfiguredAgentNames,
    authorHistorySinceClaim,
    normalizeAgentName,
  })
  return precondition({ existingCurrent: lane, updates })
}

describe("buildReviewAttemptPrecondition (T024)", () => {
  it("accepts row 20 for a system reviewer-only reassignment", async () => {
    const lane = baseLane()
    const details = {
      reviewer: B,
      requestId: "r1",
      head: "abc123",
      changesReviewer: true,
    }
    await runPrecondition({ lane, events: baseEvents(), details, updates: { reviewer: B } })
    const row = applyTransition(lane, "handoff update --reassign", {
      to: "needs-review",
      actor: REVIEW_SYSTEM_ACTOR,
      systemEvent: true,
      ownerChanged: false,
      reviewerIsPriorAuthor: false,
      distinctReviewer: true,
      prLinked: false,
      reviewerLabAllowed: true,
    }).row
    assert.equal(row.id, "20")
  })

  it("refuses linked-PR reassignment (not L10)", async () => {
    const lane = baseLane({ prNumber: "42" })
    const details = { reviewer: B, requestId: "r1", head: "abc123", changesReviewer: true }
    await assert.rejects(
      () => runPrecondition({ lane, events: baseEvents(), details, updates: { reviewer: B } }),
      (error) => error.name === "ReviewAttemptRefused",
    )
    assert.throws(() => applyTransition(lane, "handoff update --reassign", {
      to: "needs-review",
      actor: REVIEW_SYSTEM_ACTOR,
      systemEvent: true,
      ownerChanged: false,
      reviewerIsPriorAuthor: false,
      distinctReviewer: true,
      prLinked: true,
      reviewerLabAllowed: true,
    }), (error) => String(error).includes("TransitionRejection") || String(error).includes("No transition"))
  })

  it("refuses same-lab reassignment when lab policy denies it (no tier bypass)", async () => {
    const sameLab = "claude-reviewer"
    const config = {
      agents: {
        runners: { [A]: "codex exec", [sameLab]: "claude -p" },
        labs: { [OWNER]: "anthropic", [A]: "openai", [sameLab]: "anthropic" },
      },
    }
    const lab = checkReviewerLab(config, {
      owner: OWNER,
      authorHistory: [OWNER],
      reviewer: sameLab,
      configuredAgents: [OWNER, A, sameLab],
    })
    assert.equal(lab.allowed, false)
    const lane = baseLane({ reviewer: A })
    const precondition = buildReviewAttemptPrecondition({
      details: { reviewer: sameLab, requestId: "r1", head: "abc123", changesReviewer: true, tier: "same-lab" },
      config,
      readEvents: async () => baseEvents(),
      lock: { stillHeld: async () => true },
      getConfiguredAgentNames: () => [OWNER, A, sameLab],
      authorHistorySinceClaim,
      normalizeAgentName,
    })
    await assert.rejects(
      () => precondition({ existingCurrent: lane, updates: { reviewer: sameLab } }),
      (error) => error.name === "ReviewAttemptRefused",
    )
  })

  it("refuses stale head, request id, and owner change", async () => {
    const lane = baseLane()
    const cases = [
      { details: { reviewer: B, requestId: "r1", head: "other", changesReviewer: true }, updates: { reviewer: B } },
      { details: { reviewer: B, requestId: "stale", head: "abc123", changesReviewer: true }, updates: { reviewer: B } },
      { details: { reviewer: B, requestId: "r1", head: "abc123", changesReviewer: true }, updates: { reviewer: B, owner: "other" } },
    ]
    for (const { details, updates } of cases) {
      await assert.rejects(
        () => runPrecondition({ lane, events: baseEvents(), details, updates }),
        (error) => error.name === "ReviewAttemptRefused",
      )
    }
  })

  it("refuses a reviewer change without changesReviewer", async () => {
    const lane = baseLane()
    await assert.rejects(
      () => runPrecondition({
        lane,
        events: baseEvents(),
        details: { reviewer: B, requestId: "r1", head: "abc123", changesReviewer: false },
        updates: {},
      }),
      (error) => error.name === "ReviewAttemptRefused",
    )
  })
})

describe("writeReviewDispatchAttempt (T024)", () => {
  it("uses a single updateHandoff with precondition (no outer file lock)", async () => {
    let preconditionCalls = 0
    let nestedLock = false
    const writes = []
    const lane = baseLane()
    const events = baseEvents()
    const updateHandoff = async (repoRoot, updates, options) => {
      writes.push({ repoRoot, updates, options })
      assert.equal(nestedLock, false, "updateHandoff must not be wrapped in withFileLock")
      preconditionCalls += 1
      await options.precondition({ existingCurrent: lane, updates })
      events.push({
        type: "review-attempt", laneId: options.laneId,
        actor: lane.owner,
        details: options.eventDetails,
        before: { ...lane },
        after: { ...lane, ...updates },
      })
      return { ...lane, ...updates }
    }
    const result = await writeReviewDispatchAttempt({
      repoRoot: "/repo",
      config: CONFIG,
      laneId: "a",
      handoffPath: "/repo/.btrain/handoff-lane-a.md",
      lock: { stillHeld: async () => { nestedLock = false; return true }, nonce: "n1" },
      expectedLastUpdated: lane.lastUpdated,
      details: {
        attemptId: "t1",
        requestId: "r1",
        reviewer: B,
        previousReviewer: A,
        reason: "next-other-lab",
        tier: "other-lab",
        head: "abc123",
        startedAt: new Date().toISOString(),
        changesReviewer: true,
      },
    }, {
      updateHandoff,
      readEvents: async () => events,
      getConfiguredAgentNames,
      authorHistorySinceClaim,
      normalizeAgentName,
    })
    assert.equal(result.ok, true)
    assert.equal(preconditionCalls, 1)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].updates.reviewer, B)
    assert.equal(writes[0].options.eventDetails.by, REVIEW_SYSTEM_ACTOR)
    assert.equal(writes[0].options.eventDetails.changesReviewer, true)
    const record = foldReviewRecord(events)
    assert.equal(record.activeAttemptId, "t1")
    assert.equal(events.at(-1).actor, OWNER)
    const { parseCurrentSection } = await import("../src/brain_train/core.mjs")
    const updated = writes[0].updates.lastUpdated
    assert.match(updated, /^btrain-system review=t1 /)
    const parsed = parseCurrentSection([
      "## Current", "Status: needs-review", "Active Agent: " + OWNER, "Peer Reviewer: " + B,
      "Review Head: abc123", "Last Updated: " + updated, "",
    ].join("\n"))
    assert.equal(parsed.lastUpdated, updated)
    assertReviewerPublication(parsed, JSON.parse(JSON.stringify(events)), "a")
    const interrupted = () => events.slice(0, -1)
    for (const updates of [{ nextAction: "changed" }, { status: "resolved" }, { reviewer: A }, {}]) {
      await assert.rejects(checkReviewerWrite(parsed, updates, "a", interrupted), /publication is incomplete/)
    }
    await checkReviewerWrite(parsed, { status: "repair-needed" }, "a", interrupted)
    await checkReviewerWrite(parsed, { status: "resolved" }, "a", () => events)
  })

  it("returns reassignment-refused when precondition rejects", async () => {
    const updateHandoff = async (root, updates, options) => {
      await options.precondition({ existingCurrent: baseLane({ prNumber: "42" }), updates })
      assert.fail("should not write")
    }
    const result = await writeReviewDispatchAttempt({
      repoRoot: "/repo",
      config: CONFIG,
      handoffPath: "/h", laneId: "a",
      details: {
        previousReviewer: A,
        attemptId: "t1",
        requestId: "r1",
        reviewer: B,
        head: "abc123",
        startedAt: new Date().toISOString(),
        changesReviewer: true,
      },
    }, {
      updateHandoff,
      readEvents: async () => baseEvents(),
      getConfiguredAgentNames,
      authorHistorySinceClaim,
      normalizeAgentName,
    })
    assert.deepEqual(result, { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED })
  })
})

it("rejects missing evidence, unconfigured reviewers and obsolete selections", async () => {
  const chosen = { reviewer: B, previousReviewer: A, requestId: "r1", head: "abc123", changesReviewer: true }
  for (const [lane, events, details] of [
    [baseLane(), [], chosen],
    [baseLane({ reviewHead: "" }), baseEvents(), chosen],
    [baseLane({ reviewer: B }), baseEvents(), chosen],
    [baseLane(), baseEvents(), { ...chosen, reviewer: "unknown" }],
    [baseLane(), baseEvents(), { ...chosen, head: "" }],
    [baseLane(), baseEvents(), { ...chosen, requestId: "" }],
    [baseLane(), [...baseEvents(), { type: "claim", actor: OWNER }], chosen],
  ]) {
    await assert.rejects(() => runPrecondition({ lane, events, details, updates: { reviewer: details.reviewer } }),
      { name: "ReviewAttemptRefused" })
  }
})

it("rejects duplicate starts, stale owners and requests replaced inside the lock", async () => {
  const details = { reviewer: B, previousReviewer: A, requestId: "r1", head: "abc123", changesReviewer: true }
  const running = { type: "review-attempt", actor: OWNER, details: { ...details, attemptId: "prior" } }
  for (const [lane, events] of [
    [baseLane(), [...baseEvents(), running]],
    [baseLane({ owner: "replacement" }), baseEvents()],
    [baseLane(), [...baseEvents(), ...baseEvents("next")]],
  ]) {
    await assert.rejects(() => runPrecondition({ lane, events, details, updates: { reviewer: B } }),
      { name: "ReviewAttemptRefused" })
  }
})

describe("interrupted reviewer change publication", () => {
  it("requires the exact assignment event in this claim, even after its worker ends", () => {
    const startedAt = "2026-01-01T12:34:56.789Z"
    const before = baseLane()
    const after = baseLane({ reviewer: B, lastUpdated: "btrain-system review=t1 " + startedAt })
    const change = { laneId: "a", type: "review-attempt", actor: OWNER, before, after, details: {
      changesReviewer: true, by: REVIEW_SYSTEM_ACTOR, requestId: "r1", attemptId: "t1",
      previousReviewer: A, reviewer: B, opened: "dispatch", startedAt, head: before.reviewHead,
    } }
    const log = [...baseEvents(), change]
    assert.doesNotThrow(() => assertReviewerPublication(before, [], "a"))
    assert.doesNotThrow(() => assertReviewerPublication(after, log, "a"))
    assert.doesNotThrow(() => assertReviewerPublication(after, [...log,
      { type: "review-attempt-ended", details: { attemptId: "t1", outcome: "failed" } }], "a"))
    for (const events of [
      baseEvents(), [...log, ...baseEvents()], [...baseEvents(), { ...change, laneId: "b" }],
      [...baseEvents(), { ...change, actor: B }],
      [...baseEvents(), { ...change, details: { ...change.details, attemptId: "t2" } }],
    ]) assert.throws(() => assertReviewerPublication(after, events, "a"), /incomplete/)
    assert.throws(() => assertReviewerPublication({ ...after, reviewer: A }, log, "a"), /incomplete/)
  })
})

describe("coordinator fallback publication", () => {
  const same = "claude-reviewer"
  const config = { agents: {
    active: [OWNER, A, B, same],
    runners: { ...CONFIG.agents.runners, [same]: "claude -p" },
    labs: { ...CONFIG.agents.labs, [same]: "anthropic" },
  } }

  async function select(change = () => {}, prior = []) {
    const lane = baseLane({ head: "abc123", branch: "refs/heads/x", headBranch: "refs/heads/x" })
    const events = baseEvents()
    const lock = { nonce: "dispatch", stillHeld: async () => true }
    let now = Date.parse("2026-01-01T00:15:00Z")
    const candidates = { otherLab: [A, B], sameLab: [same] }
    const binding = bindingFor(process.cwd(), config, lane, events, "a")
    Object.assign(events[1].details, binding, candidates, { requestedAt: "2026-01-01T00:00:00Z" })
    events.push(...prior)
    const probes = []
    const writes = []
    const publish = (details, mutate) => {
      const state = { lane, events, lock, details, policy: structuredClone(config) }
      mutate(state)
      return writeReviewDispatchAttempt({
        repoRoot: process.cwd(), laneId: "a", config, lock: state.lock, details: state.details,
        expectedLastUpdated: "btrain 2026-01-01",
      }, {
        getConfiguredAgentNames: policy => policy.agents.active,
        authorHistorySinceClaim, normalizeAgentName, readEvents: async () => events,
        validate: async () => ({ policy: state.policy, binding: bindingFor(process.cwd(), state.policy, lane, events, "a") }),
        updateHandoff: async (_, updates, opts) => {
          await opts.precondition({ existingCurrent: lane, updates })
          // An otherwise identical second write cannot reuse a consumed selection.
          await assert.rejects(opts.precondition({ existingCurrent: lane, updates }), { name: "ReviewAttemptRefused" })
          writes.push(opts.eventDetails)
          events.push({ type: "review-attempt", actor: OWNER, laneId: "a", details: opts.eventDetails,
            before: { ...lane }, after: { ...lane, ...updates } })
          Object.assign(lane, updates)
        },
      })
    }
    const result = await runReviewRequest({
      candidates, binding, lock, now: () => now, readLane: async () => ({ ...lane }),
      readEvents: async () => structuredClone(events), writeEvent: async event => events.push(event),
      probe: async name => { probes.push(name); return name === same },
      startAttempt: details => publish(details, change),
      runAttempt: async () => ({ exit: Promise.resolve({ exitCode: 1 }) }),
      sleep: async ms => { now += ms },
    })
    return { result, probes, writes }
  }

  it("accepts a bound selection only after both independent probes failed", async () => {
    const { result, probes, writes } = await select()
    assert.deepEqual(probes, [A, B, same])
    assert.equal(result.outcome, "same-lab-ended")
    assert.equal(writes.length, 1)
    assert.equal(writes[0].reviewer, same)
    assert.equal(writes[0].reason, "other-lab-unavailable")
  })

  it("requires a completed independent attempt with the right head and tier in place of a failed probe", async () => {
    const prior = [
      { type: "review-attempt", details: { requestId: "r1", attemptId: "past", reviewer: A,
        startedAt: "2026-01-01T00:01:00Z", tier: "other-lab", head: "abc123" } },
      { type: "review-attempt-ended", recordedAt: "2026-01-01T00:02:00Z", details: { attemptId: "past", outcome: "failed" } },
    ]
    const { result, probes } = await select(undefined, prior)
    assert.equal(result.outcome, "same-lab-ended")
    assert.deepEqual(probes, [B, same])
    prior[0].details.tier = "same-lab"
    assert.equal((await select(undefined, prior)).writes.length, 0)
  })

  it("refuses stale or copied fallback evidence during publication", async () => {
    for (const change of [
      state => { state.details = { ...state.details } },
      state => { state.lock = { ...state.lock } },
      state => { state.lock.nonce = "moved" },
      state => { state.details.reviewer = B },
      state => { state.policy.review = { silence_limit: "30m" } },
      ({ events }) => { events.push({ type: "review-escalation", details: {
        requestId: "r1", attemptId: "uncertain", reason: ESCALATION_REASONS.STOP_UNCONFIRMED,
      } }) },
      state => { state.policy.agents.active.reverse() },
      ({ lane }) => { lane.prNumber = 10 },
      ({ events }) => { events[1].details.otherLab.reverse() },
      ({ events }) => { events[1].details.requestedAt = "2026-01-01T00:14:59Z" },
      ({ events }) => { events[1].details.key = "changed" },
      ({ events }) => { events[1].details.policy = "changed" },
      ({ events }) => { events.push({ type: "update", after: { owner: same } }) },
      ({ events }) => {
        const at = "2026-01-01T00:14:59Z"
        events.push(
          { type: "review-attempt", details: { requestId: "r1", attemptId: "new", reviewer: A, head: "abc123" } },
          { type: "review-pickup", details: { attemptId: "new", at } },
          { type: "review-attempt-ended", recordedAt: at, details: { attemptId: "new", outcome: "failed" } },
        )
      },
    ]) {
      const { result, writes } = await select(change)
      assert.equal(result.reason, ESCALATION_REASONS.REASSIGNMENT_REFUSED, String(change))
      assert.equal(writes.length, 0)
    }
  })
})

describe("one automatic coordinator round", () => {
  const same = "claude-reviewer"
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  function fixture(active = [OWNER, A, B, same]) {
    const config = { agents: {
      active, runners: { ...CONFIG.agents.runners, [same]: "claude -p" },
      labs: { ...CONFIG.agents.labs, [same]: "anthropic" },
    } }
    const lane = baseLane({ reviewHead: head, headBranch: "HEAD" })
    const events = [baseEvents()[0], { type: "update", laneId: "a", actor: OWNER,
      recordedAt: "2026-01-01T00:00:00Z", before: { status: "in-progress" }, after: { ...lane } }]
    const launches = []
    let time = Date.parse(events[1].recordedAt)
    let locked = false
    const underLock = async fn => {
      assert.equal(locked, false)
      locked = true
      try { return await fn() } finally { locked = false }
    }
    const options = {
      repoRoot: process.cwd(), config, laneId: "a", lock: { nonce: "n", stillHeld: async () => true },
      readLane: async () => ({ ...lane }), readEvents: async () => structuredClone(events), readPolicy: async () => config,
      now: () => time, sleep: async ms => { time += ms }, underLock,
      append: async event => { assert.ok(locked); events.push({ ...event, recordedAt: new Date(time).toISOString() }) },
      probe: async name => name !== A,
      resolveWorker: name => ({ type: "cli", peerReview: true, command: config.agents.runners[name].split(" ")[0] }),
      launch: async args => {
        assert.equal(locked, false)
        launches.push(args)
        return { exit: Promise.resolve({ exitCode: 1, lastOutputAt: time }) }
      },
      getConfiguredAgentNames: policy => policy.agents.active, normalizeAgentName, authorHistorySinceClaim,
      updateHandoff: async (_, updates, opts) => underLock(async () => {
        await opts.precondition({ existingCurrent: lane, updates })
        await options.append({ type: "review-attempt", actor: OWNER, laneId: "a", details: opts.eventDetails,
          before: { ...lane }, after: { ...lane, ...updates } })
        Object.assign(lane, updates)
      }),
    }
    return { lane, events, launches, options, run: () => runCoordinatorReviewRound(options) }
  }

  async function branchFixture(t, world = fixture()) {
    const { options, lane, events } = world
    const root = await mkdtemp(join(tmpdir(), "review-advance-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgSign=false", ...args], { cwd: root, encoding: "utf8" }).trim()
    git("init", "-q", "-b", "other")
    const tree = git("write-tree")
    const base = git("commit-tree", tree, "-m", "base")
    git("update-ref", "HEAD", base)
    git("branch", "review", base)
    options.repoRoot = root
    Object.assign(lane, { headBranch: "review", reviewHead: base })
    Object.assign(events[1].after, lane)
    const advance = (messages, parent = base) => {
      let tip = parent
      for (const message of messages) {
        tip = git("commit-tree", tree, ...(tip ? ["-p", tip] : []), "-m", message)
      }
      git("update-ref", "refs/heads/review", tip)
    }
    return { ...world, base, git, advance }
  }

  async function lateFixture(t, fallback = false) {
    const world = await branchFixture(t)
    const { events, options, run } = world
    events[0].laneId = "a"
    options.launch = async ({ signal }) => ({
      exit: new Promise(resolve => signal.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true })),
    })
    assert.equal((await run()).outcome, "attempts-done")
    assert.equal(events.at(-1).details.outcome, "unresponsive")
    const start = events.find(e => e.type === "review-attempt")
    const round = { id: start.details.attemptId, nonce: start.details.nonce, updated: start.after.lastUpdated }
    if (fallback) {
      await options.sleep(16 * 60_000)
      options.lock.nonce = "replacement"
      options.launch = async () => ({ exit: Promise.resolve({ exitCode: 0 }) })
      assert.equal((await run()).outcome, "same-lab-ended")
      assert.equal(world.lane.reviewer, same)
    }
    const lease = async lane => {
      const file = requestLockPath(join(options.repoRoot, ".btrain", "reviews"), lane)
      const lock = await acquireRequestLock(file, { serialize: (_, fn) => fn(), guardReviewGroup: true })
      assert.ok(lock.acquired)
      t.after(() => lock.release())
      return lock
    }
    const lock = await lease("a")
    const check = overrides => verifyLateRecovery({ ...options, lock, round, actor: B, verdict: "resolve", ...overrides })
    return { ...world, lock, lease, check, round }
  }

  async function coordinatorStagedSupersession(t, verdict) {
    const ctx = await lateFixture(t)
    await ctx.options.sleep(16 * 60_000)
    ctx.options.lock = ctx.lock
    ctx.options.readCancellationSignal = readCancellationSignal
    ctx.options.launch = async ({ signal, attemptId, reviewer }) => {
      assert.equal(reviewer, same)
      assert.ok(await stageLateCancellationRequest({
        repoRoot: ctx.options.repoRoot, laneId: "a", underLock: ctx.options.underLock,
        readPolicy: ctx.options.readPolicy, readLane: ctx.options.readLane, readEvents: ctx.options.readEvents,
        append: ctx.options.append, actor: B, round: ctx.round, verdict, replacementAttemptId: attemptId,
      }))
      return { exit: new Promise(resolve => signal.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true })) }
    }
    assert.equal((await ctx.run()).outcome, "same-lab-ended")
    const cancel = ctx.events.find(e => e.type === "late-recovery-cancel-request")
    assert.ok(cancel)
    const ends = ctx.events.filter(e => e.type === "review-attempt-ended" &&
      e.details.attemptId === cancel.details.replacementAttemptId)
    assert.equal(ends.length, 1)
    assert.equal(ends[0].details.outcome, "superseded")
    assert.equal(ends[0].details.detail, "other-lab-recovered")
    await ctx.lock.release()
    ctx.lock = await ctx.lease("a")
    return { ...ctx, cancel, replacement: ctx.events.findLast(e => e.type === "review-attempt" && e.details.tier === "same-lab") }
  }

  it("checks a late verdict against the named branch and original request without granting approval", async t => {
    const { events, lane, check, round, advance, base } = await lateFixture(t)
    const snapshot = structuredClone({ events, lane })
    for (const verdict of ["resolve", "request-changes"]) {
      assert.deepEqual(await check({ verdict }), {
        sourceAttemptId: round.id, requestId: events[2].details.requestId, reviewer: B, head: base, verdict,
      })
    }
    assert.deepEqual({ events, lane }, snapshot)
    advance(["different tip"])
    assert.equal(await check(), null)
  })

  it("rechecks the original peer after a same-lab fallback exited without a verdict", async t => {
    const { events, lane, check, round } = await lateFixture(t, true)
    assert.equal((await check()).sourceAttemptId, round.id)
    assert.equal(lane.reviewer, same)
    assert.equal(await check({ actor: A }), null)
    assert.equal(await check({ verdict: "confirm-fix" }), null)
    events.pop()
    assert.equal(await check(), null)
  })

  it("reads policy, authors, scope and worker state inside the late recovery lock", async t => {
    const { check, events, lane, options, round } = await lateFixture(t)
    for (const change of [
      w => { w.lane.prNumber = "12" },
      w => { w.lane.lockedFiles = ["other"] },
      w => { w.lane.reviewBase = "other" },
      w => { w.lane.headBranch = "other" },
      w => { w.lane.delegationPacket = { acceptance: ["new"] } },
      w => { w.config.agents.labs[B] = "anthropic" },
      w => { w.config.review = { reviewer_order: [B] } },
      w => { w.events.push({ type: "update", after: { owner: B } }) },
      w => { w.events[2].details.otherLab.reverse() },
      w => { w.events[3].details.lab = "other" },
      w => { w.events.push({ type: "update", before: { status: "in-progress" }, after: { status: "needs-review" } }) },
      w => { w.events.push({ type: "late-review", details: { attemptId: round.id, verdict: "resolve" } }) },
      w => { w.events.push({ type: "review-escalation", details: {
        requestId: events[2].details.requestId, attemptId: round.id, reason: ESCALATION_REASONS.STOP_UNCONFIRMED,
      } }) },
      ...["other-lab", "same-lab"].map(tier => w => w.events.push({ type: "review-attempt",
        details: { ...events[3].details, attemptId: "replacement", changesReviewer: false, tier, reviewer: tier === "same-lab" ? same : A } })),
    ]) {
      const w = structuredClone({ config: options.config, events, lane })
      assert.equal(await check({
        underLock: fn => options.underLock(() => { change(w); return fn() }),
        readPolicy: async () => w.config, readLane: async () => w.lane, readEvents: async () => w.events,
      }), null, String(change))
    }
  })

  it("rejects lost, copied or different-lane leases for late recovery", async t => {
    const { check, lease, lock, options } = await lateFixture(t)
    assert.equal(await check({ lock: { ...lock } }), null)
    assert.equal(await check({ lock: await lease("b") }), null)
    assert.equal(await check({ readPolicy: async () => {
      await lock.release()
      return options.config
    } }), null)
  })

  it("still allows an ordinary recovered runner without consuming a late source", async t => {
    const { events, options, lock, run, lane } = await lateFixture(t, true)
    options.lock = lock
    options.probe = async () => true
    assert.equal((await run()).outcome, "attempts-done")
    const start = events.findLast(e => e.type === "review-attempt")
    assert.equal(lane.reviewer, A)
    assert.equal(start.details.reason, FALLBACK_REASONS.OTHER_LAB_RECOVERED)
    assert.equal(start.details.recoveredFrom, undefined)
  })

  it("restores the independent reviewer via row 20 on an idle same-head late recovery (T029)", async t => {
    const { events, options, lane, round, lease, check, lock } = await lateFixture(t, true)
    assert.ok(await check())
    const restore = overrides => restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "resolve", ...overrides,
    })
    const result = await restore()
    assert.ok(result.ok)
    assert.equal(lane.reviewer, B)
    const attempt = events.at(-1)
    assert.equal(attempt.type, "review-attempt")
    assert.equal(attempt.actor, OWNER)
    assert.ok(isReviewerChange(attempt))
    assert.equal(attempt.details.reason, FALLBACK_REASONS.OTHER_LAB_RECOVERED)
    assert.equal(attempt.details.recoveredFrom, round.id)
    assert.equal(attempt.details.boundVerdict, "resolve")
    assert.equal(attempt.details.runner, options.resolveWorker(B, options.config).command)
    assert.equal(lane.status, "needs-review")
    assert.equal(attempt.details.nonce, lock.nonce)
    assert.notEqual(attempt.details.attemptId, round.id)
    assert.ok(lateRecoverySourceConsumed(eventsSinceLastClaim(events), round.id))
    events.push({ type: "review-attempt-ended", actor: OWNER, laneId: "a",
      details: { by: "btrain-system", attemptId: attempt.details.attemptId, outcome: "failed", requestId: attempt.details.requestId } })
    await lock.release()
    const replayLock = await lease("a")
    const replay = await verifyLateRecovery({ ...options, lock: replayLock, actor: B, round, verdict: "resolve" })
    assert.equal(replay, null)
    const before = { ...lane }
    Object.assign(lane, { reviewer: same, lastUpdated: "owner updated" })
    events.push({ type: "update", actor: OWNER, laneId: "a", before, after: { ...lane } })
    assert.deepEqual(await restore({ lock: replayLock, verdict: "request-changes" }),
      { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED })
    assert.ok(lateRecoverySourceConsumed(eventsSinceLastClaim(events), round.id))
  })

  function bindStalePeerEnv(round, agent = B) {
    process.env.BTRAIN_PEER_REVIEW = "1"
    process.env.BTRAIN_AGENT = agent
    process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
      id: round.id, nonce: round.nonce, updated: round.updated,
    })
  }

  function publishRecoveredVerdict({ options, lane, events }, verdict) {
    return () => options.underLock(async () => {
      const verified = await verifyAttempt({
        repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict,
      })
      await options.append({
        type: verdict, actor: B, laneId: "a", details: verified, before: { ...lane },
        after: { ...lane, status: verdict === "resolve" ? "ready-for-pr" : "changes-requested" },
      })
      return verified
    })
  }

  for (const verdict of ["resolve", "request-changes"]) {
    it("withRecoveredReviewVerdict scopes a fresh round for verdictAttempt and verifyAttempt (" + verdict + ") (T029)", async t => {
      const saved = { ...process.env }
      t.after(() => { process.env = saved })
      const { events, options, lane, round, lock, check } = await lateFixture(t)
      assert.ok(await check({ verdict }))
      bindStalePeerEnv(round)
      const ctx = { events, options, lane, lock }
      const attemptArgs = () => ({
        repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict,
      })
      const result = await withRecoveredReviewVerdict(
        { ...options, lock, actor: B, round, verdict },
        async () => {
          const bound = verdictAttempt(events, lane, B)
          assert.ok(bound.matches)
          assert.notEqual(bound.id, round.id)
          const opposite = verdict === "resolve" ? "request-changes" : "resolve"
          await assert.rejects(() => verifyAttempt({ ...attemptArgs(), verdict: opposite }), /ended or its inputs changed/)
          assert.deepEqual(reviewRound(), round)
          assert.deepEqual(reviewRound('{"id":"explicit"}'), { id: "explicit" })
          await assert.rejects(() => verifyAttempt({ ...attemptArgs(), laneId: "b" }))
          await assert.rejects(() => verifyAttempt({ ...attemptArgs(), actor: A }))
          return publishRecoveredVerdict(ctx, verdict)()
        },
      )
      assert.ok(result.ok)
      assert.equal(result.attemptId, result.publication.attemptId)
      assert.equal(result.sourceAttemptId, round.id)
      assert.equal(process.env.BTRAIN_PEER_REVIEW_ROUND, JSON.stringify({
        id: round.id, nonce: round.nonce, updated: round.updated,
      }))
      bindStalePeerEnv(round)
      await assert.rejects(() => verifyAttempt(attemptArgs()), /ended or its inputs changed/)
      const opposite = verdict === "resolve" ? "request-changes" : "resolve"
      assert.equal((await withRecoveredReviewVerdict(
        { ...options, lock, actor: B, round, verdict: opposite },
        publishRecoveredVerdict(ctx, opposite),
      )).ok, false)
    })
  }

  it("withRecoveredReviewVerdict refuses a stale lease, replay, unrelated actor and non-peer env (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, round, lock, lane, check } = await lateFixture(t)
    assert.ok(await check())
    bindStalePeerEnv(round)
    const base = { ...options, lock, actor: B, round, verdict: "resolve" }
    const publish = publishRecoveredVerdict({ events, options, lane, lock }, "resolve")
    assert.equal((await withRecoveredReviewVerdict({
      ...base, lock: { ...lock, stillHeld: async () => false },
    }, publish)).ok, false)
    delete process.env.BTRAIN_PEER_REVIEW
    assert.equal((await withRecoveredReviewVerdict(base, publish)).ok, false)
    bindStalePeerEnv(round)
    assert.equal((await withRecoveredReviewVerdict({ ...base, actor: A }, publish)).ok, false)
    assert.equal((await withRecoveredReviewVerdict({ ...base, laneId: "b" }, publish)).ok, false)
    for (const edit of [{ id: "other" }, { nonce: "wrong" }, { updated: "old" }]) {
      assert.equal((await withRecoveredReviewVerdict({ ...base, round: { ...round, ...edit } }, publish)).ok, false)
    }
    assert.ok((await withRecoveredReviewVerdict(base, publish)).ok)
    assert.equal((await withRecoveredReviewVerdict(base, publish)).ok, false)
  })

  it("withRecoveredReviewVerdict surfaces publisher failure without treating it as approval (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, lane, round, lock, check } = await lateFixture(t)
    assert.ok(await check())
    bindStalePeerEnv(round)
    const before = events.length
    await assert.rejects(() => withRecoveredReviewVerdict(
      { ...options, lock, actor: B, round, verdict: "resolve" },
      async () => { throw new Error("publisher failed") },
    ), /publisher failed/)
    assert.equal(events.length, before + 2)
    assert.equal(events.at(-2).details.recoveredFrom, round.id)
    assert.equal(events.at(-1).type, "review-attempt-ended")
    assert.equal(events.at(-1).details.outcome, "failed")
    await assert.rejects(() => verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict: "resolve", lock,
    }), /ended or its inputs changed/)
  })

  it("withRecoveredReviewVerdict refuses BTRAIN_AGENT mismatch and a no-op publisher (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, round, lock, lane, check } = await lateFixture(t)
    assert.ok(await check())
    bindStalePeerEnv(round, A)
    assert.equal((await withRecoveredReviewVerdict(
      { ...options, lock, actor: B, round, verdict: "resolve" },
      publishRecoveredVerdict({ events, options, lane, lock }, "resolve"),
    )).ok, false)
    bindStalePeerEnv(round, B)
    assert.equal((await withRecoveredReviewVerdict(
      { ...options, lock, actor: B, round, verdict: "resolve" },
      async () => ({ noop: true }),
    )).ok, false)
  })

  it("does not report success for an event without the publisher's locked attempt check", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, round, lock } = await lateFixture(t)
    bindStalePeerEnv(round)
    const result = await withRecoveredReviewVerdict(
      { ...options, lock, actor: B, round, verdict: "resolve" },
      () => options.underLock(() => {
        const { attemptId, requestId } = events.at(-1).details
        return options.append({ type: "resolve", actor: B, laneId: "a", details: { attemptId, requestId } })
      }),
    )
    assert.equal(result.ok, false)
  })

  it("withRecoveredReviewVerdict denies nested scope borrow and lease loss during publish (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, round, lock, lane, check } = await lateFixture(t)
    assert.ok(await check())
    bindStalePeerEnv(round)
    const ctx = { events, options, lane, lock }
    assert.equal((await withRecoveredReviewVerdict(
      { ...options, lock, actor: B, round, verdict: "resolve" },
      async () => {
        const nested = await withRecoveredReviewVerdict(
          { ...options, lock, actor: B, round, verdict: "resolve" },
          publishRecoveredVerdict(ctx, "resolve"),
        )
        assert.equal(nested.ok, false)
        await lock.release()
        await assert.rejects(() => verifyAttempt({
          repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict: "resolve",
        }), /ended or its inputs changed/)
        return nested
      },
    )).ok, false)
  })

  for (const failure of [false, true]) {
    it("revokes detached work after the recovered publisher " + (failure ? "throws" : "returns"), async t => {
      const saved = { ...process.env }
      t.after(() => { process.env = saved })
      const { events, options, lane, lock, round } = await lateFixture(t)
      bindStalePeerEnv(round)
      let release, detached
      const barrier = new Promise(resolve => { release = resolve })
      const verify = () => verifyAttempt({
        repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict: "resolve",
      })
      const run = withRecoveredReviewVerdict({ ...options, lock, actor: B, round, verdict: "resolve" }, async () => {
        await verify()
        detached = barrier.then(async () => {
          assert.equal(verdictAttempt(events, lane, B).matches, false)
          await assert.rejects(verify, /ended or its inputs changed/)
        })
        if (failure) throw new Error("publish failed")
      })
      if (failure) await assert.rejects(run, /publish failed/)
      else assert.equal((await run).ok, false)
      release()
      await detached
    })
  }

  it("refuses changes to original peer credentials during publication", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, lane, lock, round } = await lateFixture(t)
    bindStalePeerEnv(round)
    const publish = publishRecoveredVerdict({ events, options, lane }, "resolve")
    await assert.rejects(withRecoveredReviewVerdict({ ...options, lock, actor: B, round, verdict: "resolve" }, () => {
      bindStalePeerEnv({ ...round, nonce: "changed" })
      return publish()
    }), /ended or its inputs changed/)
    assert.equal(events.at(-1).type, "review-attempt-ended")
    assert.equal(events.at(-1).details.outcome, "failed")
    await assert.rejects(() => verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict: "resolve",
    }), /ended or its inputs changed/)
  })

  for (const change of ["lease loss", "head drift", "committed verdict"]) {
    it("does not end the recovered attempt after " + change, async t => {
      const saved = { ...process.env }
      t.after(() => { process.env = saved })
      const { events, options, lane, round, lock } = await lateFixture(t)
      bindStalePeerEnv(round)
      let recoveredId
      const error = new Error(change)
      await assert.rejects(withRecoveredReviewVerdict(
        { ...options, lock, actor: B, round, verdict: "resolve" }, async () => {
          recoveredId = events.at(-1).details.attemptId
          if (change === "lease loss") await lock.release()
          if (change === "head drift") lane.reviewHead = "a".repeat(40)
          if (change === "committed verdict") await publishRecoveredVerdict({ events, options, lane }, "resolve")()
          throw error
        }), err => err === error)
      assert.ok(recoveredId)
      assert.equal(events.at(-1).type, change === "committed verdict" ? "resolve" : "review-attempt")
      assert.equal(events.at(-1).details.attemptId, recoveredId)
    })
  }

  it("withRecoveredReviewVerdict propagates a falsy publisher throw after failed cleanup (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, round, lock, check } = await lateFixture(t)
    assert.ok(await check())
    bindStalePeerEnv(round)
    await assert.rejects(
      () => withRecoveredReviewVerdict({ ...options, lock, actor: B, round, verdict: "resolve" }, async () => { throw null }),
      err => err === null,
    )
    assert.equal(events.at(-1).type, "review-attempt-ended")
    assert.equal(events.at(-1).details.outcome, "failed")
  })

  for (const verdict of ["resolve", "request-changes"]) {
    it("opens a fresh bound dispatch without row 20 when the recovered reviewer is still assigned (" + verdict + ") (T029)", async t => {
      const saved = { ...process.env }
      t.after(() => { process.env = saved })
      const { events, options, lane, round, check, lock, lease } = await lateFixture(t)
      assert.equal(lane.reviewer, B)
      assert.ok(await check({ verdict }))
      const restore = overrides => restoreLateRecoveredReviewer({
        ...options, lock, actor: B, round, verdict, ...overrides,
      })
      const result = await restore()
      assert.ok(result.ok)
      assert.equal(lane.reviewer, B)
      const attempt = events.at(-1)
      assert.equal(attempt.type, "review-attempt")
      assert.equal(attempt.details.changesReviewer, false)
      assert.equal(isReviewerChange(attempt), false)
      assert.equal(attempt.details.reason, FALLBACK_REASONS.OTHER_LAB_RECOVERED)
      assert.equal(attempt.details.recoveredFrom, round.id)
      assert.equal(attempt.details.boundVerdict, verdict)
      assert.equal(attempt.details.nonce, lock.nonce)
      assert.notEqual(attempt.details.attemptId, round.id)
      process.env.BTRAIN_PEER_REVIEW = "1"
      process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
        id: attempt.details.attemptId, nonce: lock.nonce, updated: lane.lastUpdated,
      })
      const verified = await verifyAttempt({
        repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict,
      })
      assert.equal(verified.attemptId, attempt.details.attemptId)
      const opposite = verdict === "resolve" ? "request-changes" : "resolve"
      await assert.rejects(() => verifyAttempt({
        repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict: opposite,
      }), /ended or its inputs changed/)
      delete process.env.BTRAIN_PEER_REVIEW
      delete process.env.BTRAIN_PEER_REVIEW_ROUND
      assert.equal((await restore()).ok, false)
      assert.ok(lateRecoverySourceConsumed(eventsSinceLastClaim(events), round.id))
      events.push({ type: "review-attempt-ended", actor: OWNER, laneId: "a",
        details: { by: "btrain-system", attemptId: attempt.details.attemptId, outcome: "failed", requestId: attempt.details.requestId } })
      await lock.release()
      const replayLock = await lease("a")
      assert.equal((await restore({ lock: replayLock })).ok, false)
    })
  }

  it("refuses still-assigned restore replay and a switched verdict kind after consumption (T029)", async t => {
    const { events, options, round, lock, lane } = await lateFixture(t)
    assert.equal(lane.reviewer, B)
    const restore = verdict => restoreLateRecoveredReviewer({ ...options, lock, actor: B, round, verdict })
    assert.ok((await restore("resolve")).ok)
    assert.equal(events.at(-1).details.changesReviewer, false)
    assert.equal((await restore("request-changes")).ok, false)
    assert.equal(lateRecoveryVerdictMatches(eventsSinceLastClaim(events), round.id, "request-changes"), false)
    assert.ok(lateRecoverySourceConsumed(eventsSinceLastClaim(events), round.id))
  })

  it("rejects a still-assigned reviewer found in the locked author history", async t => {
    const { events, options, round, check, lock } = await lateFixture(t)
    assert.ok(await check())
    const result = await restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "resolve",
      authorHistorySinceClaim: (history, lane) => authorHistorySinceClaim(history, lane).add(B),
    })
    assert.equal(result.ok, false)
    assert.equal(events.filter(e => e.type === "review-attempt").length, 1)
  })

  for (const change of ["locked files", "lease", "branch"]) {
    it("refuses still-assigned recovery after a change under lock to " + change, async t => {
      const { events, options, lane, round, check, lock, advance } = await lateFixture(t)
      assert.ok(await check())
      const update = options.updateHandoff
      let writing = false
      options.updateHandoff = (repo, updates, opts) => update(repo, updates, {
        ...opts,
        precondition: async state => {
          writing = true
          if (change === "locked files") lane.lockedFiles = ["other"]
          if (change === "lease") await lock.release()
          if (change === "branch") advance(["owner advance"])
          return opts.precondition(state)
        },
      })
      assert.deepEqual(await restoreLateRecoveredReviewer({
        ...options, lock, actor: B, round, verdict: "resolve",
      }), { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED })
      assert.ok(writing)
      assert.equal(events.filter(e => e.type === "review-attempt").length, 1)
    })
  }

  it("refuses an idle restore with wrong source evidence or a copied lease", async t => {
    const { events, options, round, lock, lane } = await lateFixture(t, true)
    const restore = overrides => restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "request-changes", ...overrides,
    })
    for (const overrides of [{ lock: { ...lock } }, { actor: A }, { round: { ...round, nonce: "other" } },
      { verdict: "confirm-fix" }, { resolveWorker: () => ({ type: "notify" }) }]) {
      assert.equal((await restore(overrides)).ok, false)
    }
    assert.equal(lane.reviewer, same)
    assert.ok((await restore()).ok)
    assert.equal(events.at(-1).details.recoveredFrom, round.id)
    assert.equal(lane.status, "needs-review")
  })

  for (const change of ["scope", "reviewer", "policy", "runner", "report", "branch", "lease"]) {
    it("rechecks " + change + " inside the late recovery write after a successful preflight", async t => {
      const { events, options, lane, round, check, lock, advance } = await lateFixture(t, true)
      assert.ok(await check())
      const update = options.updateHandoff
      const resolve = options.resolveWorker
      let writing = false
      options.updateHandoff = (repo, updates, opts) => update(repo, updates, {
        ...opts,
        precondition: async state => {
          writing = true
          if (change === "scope") lane.lockedFiles = ["other"]
          if (change === "reviewer") lane.reviewer = A
          if (change === "policy") options.config.review = { reviewer_order: [B] }
          if (change === "branch") advance(["owner advance"])
          if (change === "lease") await lock.release()
          return opts.precondition(state)
        },
      })
      options.resolveWorker = (...args) => {
        const worker = resolve(...args)
        if (writing && change === "runner") worker.command = "different"
        if (writing && change === "report") worker.reviewReport = true
        return worker
      }
      const restore = () => restoreLateRecoveredReviewer({ ...options, lock, actor: B, round, verdict: "request-changes" })
      if (change === "reviewer") await assert.rejects(restore(), /publication is incomplete/)
      else assert.deepEqual(await restore(), { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED })
      assert.ok(writing)
      assert.equal(events.filter(e => e.type === "review-attempt").length, 2)
    })
  }

  it("refuses idle restore when the lease nonce was already spent or a replacement is active", async t => {
    const { events, options, round, lease, lock } = await lateFixture(t, true)
    const base = { ...options, actor: B, round, verdict: "resolve" }
    const previous = events.findLast(e => e.type === "review-attempt")
    previous.details.nonce = lock.nonce
    assert.deepEqual(await restoreLateRecoveredReviewer({ ...base, lock }),
      { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED })
    events.pop()
    assert.ok(foldReviewRecord(events).activeAttemptId)
    await lock.release()
    const activeLock = await lease("a")
    assert.deepEqual(await restoreLateRecoveredReviewer({ ...base, lock: activeLock }),
      { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED })
  })

  it("verifies a restored attempt through verifyAttempt for both bound outcomes (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const peerEnv = (attempt, lane, lock) => {
      process.env.BTRAIN_PEER_REVIEW = "1"
      process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
        id: attempt.details.attemptId, nonce: lock.nonce, updated: lane.lastUpdated,
      })
    }
    const verify = (verdict, ctx) => verifyAttempt({
      repoRoot: ctx.options.repoRoot, config: ctx.options.config, lane: ctx.lane, laneId: "a",
      events: ctx.events, actor: B, verdict,
    })
    for (const verdict of ["resolve", "request-changes"]) {
      const ctx = await lateFixture(t, true)
      assert.ok(await ctx.check({ verdict }))
      assert.ok((await restoreLateRecoveredReviewer({
        ...ctx.options, lock: ctx.lock, actor: B, round: ctx.round, verdict,
      })).ok)
      const attempt = ctx.events.at(-1)
      peerEnv(attempt, ctx.lane, ctx.lock)
      const bound = await verify(verdict, ctx)
      assert.deepEqual(await verify(undefined, ctx), bound)
      assert.equal(bound.attemptId, attempt.details.attemptId)
      const opposite = verdict === "resolve" ? "request-changes" : "resolve"
      await assert.rejects(() => verify(opposite, ctx), /ended or its inputs changed/)
      delete process.env.BTRAIN_PEER_REVIEW
      delete process.env.BTRAIN_PEER_REVIEW_ROUND
    }
  })

  it("verifyAttempt refuses recovered publication without the bound source attempt", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, lane, round, lock, check } = await lateFixture(t, true)
    assert.ok(await check())
    assert.ok((await restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "resolve",
    })).ok)
    const attempt = events.at(-1)
    process.env.BTRAIN_PEER_REVIEW = "1"
    process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
      id: attempt.details.attemptId, nonce: lock.nonce, updated: lane.lastUpdated,
    })
    const verify = () => verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B,
      verdict: "resolve",
    })
    await verify()
    const index = events.findIndex(e => e.type === "review-attempt" && e.details.attemptId === round.id)
    const [source] = events.splice(index, 1)
    await assert.rejects(verify, /publication is incomplete|ended or its inputs changed/)
    events.splice(index, 0, source, structuredClone(source))
    await assert.rejects(verify, /publication is incomplete|ended or its inputs changed/)
    events.splice(index, 1)
    await verify()
    events.splice(-1, 0, { ...attempt, details: { ...attempt.details, attemptId: "duplicate-recovery" } })
    await assert.rejects(verify, /publication is incomplete|ended or its inputs changed/)
  })

  it("verifyAttempt refuses malformed late-recovery staging on a recovered attempt", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, lane, round, lock, check } = await lateFixture(t, true)
    assert.ok(await check({ verdict: "request-changes" }))
    events.push({
      type: "late-recovery-cancel-request", actor: B, laneId: "a",
      details: {
        schema: LATE_RECOVERY_CANCEL_SCHEMA, sourceAttemptId: round.id,
        replacementAttemptId: events.at(-1).details.attemptId,
        requestId: events[2].details.requestId,
      },
    })
    assert.equal((await restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "request-changes",
    })).ok, false)
    assert.equal(events.filter(e => e.type === "review-attempt" && e.details?.recoveredFrom === round.id).length, 0)
    const malformed = events.pop()
    assert.ok((await restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "request-changes",
    })).ok)
    const attempt = events.at(-1)
    process.env.BTRAIN_PEER_REVIEW = "1"
    process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
      id: attempt.details.attemptId, nonce: lock.nonce, updated: lane.lastUpdated,
    })
    events.push(malformed)
    await assert.rejects(() => verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B,
      verdict: "request-changes",
    }), /ended or its inputs changed/)
    events.pop()
    events.push({
      type: "late-recovery-cancel-request", actor: A, laneId: "a",
      details: {
        schema: LATE_RECOVERY_CANCEL_SCHEMA, sourceAttemptId: round.id,
        replacementAttemptId: events.find(e => e.type === "review-attempt" && e.details.tier === "same-lab").details.attemptId,
        requestId: events[2].details.requestId, verdict: "request-changes",
      },
    })
    await assert.rejects(() => verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B,
      verdict: "request-changes",
    }), /ended or its inputs changed/)
  })

  it("restores and verifies after coordinator staged cancellation with a fresh lease (T029)", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const peerEnv = (attempt, lane, lock) => {
      process.env.BTRAIN_PEER_REVIEW = "1"
      process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
        id: attempt.details.attemptId, nonce: lock.nonce, updated: lane.lastUpdated,
      })
    }
    for (const verdict of ["resolve", "request-changes"]) {
      const { events, options, round, lock, lane, check, lease } = await coordinatorStagedSupersession(t, verdict)
      assert.deepEqual(await check({ verdict, lock }), {
        sourceAttemptId: round.id, requestId: events[2].details.requestId, reviewer: B, head: lane.reviewHead, verdict,
      })
      const restore = overrides => restoreLateRecoveredReviewer({
        ...options, lock, actor: B, round, verdict, ...overrides,
      })
      assert.ok((await restore()).ok)
      const attempt = events.at(-1)
      assert.equal(attempt.details.boundVerdict, verdict)
      assert.equal(attempt.details.recoveredFrom, round.id)
      assert.equal(attempt.details.nonce, lock.nonce)
      peerEnv(attempt, lane, lock)
      const verify = () => verifyAttempt({
        repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B, verdict,
      })
      const endIndex = events.findLastIndex(e => e.type === "review-attempt-ended")
      const [end] = events.splice(endIndex, 1)
      await assert.rejects(verify, /ended or its inputs changed/)
      events.push(end)
      await assert.rejects(verify, /ended or its inputs changed/)
      events.pop()
      events.splice(endIndex, 0, end)
      assert.deepEqual(await verify(), {
        attemptId: attempt.details.attemptId, tier: "other-lab",
        requestId: attempt.details.requestId, deadline: attempt.details.deadline,
      })
      delete process.env.BTRAIN_PEER_REVIEW
      delete process.env.BTRAIN_PEER_REVIEW_ROUND
      const opposite = verdict === "resolve" ? "request-changes" : "resolve"
      assert.equal((await restore()).ok, false)
      assert.equal(lateRecoveryVerdictMatches(eventsSinceLastClaim(events), round.id, opposite), false)
      events.push({ type: "review-attempt-ended", actor: OWNER, laneId: "a",
        details: { by: "btrain-system", attemptId: attempt.details.attemptId, outcome: "failed", requestId: attempt.details.requestId } })
      await lock.release()
      const replayLock = await lease("a")
      assert.equal((await restore({ lock: replayLock })).ok, false)
      assert.ok(events.some(e => e.type === "late-recovery-cancel-request" && e.details.sourceAttemptId === round.id))
    }
  })

  it("refuses staged restore on wrong-end, quarantined or duplicate shutdown evidence (T029)", async t => {
    const { events, options, round, lock, cancel } = await coordinatorStagedSupersession(t, "resolve")
    const restore = () => restoreLateRecoveredReviewer({ ...options, lock, actor: B, round, verdict: "resolve" })
    const endIdx = events.findIndex(e => e.type === "review-attempt-ended" &&
      e.details.attemptId === cancel.details.replacementAttemptId)
    const savedEnd = events[endIdx]
    for (const invalid of [
      { ...savedEnd, actor: B },
      { ...savedEnd, laneId: "b" },
      { ...savedEnd, details: { ...savedEnd.details, requestId: "unrelated" } },
      { ...savedEnd, details: { ...savedEnd.details, detail: "new-head" } },
      { ...savedEnd, details: { ...savedEnd.details, outcome: "failed" } },
    ]) {
      events[endIdx] = invalid
      assert.equal(lateRecoveryVerdictMatches(eventsSinceLastClaim(events), round.id, "resolve"), false)
      assert.equal((await restore()).ok, false)
    }
    events.splice(endIdx, 1)
    assert.equal((await restore()).ok, false)
    events.splice(endIdx, 0, savedEnd)
    events.push({
      type: "review-escalation", actor: OWNER, laneId: "a",
      details: { requestId: events[2].details.requestId, attemptId: cancel.details.replacementAttemptId,
        reason: ESCALATION_REASONS.STOP_UNCONFIRMED },
    })
    assert.equal((await restore()).ok, false)
    events.pop()
    events.splice(endIdx + 1, 0, { ...savedEnd, recordedAt: "2026-01-02T00:01:00Z" })
    assert.equal(lateRecoveryVerdictMatches(eventsSinceLastClaim(events), round.id, "resolve"), false)
    assert.equal((await restore()).ok, false)
  })

  it("refuses restore and verify when the verdict kind is switched or staging mismatches", async t => {
    const saved = { ...process.env }
    t.after(() => { process.env = saved })
    const { events, options, round, lock, lane, replacement } = await coordinatorStagedSupersession(t, "request-changes")
    const scoped = () => eventsSinceLastClaim(events)
    assert.equal(lateRecoveryVerdictMatches(scoped(), round.id, "request-changes"), true)
    const staged = events.find(e => e.type === "late-recovery-cancel-request")
    const position = events.indexOf(replacement) + 1
    events.splice(position, 0, structuredClone(staged))
    assert.equal(lateRecoveryVerdictMatches(scoped(), round.id, "request-changes"), false)
    events.splice(position, 1)
    assert.equal(lateRecoveryVerdictMatches(scoped(), round.id, "resolve"), false)
    const restore = verdict => restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict,
    })
    assert.equal((await restore("resolve")).ok, false)
    assert.equal(lane.reviewer, same)
    assert.ok((await restore("request-changes")).ok)
    const attempt = events.at(-1)
    assert.equal(attempt.details.boundVerdict, "request-changes")
    assert.equal((await restore("request-changes")).ok, false)
    process.env.BTRAIN_PEER_REVIEW = "1"
    process.env.BTRAIN_PEER_REVIEW_ROUND = JSON.stringify({
      id: attempt.details.attemptId, nonce: lock.nonce, updated: lane.lastUpdated,
    })
    await assert.rejects(() => verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B,
      verdict: "resolve",
    }), /ended or its inputs changed/)
    assert.deepEqual(await verifyAttempt({
      repoRoot: options.repoRoot, config: options.config, lane, laneId: "a", events, actor: B,
      verdict: "request-changes",
    }), {
      attemptId: attempt.details.attemptId, tier: "other-lab",
      requestId: attempt.details.requestId, deadline: attempt.details.deadline,
    })
  })

  it("refuses restore without a matching source and blocks duplicate consumption", async t => {
    const { events, options, round, lock, lane } = await lateFixture(t, true)
    const restore = overrides => restoreLateRecoveredReviewer({
      ...options, lock, actor: B, round, verdict: "resolve", ...overrides,
    })
    assert.equal((await restore({ round: { ...round, id: "missing-source" } })).ok, false)
    assert.ok((await restore()).ok)
    assert.equal((await restore()).ok, false)
    assert.equal(lateRecoverySourceConsumed(eventsSinceLastClaim(events), round.id), true)
  })

  it("stages a bounded cancellation request and consumes it from the event log", async t => {
    const { events, options, round, run, lock, lane } = await lateFixture(t)
    await options.sleep(16 * 60_000)
    options.lock = lock
    let staged
    options.readCancellationSignal = readCancellationSignal
    options.launch = async ({ signal, attemptId, reviewer }) => {
      assert.equal(reviewer, same)
      staged = await stageLateCancellationRequest({
        repoRoot: options.repoRoot, laneId: "a", underLock: options.underLock,
        readPolicy: options.readPolicy, readLane: options.readLane, readEvents: options.readEvents,
        append: options.append, actor: B, round, verdict: "request-changes", replacementAttemptId: attemptId,
      })
      assert.ok(staged)
      assert.deepEqual(readCancellationSignal(events), {
        actor: B, verdict: "request-changes", requestId: events[2].details.requestId,
        replacementAttemptId: attemptId, round,
      })
      return { exit: new Promise(resolve => signal.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true })) }
    }
    const outcome = await run()
    const cancel = events.find(e => e.type === "late-recovery-cancel-request")
    assert.ok(cancel)
    assert.equal(cancel.actor, B)
    assert.deepEqual(Object.keys(cancel.details).sort(), [
      "replacementAttemptId", "requestId", "schema", "sourceAttemptId", "verdict",
    ])
    assert.equal(cancel.details.schema, LATE_RECOVERY_CANCEL_SCHEMA)
    assert.notEqual(cancel.details.sourceAttemptId, cancel.details.replacementAttemptId)
    assert.equal(outcome.outcome, "same-lab-ended")
    const ends = events.filter(e => e.type === "review-attempt-ended" &&
      e.details.attemptId === cancel.details.replacementAttemptId)
    assert.equal(ends.length, 1)
    assert.equal(ends[0].details.detail, "other-lab-recovered")
    assert.equal(lane.reviewer, same)
    assert.equal(await stageLateCancellationRequest({
      repoRoot: options.repoRoot, laneId: "a", underLock: options.underLock,
      readPolicy: options.readPolicy, readLane: options.readLane, readEvents: options.readEvents,
      append: options.append, actor: B, round, verdict: "resolve", replacementAttemptId: cancel.details.replacementAttemptId,
    }), null)
  })

  it("readCancellationSignal on an active replacement enforces lane, post-start scope, and uniqueness", async t => {
    const { events, options, round, run, lock } = await lateFixture(t)
    await options.sleep(16 * 60_000)
    options.lock = lock
    options.readCancellationSignal = readCancellationSignal
    let replacementAttemptId
    let activeEvents, activeSignal
    options.launch = async ({ signal, attemptId, reviewer }) => {
      assert.equal(reviewer, same)
      replacementAttemptId = attemptId
      assert.ok(await stageLateCancellationRequest({
        repoRoot: options.repoRoot, laneId: "a", underLock: options.underLock,
        readPolicy: options.readPolicy, readLane: options.readLane, readEvents: options.readEvents,
        append: options.append, actor: B, round, verdict: "resolve", replacementAttemptId,
      }))
      activeEvents = structuredClone(events)
      activeSignal = readCancellationSignal(activeEvents)
      assert.deepEqual(activeSignal, {
        actor: B, verdict: "resolve", requestId: events[2].details.requestId,
        replacementAttemptId, round,
      })
      return { exit: new Promise(resolve => signal.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true })) }
    }
    await run()
    assert.equal(events.at(-1).details.detail, "other-lab-recovered")
    const cancel = activeEvents.find(e => e.type === "late-recovery-cancel-request")
    const replacementStart = activeEvents.findLast(e => e.type === "review-attempt" && e.details.attemptId === replacementAttemptId)
    const staleOtherReplacement = structuredClone(activeEvents)
    staleOtherReplacement.splice(activeEvents.indexOf(replacementStart), 0, {
      type: "late-recovery-cancel-request", actor: B, laneId: "a", details: {
        schema: LATE_RECOVERY_CANCEL_SCHEMA, sourceAttemptId: round.id, replacementAttemptId: "prior-replacement",
        requestId: activeEvents[2].details.requestId, verdict: "resolve",
      },
    })
    assert.deepEqual(readCancellationSignal(staleOtherReplacement), activeSignal)
    const wrongLane = structuredClone(activeEvents)
    wrongLane.find(e => e.type === "late-recovery-cancel-request").laneId = "b"
    assert.equal(readCancellationSignal(wrongLane), null)
    const extraField = structuredClone(activeEvents)
    extraField.find(e => e.type === "late-recovery-cancel-request").details.summary = "unexpected"
    assert.equal(readCancellationSignal(extraField), null)
    const duplicate = structuredClone(activeEvents)
    duplicate.push({ ...structuredClone(cancel), recordedAt: "2026-01-02T00:00:00.000Z" })
    assert.equal(readCancellationSignal(duplicate), null)
    const preStart = structuredClone(activeEvents)
    const cancelIdx = preStart.findIndex(e => e.type === "late-recovery-cancel-request")
    const onlyPreStart = structuredClone(cancel)
    preStart.splice(cancelIdx, 1)
    preStart.splice(activeEvents.indexOf(replacementStart), 0, onlyPreStart)
    assert.equal(readCancellationSignal(preStart), null)
  })

  it("rejects staged cancellation with mismatched scope, actor, or replayed replacement", async t => {
    const { events, options, round, lane, run, lock } = await lateFixture(t)
    await options.sleep(16 * 60_000)
    options.lock = lock
    options.readCancellationSignal = readCancellationSignal
    let replacement
    const stage = (attemptId, overrides) => stageLateCancellationRequest({
      repoRoot: options.repoRoot, laneId: "a", underLock: options.underLock,
      readPolicy: options.readPolicy, readLane: options.readLane, readEvents: options.readEvents,
      append: options.append, actor: B, round, verdict: "resolve", replacementAttemptId: attemptId,
      ...overrides,
    })
    options.launch = async ({ signal, attemptId, reviewer }) => {
      assert.equal(reviewer, same)
      replacement = attemptId
      assert.equal(await stage(attemptId, { actor: A }), null)
      assert.equal(await stage(attemptId, { round: { ...round, nonce: "other" } }), null)
      const drifted = structuredClone(lane)
      drifted.lockedFiles = ["other"]
      assert.equal(await stage(attemptId, { readLane: async () => drifted }), null)
      assert.ok(await stage(attemptId))
      assert.equal(await stage(attemptId), null)
      return { exit: new Promise(resolve => signal.addEventListener("abort", () => resolve({ exitCode: 1 }), { once: true })) }
    }
    await run()
    assert.equal(events.at(-1).details.detail, "other-lab-recovered")
    assert.equal(events.filter(e => e.type === "late-recovery-cancel-request").length, 1)
    events.push({ type: "late-recovery-cancel-request", actor: B, laneId: "a", details: {
      schema: LATE_RECOVERY_CANCEL_SCHEMA, sourceAttemptId: round.id, replacementAttemptId: replacement,
      requestId: "other", verdict: "resolve",
    } })
    assert.equal(readCancellationSignal(events), null)
  })

  for (const scenario of ["confirmed", "unconfirmed", "concurrent verdict", "stale signals"]) {
    it("handles late cancellation of a same-lab replacement: " + scenario, async t => {
      const { events, options, round, run, lock, lane } = await lateFixture(t)
      await options.sleep(16 * 60_000)
      options.lock = lock
      const cancellation = {
        round, actor: B, verdict: "request-changes", requestId: events[2].details.requestId,
      }
      const stale = [{ requestId: "other" }, { replacementAttemptId: "other" }, { actor: A },
        { round: { ...round, nonce: "other" } }, { verdict: "confirm-fix" }]
      let reads = 0
      options.readCancellationSignal = async () => {
        reads++
        if (scenario === "stale signals" && stale.length) return { ...cancellation, ...stale.shift() }
        return cancellation
      }
      let aborts = 0
      options.launch = async ({ signal, attemptId, reviewer }) => {
        assert.equal(reviewer, same)
        cancellation.replacementAttemptId = attemptId
        return { exit: new Promise(resolve => signal.addEventListener("abort", () => {
          aborts++
          if (scenario === "concurrent verdict") {
            events.push({ type: "resolve", actor: same, before: { ...lane }, after: { ...lane, status: "resolved" },
              details: { attemptId } })
            lane.status = "resolved"
          }
          if (scenario !== "unconfirmed") resolve({ exitCode: 1 })
        }, { once: true })) }
      }
      const outcome = await run()
      assert.equal(aborts, 1)
      assert.equal(reads, scenario === "stale signals" ? 6 : 1)
      assert.equal(events.filter(e => e.type === "review-attempt").length, 2)
      const ends = events.filter(e => e.type === "review-attempt-ended" &&
        e.details.attemptId === cancellation.replacementAttemptId)
      if (scenario === "concurrent verdict") {
        assert.equal(outcome.outcome, "verdict")
        assert.equal(ends.length, 0)
        assert.equal(events.at(-1).type, "resolve")
      } else if (scenario === "unconfirmed") {
        assert.equal(outcome.reason, ESCALATION_REASONS.STOP_UNCONFIRMED)
        assert.equal(events.at(-1).type, "review-escalation")
        assert.equal(ends.length, 0)
      } else {
        assert.equal(outcome.outcome, "same-lab-ended")
        assert.equal(ends.length, 1)
        assert.equal(ends[0].details.outcome, "superseded")
        assert.equal(ends[0].details.detail, "other-lab-recovered")
        assert.equal(lane.status, "needs-review")
        assert.equal(lane.reviewer, same)
      }
    })
  }

  const ownerCommits = ["first\n\nBtrain-Agent: CLAUDE", "second\n\nBtrain-Agent: claude"]
  for (const scenario of ["owner", "reverted", "further advance", "concurrent verdict", "unconfirmed", "reviewer", "mixed"]) {
    it("watches a running review for branch changes: " + scenario, async t => {
      const { options, events, run, lane, base, git, advance } = await branchFixture(t)
      const started = options.now()
      const sleep = options.sleep
      const fix = "fix\n\nBtrain-Agent: gem"
      options.sleep = async ms => {
        await sleep(ms)
        if (options.now() - started === 10_000) {
          advance(scenario === "reviewer" ? [fix] : scenario === "mixed" ? [...ownerCommits, fix] : ownerCommits)
        }
      }
      let abortedAt
      options.launch = async ({ signal }) => ({
        exit: new Promise(resolve => signal.addEventListener("abort", () => {
          abortedAt = options.now() - started
          if (scenario === "reverted" || scenario === "concurrent verdict") git("update-ref", "refs/heads/review", base)
          if (scenario === "further advance") advance(["next\n\nBtrain-Agent: claude"], git("rev-parse", "review"))
          if (scenario === "concurrent verdict") {
            events.push({ type: "resolve", actor: lane.reviewer, before: { ...lane }, after: { ...lane, status: "resolved" },
              details: { attemptId: events.at(-1).details.attemptId } })
            lane.status = "resolved"
          }
          if (scenario !== "unconfirmed") resolve({ exitCode: 1 })
        }, { once: true })),
      })
      if (scenario === "mixed") {
        await assert.rejects(run(), /changed/)
        assert.equal(events.at(-1).type, "review-attempt")
      } else {
        const result = await run()
        if (scenario === "concurrent verdict") {
          assert.equal(result.outcome, "verdict")
          assert.equal(events.at(-1).type, "resolve")
        } else if (scenario === "reverted") {
          assert.equal(events.at(-1).details.outcome, "failed")
          assert.equal(events.at(-1).details.detail, "branch-restored")
          assert.equal(foldReviewRecord(events).activeAttemptId, "")
        } else if (scenario === "owner" || scenario === "further advance") {
          assert.equal(events.at(-1).details.outcome, "superseded")
          assert.equal(events.at(-1).details.detail, "new-head")
        } else if (scenario === "unconfirmed") {
          assert.equal(result.reason, "stop-unconfirmed")
          assert.equal(events.at(-1).type, "review-escalation")
          assert.ok(!events.some(e => e.type === "review-attempt-ended"))
        } else {
          assert.equal(result.outcome, "fix-in-progress")
        }
      }
      if (scenario === "mixed" || scenario === "reviewer") assert.equal(abortedAt, 300_000)
      else assert.ok(abortedAt >= 10_000 && abortedAt <= 30_000, String(abortedAt))
      assert.equal(lane.reviewHead, base)
      assert.equal(events.filter(e => e.type === "review-request").length, 1)
    })
  }

  for (const [name, messages, retain] of [
    ["owner only", ownerCommits, false],
    ["confirmed abort", ownerCommits, false],
    ["lost lease", ownerCommits, false],
    ["unknown exit", ownerCommits, false],
    ["failed launch", ownerCommits, false],
    ["prelaunch owner", ownerCommits, false],
    ["prelaunch mixed", [...ownerCommits, "fix\n\nBtrain-Agent: gem"], false],
    ["reviewer drift", ownerCommits, false],
    ["owner drift", ownerCommits, false],
    ["reviewer only", ["first\n\nBtrain-Agent: GEM", "second\n\nBtrain-Agent: gem"], true],
    ["mixed authors", ["owner\n\nBtrain-Agent: claude", "fix\n\nBtrain-Agent: gem"], false],
    ["missing trailer", ["fix"], false],
    ["duplicate trailers", ["fix\n\nBtrain-Agent: claude\nBtrain-Agent: gem"], false],
    ["unrelated history", ["rewrite\n\nBtrain-Agent: gem"], false],
  ]) {
    it("checks branch movement at exit: " + name, async t => {
      const { options, lane, events, run, launches, base, git, advance } = await branchFixture(t)
      const launch = options.launch
      const prelaunch = name.startsWith("prelaunch")
      if (prelaunch) {
        const publish = options.updateHandoff
        options.updateHandoff = async (...args) => {
          await publish(...args)
          advance(messages)
        }
      }
      options.launch = args => {
        assert.equal(prelaunch, false)
        advance(messages, name === "unrelated history" ? "" : base)
        if (name === "reviewer drift") lane.reviewer = A
        if (name === "owner drift") lane.owner = A
        if (name === "confirmed abort") {
          launches.push(args)
          return { exit: new Promise(resolve => args.signal.addEventListener("abort", () => {
            assert.equal(events.at(-1).type, "review-attempt")
            resolve({ exitCode: 1 })
          }, { once: true })) }
        }
        if (name === "lost lease") options.lock.stillHeld = async () => false
        if (name === "unknown exit") return { exit: Promise.reject(new Error("no confirmation")) }
        if (name === "failed launch") throw Object.assign(new Error("missing"), { code: "ENOENT" })
        return launch(args)
      }
      if (name === "unknown exit") {
        assert.equal((await run()).reason, "stop-unconfirmed")
        assert.equal(events.at(-1).type, "review-escalation")
        assert.ok(!events.some(e => e.type === "review-attempt-ended"))
        return
      }
      const failedLaunch = name === "failed launch" || name === "prelaunch owner"
      if (failedLaunch || name === "owner only" || name === "confirmed abort") {
        if (prelaunch) await assert.rejects(run(), /review head changed/)
        else assert.equal((await run()).outcome, "attempts-done")
        assert.equal(lane.reviewHead, base)
        assert.equal(launches.length, failedLaunch ? 0 : 1)
        const end = events.at(-1)
        assert.equal(end.type, "review-attempt-ended")
        assert.equal(end.details.attemptId, events.at(-2).details.attemptId)
        assert.equal(end.details.outcome, failedLaunch ? "failed" : "superseded")
        assert.equal(end.details.detail, failedLaunch ? "launch-failed" : "new-head")
        await assert.rejects(run(), /review head changed/)
        const next = { ...lane, reviewHead: git("rev-parse", "review") }
        events.push({ type: "update", laneId: "a", actor: OWNER, before: lane, after: next,
          recordedAt: "2026-01-01T00:20:00Z" })
        const request = await transitionReviewRequest({ repoRoot: options.repoRoot, config: options.config, laneId: "a", lane: next, events })
        assert.equal(request.details.head, next.reviewHead)
        assert.equal(request.details.requestedAt, events.at(-1).recordedAt)
        assert.notEqual(request.details.requestId, events[2].details.requestId)
        return
      }
      if (prelaunch || name.endsWith(" drift") || name === "lost lease") {
        await assert.rejects(run(), name.endsWith(" drift") ? /publication is incomplete/ : /changed/)
        assert.equal(events.at(-1).type, "review-attempt")
        return
      }
      if (retain) {
        const result = await run()
        assert.equal(result.outcome, "fix-in-progress")
        assert.equal(result.attemptId, launches[0].attemptId)
      } else {
        await assert.rejects(run(), /review head changed/)
      }
      await assert.rejects(run(), /review head changed/)
      assert.equal(launches.length, 1)
      assert.deepEqual(events.slice(2).map(e => e.type), ["review-request", "review-attempt"])
      assert.equal(events.at(-1).details.head, base)
      assert.equal(lane.reviewHead, base)
    })
  }

  for (const scenario of ["present", "relative", "missing", "missing interpreter", "nonzero", "timeout", "excess output", "unknown"]) {
    it("checks exact runner presence in the repo: " + scenario, { skip: process.platform === "win32", timeout: 15_000 }, async t => {
      const { options, launches, run } = await branchFixture(t, fixture([OWNER, A, same]))
      delete options.probe
      const dir = join(options.repoRoot, "runner tools")
      await mkdir(dir)
      const command = join(dir, scenario === "unknown" ? "custom" : "codex")
      const backup = join(dir, "claude")
      const script = body => "#!/bin/sh\n" + 'echo "$# $1" >> checked\n' + body + "\n"
      const body = {
        nonzero: "exit 2",
        timeout: "sleep 30 & echo $! > child.pid; wait",
        "excess output": "sleep 30 & echo $! > child.pid; yes version | head -c 1048576; wait",
      }[scenario] || "echo codex 1.0"
      if (scenario === "missing interpreter") await writeFile(command, "#!/missing-fixture-interpreter\n", { mode: 0o700 })
      else if (scenario !== "missing") await writeFile(command, script(body), { mode: 0o700 })
      await writeFile(backup, script("echo claude 1.0"), { mode: 0o700 })
      const primary = scenario === "relative" ? join("runner tools", "codex") : command
      options.resolveWorker = name => ({ type: "cli", peerReview: true, command: name === A ? primary : backup,
        args: ["review", "never-pass-to-probe"] })
      const result = await run()
      if (scenario === "timeout" || scenario === "excess output") {
        const pid = Number(await readFile(join(options.repoRoot, "child.pid"), "utf8"))
        assert.ok(Number.isSafeInteger(pid) && pid > 1)
        t.after(() => { if (!exited(pid)) process.kill(pid, "SIGKILL") })
        assert.ok(exited(pid), "version probe left a running child")
      }
      const expected = ["present", "relative"].includes(scenario) ? [A] : scenario === "missing" ? [same] : []
      assert.deepEqual(launches.map(item => item.reviewer), expected)
      if (!expected.length) assert.equal(result.outcome, "escalation")
      const log = readFile(join(options.repoRoot, "checked"), "utf8")
      if (["unknown", "missing interpreter"].includes(scenario)) await assert.rejects(log, { code: "ENOENT" })
      else assert.equal(await log, "1 --version\n")
    })
  }

  it("publishes and launches exactly one replacement using the selected runner", async () => {
    const { run, launches, lane, events } = fixture()
    assert.equal((await run()).outcome, "attempts-done")
    assert.equal(lane.reviewer, B)
    assert.equal(launches.length, 1)
    assert.equal(launches[0].worker.command, "gemini")
    assert.equal(launches[0].reviewer, B)
    assert.equal(launches[0].attemptId, events.at(-2).details.attemptId)
    assert.equal(events.at(-1).type, "review-attempt-ended")
  })

  for (const capability of [{ reviewReport: true }, { type: "notify" }, { peerReview: false }, { command: "unknown" }]) {
    it(`excludes ${JSON.stringify(capability)} without proving an outage`, async () => {
      const { options, run, launches, events } = fixture([OWNER, A, same])
      const resolve = options.resolveWorker
      options.resolveWorker = name => name === A ? { ...resolve(name), ...capability } : resolve(name)
      const probes = []
      options.probe = async name => { probes.push(name); return name !== A }
      assert.equal((await run()).outcome, "escalation")
      assert.deepEqual(probes, [])
      assert.equal(launches.length, 0)
      assert.ok(!events.some(e => e.type === "review-attempt"))
    })
  }

  it("reports which reviewer could not be checked when the request escalates", async () => {
    const { options, run, launches, events } = fixture([OWNER, A, same])
    const resolve = options.resolveWorker
    options.resolveWorker = name => ({ ...resolve(name), reviewReport: name === A })
    const messages = []
    options.onEvent = message => messages.push(message)
    assert.deepEqual(await run(), { outcome: "escalation", reason: "no-reviewer" })
    assert.equal(launches.length, 0)
    assert.deepEqual(events.at(-1).details.unchecked, [A])
    assert.equal(messages.length, 1)
    assert.ok(messages[0].startsWith("could not check reviewer availability: " + A + "."), messages[0])
  })

  it("skips report-only runners and still launches an eligible independent reviewer", async () => {
    const { options, run, launches } = fixture()
    const resolve = options.resolveWorker
    options.resolveWorker = name => ({ ...resolve(name), reviewReport: name === A })
    options.probe = async name => { assert.equal(name, B); return true }
    assert.equal((await run()).outcome, "attempts-done")
    assert.deepEqual(launches.map(item => item.reviewer), [B])
  })

  it("refuses stale failure evidence if the independent runner loses verdict capability", async () => {
    const { options, run, launches, events } = fixture([OWNER, A, same])
    const resolve = options.resolveWorker
    let changed = false
    options.resolveWorker = name => ({ ...resolve(name), reviewReport: changed && name === A })
    options.probe = async name => {
      if (name === same) changed = true
      return name === same
    }
    await assert.rejects(run(), /changed/)
    assert.equal(launches.length, 0)
    assert.ok(!events.some(e => e.type === "review-attempt"))
  })

  it("retains fallback proof across publication and selects the fresh same-lab worker", async () => {
    const { run, launches, events } = fixture([OWNER, A, same])
    assert.equal((await run()).outcome, "same-lab-ended")
    assert.equal(launches.length, 1)
    assert.equal(launches[0].sameLab, true)
    assert.equal(launches[0].reviewer, same)
    assert.equal(events.at(-2).details.reason, "other-lab-unavailable")
  })

  async function fallbackRetry(t) {
    const { options, events, run, lane } = await branchFixture(t, fixture([OWNER, A, same]))
    assert.equal((await run()).outcome, "same-lab-ended")
    const fallback = events.at(-2).details
    assert.equal(fallback.reason, "other-lab-unavailable")
    assert.equal(fallback.changesReviewer, true)
    const lock = { ...options.lock, nonce: "retry" }
    const retry = () => runAssignedReview({
      ...options, lane, lock, agentName: same, runner: options.resolveWorker(same),
      timeoutMs: 45 * 60_000, onEvent() {},
      publishAttempt: (details, validate) => writeReviewDispatchAttempt({
        repoRoot: options.repoRoot, config: options.config, laneId: "a", lock, details,
        expectedLastUpdated: lane.lastUpdated,
      }, { ...options, validate }),
      launch: async (state, { sameLabReview }) => {
        assert.equal(sameLabReview, true)
        assert.equal(state.reviewer, same)
        assert.notEqual(state.attemptId, fallback.attemptId)
        return "launched"
      },
    })
    return { retry, fallback, events, lane }
  }

  it("allows an assigned retry after a bound same-lab reassignment", async t => {
    const { retry, fallback, events } = await fallbackRetry(t)
    assert.equal(await retry(), "launched")
    assert.equal(events.at(-2).details.requestId, fallback.requestId)
    assert.equal(events.at(-2).details.changesReviewer, false)
  })

  for (const drift of ["stamp", "request", "replayed request", "scope", "later assignment", "reason"]) {
    it("refuses an assigned retry after fallback drift in " + drift, async t => {
      const { retry, events, lane, fallback } = await fallbackRetry(t)
      if (drift === "stamp") lane.lastUpdated = "owner update"
      if (drift === "reason") fallback.reason = "assigned"
      if (drift === "scope") events.find(e => e.type === "review-request").details.scope = "stale"
      if (drift === "replayed request") events.push(structuredClone(events.find(e => e.type === "review-request")))
      if (drift === "request") {
        const previous = events.find(e => e.type === "review-request")
        events.push({ ...previous, details: { ...previous.details, requestId: "next" } })
      }
      if (drift === "later assignment") {
        events.push({ type: "update", before: { reviewer: same }, after: { reviewer: A } },
          { type: "update", before: { reviewer: A }, after: { reviewer: same } })
      }
      await assert.rejects(retry(), /same-lab-review|publication is incomplete|worker changed/)
    })
  }

  it("uses the same prior authors at selection and publication, including the outgoing owner", async () => {
    const { run, events, launches } = fixture()
    events.splice(1, 0, { type: "update", before: { owner: B }, after: { owner: OWNER } })
    assert.equal((await run()).outcome, "same-lab-ended")
    assert.deepEqual(launches.map(item => item.reviewer), [same])
  })


  it("opens a new request after changes and a later needs-review transition in the same claim", async () => {
    const { run, events, launches, lane, options } = fixture()
    await run()
    const previous = events.find(event => event.type === "review-request")
    events.push({ type: "request-changes", actor: B, before: { ...lane }, after: { status: "in-progress" } })
    await options.sleep(60_000)
    const recordedAt = new Date(options.now()).toISOString()
    lane.lastUpdated = "owner " + recordedAt
    events.push({ type: "update", laneId: "a", actor: OWNER, recordedAt,
      before: { status: "in-progress" }, after: { ...lane } })
    await options.sleep(30_000)
    await run()
    const requests = events.filter(event => event.type === "review-request")
    assert.equal(requests.length, 2)
    assert.notEqual(requests[1].details.requestId, previous.details.requestId)
    assert.equal(requests[1].details.requestedAt, recordedAt)
    assert.equal(launches.length, 2)
  })

  it("does not overwrite a concurrent request during initial publication", async () => {
    const { run, options, events, launches } = fixture()
    const locked = options.underLock
    options.underLock = fn => locked(() => {
      events.push({ type: "review-request", details: { requestId: "racing" } })
      return fn()
    })
    await assert.rejects(run(), /changed/)
    assert.equal(launches.length, 0)
    assert.equal(events.filter(event => event.type === "review-request").length, 1)
  })

  it("launches a retained fallback reviewer on fresh proof after a changes request", async () => {
    const { run, events, lane, launches, options } = fixture([OWNER, A, same])
    await run()
    events.push({ type: "request-changes", actor: same, details: { tier: "same-lab" },
      before: { ...lane }, after: { status: "in-progress" } })
    await options.sleep(60_000)
    const recordedAt = new Date(options.now()).toISOString()
    lane.lastUpdated = "owner " + recordedAt
    events.push({ type: "update", laneId: "a", actor: OWNER, recordedAt,
      before: { status: "in-progress" }, after: { ...lane } })
    assert.equal((await run()).outcome, "same-lab-ended")
    assert.deepEqual(launches.map(item => item.reviewer), [same, same])
    assert.equal(events.at(-2).details.changesReviewer, false)
  })

  it("quarantines a superseded worker whose exit cannot be confirmed", async () => {
    const { run, options, lane, events, launches } = fixture()
    options.launch = async args => {
      launches.push(args)
      events.push({ type: "update", before: { ...lane }, after: { ...lane, reviewer: A } })
      lane.reviewer = A
      lane.lastUpdated = "reassigned by owner"
      return { exit: new Promise(() => {}) }
    }
    assert.equal((await run()).reason, "stop-unconfirmed")
    assert.equal(events.at(-1).type, "review-escalation")
    assert.equal(events.at(-1).details.attemptId, launches[0].attemptId)
    await assert.rejects(run(), /changed/)
    assert.equal(launches.length, 1)
  })
  it("records no-candidate and linked PR escalation without a worker", async () => {
    for (const linked of [true, false]) {
      const { run, lane, events, launches } = fixture([OWNER])
      if (linked) lane.prNumber = 40
      const reason = linked ? "pr-linked" : "no-reviewer"
      assert.deepEqual(await run(), { outcome: "escalation", reason })
      assert.equal(events.at(-1).type, "review-escalation")
      assert.equal(events.at(-1).details.reason, reason)
      assert.equal(launches.length, 0)
    }
  })

  it("does not publish after branch, policy, nonce or author drift during a probe", async () => {
    for (const drift of ["head", "policy", "nonce", "author"]) {
      const { run, options, lane, events, launches } = fixture()
      options.probe = async () => {
        if (drift === "head") lane.reviewHead = "deadbeef"
        if (drift === "nonce") options.lock.nonce = "replaced"
        if (drift === "policy") options.config.review = { other_lab_window: "1m" }
        if (drift === "author") events.push({ type: "update", before: { owner: A }, after: { owner: OWNER } })
        return true
      }
      await assert.rejects(run(), /changed/, drift)
      assert.equal(events.some(e => e.type === "review-attempt"), false)
      assert.equal(launches.length, 0)
    }
  })
  it("escalates once at the two-round same-lab limit", async () => {
    const { run, events, launches } = fixture([OWNER, same])
    for (let round = 1; round <= 2; round++) {
      events.splice(1, 0, { type: "request-changes", actor: same, details: { tier: "same-lab" } })
    }
    for (let call = 0; call < 2; call++) assert.equal((await run()).reason, "same-lab-limit")
    assert.equal(events.filter(event => event.type === "review-escalation").length, 1)
    assert.equal(launches.length, 0)
  })

  it("retires an unlaunched attempt when the selected command changes after publication", async () => {
    const { run, options, launches, events } = fixture()
    const resolve = options.resolveWorker
    options.resolveWorker = name => events.some(event => event.type === "review-attempt")
      ? { ...resolve(name), command: "different" } : resolve(name)
    await assert.rejects(run(), /changed/)
    assert.equal(launches.length, 0)
    assert.equal(events.at(-1).type, "review-attempt-ended")
    assert.equal(events.at(-1).details.detail, "launch-failed")
  })

  it("keeps a missing exit confirmation quarantined", async () => {
    const { run, options, events } = fixture()
    options.launch = async () => ({ exit: Promise.reject(new Error("unknown exit")) })
    assert.equal((await run()).reason, "stop-unconfirmed")
    assert.equal(events.at(-1).type, "review-escalation")
    await assert.rejects(run(), /changed/)
  })


  async function interrupted(t, { manual = false, otherLane = false } = {}) {
    const world = fixture()
    const { options, events, lane } = world
    const root = await mkdtemp(join(tmpdir(), "review-recovery-"))
    t.after(() => rm(root, { recursive: true, force: true }))
    execFileSync("git", ["init", "-q", root])
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
    const tree = git("write-tree")
    const commit = git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgSign=false", "commit-tree", tree, "-m", "fixture")
    git("update-ref", "HEAD", commit)
    options.repoRoot = root
    lane.reviewHead = commit
    events[1].after.reviewHead = commit
    events[0].laneId = "a"
    const file = requestLockPath(join(root, ".btrain", "reviews"), otherLane ? "b" : "a")
    // Let a real dispatcher and a detached process group exit without a release.
    const prior = manual ? "" : execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { spawn } from "node:child_process"
      import { once } from "node:events"
      import os from "node:os"
      os.hostname = () => process.argv[2]
      const { acquireRequestLock } = await import("./src/brain_train/review/request-lock.mjs")
      const holder = await acquireRequestLock(process.argv[1], { heartbeatMs: 0 })
      const worker = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" })
      const done = once(worker, "close")
      await holder.setWorker(worker.pid)
      await done
      process.stdout.write(holder.nonce)
    `, file, HOSTNAME], { encoding: "utf8" })
    options.lock = await acquireRequestLock(file, { serialize: (_, fn) => fn(), guardReviewGroup: true })
    assert.equal(options.lock.acquired, true, options.lock.reason)
    const holder = options.lock
    t.after(() => holder.release())
    const at = new Date(options.now()).toISOString()
    const binding = bindingFor(root, options.config, lane, events, "a")
    events.push({ type: "review-request", laneId: "a", actor: OWNER, recordedAt: at,
      details: { ...binding, requestId: "prior", by: "btrain-system", requestedAt: at, otherLab: [A, B], sameLab: [same] } })
    const details = {
      by: "btrain-system", schema: 1, requestId: "prior", attemptId: "open", reviewer: A, head: commit,
      previousReviewer: A, changesReviewer: false, tier: "other-lab", lab: "openai", startedAt: at,
      deadline: new Date(options.now() + 45 * 60_000).toISOString(),
      ...(manual ? { opened: "pickup" } : { opened: "dispatch", nonce: prior, runner: "codex" }),
    }
    events.push({ type: "review-attempt", laneId: "a", actor: OWNER, recordedAt: at, details })
    return { ...world, details }
  }

  it("retires the matching recovered generation before dispatching a replacement", { skip: process.platform === "win32" }, async t => {
    const { run, events, launches } = await interrupted(t)
    assert.equal((await run()).outcome, "attempts-done")
    assert.equal(events[4].type, "review-attempt-ended")
    assert.equal(events[4].details.attemptId, "open")
    assert.equal(events[4].details.detail, "dispatcher-lost")
    assert.deepEqual(launches.map(item => item.reviewer), [B])
  })

  it("requires the real recovery holder and matching lane, nonce and locked attempt", { skip: process.platform === "win32" }, async t => {
    for (const drift of ["copy", "lane", "nonce", "owner", "shutdown", "attempt"]) {
      const { run, events, options, launches, details } = await interrupted(t, { otherLane: drift === "lane" })
      if (drift === "copy") options.lock = { ...options.lock }
      if (drift === "nonce") details.nonce = "different"
      if (drift === "owner") events[3].actor = B
      const locked = options.underLock
      options.underLock = fn => locked(() => {
        if (drift === "shutdown") events.push({ type: "review-escalation",
          details: { requestId: "prior", attemptId: "open", reason: "stop-unconfirmed" } })
        if (drift === "attempt") details.attemptId = "another"
        return fn()
      })
      await assert.rejects(run(), /changed/, drift)
      assert.equal(events.some(e => e.type === "review-attempt-ended"), false)
      assert.equal(launches.length, 0)
    }
  })

  it("cannot expire another lane's pickup or replace a request changed under lock", async t => {
    for (const otherLane of [true, false]) {
      const { run, events, options } = await interrupted(t, { manual: true, otherLane })
      await options.sleep(45 * 60_000)
      const locked = options.underLock
      if (!otherLane) options.underLock = fn => locked(() => {
        events[2].details.requestedAt = new Date(options.now()).toISOString()
        return fn()
      })
      await assert.rejects(run(), /changed/)
      assert.equal(events.length, 4)
    }
  })

  it("retires a manual attempt only at its original policy deadline", async t => {
    const { run, events, options, details } = await interrupted(t, { manual: true })
    const deadline = details.deadline
    await assert.rejects(run(), /changed/)
    await options.sleep(45 * 60_000)
    details.deadline = details.startedAt
    await assert.rejects(run(), /changed/)
    details.deadline = deadline
    await run()
    assert.equal(events[4].details.detail, "attempt_max")
    assert.equal(events[4].details.attemptId, "open")
  })
  async function processFixture(t, source) {
    const { executeLoopCliRunner } = await loadRunner(t)
    const dir = await mkdtemp(join(tmpdir(), "review-round-"))
    const file = join(dir, "lease")
    const lock = await acquireRequestLock(file, { guardReviewGroup: true })
    t.after(async () => {
      await lock.release()
      await rm(dir, { recursive: true, force: true })
    })
    const world = fixture()
    const { options } = world
    options.lock = lock
    const executable = join(dir, "gemini")
    // Preserve a recognized CLI name while exercising a real offline child.
    if (process.platform !== "win32") await symlink(process.execPath, executable)
    options.config.agents.runners[B] = executable
    options.config.review = { signals: { [basename(executable)]: { unavailable: ["quota-fixture"] } } }
    options.resolveWorker = name => ({ type: "cli", command: name === B ? options.config.agents.runners[B] : "codex",
      args: ["-e", source], peerReview: true })
    options.sleep = () => delay(25)
    options.now = Date.now
    options.launch = args => {
      const handle = launchCoordinatorWorker(executeLoopCliRunner, args)
      world.handle = handle
      return handle
    }
    world.worker = async () => JSON.parse(await readFile(file, "utf8")).worker
    return world
  }

  it("tracks an actual CLI worker, binds its peer environment and classifies only standard error", { skip: process.platform === "win32" }, async t => {
    for (const stream of ["stdout", "stderr"]) {
      const world = await processFixture(t, `
        const env = process.env
        const round = JSON.parse(env.BTRAIN_PEER_REVIEW_ROUND)
        if (env.BTRAIN_AGENT !== "gem" || env.BTRAIN_LANE !== "a" || env.BTRAIN_LANE_LOCKED !== "1" ||
            env.BTRAIN_PEER_REVIEW !== "1" || !round.id || !round.nonce || !round.updated) process.exit(7)
        process.${stream}.write("quota-fixture")
        process.exitCode = 2
      `)
      assert.equal((await world.run()).outcome, "attempts-done")
      const result = await world.handle.exit
      assert.equal(result.exitCode, 2)
      assert.ok(Number.isFinite(result.lastOutputAt))
      assert.equal(world.handle.lastOutputAt(), result.lastOutputAt)
      assert.equal(world.events.at(-1).details.outcome, stream === "stderr" ? "tool_unavailable" : "failed")
      assert.equal(await world.worker(), "idle")
    }
  })

  it("quarantines the attempt when the process reservation cannot be cleared", { skip: process.platform === "win32" }, async t => {
    const world = await processFixture(t, "process.exitCode = 0")
    const lock = world.options.lock
    const setWorker = lock.setWorker.bind(lock)
    lock.setWorker = worker => {
      if (worker === "idle") throw new Error("Cannot confirm group exit")
      return setWorker(worker)
    }
    assert.equal((await world.run()).reason, "stop-unconfirmed")
    assert.equal(world.events.at(-1).type, "review-escalation")
    assert.ok(Number.isInteger(await world.worker()))
    await assert.rejects(world.run(), /changed/)
  })

  it("reaps a survivor with closed pipes after a natural leader exit", { skip: process.platform === "win32" }, async t => {
    const world = await processFixture(t, `
      const child = require("node:child_process").spawn(process.execPath,
        ["-e", "setTimeout(() => {}, 8000)"], { stdio: "ignore" })
      process.stdout.write(String(child.pid))
      child.unref()
    `)
    await world.run()
    const result = await world.handle.exit
    const pid = Number(result.stdout)
    assert.ok(Number.isInteger(pid) && pid > 1)
    assert.equal(exited(pid), true)
    assert.equal(await world.worker(), "idle")
  })

  it("stops a live CLI group on an owner advance before silence", { timeout: 15_000, skip: process.platform === "win32" }, async t => {
    const world = await processFixture(t, 'process.stdout.write("ready"); setTimeout(() => {}, 8000)')
    const { options, events, advance } = await branchFixture(t, world)
    let pid
    options.now = () => Date.now() + (pid ? 20_000 : 0)
    options.sleep = async () => {
      await delay(30)
      if (pid || !world.handle?.lastOutputAt()) return
      pid = await world.worker()
      advance(ownerCommits)
    }
    await world.run()
    assert.ok(Number.isInteger(pid) && pid > 1)
    assert.equal((await world.handle.exit).aborted, true)
    assert.equal(exited(-pid), true)
    assert.equal(await world.worker(), "idle")
    assert.equal(events.at(-1).details.outcome, "superseded")
  })

  it("aborts and reaps the CLI group on reviewer supersession", { timeout: 15_000, skip: process.platform === "win32" }, async t => {
    const world = await processFixture(t, 'process.stdout.write("ready"); setTimeout(() => {}, 8000)')
    const { options, events, lane } = world
    let pid
    options.sleep = async () => {
      await delay(30)
      if (pid || !world.handle?.lastOutputAt()) return
      pid = await world.worker()
      events.push({ type: "update", before: { ...lane }, after: { ...lane, reviewer: A } })
      lane.reviewer = A
      lane.lastUpdated = "reassigned by owner"
    }
    await world.run()
    assert.ok(Number.isInteger(pid) && pid > 1)
    assert.equal((await world.handle.exit).aborted, true)
    assert.equal(exited(-pid), true)
    assert.equal(await world.worker(), "idle")
  })

  it("records pre-spawn refusal as a failed launch without a worker to quarantine", async t => {
    const world = await processFixture(t, "")
    world.options.config.agents.runners[B] = join(tmpdir(), "no-review-executable-" + process.pid, "gemini")
    await world.run()
    assert.equal(world.events.at(-1).type, "review-attempt-ended")
    assert.equal(world.events.at(-1).details.detail, "launch-failed")
    assert.equal(await world.worker(), "idle")
  })

  it("drains a worker after its own verdict before returning the lease", { timeout: 15_000, skip: process.platform === "win32" }, async t => {
    const world = await processFixture(t, 'process.stdout.write("ready"); setTimeout(() => {}, 3000)')
    const { options, events, lane } = world
    options.sleep = async () => {
      await delay(30)
      if (!world.handle?.lastOutputAt() || lane.status !== "needs-review") return
      events.push({ type: "resolve", actor: B, before: { ...lane }, after: { ...lane, status: "resolved" } })
      lane.status = "resolved"
    }
    assert.equal((await world.run()).outcome, "verdict")
    assert.equal(await world.worker(), "idle")
  })

})
