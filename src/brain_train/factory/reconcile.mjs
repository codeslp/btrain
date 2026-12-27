// Spec 029 FR-010-FR-012, FR-022-FR-025: what the factory does next.
//
// These functions only decide. They read plain data and a clock, so every rule
// can be tested without a process. The tick observes and acts.

import { pathsOverlap } from "./charter.mjs"
import { FAILURES, hasPlace, stuck } from "./ledger.mjs"
import { fixProblem } from "./problems.mjs"
import { chooseReviewer, isAvailable, providerOfAgent } from "./providers.mjs"

const MINUTE = 60_000
export const STALL_MS = 20 * MINUTE
// Time for a wrapper to save its work after it was asked to stop.
const STOP_WAIT_MS = 5 * MINUTE
// A wrapper that never claimed its job in this time cannot start here.
export const UNCLAIMED_MS = 15 * MINUTE
const SPARE_MS = 20 * MINUTE
const MAX_DEBT_TRIES = 2
const MAX_DEBT_ATTEMPTS = 8
// Waiting is free, but a feature that always ends this way would use quota for ever.
const MAX_WAITS = { quota: 20 }
const OTHER_WAITS = 6
const RETRIES = { crashed: 2, stalled: 2, overtime: 2, denied: 1, "no-pickup": 1 }
// Finish what is nearly done before starting something new.
const ORDER = ["finishing", "reviewing", "checking", "fixing", "building", "queued"]

/** The longest that a wrapper can need. Its own limits are shorter. */
export function jobLimit(kind, repo, { proof = false } = {}) {
  if (["review", "debt"].includes(kind)) return 50 * MINUTE + SPARE_MS
  const commands = repo.setup.length + (["check", "hidden"].includes(kind) ? repo.checks.length + 5 : 1)
  // A fix for a found problem runs setup and the checks once more, without the fix.
  return commands * (proof && kind === "check" ? 2 : 1) * 60 * MINUTE + SPARE_MS
}

/**
 * What to do with one open job, or "". `seen.claim` is "none", "alive" or
 * "dead". `seen.progressAt` is when its work last changed.
 */
export function judgeJob(job, seen, { now, limitMs, ended = false }) {
  if (seen.result) return "record"
  const age = now - Date.parse(job.plannedAt)
  // Starting it again is safe, because only one wrapper can claim a job.
  if (seen.claim === "none") return ended || age > UNCLAIMED_MS ? "abandon" : "start"
  if (seen.claim === "dead") return "lost"
  if (seen.stopAskedAt) return now - seen.stopAskedAt > STOP_WAIT_MS ? "kill" : ""
  if (age > limitMs) return "kill"
  // A long test suite can be quiet, so checks use only their time limit. A
  // review has btrain's own progress rules.
  return ["build", "fix"].includes(job.kind) && now - seen.progressAt > STALL_MS ? "stop" : ""
}

const park = (feature, reason, question, tried, suggestedDefault) =>
  ({ type: "feature-parked", feature: feature.id, reason, question, tried, suggestedDefault })

