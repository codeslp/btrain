// Spec 023 T024. Only updateHandoff acquires the packet lock.
import { isDeepStrictEqual } from "node:util"
import { applyTransition, TransitionRejection } from "../transitions.mjs"
import { checkReviewerLab, orderCandidates, resolveAgentLab } from "./labs.mjs"
import { getReviewPolicy } from "./review-config.mjs"
import { checkPendingFallback, ESCALATION_REASONS, FALLBACK_REASONS, pendingShutdown } from "./request.mjs"
import { lateRecoveryVerdictMatches } from "./late.mjs"
import { activeAttempt, eventsSinceLastClaim, foldReviewRecord } from "./record.mjs"

export const REVIEW_SYSTEM_ACTOR = "btrain-system"

export function isReviewerChange(event) {
  return event.type === "review-attempt" && event.details?.changesReviewer === true
    && event.details.by === REVIEW_SYSTEM_ACTOR && Boolean(event.actor)
    && event.before?.owner === event.actor && event.after?.owner === event.actor
    && event.before.reviewer !== event.after.reviewer
    && event.after.reviewer === event.details.reviewer
}

// Only a system reviewer change sets this marker. A later worker exit does
// not undo the assignment, so publication and active-attempt checks differ.
const stampPrefix = REVIEW_SYSTEM_ACTOR + " review="

function validStampInputs(details) {
  return typeof details.attemptId === "string" && Boolean(details.attemptId.trim())
    && typeof details.startedAt === "string" && Number.isFinite(Date.parse(details.startedAt))
    && new Date(details.startedAt).toISOString() === details.startedAt
}

function reviewerStamp(details) {
  return stampPrefix + encodeURIComponent(details.attemptId) + " " + details.startedAt
}

function hasReviewerStamp(lane) {
  return lane?.status === "needs-review" && typeof lane.lastUpdated === "string" && lane.lastUpdated.startsWith(stampPrefix)
}

export function assertReviewerPublication(lane, events, laneId) {
  if (!hasReviewerStamp(lane)) return
  const history = eventsSinceLastClaim(events)
  const index = history.findLastIndex(event => event.type === "review-attempt" && event.details?.changesReviewer)
  const change = history[index]
  const request = history.slice(0, index).findLast(event => event.type === "review-request")
  if (!change || !isReviewerChange(change) || change.laneId !== laneId || change.actor !== lane.owner ||
      request?.laneId !== laneId || request?.actor !== lane.owner || request?.details?.requestId !== change.details.requestId ||
      request?.details?.head !== lane.reviewHead || change.before.reviewer !== change.details.previousReviewer ||
      change.after.status !== "needs-review" || change.after.reviewHead !== lane.reviewHead ||
      change.details.opened !== "dispatch" || !validStampInputs(change.details) || !change.details.requestId ||
      change.details.head !== lane.reviewHead || change.after.reviewer !== lane.reviewer ||
      change.after.lastUpdated !== lane.lastUpdated || reviewerStamp(change.details) !== lane.lastUpdated) {
    throw new Error("Reviewer assignment publication is incomplete. Stop review and have the owner enter repair-needed with reason state-conflict.")
  }
  return change
}

// This does not authorize a repair. It leaves the existing row 13 gate
// intact and prevents routine metadata writes from erasing an orphan stamp.
export async function checkReviewerWrite(lane, updates, laneId, readEvents) {
  if (!hasReviewerStamp(lane) || updates.status === "repair-needed") return
  assertReviewerPublication(lane, await readEvents(), laneId)
}

class ReviewAttemptRefused extends Error {
  constructor() {
    super(ESCALATION_REASONS.REASSIGNMENT_REFUSED)
    this.name = "ReviewAttemptRefused"
  }
}

