// Spec 023 T024. Only updateHandoff acquires the packet lock.
import { applyTransition, TransitionRejection } from "../transitions.mjs"
import { checkReviewerLab, resolveAgentLab } from "./labs.mjs"
import { getReviewPolicy } from "./review-config.mjs"
import { ESCALATION_REASONS } from "./request.mjs"
import { activeAttempt, foldReviewRecord } from "./record.mjs"

export const REVIEW_SYSTEM_ACTOR = "btrain-system"

export function isReviewerChange(event) {
  return event.type === "review-attempt" && event.details?.changesReviewer === true
    && event.details.by === REVIEW_SYSTEM_ACTOR && Boolean(event.actor)
    && event.before?.owner === event.actor && event.after?.owner === event.actor
    && event.before.reviewer !== event.after.reviewer
    && event.after.reviewer === event.details.reviewer
}

class ReviewAttemptRefused extends Error {
  constructor() {
    super(ESCALATION_REASONS.REASSIGNMENT_REFUSED)
    this.name = "ReviewAttemptRefused"
  }
}

export function buildReviewAttemptPrecondition({
  details, validate, expectedLastUpdated, config, readEvents, lock,
  getConfiguredAgentNames, authorHistorySinceClaim, normalizeAgentName,
}) {
  const key = name => normalizeAgentName(name).toLowerCase()
  return async ({ existingCurrent: lane, updates }) => {
    if (lane.status !== "needs-review" || updates.owner !== undefined || updates.status !== undefined
      || (expectedLastUpdated !== undefined && lane.lastUpdated !== expectedLastUpdated)) {
      throw new ReviewAttemptRefused()
    }
    const events = await readEvents()
    // The coordinator also verifies the claim, policy, branch tip and scope.
    if (validate) await validate(lane, events)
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
    if (!changes) return
    // Legacy headless requests can retain the recorded reviewer only.
    if (!head) throw new ReviewAttemptRefused()
    const authors = authorHistorySinceClaim(events, lane)
    const lab = checkReviewerLab(config, {
      owner: lane.owner, authorHistory: [...authors], reviewer: details.reviewer, configuredAgents,
    })
    try {
      const { row } = applyTransition(lane, "handoff update --reassign", {
        to: lane.status, actor: REVIEW_SYSTEM_ACTOR, systemEvent: true, ownerChanged: false,
        reviewerIsPriorAuthor: authors.has(next), distinctReviewer: key(lane.owner) !== next,
        prLinked: Boolean(lane.prNumber), reviewerLabAllowed: lab.allowed,
      })
      if (row.id !== "20") throw new ReviewAttemptRefused()
    } catch (error) {
      if (error instanceof TransitionRejection) throw new ReviewAttemptRefused()
      throw error
    }
  }
}

export async function writeReviewDispatchAttempt({
  repoRoot, config, laneId = "", handoffPath, lock, expectedLastUpdated, details,
}, { updateHandoff, ...checks }) {
  const refused = { ok: false, reason: ESCALATION_REASONS.REASSIGNMENT_REFUSED }
  if (lock && !await lock.stillHeld()) return refused
  const changesReviewer = details.changesReviewer === true
  const updates = changesReviewer
    ? { reviewer: details.reviewer, lastUpdated: REVIEW_SYSTEM_ACTOR + " " + details.startedAt }
    : {}
  const precondition = buildReviewAttemptPrecondition({
    ...checks, details, config, lock, expectedLastUpdated,
  })
  const deadline = details.deadline ?? new Date(
    Date.parse(details.startedAt) + getReviewPolicy(config).attemptMaxMs,
  ).toISOString()
  try {
    await updateHandoff(repoRoot, updates, {
      config, laneId, overrideHandoffPath: handoffPath, expectedUpdate: expectedLastUpdated,
      precondition, eventType: "review-attempt",
      eventDetails: {
        ...details, schema: 1, by: REVIEW_SYSTEM_ACTOR, opened: "dispatch", changesReviewer,
        lab: resolveAgentLab(config, details.reviewer), deadline, nonce: lock?.nonce,
      },
    })
    return { ok: true }
  } catch (error) {
    if (error instanceof ReviewAttemptRefused) return refused
    throw error
  }
}
