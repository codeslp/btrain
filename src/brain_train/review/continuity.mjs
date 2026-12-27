import { AsyncLocalStorage } from "node:async_hooks"
import { basename, delimiter, join, resolve } from "node:path"
import { acquireRequestLock, exited, holdsDispatchLease, recoveredDispatch, requestLockPath } from "./request-lock.mjs"
import { lstat, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { tmpdir } from "node:os"
import { realpathSync } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { execFile, spawn } from "node:child_process"
import { isDeepStrictEqual, promisify } from "node:util"
import { resolveStateRoot } from "../worktree.mjs"
import { activeAttempt, foldReviewRecord, eventsSinceLastClaim } from "./record.mjs"
import { authorLabs, checkReviewerLab, listConfiguredAgents, orderCandidates, resolveAgentLab, sameLabReviewerRefusal, tierOf } from "./labs.mjs"
import { assertReviewerPublication, writeReviewDispatchAttempt } from "./dispatch-attempt.mjs"
import {
  lateDecision, lateRecoveryCancelRequestEvent, lateRecoveryVerdictMatches,
  replacementStoppedFor, restoredVerdictMatches,
} from "./late.mjs"
import { freshReviewParentEnv } from "./fresh-session.mjs"
import { classifyProviderQuota, getRunnerEntry } from "./runner-table.mjs"
import { getReviewPolicy } from "./review-config.mjs"
import { VERDICT_RETURN_GRACE_MS } from "./verdict-return.mjs"
import { escalateSameLab, ESCALATION_REASONS, expiredPickup, FALLBACK_REASONS, pendingShutdown, runReviewRequest, SAME_LAB_CHANGE_REQUEST_LIMIT } from "./request.mjs"

const sameLabWarning = "Review escalation required after two same-lab requests for changes. Ask another lab or a human to review."
const exec = promisify(execFile)
const identity = name => String(name || "").trim().toLowerCase()
export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const recoveredVerdictScope = new AsyncLocalStorage()
const attemptEnded = "This review attempt ended or its inputs changed. Recheck the lane before continuing."

export function reviewRound(value = process.env.BTRAIN_PEER_REVIEW_ROUND) {
  if (!value?.startsWith("{")) return { updated: value }
  try { return JSON.parse(value) } catch { return {} }
}

function samePeer(actor, original) {
  return process.env.BTRAIN_PEER_REVIEW === "1" && identity(actor) &&
    identity(process.env.BTRAIN_AGENT) === identity(actor) && process.env.BTRAIN_PEER_REVIEW_ROUND === original
}

// Restoration can change the reviewer and therefore the lane timestamp.
// Only the scoped publisher sees that stamp. verifyAttempt still checks the
// fresh dispatch, lease and branch inside the transition lock.
export function verdictStamp(actor) {
  const scope = recoveredVerdictScope.getStore()
  if (!scope) return reviewRound().updated
  if (!scope.open || identity(actor) !== identity(scope.actor) || !samePeer(actor, scope.original)) {
    throw new Error(attemptEnded)
  }
  return scope.round.updated
}

async function checkRecoveredScope(scope) {
  if (!holdsDispatchLease(scope.lock, scope.file) || !await scope.lock.stillHeld() ||
      !scope.open || !samePeer(scope.actor, scope.original)) throw new Error(attemptEnded)
}

export function bindingFor(repoRoot, config, lane, events, laneId) {
  const claim = events.findLast(e => e.type === "claim")
  const request = eventsSinceLastClaim(events).findLast(e => e.after?.status === "needs-review" && e.before?.status !== "needs-review")
  const fields = {
    schema: 1, repo: digest(realpathSync(resolveStateRoot(repoRoot))), laneId,
    claim: digest(claim || null), round: request?.recordedAt || lane.lastUpdated,
    owner: lane.owner, base: lane.reviewBase || lane.base || "", head: lane.reviewHead || "",
    branch: lane.headBranch || "", scope: digest([...(lane.lockedFiles || [])].sort()),
    policy: digest([config.review, config.agents, config.pr_flow, lane.delegationPacket?.acceptance]),
  }
  return { ...fields, key: digest(fields) }
}

export async function branchTip(repoRoot, binding) {
  const branch = binding.branch
  const args = !branch || branch === "HEAD"
    ? ["rev-parse", "--verify", "HEAD"]
    : ["show-ref", "--verify", "--hash", branch.startsWith("refs/heads/") ? branch : "refs/heads/" + branch]
  const { stdout } = await exec("git", args, { cwd: repoRoot }).catch(error => {
    if (typeof error.code !== "number") throw error
    return { stdout: "" }
  })
  return stdout.trim()
}

async function matchesHead(repoRoot, binding) {
  return !binding.head || await branchTip(repoRoot, binding) === binding.head
}

async function checkHead(repoRoot, binding) {
  if (!await matchesHead(repoRoot, binding)) throw new Error("The review head changed. Request review of the current revision.")
}

// Called inside the handoff write lock by both verdict paths, and before
// publishing or reusing evidence. A previous runner may have the same name.
// Only the fix publisher checks an advanced tip. All ordinary verdicts,
// evidence reads and recovered verdicts stay bound to the original head.
const fixTip = Symbol("reviewer fix tip")

export async function verifyFixAttempt(options, head) {
  const current = verdictAttempt(options.events, options.lane, options.actor)
  if (!head || !current?.matches || recoveredVerdictScope.getStore()) throw new Error(attemptEnded)
  const verify = current.pickup ? verifyManualVerdict : verifyAttempt
  return verify({ ...options, verdict: "fix", [fixTip]: head })
}

export async function verifyAttempt({ repoRoot, config, lane, laneId, events, actor, verdict, [fixTip]: tip }) {
  assertReviewerPublication(lane, events, laneId)
  const scope = recoveredVerdictScope.getStore()
  if (scope) {
    if (scope.root !== realpathSync(resolveStateRoot(repoRoot)) || scope.laneId !== laneId ||
        identity(scope.actor) !== identity(actor) || scope.verdict !== verdict) throw new Error(attemptEnded)
    await checkRecoveredScope(scope)
  }
  const round = scope?.round ?? reviewRound()
  const record = foldReviewRecord(events)
  const active = activeAttempt(record)
  const history = eventsSinceLastClaim(events)
  const request = history.findLast(e => e.type === "review-request")
  const start = history.findLast(e => e.type === "review-attempt")
  const attempt = start?.details
  const binding = request?.details
  const expected = bindingFor(repoRoot, config, lane, events, laneId)
  const context = reviewerContext(lane, events, config, actor)
  const published = event => event?.actor === lane.owner && event.laneId === laneId &&
    event.details?.schema === 1 && event.details.by === "btrain-system"
  if (process.env.BTRAIN_PEER_REVIEW !== "1" || !round.id || active?.id !== round.id || attempt?.attemptId !== round.id
    || !restoredVerdictMatches(history, start, verdict)
    || attempt.opened !== "dispatch" || typeof round.nonce !== "string" || !round.nonce || round.nonce !== attempt.nonce
    || lane.status !== "needs-review" || lane.lastUpdated !== round.updated
    || identity(active.reviewer) !== identity(actor) || identity(lane.reviewer) !== identity(actor)
    || !published(request) || !published(start) || history.indexOf(request) >= history.indexOf(start)
    || history.filter(e => e.type === "review-attempt" && e.details?.attemptId === round.id).length !== 1
    || !binding.requestId || binding.requestId !== record.request?.id || binding.requestId !== active.requestId
    || attempt.requestId !== active.requestId || attempt.head !== expected.head || active.head !== expected.head
    || !context || context.tier !== active.tier || attempt.tier !== active.tier || attempt.lab !== resolveAgentLab(config, actor)
    || pendingShutdown(events) || !(Date.parse(attempt.deadline) > Date.now())
    || Object.entries(expected).some(([key, value]) => binding[key] !== value)) {
    throw new Error(attemptEnded)
  }
  await checkHead(repoRoot, tip ? { ...expected, head: tip } : expected)
  if (scope) {
    await checkRecoveredScope(scope)
    if (scope.verified || !scope.open) throw new Error(attemptEnded)
    scope.verified = true
  }
  return { attemptId: active.id, tier: active.tier, requestId: active.requestId, deadline: attempt.deadline }
}

function reviewAuthors(lane, events) {
  const authors = new Set([lane.owner, events.findLast(e => e.type === "claim")?.after?.owner].filter(Boolean))
  for (const event of eventsSinceLastClaim(events)) {
    if (event.before?.owner) authors.add(event.before.owner)
    if (event.after?.owner) authors.add(event.after.owner)
  }
  return [...authors]
}

export function reviewIsIdle(events) {
  return !pendingShutdown(events) && !activeAttempt(foldReviewRecord(events))
}

// A same-status owner update can replace an idle request. Keep the old
// window on any ambiguity about who moved the branch or what was reviewed.
async function ownerRepin(repoRoot, config, lane, events, binding, { before, actor }) {
  const { owner, laneId, head, branch } = binding
  if (actor !== owner || before.owner !== owner || before.reviewer !== lane.reviewer ||
      before.headBranch !== branch || before.reviewHead === head ||
      !/^[a-f0-9]{40}$/.test(before.reviewHead)) return false
  const history = eventsSinceLastClaim(events)
  const prior = history.findLast(e => e.type === "review-request")
  const round = history.findLastIndex(e => e.after?.status === "needs-review" && e.before?.status !== "needs-review")
  if (round < 0 || history.lastIndexOf(prior) <= round) return false
  const request = prior?.details
  const expected = bindingFor(repoRoot, config, { ...lane, reviewHead: before.reviewHead }, events, laneId)
  if (!request?.requestId || request.by !== "btrain-system" || prior.actor !== owner || prior.laneId !== laneId ||
      Object.entries(expected).some(([field, value]) => request[field] !== value)) return false
  return agentAdvance(repoRoot, expected, head, owner)
}

// Under the handoff lock, preflight a proposed repin before writing it.
// Actual publication always uses the persisted transition and fresh events.
// An assigned runner can resume this request, while a notify reviewer has no
// dispatcher that could otherwise create it. Publication opens no attempt.
export async function transitionReviewRequest({ repoRoot, config, laneId, lane, events, transition = events.at(-1) }) {
  if (transition?.type !== "update" || transition.laneId !== laneId ||
      transition.after?.status !== "needs-review" ||
      transition.after.reviewHead !== lane.reviewHead || !lane.owner || !lane.reviewer ||
      !listConfiguredAgents(config).some(name => identity(name) === identity(lane.reviewer)) ||
      !reviewerContext(lane, events, config, lane.reviewer) ||
      !/^[a-f0-9]{40}$/.test(lane.reviewHead) || !reviewIsIdle(events)) return null
  const binding = bindingFor(repoRoot, config, lane, events, laneId)
  if (transition.before?.status === "needs-review" && !await ownerRepin(repoRoot, config, lane, events, binding, transition)) return null
  if (!await matchesHead(repoRoot, binding)) return null
  const { otherLab, sameLab } = orderCandidates(config, { owner: lane.owner, authorHistory: reviewAuthors(lane, events) })
  return { type: "review-request", actor: lane.owner, laneId, details: {
    ...binding, requestId: randomUUID(), requestedAt: transition.recordedAt,
    by: "btrain-system", otherLab, sameLab,
  } }
}

function reviewerContext(lane, events, config, agentName) {
  const authors = reviewAuthors(lane, events)
  if (authors.some(name => identity(name) === identity(agentName))) return null
  const tier = tierOf(agentName, { config, authorLabs: authorLabs(authors, config) })
  return { tier, authors }
}

function authorizedAssignment(assignment, receipt, laneId, actor) {
  if (assignment?.laneId !== laneId || identity(assignment.after?.reviewer) !== identity(actor) ||
      receipt?.type !== "override-consumed" || receipt.laneId !== laneId ||
      receipt.details?.action !== "same-lab-review" || !receipt.details.overrideId || !receipt.details.confirmedBy) return false
  if (assignment.type === "claim") return assignment.details?.sameLabReviewOverride === receipt.details.overrideId
  // A reviewer replacing itself leaves the owner responsible for repair.
  // The override was consumed by the initiating reviewer, not the repair actor.
  const initiator = assignment.details?.actingAgent ?? assignment.actor
  return assignment.type === "update" && !!identity(receipt.actor) &&
    identity(initiator) === identity(receipt.actor)
}

function requirePickupPermission({ config, actor, authors, laneId, events, request, assignedLane }) {
  const { allowed, otherLab } = checkReviewerLab(config, { reviewer: actor, authorHistory: authors })
  if (allowed) return
  // Claim records the consumed ID. A reassignment spends its receipt immediately
  // before the update. Neither permission survives another reviewer selection.
  const index = events.findLastIndex(e => e.type === "claim" ||
    (e.type === "review-attempt" && e.details?.changesReviewer) ||
    (e.type === "update" && identity(e.before?.reviewer) !== identity(e.after?.reviewer)))
  const prior = events[index]
  const override = authorizedAssignment(prior, events[index - 1], laneId, actor)
  const fallback = prior?.type === "review-attempt" && prior.laneId === laneId &&
    prior.details.requestId === request.requestId && prior.details.head === request.head &&
    prior.details.by === "btrain-system" && prior.details.opened === "dispatch" &&
    prior.details.tier === "same-lab" && prior.details.reason === FALLBACK_REASONS.OTHER_LAB_UNAVAILABLE &&
    identity(prior.details.reviewer) === identity(actor) &&
    (!assignedLane || (assertReviewerPublication(assignedLane, events, laneId) === prior &&
      events.findLastIndex(e => e.type === "review-request") < index))
  if (!override && !fallback) {
    const refusal = sameLabReviewerRefusal({ reviewer: actor, otherLab, laneId, command: "handoff" })
    throw new Error([refusal.message, refusal.reason, refusal.fix].join(" "))
  }
}

// Called only under the handoff lock. The host supplies current repository
// policy, never a caller-provided grant, tier, head or reviewer.
export async function openManualAttempt({ repoRoot, laneId, readEvents, appendEvent, lane, config, actor, now }) {
  if (!repoRoot) return null
  // Never wait for a dispatcher under the handoff lock or recover its stale lease.
  const reviews = join(resolveStateRoot(repoRoot), ".btrain", "reviews")
  const lock = await acquireRequestLock(requestLockPath(reviews, laneId), { recoverStale: false })
  if (!lock.acquired) return null
  try {
    const events = await readEvents()
    assertReviewerPublication(lane, events, laneId)
    const record = foldReviewRecord(events)
    const open = activeAttempt(record)
    if (open && !expiredPickup(events, open, now.getTime())) return null
    const details = await manualAttempt({ repoRoot, config, lane, laneId, events, actor, now, record })
    if (!details || !await lock.stillHeld()) return null
    if (open) {
      await appendEvent({ laneId, type: "review-attempt-ended", actor: lane.owner,
        details: { attemptId: open.id, outcome: "stopped-at-max", detail: "attempt_max", by: "btrain-system" } })
    }
    if (details.tier === "same-lab" && record.sameLabChangeRequests >= SAME_LAB_CHANGE_REQUEST_LIMIT) {
      await escalateSameLab(lane, record, event => appendEvent({ ...event, laneId }))
      throw new Error(sameLabWarning)
    }
    await appendEvent({ laneId, type: "review-attempt", actor: lane.owner, details })
    return details
  } finally {
    await lock.release()
  }
}

function currentReviewRequest({ repoRoot, config, lane, laneId, events, record }) {
  const history = eventsSinceLastClaim(events)
  const requested = history.findLast(e => e.type === "review-request")
  const request = requested?.details
  const round = history.findLastIndex(e => e.after?.status === "needs-review" && e.before?.status !== "needs-review")
  if (!request?.requestId || requested.laneId !== laneId || pendingShutdown(events) ||
      history.lastIndexOf(requested) <= round || requested.actor !== lane.owner || request.by !== "btrain-system" ||
      events.findLast(e => e.type === "claim")?.laneId !== laneId ||
      record.attempts.some(a => a.requestId === request.requestId && a.verdict) ||
      !/^[a-f0-9]{40}$/.test(request.head) || request.head !== lane.reviewHead ||
      Object.entries(bindingFor(repoRoot, config, lane, events, laneId)).some(([key, value]) => request[key] !== value)) return null
  return request
}

// Read-only prerequisite for FR-6. The caller owns a new dispatch lease
// before entering the handoff lock. An active replacement must be stopped
// and reconciled separately. This result cannot authorize a verdict.
export function verifyLateRecovery(options) {
  return checkLateSource(options)
}

// Shared FR-6 cancellation checks for staging a CLI request and for
// coordinator consumption under the replacement dispatch lease.
async function confirmLateCancellation({
  repoRoot, laneId, config, lane, events, record, signal, replacement,
}) {
  if (!signal) return null
  const { actor, round, verdict } = signal
  const request = currentReviewRequest({ repoRoot, config, lane, laneId, events, record })
  if (!request || typeof actor !== "string" || !round?.id) return null
  const history = eventsSinceLastClaim(events)
  const source = history.find(e => e.type === "review-attempt" && e.details?.attemptId === round.id)
  if (!source || !round.nonce || !round.updated || source.details.nonce !== round.nonce ||
      source.after?.lastUpdated !== round.updated ||
      !lateRecoveryVerdictMatches(history, round.id, verdict) ||
      lateDecision({ events, actor, laneId, round, verdict, head: request.head, lane }) !== "recover") return null
  const reviewer = source.details.reviewer
  const active = activeAttempt(record)
  if (replacement ? active?.id !== replacement.id : active) return null
  const latest = history.findLast(e => e.type === "review-attempt")
  const candidates = orderCandidates(config, { owner: lane.owner, authorHistory: reviewAuthors(lane, events) })
  if (replacement) {
    const raw = latest.details
    if (signal.requestId !== request.requestId || signal.replacementAttemptId !== active.id ||
        active.requestId !== request.requestId || active.head !== request.head || active.reviewer !== lane.reviewer ||
        raw.attemptId !== active.id || raw.opened !== "dispatch" ||
        raw.schema !== 1 || raw.by !== "btrain-system" || latest.actor !== lane.owner || latest.laneId !== laneId ||
        raw.tier !== "same-lab" || raw.lab !== resolveAgentLab(config, active.reviewer) ||
        !candidates.sameLab.includes(active.reviewer) ||
        history.filter(e => e.type === "review-attempt" && e.details?.attemptId === active.id).length !== 1 ||
        typeof raw.nonce !== "string" || !raw.nonce) return null
  }
  if (source.details.lab !== resolveAgentLab(config, reviewer) || latest.details.requestId !== request.requestId ||
      latest.details.head !== request.head || latest.after?.reviewHead !== request.head ||
      latest.details.reviewer !== lane.reviewer || latest.after?.lastUpdated !== lane.lastUpdated ||
      !candidates.otherLab.includes(reviewer) || !isDeepStrictEqual(candidates.otherLab, request.otherLab) ||
      !isDeepStrictEqual(candidates.sameLab, request.sameLab) || !await matchesHead(repoRoot, request)) return null
  return { sourceAttemptId: round.id, requestId: request.requestId, reviewer, head: request.head, verdict }
}

async function lateCancellationContext(options) {
  const { repoRoot, laneId, readPolicy, readLane, readEvents } = options
  const config = await readPolicy()
  const lane = await readLane()
  const events = await readEvents()
  if (!config || getReviewPolicy(config).errors.length || lane?.status !== "needs-review" ||
      !lane.owner || !lane.headBranch || lane.headBranch === "HEAD") return null
  assertReviewerPublication(lane, events, laneId)
  return { repoRoot, laneId, config, lane, events, record: foldReviewRecord(events) }
}

// Authenticated staging for a late reviewer cancellation request. The caller supplies the
// verified actor. Acquire only the handoff lock to append this event.
export async function stageLateCancellationRequest({
  repoRoot, laneId, underLock, readPolicy, readLane, readEvents, append,
  actor, round, verdict, replacementAttemptId,
}) {
  return underLock(async () => {
    const ctx = await lateCancellationContext({ repoRoot, laneId, readPolicy, readLane, readEvents })
    if (!ctx) return null
    const active = activeAttempt(ctx.record)
    if (!active || active.id !== replacementAttemptId || active.tier !== "same-lab") return null
    const history = eventsSinceLastClaim(ctx.events)
    if (history.some(e => e.type === "late-recovery-cancel-request" &&
        e.details?.replacementAttemptId === replacementAttemptId)) return null
    const signal = { actor, round, verdict, replacementAttemptId, requestId: active.requestId }
    const confirmed = await confirmLateCancellation({ ...ctx, signal, replacement: active })
    if (!confirmed) return null
    const event = lateRecoveryCancelRequestEvent({
      actor, laneId, sourceAttemptId: round.id, replacementAttemptId,
      requestId: confirmed.requestId, verdict,
    })
    if (!event) return null
    await append(event)
    return confirmed
  })
}

// Only the coordinator holding the active replacement's lease may request
// cancellation. The idle path still requires a fresh, unused lease.
async function checkLateSource(options, replacement) {
  const { repoRoot, laneId, lock, underLock, readPolicy, readLane, readEvents } = options
  const file = requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
  if (!holdsDispatchLease(lock, file) || !await lock.stillHeld()) return null
  return underLock(async () => {
    const ctx = await lateCancellationContext({ repoRoot, laneId, readPolicy, readLane, readEvents })
    if (!ctx) return null
    const history = eventsSinceLastClaim(ctx.events)
    if (replacement) {
      const start = history.findLast(e => e.type === "review-attempt")?.details
      if (start?.attemptId !== replacement.id || start.nonce !== lock.nonce) return null
    } else if (history.some(e => e.type === "review-attempt" && e.details?.nonce === lock.nonce)) return null
    const signal = replacement ? await options.readCancellationSignal(ctx.events) : options
    const result = await confirmLateCancellation({ ...ctx, signal, replacement })
    if (!holdsDispatchLease(lock, file) || !await lock.stillHeld()) return null
    return result
  })
}

function verdictCommand(resolveWorker, name, policy) {
  const worker = resolveWorker(name, policy)
  if (worker?.type === "cli" && worker.peerReview === true && !worker.reviewReport && !worker.fallback &&
      typeof worker.command === "string" && getRunnerEntry(basename(worker.command))) return worker.command
}

// FR-6. Publish only the restored assignment. The ordinary verdict checks
// still require the new attempt, its nonce and the new handoff timestamp.
export async function restoreLateRecoveredReviewer(options) {
  const { repoRoot, laneId, handoffPath, lock, readPolicy, readEvents, updateHandoff, resolveWorker,
    getConfiguredAgentNames, authorHistorySinceClaim, normalizeAgentName, actor, round, verdict } = options
  const refused = { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED }
  const file = requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
  if (!holdsDispatchLease(lock, file) || !await lock.stillHeld()) return refused
  const ctx = await lateCancellationContext(options)
  if (!ctx || activeAttempt(ctx.record) || !ctx.record.request?.id || !round?.id) return refused
  const { config, lane, events } = ctx
  const scoped = eventsSinceLastClaim(events)
  const source = scoped.find(e => e.type === "review-attempt" && e.details?.attemptId === round.id)?.details
  if (!source || identity(source.reviewer) !== identity(actor)) return refused
  const changesReviewer = identity(source.reviewer) !== identity(lane.reviewer)
  const runner = verdictCommand(resolveWorker, source.reviewer, config)
  if (!runner || runner !== source.runner) return refused
  if (!lateRecoveryVerdictMatches(scoped, round.id, verdict)) return refused

  // updateHandoff owns the only writer lock. Never reuse an earlier probe.
  const validate = async (latest, history) => {
    const live = await lateCancellationContext({
      repoRoot, laneId, readPolicy, readLane: async () => latest, readEvents: async () => history,
    })
    if (!live || !holdsDispatchLease(lock, file) ||
        verdictCommand(resolveWorker, source.reviewer, live.config) !== runner) return null
    if (options.replacementAttemptId &&
        !replacementStoppedFor(history, options.replacementAttemptId, round.id, verdict)) return null
    const start = eventsSinceLastClaim(history).find(e =>
      e.type === "review-attempt" && e.details?.attemptId === round.id)
    if (!isDeepStrictEqual(start?.details, source)) return null
    const recovery = await confirmLateCancellation({ ...live, signal: { actor, round, verdict } })
    if (!recovery || !holdsDispatchLease(lock, file) || !await lock.stillHeld()) return null
    return { policy: live.config, binding: bindingFor(repoRoot, live.config, latest, history, laneId), recovery }
  }
  const details = {
    attemptId: randomUUID(), requestId: ctx.record.request.id, head: ctx.record.request.head,
    reviewer: source.reviewer, ...(changesReviewer ? { previousReviewer: lane.reviewer } : {}),
    changesReviewer, reason: FALLBACK_REASONS.OTHER_LAB_RECOVERED, tier: "other-lab",
    recoveredFrom: round.id, boundVerdict: verdict, startedAt: new Date().toISOString(),
  }
  const result = await writeReviewDispatchAttempt({
    repoRoot, config, laneId, handoffPath, lock, expectedLastUpdated: lane.lastUpdated, details, runner,
  }, { updateHandoff, readEvents, validate, getConfiguredAgentNames, authorHistorySinceClaim, normalizeAgentName })
  if (!result.ok || !holdsDispatchLease(lock, file) || !await lock.stillHeld()) return refused
  return { ok: true, attemptId: details.attemptId, reviewer: source.reviewer, sourceAttemptId: round.id, boundVerdict: verdict }
}

async function endFailedRecoveredPublish(options, restored, scope, sourceAttemptId, sourceNonce) {
  const { repoRoot, laneId, lock, underLock, readLane, readEvents, readPolicy, append, actor, verdict } = options
  if (typeof underLock !== "function" || typeof append !== "function" || typeof readPolicy !== "function") return
  const file = scope.file
  if (!holdsDispatchLease(lock, file) || !await lock.stillHeld()) return
  await underLock(async () => {
    if (!holdsDispatchLease(lock, file) || !await lock.stillHeld()) return
    const config = await readPolicy()
    if (!config || getReviewPolicy(config).errors.length) return
    const lane = await readLane()
    if (!lane || lane.status !== "needs-review") return
    const events = await readEvents()
    assertReviewerPublication(lane, events, laneId)
    const history = eventsSinceLastClaim(events)
    const record = foldReviewRecord(events)
    const request = currentReviewRequest({ repoRoot, config, lane, laneId, events, record })
    const active = activeAttempt(record)
    const start = history.findLast(e => e.type === "review-attempt")
    const attempt = start?.details
    if (!request || request.requestId !== scope.requestId || !active || active.id !== restored.attemptId
      || !attempt || attempt.attemptId !== restored.attemptId || attempt.opened !== "dispatch"
      || attempt.recoveredFrom !== sourceAttemptId || attempt.boundVerdict !== verdict
      || attempt.nonce !== lock.nonce || attempt.nonce === sourceNonce || attempt.requestId !== scope.requestId
      || !lane.lastUpdated || lane.lastUpdated !== start.after?.lastUpdated || lane.lastUpdated !== scope.round.updated
      || identity(active.reviewer) !== identity(actor) || identity(lane.reviewer) !== identity(actor)
      || active.requestId !== scope.requestId || attempt.head !== request.head || active.head !== request.head
      || history.some(e => e.type === "review-attempt-ended" && e.details?.attemptId === restored.attemptId)
      || history.some(e => ["resolve", "request-changes"].includes(e.type) && e.details?.attemptId === restored.attemptId)) return
    if (!await matchesHead(repoRoot, request)) return
    if (!holdsDispatchLease(lock, file) || !await lock.stillHeld()) return
    await append({
      laneId, type: "review-attempt-ended", actor: lane.owner,
      details: { by: "btrain-system", attemptId: restored.attemptId, outcome: "failed", requestId: scope.requestId },
    })
  })
}

function recoveredDecisionCommitted(history, restored, { laneId, actor, verdict, requestId }) {
  const decisions = history.filter(e => ["resolve", "request-changes"].includes(e.type)
    && e.details?.attemptId === restored.attemptId)
  const [event] = decisions
  return decisions.length === 1 && event.type === verdict && event.laneId === laneId &&
    identity(event.actor) === identity(actor) && event.details.requestId === requestId
}

// FR-6. The original dispatched peer still carries stale round credentials in
// process.env. Restore under a fresh lease, then publish only inside a scoped
// round that matches the new dispatch actually written to the lane.
export async function withRecoveredReviewVerdict(options, publish) {
  const refused = { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED }
  if (recoveredVerdictScope.getStore() || typeof publish !== "function") return refused
  const { repoRoot, laneId, lock, underLock, readLane, readEvents, actor, round, verdict } = options
  const original = process.env.BTRAIN_PEER_REVIEW_ROUND
  const source = reviewRound(original)
  if (!samePeer(actor, original) || !round?.id || !source?.nonce || !source.updated ||
      source.id !== round.id || source.nonce !== round.nonce || source.updated !== round.updated ||
      typeof underLock !== "function") return refused
  const file = requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
  const restored = await restoreLateRecoveredReviewer(options)
  if (!restored.ok) return restored
  const scope = await underLock(async () => {
    const lane = await readLane()
    const history = eventsSinceLastClaim(await readEvents())
    const start = history.findLast(e => e.type === "review-attempt")
    const attempt = start?.details
    if (!attempt || attempt.attemptId !== restored.attemptId || attempt.opened !== "dispatch"
      || attempt.recoveredFrom !== source.id || attempt.boundVerdict !== verdict
      || attempt.nonce !== lock.nonce || attempt.nonce === source.nonce || !attempt.requestId
      || !lane?.lastUpdated || lane.lastUpdated !== start.after?.lastUpdated) return null
    return {
      open: true, verified: false, lock, file, actor, original, laneId, verdict, root: realpathSync(resolveStateRoot(repoRoot)),
      requestId: attempt.requestId,
      round: { id: attempt.attemptId, nonce: attempt.nonce, updated: lane.lastUpdated },
    }
  })
  if (!scope) return refused

  // The normal publisher acquires the handoff lock itself. Detached tasks
  // inherit the store, so revoke it on both success and failure.
  let publication
  const cleanup = () => endFailedRecoveredPublish(options, restored, scope, source.id, source.nonce)
  try {
    await checkRecoveredScope(scope)
    publication = await recoveredVerdictScope.run(scope, publish)
  } catch (error) {
    scope.open = false
    // Keep the publisher's original error even if cleanup loses its lock.
    await cleanup().catch(() => {})
    throw error
  } finally {
    scope.open = false
  }
  const accepted = scope.verified && await underLock(async () =>
    recoveredDecisionCommitted(eventsSinceLastClaim(await readEvents()), restored, scope)
      && holdsDispatchLease(lock, file) && await lock.stillHeld())
  if (accepted) return { ...restored, publication }
  await cleanup()
  return refused
}

async function manualPickupEligibility({ repoRoot, config, lane, laneId, events, actor, record, tip }) {
  if (!repoRoot || !config || lane?.status !== "needs-review" || !lane.owner ||
      !actor || identity(actor) !== identity(lane.reviewer) ||
      !listConfiguredAgents(config).some(name => identity(name) === identity(actor))) return null
  const request = currentReviewRequest({ repoRoot, config, lane, laneId, events, record })
  if (!request) return null
  const reviewer = reviewerContext(lane, events, config, actor)
  if (!reviewer) return null
  const { tier, authors } = reviewer
  if (tier === "same-lab") {
    requirePickupPermission({ config, actor, authors, laneId, events, request })
  }
  const { attemptMaxMs } = getReviewPolicy(config)
  if (!(attemptMaxMs > 0)) return null
  await checkHead(repoRoot, tip ? { ...request, head: tip } : request)
  return { request, tier, attemptMaxMs }
}

async function manualAttempt({ repoRoot, config, lane, laneId, events, actor, now, record }) {
  const eligible = await manualPickupEligibility({ repoRoot, config, lane, laneId, events, actor, record })
  if (!eligible) return null
  const { request, tier, attemptMaxMs } = eligible
  return {
    schema: 1, by: "btrain-system", opened: "pickup", attemptId: randomUUID(),
    requestId: request.requestId, head: request.head, reviewer: lane.reviewer,
    previousReviewer: lane.reviewer, changesReviewer: false, reason: "", tier,
    lab: resolveAgentLab(config, actor), startedAt: now.toISOString(),
    deadline: new Date(now.getTime() + attemptMaxMs).toISOString(),
  }
}

// Pin a manual attempt before waiting for the handoff lock. Keep ended pickups
// in scope so an expired or superseded pickup cannot revert to an unbound verdict.
// A later needs-review round or dispatched attempt owns its own checks.
export function manualVerdictId(events) {
  const latest = eventsSinceLastClaim(events).findLast(e => e.type === "review-attempt" ||
    (e.after?.status === "needs-review" && e.before?.status !== "needs-review"))
  if (latest?.type !== "review-attempt" || latest.details?.opened !== "pickup") return ""
  if (!latest.details.attemptId) throw new Error("Manual pickup has no attempt id.")
  return latest.details.attemptId
}

// Capture the attempt before the transition and re-read it under the write
// lock. The persisted lane can outlive an interrupted event-log append.
export function verdictAttempt(events, lane, actor) {
  const record = foldReviewRecord(events)
  const active = activeAttempt(record)
  const pickupId = manualVerdictId(events)
  const dispatched = process.env.BTRAIN_PEER_REVIEW === "1"
  const scope = recoveredVerdictScope.getStore()
  const roundId = dispatched && (scope?.round ?? reviewRound()).id
  const id = pickupId || roundId || active?.id
  if (scope && (!scope.open || identity(actor) !== identity(scope.actor) || pickupId || !samePeer(actor, scope.original))) {
    return { id, pickup: Boolean(pickupId), matches: false }
  }
  if (!id) {
    const history = eventsSinceLastClaim(events)
    const last = dispatched && history.findLast(e => e.type === "review-attempt")
    const bound = lane.status === "needs-review" && (
      lane.reviewHead || history.some(e => e.type === "review-request" && e.details?.head)
    )
    if (!bound && !last?.details?.nonce && !process.env.BTRAIN_PEER_REVIEW_ROUND) return undefined
  }
  const matches = Boolean(id && active?.id === id && (!roundId || roundId === id)
    && lane.status === "needs-review" && identity(actor) && identity(active.reviewer) === identity(actor)
    && identity(lane.reviewer) === identity(actor) && active.head === (lane.reviewHead || "")
    && active.requestId && active.requestId === record.request?.id && active.head === record.request.head)
  return { id, pickup: Boolean(pickupId), matches }
}

// Called inside the handoff write lock for resolve/request-changes on pickup
// attempts. Only a non-dispatched reviewer may use this path.
export async function verifyManualVerdict({ repoRoot, config, lane, laneId, events, actor, now = new Date(), [fixTip]: tip }) {
  assertReviewerPublication(lane, events, laneId)
  const ended = new Error("This review attempt ended or its inputs changed. Recheck the lane before continuing.")
  if (process.env.BTRAIN_PEER_REVIEW === "1" || process.env.BTRAIN_PEER_REVIEW_ROUND) throw ended
  const needPickup = new Error(`Run \`btrain handoff${laneId ? ` --lane ${laneId}` : ""}\` before resolving or requesting changes.`)
  const record = foldReviewRecord(events)
  const active = activeAttempt(record)
  const history = eventsSinceLastClaim(events)
  const startIndex = history.findLastIndex(e => e.type === "review-attempt")
  const start = history[startIndex]
  const raw = start?.details
  const nowMs = now.getTime()

  if (!active?.pickedUpAt || !raw || raw.attemptId !== active.id) throw needPickup
  if (history.findLastIndex(e => e.type === "review-request") >= startIndex ||
      history.some((e, i) => i !== startIndex && e.type === "review-attempt" && e.details?.attemptId === active.id)) throw ended
  const pickup = history.slice(startIndex + 1).find(e => e.type === "review-pickup" && e.details?.attemptId === active.id)
  if (!pickup || pickup.laneId !== laneId || identity(pickup.actor) !== identity(actor)) throw needPickup
  const pickedAt = Date.parse(pickup.details?.at || pickup.recordedAt || "")
  const startedAt = Date.parse(raw.startedAt || "")
  if (!Number.isFinite(pickedAt) || !Number.isFinite(startedAt) || pickedAt > nowMs || pickedAt < startedAt) throw needPickup

  if (start.laneId !== laneId || start.actor !== lane.owner || raw.schema !== 1 || raw.changesReviewer !== false ||
      raw.opened !== "pickup" || raw.by !== "btrain-system" || raw.nonce ||
      active.opened !== "pickup" || active.requestId !== record.request?.id ||
      raw.requestId !== active.requestId || raw.head !== active.head || raw.head !== lane.reviewHead ||
      identity(active.reviewer) !== identity(actor) || identity(lane.reviewer) !== identity(actor) ||
      lane.status !== "needs-review" || typeof raw.deadline !== "string" ||
      !(Date.parse(raw.deadline) > nowMs)) {
    throw ended
  }

  const eligible = await manualPickupEligibility({ repoRoot, config, lane, laneId, events, actor, record, tip })
  if (!eligible || Date.parse(raw.deadline) !== startedAt + eligible.attemptMaxMs ||
      raw.lab !== resolveAgentLab(config, actor) || raw.tier !== eligible.tier || active.tier !== eligible.tier) throw ended

  return { attemptId: active.id, tier: active.tier, requestId: active.requestId, deadline: raw.deadline }
}

// The assigned request already owns the lane lock and records its attempt.
// Observation uses that same lifecycle; only the ordinary verdict path can
// change a handoff. No approval is derived from a successful process exit.
// The loop prints progress but drops the dispatch object. Save only the
// validated observation for pairing, never the runner transcript or patch.
async function saveObservation(initial, binding, result) {
  const dir = await mkdtemp(join(tmpdir(), "btrain-observation-"))
  try {
    const file = join(dir, "review.json")
    const { requestId, attemptId, reviewer, key, commandDigest } = initial
    const { base, head } = binding
    const { observed, review } = result
    await writeFile(file, JSON.stringify({
      version: 1, requestId, attemptId, reviewer, key, commandDigest, base, head, observed, review,
    }), { mode: 0o600, flag: "wx" })
    return file
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
}

async function observeAssigned({ repoRoot, config, laneId, binding, runner, agentName, attemptId,
  readLane, readEvents, underLock, lock, onEvent, signal, startedAt, report }) {
  const { runCursorObservation, supportsCursorObservation } = await import("./cursor-channel.mjs")
  if (!supportsCursorObservation(runner.command, runner.args)) return report()
  const project = join(resolveStateRoot(repoRoot), ".btrain", "project.toml")
  const snapshot = () => underLock(async () => {
    const lane = await readLane()
    const events = await readEvents()
    assertReviewerPublication(lane, events, laneId)
    const active = activeAttempt(foldReviewRecord(events))
    const attempt = events.findLast(e => e.type === "review-attempt")?.details
    if (process.env.BTRAIN_CURSOR_OBSERVE !== "1" || !await lock.stillHeld() ||
      lane.status !== "needs-review" || identity(lane.reviewer) !== identity(agentName) ||
      reviewerContext(lane, events, config, agentName)?.tier !== "other-lab" ||
      !listConfiguredAgents(config).some(name => identity(name) === identity(agentName)) ||
      active?.id !== attemptId || attempt?.attemptId !== attemptId || attempt.nonce !== lock.nonce ||
      identity(active.reviewer) !== identity(agentName) ||
      bindingFor(repoRoot, config, lane, events, laneId).key !== binding.key) return null
    if (!await matchesHead(repoRoot, binding)) return null
    return {
      capability: "cursor-result-v1", key: binding.key, reviewer: agentName,
      requestId: active.requestId, attemptId, active: true, eligible: true, status: lane.status,
      runner: basename(runner.command), deadline: Date.parse(attempt.deadline),
      project: digest(await readFile(project, "utf8")),
      updated: lane.lastUpdated, commandDigest: digest([runner.command, runner.args]),
      scope: [...lane.lockedFiles],
    }
  })
  const initial = await snapshot()
  if (!initial || !initial.scope.length || ![binding.base, binding.head].every(
    ref => typeof ref === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref))) {
    throw new Error("Cursor observation requires an active attempt with pinned commits and file scope.")
  }
  // Match the merge-base range used by the ordinary isolated Cursor reviewer.
  const diff = async flags => (await exec("git", ["--literal-pathspecs", "diff", "--no-ext-diff",
    "--no-textconv", "--no-color", "--no-renames", ...flags, binding.base + "..." + binding.head,
    "--", ...initial.scope], { cwd: repoRoot, maxBuffer: 10 * 1024 * 1024, signal })).stdout
  const paths = (await diff(["--name-only", "-z"])).split("\0").filter(Boolean)
  const patch = await diff([])
  await lock.setWorker("untracked")
  const result = await runCursorObservation({
    state: { ...initial, paths }, patch, command: runner.command, args: runner.args, signal,
    current: async () => {
      const latest = await snapshot()
      return latest && { ...latest, paths }
    },
  })
  if (result.observed === "report-only" && !signal.aborted && Date.now() < initial.deadline) return report()
  if (result.process?.cleanupFailed) onEvent("Cursor MCP cleanup failed for " + attemptId)
  const receiptPath = await saveObservation(initial, binding, result).catch(() => null)
  onEvent(receiptPath ? "Private Cursor observation: " + receiptPath
    : "Cursor observation receipt unavailable for " + attemptId)
  onEvent("Cursor observation " + attemptId + ": " + result.observed + " (no lane verdict)")
  return {
    status: result.process?.code === 0 ? "completed" : "failed",
    exitCode: result.process?.code ?? 1, startedAt, completedAt: new Date().toISOString(),
    stdout: result.report || "", stderr: result.process?.stderr || "", providerStderr: result.process?.stderr || "",
    providerEvents: "", streamedStdout: false, streamedStderr: false,
    observation: { attemptId, observed: result.observed, receiptPath },
  }
}

// A recorded assignment (including an authorized backup) is the only
// launchable selection here. Probing an outage does not assign a reviewer.
function selectedWorker({ policy, binding, lane, history, laneId, attemptId, agentName, tier, lock, now, resolveWorker, selection }) {
  const changed = new Error("The selected review worker changed before launch.")
  const record = foldReviewRecord(history)
  const active = activeAttempt(record)
  const request = record.request
  const events = eventsSinceLastClaim(history)
  const source = events.findLast(event => event.type === "review-request")
  if (!source || source.actor !== lane.owner || source.laneId !== laneId || source.details?.key !== binding.key) throw changed
  const start = events.findLast(event => event.type === "review-attempt")
  const details = start?.details
  if (active?.id !== attemptId || details?.attemptId !== attemptId || !lock.nonce || details.nonce !== lock.nonce ||
      start.actor !== lane.owner || start.laneId !== laneId || details.by !== "btrain-system" || details.opened !== "dispatch" ||
      active.tier !== tier || identity(active.reviewer) !== identity(agentName) ||
      !request?.id || request.id !== active.requestId || request.head !== active.head ||
      active.head !== (lane.reviewHead || "") || !(Date.parse(details.deadline) > now())) throw changed

  if (selection && Object.entries(selection).some(([key, value]) => details[key] !== value)) throw changed
  const context = reviewerContext(lane, history, policy, agentName)
  if (!context || context.tier !== tier || details.lab !== resolveAgentLab(policy, agentName)) throw changed
  const live = orderCandidates(policy, { owner: lane.owner, authorHistory: context.authors })
  const group = tier === "same-lab" ? "sameLab" : "otherLab"
  const name = live[group].find(candidate => identity(candidate) === identity(agentName))
  if (!name || !request[group].some(candidate => identity(candidate) === identity(name))) throw changed
  if (tier === "same-lab") {
    if (record.sameLabChangeRequests >= SAME_LAB_CHANGE_REQUEST_LIMIT) throw changed
    // Only this coordinator's successful locked publication supplies selection.
    // A retained reviewer may have no reviewer-changing event in this round.
    if (selection?.reason !== FALLBACK_REASONS.OTHER_LAB_UNAVAILABLE) {
      // The fold calls the ID "id". Match the original requestId against the
      // exact row 20 assignment still stamped on this lane before retrying.
      if (source.details.by !== "btrain-system" ||
          Object.entries(binding).some(([field, value]) => source.details[field] !== value)) throw changed
      requirePickupPermission({ config: policy, actor: name, authors: context.authors, laneId,
        events: history, request: source.details, assignedLane: lane })
    }
  }
  const worker = resolveWorker(name, policy)
  if (worker.type !== "cli" || (!worker.peerReview && !worker.reviewReport) || worker.command !== details.runner) throw changed
  return worker
}

export async function runAssignedReview({
  repoRoot, config, laneId, lane, agentName, runner, timeoutMs, lock, readLane, readEvents,
  underLock, append, publishAttempt, resolveWorker, launch, onEvent, now = Date.now, readPolicy = () => config,
}) {
  const events = await readEvents()
  assertReviewerPublication(lane, events, laneId)
  const binding = bindingFor(repoRoot, config, lane, events, laneId)
  const reviewer = reviewerContext(lane, events, config, agentName)
  if (!reviewer) throw new Error("A review attempt cannot run as a lane author.")
  const { tier } = reviewer
  const current = async () => {
    const latest = await readLane()
    return { ...latest, head: latest.reviewHead, branch: latest.headBranch }
  }
  const validate = async (latest, history) => {
    assertReviewerPublication(latest, history, laneId)
    const policy = await readPolicy()
    if (latest.status !== "needs-review" || latest.lastUpdated !== lane.lastUpdated || latest.prNumber !== lane.prNumber
      || identity(latest.reviewer) !== identity(agentName) || !await lock.stillHeld()
      || !policy || bindingFor(repoRoot, policy, latest, history, laneId).key !== binding.key) {
      throw new Error("The assigned peer review changed before dispatch.")
    }
    if (!runner.reviewReport) await checkHead(repoRoot, binding)
    return policy
  }
  const write = event => underLock(async () => {
    const latest = await current()
    const history = await readEvents()
    if (event.type === "review-attempt-ended") {
      // Always retire our own worker after a policy change. No new authority is granted.
      if (activeAttempt(foldReviewRecord(history))?.id !== event.details.attemptId) return
    } else {
      await validate(latest, history)
    }
    await append({ ...event, laneId })
  })
  const previous = eventsSinceLastClaim(events).findLast(e => e.type === "review-request")?.details
  if (previous?.key === binding.key) onEvent("Resuming review request " + previous.requestId + ". Matching checks will be verified before reuse.")
  const outcome = await runReviewRequest({
    assigned: { reviewer: agentName, tier, binding, reason: "assigned" },
    candidates: orderCandidates(config, { owner: lane.owner, authorHistory: reviewer.authors }),
    lock, now, maxAttempts: 1, readLane: current, readEvents, writeEvent: write,
    startAttempt: async details => {
      const deadline = new Date(Date.parse(details.startedAt) + timeoutMs).toISOString()
      if (details.changesReviewer || identity(details.reviewer) !== identity(agentName)) {
        throw new Error("An assigned review cannot dispatch a replacement reviewer.")
      }
      if (publishAttempt) return publishAttempt({ ...details, runner: runner.command, deadline }, validate)
      await write({ type: "review-attempt", actor: lane.owner, details: {
        ...details, schema: 1, by: "btrain-system", nonce: lock.nonce,
        lab: resolveAgentLab(config, agentName), runner: runner.command, deadline,
      } })
    },
    runAttempt: async ({ attemptId, signal, sameLab }) => {
      const worker = resolveWorker ? await underLock(async () => {
        const latest = await current()
        const history = await readEvents()
        const policy = await validate(latest, history)
        return selectedWorker({ policy, binding, lane: latest, history, laneId, attemptId, agentName, tier, lock, now, resolveWorker })
      }) : runner
      signal.throwIfAborted()
      const launchOpts = { worker, abortSignal: signal, sameLabReview: sameLab === true }
      const report = () => launch({ ...lane, attemptId, attemptNonce: lock.nonce }, launchOpts)
      if (tier === "other-lab" && worker.reviewReport && process.env.BTRAIN_CURSOR_OBSERVE === "1") {
        return { exit: observeAssigned({ repoRoot, config, laneId, binding, runner: worker, agentName, attemptId,
          readLane, readEvents, underLock, lock, onEvent, signal, report, startedAt: new Date(now()).toISOString() }) }
      }
      return { exit: report() }
    },
  })
  if (outcome.reason === ESCALATION_REASONS.SAME_LAB_LIMIT) throw new Error(sameLabWarning)
  if (!outcome.result) throw new Error("Review dispatch stopped: " + outcome.outcome)
  return outcome.result
}

// Spec 023 T027. A coordinator needs the handle immediately so it can
// supervise pickup and silence while the existing CLI runner owns the child.
export function launchCoordinatorWorker(executeLoopCliRunner, {
  repoRoot, laneId, config, lock, reviewer, worker, reviewState, signal, sameLab,
  timeoutMs, onEvent = () => {}, now = Date.now,
}) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted) abort()
  else signal.addEventListener("abort", abort, { once: true })
  const coordinator = { spawned: false, lastOutputAt: null, now }
  let stderr = ""
  const exit = (async () => {
    let result
    try {
      if (!reviewState?.attemptId || !lock?.nonce || reviewState.attemptNonce !== lock.nonce ||
          !worker.peerReview || worker.reviewReport || process.platform === "win32") {
        throw new Error("A tracked CLI review requires a bound peer worker and process group.")
      }
      result = await executeLoopCliRunner(reviewer, worker, {
        repoRoot, laneId, config, timeoutMs, onEvent, reviewState, reviewLock: lock,
        abortSignal: controller.signal, sameLabReview: sameLab, coordinator,
      })
    } catch (error) {
      if (coordinator.spawned) throw error
      return { status: "failed", error }
    } finally {
      signal.removeEventListener("abort", abort)
    }
    // A rejected exit keeps ownership uncertain. Do not clear a live group.
    await lock.setWorker("idle")
    stderr = result.providerStderr || ""
    return { ...result, lastOutputAt: coordinator.lastOutputAt }
  })()
  return {
    executable: basename(worker.command),
    exit,
    lastOutputAt: () => coordinator.lastOutputAt,
    tail: () => stderr,
    async finishVerdict() {
      // A streaming runner stops itself once the verdict command returns
      // (verdict-return.mjs). Abort only as a backstop after that window.
      const timer = setTimeout(abort, VERDICT_RETURN_GRACE_MS + 2000)
      try { await exit } finally { clearTimeout(timer) }
    },
  }
}