export function buildReviewAttemptPrecondition({
  details, validate, expectedLastUpdated, laneId, config, readEvents, lock,
  getConfiguredAgentNames, authorHistorySinceClaim, normalizeAgentName,
}) {
  const key = name => normalizeAgentName(name).toLowerCase()
  return async ({ existingCurrent: lane, updates }) => {
    if (lane.status !== "needs-review" || updates.owner !== undefined || updates.status !== undefined
      || (expectedLastUpdated !== undefined && lane.lastUpdated !== expectedLastUpdated)) {
      throw new ReviewAttemptRefused()
    }
    const events = await readEvents()
    assertReviewerPublication(lane, events, laneId)
    // The coordinator also verifies the claim, policy, branch tip and scope.
    const validated = await validate?.(lane, events)
    const record = foldReviewRecord(events, { status: lane.status })
    const request = events.findLast(event => event.type === "review-request")
    const head = lane.reviewHead || ""
    if (!record.request?.id || record.request.id !== details.requestId || activeAttempt(record)
      || !lane.owner || request?.actor !== lane.owner
      || record.request.head !== head || details.head !== head
      || (lock && !await lock.stillHeld())) throw new ReviewAttemptRefused()

    const current = key(lane.reviewer)
    const next = key(details.reviewer)
    const changes = details.changesReviewer === true
    const configuredAgents = getConfiguredAgentNames(config)
    if (!next || !configuredAgents.some(name => key(name) === next)
      || changes !== (next !== current)
      || (details.previousReviewer !== undefined && key(details.previousReviewer) !== current)
      || (changes ? key(updates.reviewer) !== next : updates.reviewer !== undefined)) {
      throw new ReviewAttemptRefused()
    }
    const fallback = details.reason === FALLBACK_REASONS.OTHER_LAB_UNAVAILABLE
    const recovered = details.recoveredFrom !== undefined
    if (recovered && details.reason !== FALLBACK_REASONS.OTHER_LAB_RECOVERED) throw new ReviewAttemptRefused()
    if (!changes && !fallback && !recovered) return
    // Legacy headless requests can retain the recorded reviewer only.
    if (!head || (details.previousReviewer !== undefined && details.previousReviewer !== lane.reviewer)
      || (laneId !== undefined && request.laneId !== laneId)) throw new ReviewAttemptRefused()
    const authors = authorHistorySinceClaim(events, lane)
    if (fallback || recovered) {
      const policy = validated?.policy
      if (!policy || !isDeepStrictEqual(policy.agents, config.agents) || !isDeepStrictEqual(policy.review, config.review)
        || validated.binding?.laneId !== laneId || validated.binding?.owner !== lane.owner
        || validated.binding?.head !== head || validated.binding?.branch !== request.details.branch
        || lane.prNumber || pendingShutdown(events)) throw new ReviewAttemptRefused()
      if (recovered) {
        const confirmed = validated.recovery
        const history = eventsSinceLastClaim(events)
        if (details.tier !== "other-lab" || !details.recoveredFrom || !details.boundVerdict || !lock?.nonce ||
            confirmed?.sourceAttemptId !== details.recoveredFrom || confirmed.requestId !== details.requestId ||
            confirmed?.verdict !== details.boundVerdict ||
            key(confirmed.reviewer) !== next || confirmed.head !== head ||
            !lateRecoveryVerdictMatches(history, details.recoveredFrom, details.boundVerdict) ||
            history.some(event => event.type === "review-attempt" && event.details?.nonce === lock.nonce)) {
          throw new ReviewAttemptRefused()
        }
      } else if (details.tier !== "same-lab" || !checkPendingFallback(details, {
        lock, record, request: request.details, binding: validated.binding,
        policy: getReviewPolicy(policy),
        candidates: orderCandidates(policy, { owner: lane.owner, authorHistory: [...authors] }),
      })) throw new ReviewAttemptRefused()
      if (!changes && fallback) return
    }
    const lab = checkReviewerLab(config, {
      owner: lane.owner, authorHistory: [...authors], reviewer: details.reviewer, configuredAgents,
    })
    // A recovery must still name an eligible independent peer. Only a
    // reviewer change needs the row 20 transition.
    if (recovered && !lab.otherLab.some(name => key(name) === next)) throw new ReviewAttemptRefused()
    if (!changes) return
    try {
      const { row } = applyTransition(lane, "handoff update --reassign", {
        to: lane.status, actor: REVIEW_SYSTEM_ACTOR, systemEvent: true, ownerChanged: false,
        reviewerIsPriorAuthor: authors.has(next), distinctReviewer: key(lane.owner) !== next,
        prLinked: Boolean(lane.prNumber), reviewerLabAllowed: lab.allowed || fallback,
      })
      if (row.id !== "20") throw new ReviewAttemptRefused()
    } catch (error) {
      if (error instanceof TransitionRejection) throw new ReviewAttemptRefused()
      throw error
    }
  }
}

export async function writeReviewDispatchAttempt({
  repoRoot, config, laneId = "", handoffPath, lock, expectedLastUpdated, details, runner,
}, { updateHandoff, ...checks }) {
  const refused = { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED }
  if (lock && !await lock.stillHeld()) return refused
  const changesReviewer = details.changesReviewer === true
  if (changesReviewer && (!validStampInputs(details) || !details.previousReviewer)) return refused
  const updates = changesReviewer
    ? { reviewer: details.reviewer, lastUpdated: reviewerStamp(details) }
    : {}
  const precondition = buildReviewAttemptPrecondition({
    ...checks, details, laneId, config, lock, expectedLastUpdated,
  })
  const deadline = details.deadline ?? new Date(
    Date.parse(details.startedAt) + getReviewPolicy(config).attemptMaxMs,
  ).toISOString()
  try {
    await updateHandoff(repoRoot, updates, {
      config, laneId, overrideHandoffPath: handoffPath, expectedUpdate: expectedLastUpdated,
      precondition, eventType: "review-attempt",
      eventDetails: {
        ...details, ...(runner ? { runner } : {}), schema: 1, by: REVIEW_SYSTEM_ACTOR, opened: "dispatch", changesReviewer,
        lab: resolveAgentLab(config, details.reviewer), deadline, nonce: lock?.nonce,
      },
    })
    return { ok: true }
  } catch (error) {
    if (error instanceof ReviewAttemptRefused) return refused
    throw error
  }
}
