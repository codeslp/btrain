// spec 023 T024: dispatch-attempt transaction (precondition, row 20, no nested lock).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { applyTransition } from "../src/brain_train/transitions.mjs"
import { checkReviewerLab } from "../src/brain_train/review/labs.mjs"
import {
  REVIEW_SYSTEM_ACTOR,
  assertReviewerPublication,
  checkReviewerWrite,
  buildReviewAttemptPrecondition,
  writeReviewDispatchAttempt,
} from "../src/brain_train/review/dispatch-attempt.mjs"
import { ESCALATION_REASONS } from "../src/brain_train/review/request.mjs"
import { foldReviewRecord } from "../src/brain_train/review/record.mjs"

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