// Require a linear chain and one matching trailer per commit. Attribution
// never carries evidence or a verdict across a changed tip.
async function agentAdvance(repoRoot, binding, tip, agent) {
  if (!binding.branch || binding.branch === "HEAD" || !tip || !agent) return false
  const format = "%H%x00%P%x00%(trailers:key=Btrain-Agent,valueonly,separator=%x00)"
  const { stdout } = await exec("git", ["log", "--no-show-signature", "--format=" + format,
    binding.head + ".." + tip], { cwd: repoRoot })
  let expected = tip
  for (const line of stdout.trimEnd().split("\n")) {
    const fields = line.split("\0")
    if (fields.length !== 3 || fields[0] !== expected || identity(fields[2]) !== identity(agent)) return false
    expected = fields[1]
  }
  return expected === binding.head
}

// Spawn also reports ENOENT for a missing cwd or script interpreter. Only
// count absence when lookup can be reproduced and no candidate exists.
async function confirmMissingRunner(repoRoot, command) {
  const dirs = command.includes("/") ? [""] : process.env.PATH?.split(delimiter)
  if (!dirs || !await stat(repoRoot).then(info => info.isDirectory(), () => false)) return
  for (const dir of dirs) {
    try {
      await lstat(resolve(repoRoot, dir, command))
      return
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") return
    }
  }
  return false
}

