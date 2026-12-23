// Spec 023 FR-4 to FR-8, implementation plan "Review request loop" (task
// T022): the attempt loop of one review request.
//
// `runReviewRequest` owns no I/O. The caller passes in everything it touches:
//
//   readEvents()          the lane's workflow events (the record is folded from them)
//   writeEvent(event)     append one review event under the lane's handoff lock
//   readLane()            { status, owner, reviewer, prNumber, head, branch,
//                           headMovedByReviewer }
//                         A status other than needs-review must be returned
//                         only once its event is logged: the event names the
//                         reviewer whose runner is left to finish.
//   binding               optional request binding for automatic selection. Pass
//                         the original args object to the locked writer, which
//                         validates a fresh { policy, binding } before fallback.
//   startAttempt(args)    one write that sets the lane's reviewer and records
//                         `review-attempt` (row 20 for a change of reviewer);
//                         returns { ok: false, reason } when it refuses
//   runAttempt(args)      starts the runner and returns at once with a handle:
//                         { exit: Promise<{ exitCode, status?, timedOut?, lastOutputAt? }>, tail(), lastOutputAt(),
//                           executable? }
//   shouldStopForOwnerAdvance(attempt) optional host check for a live dispatch
//   shouldStopForLateRecovery(attempt) optional FR-6 cancellation check
//   now(), sleep(ms)      time, so a test runs a 15-minute window in milliseconds
//
// A resolved exit confirms termination, including CLI spawn failures. Reject
// the exit promise if termination is uncertain. The optional trusted host
// confirmStopped({ requestId, attemptId }) must verify the original process
// group is gone, even after ownership changes, before returning true.
//
// Other optional inputs are `probe(reviewer)` (the runner table's presence probe),
// `lock` (a holder from request-lock.mjs, checked before every dispatch),
// `newId()`, `executableOf(reviewer)`, and `extraSignals` per executable.
//
// `readLane().head` is the commit the caller treats as the lane's head, and
// `headMovedByReviewer` says the only commits after the request's head are the
// active attempt's reviewer's (FR-4: that is a fix in progress, not a new
// head). Which commit that is belongs to the caller: the plan resolves the
// request's branch ref, while PR #122 pins a `reviewHead` at needs-review.
// This module only compares the two.
//
// Each pass applies the plan's eight rules in order:
//   1. verdict: the lane left needs-review -> return;
//   2. new head: the owner moved the head -> new request, open attempt superseded;
//   3. open attempt: watch it; unresponsive or stopped-at-max ends it;
//   4. runner exit: classified with the runner table;
//   5. next other-lab reviewer: untried first, then a re-probe at each
//      silence limit until the window ends;
//   6. fallback: after the window, every other-lab reviewer tried and none
//      progressing, a same-lab reviewer outside the author history;
//   7. no candidate (or two same-lab requests for changes): escalate;
//   8. wait.
// and the three short cases: no other-lab agent configured (rule 6 at once),
// a linked PR (the recorded reviewer only, escalate at the window's end), and a
// notify runner (never a candidate: the caller leaves it out of `candidates`).

import { isDeepStrictEqual } from "node:util"
import { randomUUID } from "node:crypto"
import { acquireRequestLock, requestLockPath } from "./request-lock.mjs"
import { activeAttempt, attemptsForCurrentRequest, eventsSinceLastClaim, foldReviewRecord } from "./record.mjs"
import { getReviewPolicy } from "./review-config.mjs"
import { classifyExit } from "./runner-table.mjs"

export const DEFAULT_POLL_INTERVAL_MS = 5_000

// A manual pickup owns no child group. Only its recorded hard deadline
// permits a new pickup or the assigned loop to retire it without recovering a runner nonce.
export function expiredPickup(events, attempt, nowMs) {
  if (attempt?.opened !== "pickup") return false
  const last = events.findLast(e => e.type === "review-attempt")?.details
  return last?.opened === "pickup" && last.by === "btrain-system" && !last.nonce &&
    last.attemptId === attempt.id && last.requestId === attempt.requestId &&
    typeof last.deadline === "string" && Date.parse(last.deadline) <= nowMs
}