/** Why this feature needs the owner or another lab, as an event, or null. */
function needsOwner(feature, { limits, results }) {
  const last = feature.lastFailure
  const result = results[last?.job] ?? {}
  if (last?.failure === "question") {
    const { otherLab, ...asked } = result.question ?? {}
    if (otherLab && !feature.otherLab) return { type: "other-lab-needed", feature: feature.id }
    const text = (key, other) => String(asked[key] ?? "").trim() || other
    return park(feature, otherLab ? "other-lab" : "question", text("question", last.evidence.trim() || "The builder needs an answer."), text("tried", "Nothing was recorded."), text("suggestedDefault", "Reject the feature."))
  }
  if (last && FAILURES[last.failure].free && feature.interrupted >= (MAX_WAITS[last.failure] ?? OTHER_WAITS)) {
    return park(feature, last.failure, `This step was interrupted ${feature.interrupted} times, although the provider worked in between. ${last.evidence} Should it be tried again?`,
      `Read jobs/${last.job} in the run folder.`, "Fix the cause, then continue.")
  }
  if (last && !FAILURES[last.failure].free && feature.retries > RETRIES[last.failure]) {
    const place = `Read jobs/${last.job} in the run folder.`
    if (last.failure === "denied") {
      return park(feature, "denied", `The work needs something that the charter does not allow: ${last.evidence} May it?`,
        "The builder was told and tried once more.", "Reject the feature, or do this step yourself and continue.")
    }
    return park(feature, last.failure, `This step failed ${feature.retries} times. ${last.evidence} Should it be tried again?`, place, "Fix the cause, then continue.")
  }
  if (feature.state === "finishing" && feature.hidden?.head === feature.head && !feature.hidden.passed) {
    return park(feature, "hidden", `These behaviors still do not work: ${feature.hidden.behaviors.join("; ")}. Should the work continue?`, "One fix.", "Continue with an answer that explains the behavior, or reject.")
  }
  const why = feature.state === "fixing" && !feature.recheck ? stuck(feature, limits) : ""
  if (why) {
    const asked = feature.verdict?.head === feature.head ? `${feature.verdict.reviewer} still asks for changes` : "The checks still fail"
    return park(feature, "no-progress", `${asked}. ${why} Should the work continue?`,
      `${feature.fixRounds} fix rounds.`, "Read the last review or check, then continue with an answer or reject.")
  }
  return null
}

/** False when every feature waits for the owner or is decided. */
export const hasWork = (state) => Object.values(state.features).some((feature) => ORDER.includes(feature.state))

const hasFinding = (state, { id }) => state.debt.some((entry) => entry.feature === id && entry.decision === "changes-requested" && !entry.handled)

/** FR-019: the oldest same-lab approval that another lab can check now, or null. */
function nextDebt({ state, configs, record, skip, now }) {
  if (!hasPlace(state, "debt")) return null
  for (const debt of state.debt) {
    const feature = state.features[debt.feature]
    const running = debt.job && !state.jobs[debt.job].endedAt
    if (debt.paidBy || running || skip.has(feature.id) || debt.tries >= MAX_DEBT_TRIES || feature.state === "rejected") continue
    const choice = chooseReviewer(configs[feature.repo], record, { owner: feature.builder, sameLabAllowed: false, now })
    if (!choice) continue
    const attempt = Object.values(state.jobs).filter((job) => job.kind === "debt" && job.feature === feature.id && job.head === debt.head).length + 1
    if (attempt > MAX_DEBT_ATTEMPTS) continue
    return { type: "job-planned", job: `${feature.id}-s${debt.slice}-debt-${attempt}-${debt.head.slice(0, 12)}`, kind: "debt", feature: feature.id, slice: debt.slice, attempt, head: debt.head, ...choice }
  }
  return null
}

/** FR-057: the next found problem that the charter lets the factory fix, or null. */
function nextFix({ state, ownerLocks, skip }) {
  const problem = state.problems.find((entry) => !fixProblem(state, entry) && !skip.has(entry.feature) &&
    ownerLocks[entry.repo]?.every((lock) => lock !== "" && !entry.files.some((file) => pathsOverlap(file, lock))))
  return problem ? { type: "fix-added", feature: problem.feature, problem: problem.id } : null
}

/** The first commit for a queued feature, or the reason that it must wait. */
function firstHead(feature, state, heads) {
  if (!feature.dependsOn.length) return { head: heads[feature.repo] }
  const waits = feature.dependsOn.filter((id) => state.features[id].state !== "accepted")
  if (waits.length) return { wait: `waits for you to accept ${waits.join(", ")}` }
  const [only, ...more] = feature.dependsOn.map((id) => state.features[id])
  // The factory has only its own version of the accepted work.
  if (more.length || only.repo !== feature.repo || only.decision !== "accepted") return { wait: "builds on work that you changed or combined. Start it in a new run" }
  return { head: only.head }
}