// Launchers may fork a worker that inherits the output pipes. Stop the
// entire probe group on timeout or overflow, and verify exit before selection.
async function probeRunnerPresence(repoRoot, command, timeoutMs, solo) {
  if (process.platform === "win32") return
  const { probeArgs } = getRunnerEntry(basename(command))
  // Version checks need no provider credentials or writer session. Respect
  // the same deny list as a fresh review, including for other-lab probes.
  const { PATH, HOME, TMPDIR, LANG } = process.env
  const env = freshReviewParentEnv({ PATH, HOME, TMPDIR, LANG }, solo || {})
  if (!env.PATH && !command.includes("/")) return
  const child = spawn(command, probeArgs, {
    env,
    cwd: repoRoot, detached: true, stdio: ["ignore", "pipe", "pipe"],
  })
  let stopped = false
  let bytes = 0
  const stop = () => {
    if (stopped || !child.pid) return
    stopped = true
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if (error.code !== "ESRCH") child.kill("SIGKILL")
    }
    child.stdout.destroy()
    child.stderr.destroy()
  }
  const count = chunk => {
    bytes += chunk.length
    if (bytes > 64 * 1024) stop()
  }
  const timer = setTimeout(stop, timeoutMs)
  let failure
  const code = await new Promise(done => {
    child.once("error", error => { failure = error })
    child.once("close", done)
    for (const pipe of [child.stdout, child.stderr]) pipe.on("error", stop).on("data", count)
  })
  clearTimeout(timer)
  if (!child.pid && failure?.code === "ENOENT") return confirmMissingRunner(repoRoot, command)
  if (child.pid && !exited(-child.pid)) {
    stop()
    for (let n = 0; n < 50 && !exited(-child.pid); n++) await delay(20)
    if (!exited(-child.pid)) throw new Error("Runner presence check could not confirm process group exit.")
  }
  if (!stopped && !failure && code === 0) return true
}