// The live loop still owns reviewer selection and the verdict. Keep the
// lock through outage handling too, without holding the handoff write lock.
export async function withReviewDispatch({
  reviewsDir, laneId, readLane, readEvents, matches, observe, dispatch, serialize, now = Date.now,
}) {
  const lockPath = requestLockPath(reviewsDir, laneId)
  const lock = await acquireRequestLock(lockPath, { recoverStale: false, guardReviewGroup: true, serialize })
  const wait = `btrain handoff wait${laneId ? ` --lane ${laneId}` : ""}`
  const watching = `Review already in progress. Follow with ${wait}.`
  const uncertain = attempt => `Review ownership uncertain. Verify the dispatcher and worker stopped before running btrain review reconcile${laneId ? " --lane " + laneId : ""} --attempt ${attempt?.id || "<id>"} --confirmed-stopped --reason "<evidence>".`
  if (!lock.acquired) {
    if (lock.reason === "draining") {
      return observe(await readLane(), "Previous reviewer process group has not stopped. Retry after it exits.")
    }
    const reason = lock.reason === "uncertain"
      ? uncertain(activeAttempt(foldReviewRecord(await readEvents())))
      : watching
    return observe(await readLane(), reason)
  }
  try {
    const events = await readEvents()
    const attempt = activeAttempt(foldReviewRecord(events))
    const latest = await readLane()
    if (latest.status !== "needs-review" || !matches(latest)) {
      return observe(latest, "The assigned peer review changed before dispatch.")
    }
    if (attempt && !lock.recoveredNonce && events.findLast(e => e.type === "review-attempt")?.details?.nonce) {
      return observe(latest, uncertain(attempt))
    }
    if (attempt && !lock.recoveredNonce && !expiredPickup(events, attempt, now())) return observe(latest, watching)
    if (!await lock.stillHeld()) return observe(latest, watching)
    // Explicit retries resume the assigned peer's interrupted work. The
    // writer still verifies the deadline or prior lease under the handoff lock.
    return await dispatch(lock, { recovering: Boolean(attempt) })
  } finally {
    await lock.release()
  }
}

export const FALLBACK_REASONS = Object.freeze({
  NEXT_OTHER_LAB: "next-other-lab",
  OTHER_LAB_RECOVERED: "other-lab-recovered",
  OTHER_LAB_UNAVAILABLE: "other-lab-unavailable",
  NO_OTHER_LAB_CONFIGURED: "no-other-lab-configured",
  KNOWN_OUTAGE: "known-outage",
})

export const ESCALATION_REASONS = Object.freeze({
  STOP_UNCONFIRMED: "stop-unconfirmed",
  NO_REVIEWER: "no-reviewer",
  SAME_LAB_LIMIT: "same-lab-limit",
  PR_LINKED: "pr-linked",
  REASSIGNMENT_REFUSED: "reassignment-refused",
})

// Two same-lab requests for changes stop the same-lab tier (plan WS5 step 7).
export const SAME_LAB_CHANGE_REQUEST_LIMIT = 2

// The request lock serializes manual pickup and dispatch. A retry should
// show the same warning without publishing the same escalation again.
export async function escalateSameLab(lane, record, writeEvent) {
  const requestId = record.request.id
  const reason = ESCALATION_REASONS.SAME_LAB_LIMIT
  if (!record.escalations.some(e => e.requestId === requestId && e.reason === reason)) {
    await writeEvent({ type: "review-escalation", actor: lane.owner,
      details: { requestId, reason, by: "btrain-system" } })
  }
  return { outcome: "escalation", reason }
}

function toMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  const parsed = Date.parse(String(value || ""))
  return Number.isNaN(parsed) ? null : parsed
}