/**
 * The next event to record, or null, and why each other feature waits.
 * `ownerLocks[repo]` lists the paths that the owner's sessions hold, or is null
 * when it cannot be read. `results` holds the result of each feature's last
 * failed job. `skip` holds features whose last event was refused.
 */
export function nextStep({ state, configs, record, heads, ownerLocks, results, combining = false, skip = new Set(), now }) {
  const waits = {}
  const repair = Object.values(state.features).find((feature) => feature.state === "ready" && !skip.has(feature.id) && hasFinding(state, feature))
  if (repair) return { event: { type: "repair-started", feature: repair.id }, waits }
  const features = Object.values(state.features).filter((feature) => !feature.job && !skip.has(feature.id) && ORDER.includes(feature.state))
  // Findings never end the work, so a feature with many rounds lets the others go first.
  const isLong = ({ fixRounds }) => fixRounds >= state.limits.fix_rounds
  features.sort((left, right) => isLong(left) - isLong(right) || ORDER.indexOf(left.state) - ORDER.indexOf(right.state))
  for (const feature of features) {
    const wait = (reason) => { waits[feature.id] = reason }
    const question = needsOwner(feature, { limits: state.limits, results })
    if (question) return { event: question, waits }
    // During a slice, the finding waits until that slice is approved.
    if (feature.state === "finishing" && hasFinding(state, feature)) return { event: { type: "repair-started", feature: feature.id }, waits }
    const checked = feature.hidden?.head === feature.head
    if (feature.state === "finishing" && (!feature.hasHidden || feature.slice < feature.slices || checked)) {
      return { event: { type: "feature-ready", feature: feature.id, head: feature.head }, waits }
    }

    const kind = { finishing: "hidden", reviewing: "review", checking: "check", fixing: feature.recheck ? "check" : "fix", building: "build", queued: "build" }[feature.state]
    let { head } = feature
    if (feature.state === "queued") {
      const first = firstHead(feature, state, heads)
      if (first.wait) { wait(first.wait); continue }
      const locks = ownerLocks[feature.repo]
      const held = locks?.find((lock) => lock === "" || feature.files.some((file) => pathsOverlap(file, lock)))
      if (!locks || held !== undefined) { wait(locks ? `another session holds ${held || "every file"}` : "the project's locks cannot be read"); continue }
      head = first.head
    }
    const config = configs[feature.repo]
    let extra = {}
    if (kind === "review") {
      const open = Object.values(state.jobs).some((job) => !job.endedAt && job.kind === "review" && state.features[job.feature].repo === feature.repo)
      if (open) { wait("another review is running in this project"); continue }
      extra = chooseReviewer(config, record, { owner: feature.builder, sameLabAllowed: !feature.otherLab && state.permissions.includes("allow.same_lab_review"), now })
      if (!extra) { wait(feature.otherLab ? "waits for a reviewer from another lab" : "no permitted reviewer is available"); continue }
    } else if (["build", "fix"].includes(kind) && !isAvailable(record, providerOfAgent(config, feature.builder))) {
      wait(`${providerOfAgent(config, feature.builder)} is out`)
      continue
    }
    if (!hasPlace(state, kind) || (combining && ["check", "hidden"].includes(kind))) { wait("every place is in use"); continue }
    const attempt = Object.values(state.jobs).filter((job) => job.feature === feature.id && job.slice === feature.slice && job.kind === kind).length + 1
    const job = `${feature.id}-s${feature.slice}-${kind}-${attempt}-${head.slice(0, 12)}`
    return { event: { type: "job-planned", job, kind, feature: feature.id, slice: feature.slice, attempt, head, ...extra }, waits }
  }
  return { event: nextFix({ state, ownerLocks, skip }) ?? nextDebt({ state, configs, record, skip, now }), waits }
}