// The host owns the dispatch lease. This adapter owns one foreground round,
// including request publication, but never acquires a second request lock.
export async function runCoordinatorReviewRound({
  repoRoot, config, laneId, handoffPath, lock, readLane, readEvents, readPolicy, underLock,
  append, updateHandoff, getConfiguredAgentNames, authorHistorySinceClaim, normalizeAgentName,
  probe, resolveWorker, launch, now = Date.now, sleep, onEvent, selectionDeadline = Infinity, retryUnavailable = false,
  readCancellationSignal,
}) {
  const changed = new Error("The coordinator review changed before dispatch.")
  const nonce = lock?.nonce
  if (!nonce || (probe !== undefined && typeof probe !== "function") || !sleep || process.env.BTRAIN_PEER_REVIEW === "1") throw changed
  const lane = { ...await readLane() }
  const events = await readEvents()
  const binding = bindingFor(repoRoot, config, lane, events, laneId)
  const limits = getReviewPolicy(config)
  if (!binding.head || limits.errors.length || pendingShutdown(events)) throw changed
  const prior = activeAttempt(foldReviewRecord(events))
  // Use the same history at selection and row 20. Include the outgoing
  // owner even when the host only records the incoming owner of an update.
  const authors = (history, latest) => new Set([
    ...authorHistorySinceClaim(history, latest), ...reviewAuthors(latest, history).map(identity),
  ])
  const candidatesFor = (policy, latest, history) =>
    orderCandidates(policy, { owner: latest.owner, authorHistory: [...authors(history, latest)] })
  const candidates = candidatesFor(config, lane, events)
  const requestOf = history => eventsSinceLastClaim(history).findLast(e => e.type === "review-request")
  // A prior round in this claim can have the very same head. Only an
  // explicit later transition supersedes its request, never policy drift.
  const roundOf = history => eventsSinceLastClaim(history).findLast(e =>
    e.after?.status === "needs-review" && e.before?.status !== "needs-review")
  const round = roundOf(events)
  const previous = requestOf(events)
  const superseded = previous && events.indexOf(previous) < events.indexOf(round)
  let requestId = superseded ? undefined : previous?.details?.requestId
  let published
  let expectedLastUpdated = lane.lastUpdated
  let retrying = false
  let retrySafe = false
  const validateRequest = async (latest, history) => {
    assertReviewerPublication(latest, history, laneId)
    const policy = await readPolicy()
    const source = requestOf(history)
    const request = source?.details
    if (!isDeepStrictEqual(roundOf(history), round)) throw changed
    if (!policy || latest.status !== "needs-review" || latest.prNumber !== lane.prNumber ||
        (!published && (lane.lastUpdated !== latest.lastUpdated || lane.reviewer !== latest.reviewer)) ||
        bindingFor(repoRoot, policy, latest, history, laneId).key !== binding.key ||
        !isDeepStrictEqual(candidatesFor(policy, latest, history), candidates) ||
        pendingShutdown(history)) throw changed
    if (!requestId) {
      if (!isDeepStrictEqual(source, previous) || (source && !superseded)) throw changed
    } else if (request?.requestId !== requestId || source.actor !== latest.owner || source.laneId !== laneId ||
        Object.entries(binding).some(([field, value]) => request[field] !== value) ||
        !isDeepStrictEqual(request.otherLab, candidates.otherLab) || !isDeepStrictEqual(request.sameLab, candidates.sameLab)) throw changed
    return policy
  }
  const validate = async (latest, history) => {
    const policy = await validateRequest(latest, history)
    await checkHead(repoRoot, binding)
    if (!await lock.stillHeld() || lock.nonce !== nonce) throw changed
    return { policy, binding }
  }
  if (prior) {
    // Never let the generic request loop time out a worker it did not start.
    // Only a bound current request can retire its previous generation.
    if (!requestId) throw changed
    const expected = eventsSinceLastClaim(events).findLast(e => e.type === "review-attempt")
    await underLock(async () => {
      const latest = await readLane()
      const history = await readEvents()
      const { policy } = await validate(latest, history)
      const active = activeAttempt(foldReviewRecord(history))
      const claim = eventsSinceLastClaim(history)
      const start = claim.findLast(e => e.type === "review-attempt")
      const raw = start?.details
      const context = reviewerContext(latest, history, policy, latest.reviewer)
      const file = requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId)
      if (!holdsDispatchLease(lock, file) || !isDeepStrictEqual(requestOf(history), previous) ||
          !active || !context || !isDeepStrictEqual(active, prior) || !isDeepStrictEqual(start, expected) ||
          start?.laneId !== laneId || start.actor !== latest.owner || raw?.schema !== 1 ||
          raw.by !== "btrain-system" || raw.attemptId !== active.id || raw.requestId !== requestId ||
          raw.head !== binding.head || raw.reviewer !== latest.reviewer || raw.tier !== context.tier ||
          raw.lab !== resolveAgentLab(policy, latest.reviewer) ||
          claim.filter(e => e.type === "review-attempt" && e.details?.attemptId === active.id).length !== 1) throw changed

      const manual = raw.opened === "pickup"
      if (manual) {
        if (raw.changesReviewer !== false || !expiredPickup(history, active, now()) ||
            Date.parse(raw.deadline) !== Date.parse(raw.startedAt) + limits.attemptMaxMs) throw changed
      } else if (raw.opened !== "dispatch" || !recoveredDispatch(lock, raw.nonce)) {
        throw changed
      }
      await append({ type: "review-attempt-ended", laneId, actor: latest.owner, details: {
        by: "btrain-system", requestId, attemptId: active.id,
        outcome: manual ? "stopped-at-max" : "unresponsive",
        detail: manual ? "attempt_max" : "dispatcher-lost",
      } })
    })
  } else if (requestId) {
    await validate(lane, events)
  } else {
    await underLock(async () => {
      const latest = await readLane()
      const history = await readEvents()
      await validate(latest, history)
      if (activeAttempt(foldReviewRecord(history))) throw changed
      const requestedAt = round?.recordedAt || new Date(now()).toISOString()
      if (!Number.isFinite(Date.parse(requestedAt))) throw changed
      requestId = randomUUID()
      await append({ type: "review-request", laneId, actor: latest.owner, details: {
        ...binding, requestId, requestedAt, by: "btrain-system",
        otherLab: candidates.otherLab, sameLab: candidates.sameLab,
      } })
    })
  }
  const current = async () => {
    const latest = await readLane()
    return { ...latest, head: latest.reviewHead, branch: latest.headBranch }
  }
  const checkDispatch = async (history, active, attemptId, quarantine = false, eventRequestId) => {
    const start = eventsSinceLastClaim(history).findLast(e =>
      e.type === "review-attempt" && e.details?.attemptId === attemptId)
    if (!published || attemptId !== published.attemptId || start?.laneId !== laneId ||
        start.details.nonce !== nonce || start.details.requestId !== requestId ||
        start.details.reviewer !== published.reviewer || start.details.by !== "btrain-system" ||
        (quarantine ? eventRequestId !== requestId : active?.id !== published.attemptId) ||
        !await lock.stillHeld() || lock.nonce !== nonce) throw changed
    return start
  }
  const validateMovedAttempt = async (latest, history, active, start) => {
    await validateRequest(latest, history)
    if (start.details.opened !== "dispatch" || latest.reviewer !== published.reviewer ||
        active.head !== binding.head || active.requestId !== requestId ||
        active.tier !== published.tier || start.actor !== latest.owner || start.details.head !== binding.head) throw changed
  }
  // Sample the named branch outside the handoff lock. Recheck a possible
  // owner advance under the lock, then again after the worker stops.
  const branchCheckMs = 15_000
  let nextBranchCheck = now() + branchCheckMs
  let ignoredTip
  let stoppingForAdvance = false
  const shouldStopForOwnerAdvance = async attempt => {
    if (!binding.branch || binding.branch === "HEAD" || now() < nextBranchCheck) return false
    nextBranchCheck = now() + branchCheckMs
    const tip = await branchTip(repoRoot, binding)
    if (!tip || tip === binding.head || tip === ignoredTip) return false
    if (!await agentAdvance(repoRoot, binding, tip, binding.owner)) {
      ignoredTip = tip
      return false
    }
    return underLock(async () => {
      const latest = await current()
      const history = await readEvents()
      const active = activeAttempt(foldReviewRecord(history))
      if (latest.status !== "needs-review" || active?.id !== attempt.id) return false
      const start = await checkDispatch(history, active, attempt.id)
      await validateMovedAttempt(latest, history, active, start)
      if (await branchTip(repoRoot, binding) !== tip) return false
      if (!await lock.stillHeld() || lock.nonce !== nonce) throw changed
      stoppingForAdvance = true
      return true
    })
  }
  const shouldStopForLateRecovery = readCancellationSignal && (async attempt => {
    if (attempt.tier !== "same-lab" || published?.attemptId !== attempt.id || lock.nonce !== nonce) return false
    return Boolean(await checkLateSource({
      repoRoot, laneId, lock, underLock, readPolicy, readLane, readEvents, readCancellationSignal,
    }, attempt))
  })
  let retained
  let replacementStopped = false
  let assignedFailure = false
  const writeEvent = event => underLock(async () => {
    const latest = await current()
    const history = await readEvents()
    const active = activeAttempt(foldReviewRecord(history))
    const quarantine = event.type === "review-escalation" && event.details.reason === ESCALATION_REASONS.STOP_UNCONFIRMED
    if (event.type === "review-attempt-ended" || quarantine) {
      // Supersession ends an attempt but does not prove its process stopped.
      const start = await checkDispatch(history, active, event.details.attemptId, quarantine, event.details.requestId)
      // Only a confirmed exit or a known failure before spawn can release a moved attempt.
      // The owner still has to pin the new head to open the next window.
      if (!quarantine) {
        const tip = await branchTip(repoRoot, binding)
        if (stoppingForAdvance || tip !== binding.head) {
          await validateMovedAttempt(latest, history, active, start)
        }
        if (stoppingForAdvance && tip === binding.head) {
          // The owner restored the pin during shutdown. The worker is gone,
          // but the original window still applies and no approval was given.
          if (await branchTip(repoRoot, binding) !== tip) throw changed
          event = { ...event, details: { ...event.details, outcome: "failed", detail: "branch-restored" } }
        } else if (tip !== binding.head) {
          const moved = new Error("The review head changed. Request review of the current revision.")
          if (event.details.detail === "exit-unavailable") throw moved
          const failedLaunch = launchError || event.details.detail === "launch-failed"
          const ownerAdvance = await agentAdvance(repoRoot, binding, tip, latest.owner)
          const reviewerFix = !failedLaunch && !ownerAdvance && published.tier === "other-lab" &&
            await agentAdvance(repoRoot, binding, tip, published.reviewer)
          if (!ownerAdvance && !reviewerFix) throw moved
          if (await branchTip(repoRoot, binding) !== tip) throw changed
          if (!await lock.stillHeld() || lock.nonce !== nonce) throw changed
          if (reviewerFix) {
            retained = { outcome: "fix-in-progress", attemptId: active.id }
            return
          }
          // A failure before spawn remains a failure, never a completed dispatch.
          if (!failedLaunch) {
            event = { ...event, details: { ...event.details, requestId, outcome: "superseded", detail: "new-head" } }
          }
        } else if (readCancellationSignal && active.tier === "same-lab" &&
                   event.details.outcome !== "superseded" && !launchError &&
                   !["launch-failed", "exit-unavailable"].includes(event.details.detail)) {
          // A confirmed worker exit can beat the cancellation poll. Check the
          // staged request one last time under the same lock as the end event.
          const signal = await readCancellationSignal(history)
          if (signal && holdsDispatchLease(lock, requestLockPath(join(resolveStateRoot(repoRoot), ".btrain", "reviews"), laneId))) {
            const ctx = await lateCancellationContext({
              repoRoot, laneId, readPolicy, readLane: async () => latest, readEvents: async () => history,
            })
            if (ctx && await confirmLateCancellation({ ...ctx, signal, replacement: active })) {
              event = { ...event, details: { ...event.details, outcome: "superseded",
                detail: FALLBACK_REASONS.OTHER_LAB_RECOVERED } }
            }
          }
        }
      }
    } else {
      await validate(latest, history)
      if (active || event.type !== "review-escalation" || event.details.requestId !== requestId) throw changed
    }
    if (!await lock.stillHeld() || lock.nonce !== nonce) throw changed
    await append({ ...event, laneId })
    if (event.type === "review-attempt-ended" && event.details.outcome === "superseded" &&
        event.details.detail === FALLBACK_REASONS.OTHER_LAB_RECOVERED) replacementStopped = true
    if (event.details.unchecked?.length) {
      onEvent?.("could not check reviewer availability: " + event.details.unchecked.join(", ") + ". " +
        "btrain neither selects an unchecked reviewer nor counts it as unavailable, so a fallback that needs that proof stays closed. " +
        "The owner can assign that reviewer directly, or a human can choose another.")
    }
    if (event.type === "review-attempt-ended" &&
        ["failed", "tool_unavailable", "policy_blocked"].includes(event.details.outcome) &&
        !["launch-failed", "exit-unavailable", "branch-restored"].includes(event.details.detail)) {
      await validate(latest, history)
      assignedFailure = published.reviewer === lane.reviewer
      // Only classified unavailability opens the foreground retry loop.
      // A plain crash on the first dispatch remains a failed dispatch.
      retrying ||= retryUnavailable && !lane.prNumber && event.details.outcome === "tool_unavailable"
      retrySafe = retrying && !launchError
    }
  })
  let handle
  let launchError
  // A report or notification is not a failed independent verdict attempt.
  const probed = new Map()
  const probeCandidate = async name => {
    const policy = await readPolicy()
    const command = verdictCommand(resolveWorker, name, policy)
    if (!command) return
    probed.set(name, command)
    if (probe) return probe(name)
    // The resolver already separated the executable from the review arguments.
    // Keep paths with spaces intact and never pass the review prompt to a probe.
    const remaining = selectionDeadline - now()
    if (remaining <= 0) return
    return probeRunnerPresence(repoRoot, command, Math.min(5000, remaining), policy.solo)
  }
  // The writer holds the handoff lock from the status change until its event
  // is logged. Wait for it, or the loop cannot tell that its own reviewer gave
  // the verdict and stops it halfway. A writer that died holding the lock
  // never releases it, so keep the status already read.
  const publishedLane = async () => {
    const latest = await current()
    return latest.status === "needs-review" ? latest : underLock(current).catch(() => latest)
  }
  const outcome = await runReviewRequest({
    binding, candidates, policy: limits, extraSignals: limits.signals, lock, now, sleep, probe: probeCandidate,
    selectionDeadline,
    continueAfterExit: exit => {
      if (!retrySafe || retained || !exit || exit.error || exit.aborted) return false
      // The provider chain owns authenticated outage evidence for the assigned
      // worker. Never replace those channels with a later worker’s result.
      return !assignedFailure || !classifyProviderQuota({ ...exit, executable: basename(published.runner) })
    },
    readLane: publishedLane, readEvents, writeEvent, shouldStopForOwnerAdvance, shouldStopForLateRecovery,
    startAttempt: async details => {
      assignedFailure = false
      retrySafe = false
      const worker = resolveWorker(details.reviewer, config)
      const checkSelection = async (latest, history) => {
        const checked = await validate(latest, history)
        if (now() >= selectionDeadline || latest.reviewer !== (published?.reviewer ?? lane.reviewer)) throw changed
        for (const [name, command] of probed) {
          if (verdictCommand(resolveWorker, name, checked.policy) !== command) throw changed
        }
        const live = resolveWorker(details.reviewer, checked.policy)
        const group = details.tier === "other-lab" ? candidates.otherLab : candidates.sameLab
        if (!group.includes(details.reviewer) || !live.command || live.command !== worker.command ||
            live.type !== "cli" || !live.peerReview || live.reviewReport) throw changed
        if (details.tier === "same-lab" && details.reason !== FALLBACK_REASONS.OTHER_LAB_UNAVAILABLE) {
          requirePickupPermission({ config: checked.policy, actor: details.reviewer, authors: [...authors(history, latest)],
            laneId, events: history, request: requestOf(history).details })
        }
        return checked
      }
      const result = await writeReviewDispatchAttempt({
        repoRoot, config, laneId, handoffPath, lock, details, runner: worker.command, expectedLastUpdated,
      }, { updateHandoff, readEvents, validate: checkSelection, getConfiguredAgentNames, authorHistorySinceClaim: authors, normalizeAgentName })
      if (result.ok) published = { ...details, runner: worker.command }
      return result
    },
    runAttempt: async args => {
      let context
      try {
        context = await underLock(async () => {
          const latest = await current()
          const history = await readEvents()
          const { policy } = await validate(latest, history)
          if (latest.reviewer !== args.reviewer || published?.attemptId !== args.attemptId) throw changed
          const selected = selectedWorker({ policy, binding, lane: latest, history, laneId, attemptId: args.attemptId,
            agentName: args.reviewer, tier: args.tier, lock, now, resolveWorker, selection: published })
          if (selected.command !== published.runner || !selected.peerReview || selected.reviewReport) throw changed
          const start = history.findLast(e => e.type === "review-attempt").details
          expectedLastUpdated = latest.lastUpdated
          const timeoutMs = Math.min(Date.parse(start.deadline), selectionDeadline) - now()
          if (!(timeoutMs > 0)) throw changed
          return {
            worker: selected, config: policy, timeoutMs,
            reviewState: { ...latest, attemptId: args.attemptId, attemptNonce: nonce },
          }
        })
        args.signal.throwIfAborted()
      } catch (error) {
        // No child exists yet. Only a failure after entering launch can
        // require the coordinator to quarantine an unconfirmed process.
        launchError = error
        return { exit: Promise.resolve({ status: "failed", error }) }
      }
      handle = await launch({ ...args, ...context, repoRoot, laneId, lock, now, onEvent, attemptNonce: nonce })
      return handle
    },
  })
  if (outcome.outcome === "verdict") await handle?.finishVerdict?.()
  if (launchError) throw launchError
  if (replacementStopped && outcome.outcome === "same-lab-ended") return { ...outcome, replacementStopped }
  if (retrySafe && outcome.outcome === "escalation") return { ...outcome, exhaustedRetries: true }
  if (assignedFailure && !retained && ["attempts-done", "same-lab-ended"].includes(outcome.outcome)) {
    return { ...outcome, assignedFailure }
  }
  return retained || outcome
}