function keyOf(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

function includesName(list, name) {
  return (list || []).some((item) => keyOf(item) === keyOf(name))
}

// A new request, head or reviewer cannot prove an earlier worker stopped.
// Clear a hold only with a subsequent end event for that attempt.
export function pendingShutdown(events) {
  const pending = new Map()
  for (const event of eventsSinceLastClaim(events)) {
    const { attemptId, requestId, reason, detail } = event.details || {}
    if (event.type === "review-escalation" && reason === ESCALATION_REASONS.STOP_UNCONFIRMED) {
      pending.set(attemptId, { requestId, attemptId })
    } else if (event.type === "review-attempt-ended" && attemptId &&
        ((detail === "operator-confirmed-stop" && typeof reason === "string" && reason.trim()) ||
         (detail === "worker-exit-verified" && requestId && pending.get(attemptId)?.requestId === requestId))) {
      pending.delete(attemptId)
    }
  }
  return pending.values().next().value
}

function timedOut(result) {
  return result?.status === "timed-out" || result?.timedOut === true
}

// A coordinator selection is usable only by its pending publication. Nothing
// persisted in a review event (including the reason) grants this permission.
const fallbackChecks = new WeakMap()

export function checkPendingFallback(details, current) {
  const check = fallbackChecks.get(details)
  fallbackChecks.delete(details)
  return check?.(current) === true
}

/**
 * Run one review request until a verdict, an escalation, the end of a
 * same-lab attempt, or (with `maxAttempts`) the end of the attempts this call
 * started. Returns `{ outcome, ... }`:
 *
 *   verdict          the lane left needs-review; `status` is the new status
 *   escalation       `reason` is one of ESCALATION_REASONS
 *   same-lab-ended   a same-lab attempt this call started ended with no verdict
 *   attempts-done    `maxAttempts` attempts started here have ended
 *   lock-lost        the request lock's nonce is no longer this holder's
 */
export async function runReviewRequest({
  assigned,
  binding,
  candidates = {},
  policy,
  readEvents,
  writeEvent,
  readLane,
  startAttempt,
  runAttempt,
  shouldStopForOwnerAdvance,
  shouldStopForLateRecovery,
  confirmStopped,
  now,
  sleep,
  probe = async () => true,
  lock = null,
  newId = randomUUID,
  executableOf = () => "",
  extraSignals = {},
  maxAttempts = Infinity, continueAfterExit = () => true, selectionDeadline = Infinity,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
} = {}) {
  const limits = { ...getReviewPolicy({}), ...(policy || {}) }
  const selectionKey = binding?.key
  const otherLab = Array.isArray(candidates.otherLab) ? [...candidates.otherLab] : []
  const sameLab = Array.isArray(candidates.sameLab) ? [...candidates.sameLab] : []
  const running = new Map()
  // The last stream output of each attempt this process ran, kept after the
  // attempt ends: FR-4's fallback needs every other-lab attempt's progress
  // within the last silence limit, not only that of live runners.
  const lastOutputAt = new Map()
  // When each candidate last failed its presence probe, by lower-case name.
  const probeFailedAt = new Map()
  // Inconclusive probes exclude a candidate for this request. They never
  // authorize crossing labs, even after a prior failed probe.
  const excluded = new Set()
  const eligible = name => !excluded.has(keyOf(name))
  const canProbeSameLab = name => eligible(name) && !probeFailedAt.has(keyOf(name))
  const nextSameLab = () => sameLab.find(canProbeSameLab)
  let probeRequestId
  // The start of the current pass over the other-lab list. A candidate is
  // untried in this pass when its last attempt or failed probe is older. The
  // first pass covers the whole request; a re-probe starts a new one, so every
  // candidate is visited again, not only the one tried longest ago.
  let passStart = -Infinity
  let started = 0
  const confirmations = new Set()

  const iso = () => new Date(now()).toISOString()

  const systemEvent = (lane, type, details) => ({
    type,
    actor: lane.owner || "",
    details: { ...details, by: "btrain-system" },
  })

  // Aborting sends a request. Only the runner's exit confirms shutdown.
  // Give an adapter up to five seconds to terminate its process group.
  const stopUnconfirmed = { outcome: "escalation", reason: ESCALATION_REASONS.STOP_UNCONFIRMED }
  const stopRunner = async (attemptId) => {
    const entry = running.get(attemptId)
    if (!entry) return null
    const outputAt = toMs(entry.handle?.lastOutputAt?.())
    if (outputAt !== null) lastOutputAt.set(attemptId, outputAt)
    entry.controller.abort()
    running.delete(attemptId)
    // The assigned CLI path already awaited launch, including process cleanup.
    if (!assigned && !entry.launchFailed) {
      // Let a synchronous abort handler settle without advancing the clock.
      await Promise.resolve()
      for (let ticks = 0; !entry.exited && ticks < 50; ticks++) await sleep(100)
      if (!entry.exited || entry.exitUnknown) {
        const lane = await readLane()
        await writeEvent(systemEvent(lane, "review-escalation", {
          requestId: entry.requestId, attemptId, reason: stopUnconfirmed.reason,
        }))
        return stopUnconfirmed
      }
      // A runner can report its final stream timestamp with the exit result.
      // Never query the disposed handle after abort.
      const finalOutput = toMs(entry.exited.lastOutputAt)
      if (finalOutput !== null && (outputAt === null || finalOutput > outputAt)) {
        lastOutputAt.set(attemptId, finalOutput)
      }
    }
    return entry
  }

  // Runners whose attempt is no longer the active one, because a lane agent
  // changed the reviewer or a verdict ended it, are stopped before anything
  // else is watched or dispatched, so a superseded reviewer never works
  // alongside its replacement.
  const reconcile = async (record) => {
    const activeId = activeAttempt(record)?.id || ""
    for (const attemptId of running.keys()) {
      if (attemptId === activeId) continue
      // A verdict published after this pass read the lane ends the attempt
      // too. Rule 1 then decides whose runner keeps running.
      if ((await readLane()).status !== "needs-review") return true
      return stopRunner(attemptId)
    }
  }

  const endAttempt = async (lane, attempt, outcome, detail = "") => {
    const entry = await stopRunner(attempt.id)
    if (entry === stopUnconfirmed) return stopUnconfirmed
    if (entry && !assigned && (await readLane()).status !== "needs-review") return null
    await writeEvent(systemEvent(lane, "review-attempt-ended", { attemptId: attempt.id, outcome, detail }))
    return { mine: Boolean(entry), tier: attempt.tier, exit: entry?.exited }
  }

  // The reviewer whose verdict ended the request: its runner may still be
  // finishing its own steps after the verdict and is left to exit.
  let verdictBy = ""
  const verdict = async (status) => {
    // The actor of the latest event that changed the lane's status. An update
    // records whole before/after snapshots, so one that left the status as it
    // was (a metadata-only update) is not a transition.
    const changedStatus = (event) => Boolean(event?.after?.status) && event.after.status !== event.before?.status
    const last = (await readEvents()).findLast((event) => changedStatus(event) || event?.type === "resolve" || event?.type === "request-changes")
    verdictBy = keyOf(last?.actor)
    return { outcome: "verdict", status }
  }

  const escalate = async (lane, record, reason) => {
    // Name the candidates an inconclusive probe held back. This explains the
    // escalation only: it is never evidence that a reviewer is unavailable.
    const unchecked = reason === ESCALATION_REASONS.NO_REVIEWER
      ? [...otherLab, ...sameLab].filter(name => !eligible(name)) : []
    await writeEvent(systemEvent(lane, "review-escalation", {
      requestId: record.request?.id || "", reason, ...(unchecked.length ? { unchecked } : {}),
    }))
    return { outcome: "escalation", reason }
  }

  const writeRequest = async (lane) => {
    const requestId = newId()
    await writeEvent(systemEvent(lane, "review-request", {
      ...(assigned?.binding ?? binding),
      requestId,
      branch: lane.branch || "",
      head: lane.head || "",
      requestedAt: iso(),
      otherLab: [...otherLab],
      sameLab: [...sameLab],
    }))
  }

  // The last signal of an attempt: pickup, a persisted progress event, and
  // (after pickup, and only in the process that started it) runner output.
  const signals = (attempt) => {
    const startedAt = toMs(attempt.startedAt) ?? now()
    const pickedUpAt = toMs(attempt.pickedUpAt)
    const progressAt = toMs(attempt.lastProgressAt)
    const outputAt = toMs(running.get(attempt.id)?.handle?.lastOutputAt?.()) ?? lastOutputAt.get(attempt.id) ?? null
    const last = pickedUpAt === null ? null : Math.max(pickedUpAt, progressAt ?? pickedUpAt, outputAt ?? pickedUpAt)
    return { startedAt, pickedUpAt, last }
  }

  // Rules 3 and 4 for the open attempt. Returns null while it runs, or the
  // result of a return-worthy end.
  const watch = async (lane, record, attempt) => {
    const entry = running.get(attempt.id)
    if (entry?.exited) {
      // A runner that gave a verdict exits after writing it: read the lane
      // again before calling the exit a failure.
      const latest = await readLane()
      if (latest.status !== "needs-review") return verdict(latest.status)
      if (entry.launchFailed) return { ended: await endAttempt(lane, attempt, "failed", "launch-failed") }
      if (entry.exitUnknown) return { ended: await endAttempt(lane, attempt, "failed", "exit-unavailable") }
      // A timeout can retain an old usage banner. Only classify genuine exits.
      if (timedOut(entry.exited)) {
        return { ended: await endAttempt(lane, attempt, "stopped-at-max", "attempt_max") }
      }
      const executable = entry.handle.executable || executableOf(attempt.reviewer) || ""
      const classified = classifyExit({
        executable,
        exitCode: entry.exited.exitCode,
        tail: typeof entry.handle.tail === "function" ? entry.handle.tail() : "",
        extraSignals: extraSignals[executable] || {},
      })
      const outcome = classified.outcome || "failed"
      const detail = classified.outcome ? classified.kind || classified.match : "exited without a verdict"
      return { ended: await endAttempt(lane, attempt, outcome, detail) }
    }

    const t = now()
    const { startedAt, pickedUpAt, last } = signals(attempt)
    const lost = !entry
    if (t - startedAt >= limits.attemptMaxMs) {
      return { ended: await endAttempt(lane, attempt, "stopped-at-max", "attempt_max") }
    }
    // This is a stop request only. endAttempt still requires a confirmed
    // exit and the coordinator revalidates the branch before publication.
    if (entry && shouldStopForOwnerAdvance && await shouldStopForOwnerAdvance(attempt)) {
      return { ended: await endAttempt(lane, attempt, "superseded", "new-head") }
    }
    if (entry && shouldStopForLateRecovery && await shouldStopForLateRecovery(attempt)) {
      return { ended: await endAttempt(lane, attempt, "superseded", FALLBACK_REASONS.OTHER_LAB_RECOVERED) }
    }
    if (pickedUpAt === null && t - startedAt >= limits.silenceLimitMs) {
      return { ended: await endAttempt(lane, attempt, "unresponsive", lost ? "dispatcher-lost" : "no-pickup") }
    }
    if (pickedUpAt !== null && t - last >= limits.silenceLimitMs) {
      return { ended: await endAttempt(lane, attempt, "unresponsive", lost ? "dispatcher-lost" : "no-progress") }
    }
    return null
  }

  const dispatch = async (lane, record, { reviewer, reason, tier }) => {
    if (started >= maxAttempts) return { outcome: "attempts-done" }
    if (lock && !(await lock.stillHeld())) return { outcome: "lock-lost" }
    if (tier === "same-lab" && record.sameLabChangeRequests >= SAME_LAB_CHANGE_REQUEST_LIMIT) {
      return escalateSameLab(lane, record, writeEvent)
    }
    const attemptId = newId()
    const changes = keyOf(reviewer) !== keyOf(lane.reviewer)
    const details = {
      attemptId,
      requestId: record.request.id,
      reviewer,
      previousReviewer: lane.reviewer || "",
      reason,
      tier,
      head: record.request.head,
      startedAt: iso(),
      opened: "dispatch",
      changesReviewer: changes,
    }
    if (!assigned && selectionKey && lock?.nonce && reason === FALLBACK_REASONS.OTHER_LAB_UNAVAILABLE) {
      const expected = { ...details }
      const nonce = lock.nonce
      fallbackChecks.set(details, current => {
        const { request, record: fresh, candidates: live, policy } = current
        if (current.lock !== lock || lock.nonce !== nonce || current.binding?.key !== selectionKey
          || Object.entries(current.binding).some(([field, value]) => request[field] !== value)
          || policy.errors.length || policy.attemptMaxMs !== limits.attemptMaxMs
          || !isDeepStrictEqual(details, expected) || !isDeepStrictEqual(record, fresh)
          || !isDeepStrictEqual(request.otherLab, otherLab) || !isDeepStrictEqual(request.sameLab, sameLab)
          || !isDeepStrictEqual(live.otherLab, otherLab) || !isDeepStrictEqual(live.sameLab, sameLab)
          || policy.otherLabWindowMs !== limits.otherLabWindowMs || policy.silenceLimitMs !== limits.silenceLimitMs
          || fresh.sameLabChangeRequests >= SAME_LAB_CHANGE_REQUEST_LIMIT
          || nextSameLab() !== reviewer) return false

        const t = now()
        const start = toMs(request.requestedAt)
        if (start === null || t - start < policy.otherLabWindowMs || !otherLab.length) return false
        const attempts = attemptsForCurrentRequest(fresh)
        return otherLab.every(name => {
          if (!eligible(name)) return false
          const tried = attempts.filter(attempt => keyOf(attempt.reviewer) === keyOf(name))
          if (!tried.length) return probeFailedAt.has(keyOf(name))
          return tried.every(attempt => {
            const { last } = signals(attempt)
            return attempt.id && attempt.outcome && attempt.head === details.head && attempt.tier === "other-lab"
              && (last === null || t - last >= policy.silenceLimitMs)
          })
        })
      })
    }
    let result
    try {
      result = await startAttempt(details)
    } finally {
      fallbackChecks.delete(details)
    }
    if (result && result.ok === false) {
      return escalate(lane, record, result.reason || ESCALATION_REASONS.REASSIGNMENT_REFUSED)
    }
    started += 1
    const controller = new AbortController()
    const entry = { controller, requestId: record.request.id, handle: null, exited: null, reviewer }
    running.set(attemptId, entry)
    try {
      entry.handle = await runAttempt({ attemptId, reviewer, tier, sameLab: tier === "same-lab", head: record.request.head, signal: controller.signal })
      if (typeof entry.handle?.exit?.then !== "function") throw new Error("Missing runner exit promise")
      Promise.resolve(entry.handle.exit).then(
        (value) => {
          entry.exited = value || { exitCode: null }
          entry.launchFailed = value?.status === "failed" && Boolean(value.error) && !timedOut(value)
        },
        () => {
          entry.exitUnknown = true
          entry.exited = { exitCode: null }
        },
      )
    } catch (error) {
      // A failed exec has no process to reap. A rejected exit from an
      // already returned handle still leaves worker ownership uncertain.
      entry.launchFailed = !entry.handle && ["ENOENT", "EACCES", "ENOEXEC", "ENOTDIR"].includes(error?.code)
      entry.exitUnknown = !entry.launchFailed
      entry.handle ??= {}
      entry.exited = { exitCode: null, error: error || new Error("Runner launch unavailable") }
    }
    return null
  }

  try {
    for (;;) {
      // Rule 1: a verdict ends the request.
      const lane = await readLane()
      if (lane.status !== "needs-review") {
        // Awaited here, so verdictBy is set before the cleanup below runs.
        return await verdict(lane.status)
      }
      const events = await readEvents()
      const record = foldReviewRecord(events, { status: lane.status })
      const held = pendingShutdown(events)
      if (held) {
        if (!held.attemptId || !held.requestId || confirmations.has(held.attemptId) || !confirmStopped ||
            await confirmStopped({ ...held }) !== true) return stopUnconfirmed
        if (lock && !await lock.stillHeld()) return { outcome: "lock-lost" }
        // A writer can decline a stale append. Never spin or dispatch on a lost receipt.
        confirmations.add(held.attemptId)
        await writeEvent(systemEvent(lane, "review-attempt-ended", {
          ...held, outcome: "failed", detail: "worker-exit-verified",
        }))
        continue
      }
      const retired = await reconcile(record)
      if (retired === stopUnconfirmed) return stopUnconfirmed
      if (retired) continue // Lane and verdict may have changed during shutdown.
      // The live CLI supplies a reviewer already authorized by the lane.
      // Use the same request/attempt protocol without granting this loop
      // authority to reassign a reviewer or accept a verdict.
      if (assigned) {
        const open = activeAttempt(record)
        if (open) {
          if (expiredPickup(events, open, now())) {
            if (!await lock.stillHeld()) return { outcome: "lock-lost" }
            await endAttempt(lane, open, "stopped-at-max", "attempt_max")
            continue
          }
          const prior = events.findLast(e => e.type === "review-attempt")?.details
          if (!lock.recoveredNonce || prior?.nonce !== lock.recoveredNonce) return { outcome: "lock-lost" }
          await endAttempt(lane, open, "unresponsive", "dispatcher-lost")
          continue
        }
        if (!record.request || events.findLast(e => e.type === "review-request")?.details?.key !== assigned.binding.key) {
          await writeRequest(lane)
          continue
        }
        const stopped = await dispatch(lane, record, assigned)
        if (stopped) return stopped
        const [id, entry] = running.entries().next().value
        let result
        try {
          result = await entry.handle?.exit
          if (!entry.handle?.exit && entry.exited?.error) throw entry.exited.error
          return { outcome: "attempts-done", result }
        } finally {
          const latest = activeAttempt(foldReviewRecord(await readEvents()))
          if (latest?.id === id) {
            const timeout = timedOut(result)
            await endAttempt(lane, latest, timeout ? "stopped-at-max" : "failed",
              timeout ? "attempt_max" : "exited without a verdict")
          }
        }
      }
      if (!record.request) {
        await writeRequest(lane)
        continue
      }

      // Rule 2: the owner moved the head.
      if (lane.head && record.request.head && lane.head !== record.request.head && !lane.headMovedByReviewer) {
        const open = activeAttempt(record)
        if (open) {
          const ended = await endAttempt(lane, open, "superseded", "new-head")
          if (ended === stopUnconfirmed) return stopUnconfirmed
          continue
        }
        await writeRequest(lane)
        continue
      }

      // Rules 3 and 4: watch the open attempt.
      const open = activeAttempt(record)
      if (open) {
        const result = await watch(lane, record, open)
        if (result?.outcome) return result
        if (result?.ended === stopUnconfirmed) return stopUnconfirmed
        if (result?.ended === null) continue
        if (result?.ended) {
          // A linked worker can outlive the window. After confirmed exit,
          // record escalation before the one-attempt budget ends the round.
          const requestedAt = toMs(record.request.requestedAt)
          if (lane.prNumber && result.ended.mine && requestedAt !== null && now() - requestedAt >= limits.otherLabWindowMs) {
            // The coordinator can retain a reviewer fix or supersede the
            // request on owner advance instead of recording a failure.
            const fresh = foldReviewRecord(await readEvents())
            const last = attemptsForCurrentRequest(fresh).at(-1)
            if (last?.id === open.id && last.outcome && last.outcome !== "superseded") {
              return escalate(lane, record, ESCALATION_REASONS.PR_LINKED)
            }
          }
          if (result.ended.mine && result.ended.tier === "same-lab") return { outcome: "same-lab-ended" }
          if (result.ended.mine && (started >= maxAttempts || !continueAfterExit(result.ended.exit))) {
            return { outcome: "attempts-done" }
          }
          continue
        }
        await sleep(pollIntervalMs)
        continue
      }
      if (started >= maxAttempts) return { outcome: "attempts-done" }

      const t = now()
      if (t >= selectionDeadline) return { outcome: "timed-out" }
      // A new request can also arrive from another writer during a probe.
      // Never count failures or re-probe passes from the previous request.
      if (probeRequestId !== record.request.id) {
        probeRequestId = record.request.id
        probeFailedAt.clear()
        excluded.clear()
        passStart = -Infinity
      }
      const requestedAt = toMs(record.request.requestedAt) ?? t
      const windowPassed = t - requestedAt >= limits.otherLabWindowMs
      const attempts = attemptsForCurrentRequest(record)
      const attemptsOf = (name) => attempts.filter((attempt) => keyOf(attempt.reviewer) === keyOf(name))
      const laneOnOtherLab = includesName(otherLab, lane.reviewer)

      // Short case: a linked PR. Row 20 refuses a reassignment, so only the
      // recorded reviewer is dispatched, again at each silence limit.
      if (lane.prNumber) {
        if (windowPassed) return escalate(lane, record, ESCALATION_REASONS.PR_LINKED)
        // FR-8's same-lab round limit holds for a linked PR too; an other-lab
        // reviewer stays eligible.
        if (!laneOnOtherLab && record.sameLabChangeRequests >= SAME_LAB_CHANGE_REQUEST_LIMIT) {
          return escalateSameLab(lane, record, writeEvent)
        }
        // A reviewer the caller left out of both lists (a notify runner, or no
        // cli runner) is never dispatched: it keeps manual pickup until the
        // window's end escalates.
        const laneIsCandidate = laneOnOtherLab || includesName(sameLab, lane.reviewer)
        const previous = attemptsOf(lane.reviewer).at(-1)
        const endedAt = toMs(previous?.endedAt)
        if (laneIsCandidate && (!previous || (endedAt !== null && t - endedAt >= limits.silenceLimitMs))) {
          const result = await dispatch(lane, record, {
            reviewer: lane.reviewer,
            reason: "",
            tier: laneOnOtherLab ? "other-lab" : "same-lab",
          })
          if (result) return result
          continue
        }
        await sleep(pollIntervalMs)
        continue
      }

      // Rule 5: the next other-lab reviewer. The lane's current reviewer goes
      // first when it is an other-lab candidate.
      const ordered = laneOnOtherLab
        ? [otherLab.find((name) => keyOf(name) === keyOf(lane.reviewer)), ...otherLab.filter((name) => keyOf(name) !== keyOf(lane.reviewer))]
        : [...otherLab]
      const lastTry = (name) => {
        const tries = [
          ...attemptsOf(name).map((attempt) => toMs(attempt.startedAt)).filter((value) => value !== null),
          ...(probeFailedAt.has(keyOf(name)) ? [probeFailedAt.get(keyOf(name))] : []),
        ]
        return tries.length > 0 ? Math.max(...tries) : null
      }
      const untried = ordered.filter((name) => {
        if (!eligible(name)) return false
        const last = lastTry(name)
        return last === null || last < passStart
      })
      const otherLabReason = (name) => {
        if (keyOf(name) === keyOf(lane.reviewer)) return ""
        return includesName(sameLab, lane.reviewer) || record.tier === "same-lab"
          ? FALLBACK_REASONS.OTHER_LAB_RECOVERED
          : FALLBACK_REASONS.NEXT_OTHER_LAB
      }
      // Never apply a probe result to a replacement request. The writer
      // still has to verify the request under the handoff lock.
      const available = async name => {
        const present = await probe(name)
        const latest = foldReviewRecord(await readEvents(), { status: lane.status })
        if (latest.request?.id !== record.request.id) return false
        if (present === false) probeFailedAt.set(keyOf(name), now())
        else if (present !== true) excluded.add(keyOf(name))
        return present === true
      }
      if (untried.length > 0) {
        const name = untried[0]
        if (!await available(name)) continue
        const result = await dispatch(lane, record, { reviewer: name, reason: otherLabReason(name), tier: "other-lab" })
        if (result) return result
        continue
      }

      const otherLabAttempts = attempts.filter((attempt) => includesName(otherLab, attempt.reviewer))
      const progressing = otherLabAttempts.some((attempt) => {
        const { last } = signals(attempt)
        return last !== null && t - last < limits.silenceLimitMs
      })

      if (otherLab.length && (!otherLab.some(eligible) || (windowPassed && !otherLab.every(eligible)))) {
        return escalate(lane, record, ESCALATION_REASONS.NO_REVIEWER)
      }

      // Rules 6 and 7: the same-lab tier, or an escalation.
      if (otherLab.length === 0 || (windowPassed && !progressing)) {
        if (record.sameLabChangeRequests >= SAME_LAB_CHANGE_REQUEST_LIMIT) {
          return escalateSameLab(lane, record, writeEvent)
        }
        // With no independent tier, keep an eligible explicit assignment.
        // Cross-lab fallback still uses the order in the publication proof.
        const assignedPeer = !otherLab.length && sameLab.find(name =>
          keyOf(name) === keyOf(lane.reviewer) && canProbeSameLab(name))
        const reviewer = assignedPeer || nextSameLab()
        if (!reviewer) return escalate(lane, record, ESCALATION_REASONS.NO_REVIEWER)
        if (!await available(reviewer)) continue
        const reason = otherLab.length === 0
          ? candidates.knownOutage ? FALLBACK_REASONS.KNOWN_OUTAGE : FALLBACK_REASONS.NO_OTHER_LAB_CONFIGURED
          : FALLBACK_REASONS.OTHER_LAB_UNAVAILABLE
        const result = await dispatch(lane, record, { reviewer, reason, tier: "same-lab" })
        if (result) return result
        continue
      }

      // Rule 5, re-probe: every other-lab reviewer has been tried and the
      // window is still open. Once the last pass ended a silence limit ago,
      // start a new pass: every candidate is untried again and is visited in
      // order, so one that keeps failing its probe cannot starve the others.
      if (!windowPassed) {
        const ends = [
          ...otherLabAttempts.map((attempt) => toMs(attempt.endedAt)).filter((value) => value !== null),
          ...ordered.map((name) => probeFailedAt.get(keyOf(name))).filter((value) => value !== undefined),
        ]
        const lastEnd = ends.length > 0 ? Math.max(...ends) : requestedAt
        if (t - lastEnd >= limits.silenceLimitMs) {
          passStart = t
          continue
        }
      }

      // Rule 8: wait.
      await sleep(Math.min(pollIntervalMs, Math.max(0, selectionDeadline - now())))
    }
  } finally {
    // Nobody watches a runner after the request returns, so every runner
    // still alive is stopped: a reviewer never keeps working after the owner
    // takes the lane back. The one exception is the runner of the reviewer
    // that gave the verdict, which may still be finishing its own steps.
    for (const [attemptId, entry] of [...running.entries()]) {
      if (keyOf(entry.reviewer) !== verdictBy) await stopRunner(attemptId)
    }
  }
}
