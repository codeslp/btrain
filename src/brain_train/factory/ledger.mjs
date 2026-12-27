// Spec 029: the history of one run. `events.jsonl` is the only saved state.
// Everything else is computed from it, so a crash can lose at most one write
// that was never acknowledged.
//
// An event that would break a rule is refused before it is written. The rules
// live here, not in the scheduler, so no caller can skip them.

import fs from "node:fs/promises"
import path from "node:path"
import { withFileLock } from "../core.mjs"
import { grantedPermissions } from "./charter.mjs"
import { fixProblem, fixSpec, recordProblems } from "./problems.mjs"

/** Every reason a job can fail. `free` ones wait without using a retry (FR-024). */
export const FAILURES = Object.freeze({
  quota: { free: true }, connection: { free: true }, auth: { free: true }, missing: { free: true }, model: { free: true }, billing: { free: true }, question: { free: true },
  crashed: { free: false }, stalled: { free: false }, overtime: { free: false }, denied: { free: false }, "no-pickup": { free: false },
})
const BUSY = { check: ["check_runs", "check"], hidden: ["check_runs", "check"], debt: ["workers", "worker"], build: ["workers", "worker"], fix: ["workers", "worker"], review: ["workers", "worker"] }
const JOB_STATES = { build: ["queued", "building"], check: ["checking"], review: ["reviewing"], fix: ["fixing"], hidden: ["finishing"] }
const DECISIONS = ["approved", "changes-requested"]
const TIERS = ["other-lab", "same-lab"]
const SAME_LAB_GRANT = "allow.same_lab_review"
const DECIDED = ["accepted", "rejected"]
const MAX_UNCHANGED = 2
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/

/** FR-033: true when one more job of `kind` may run on this computer. */
export function hasPlace(state, kind) {
  const [limit] = BUSY[kind]
  return Object.values(state.jobs).filter((job) => !job.endedAt && BUSY[job.kind][0] === limit).length < state.limits[limit]
}

const need = (condition, message) => { if (!condition) throw new Error(message) }
const sameName = (left, right) => String(left).trim().toLowerCase() === String(right).trim().toLowerCase()

const planned = (charter, features) => features.map((feature) => ({
  id: feature.id, repo: feature.repo, files: feature.files, slices: feature.slices.length,
  builder: charter.repos[feature.repo].builder, dependsOn: feature.depends_on, hasHidden: Boolean(feature.hidden),
}))

/** The first event of a run, taken from its confirmed charter. */
export function runStarted(charter, { digest, startedAt }) {
  return {
    type: "run-started", digest, startedAt: new Date(startedAt).toISOString(),
    permissions: grantedPermissions(charter), limits: charter.limits, features: planned(charter, charter.features),
  }
}

/** FR-060: the owner confirmed another charter. `added` holds its new features, and `rechecked` the projects whose checks changed. */
export const charterAmended = (charter, { digest, from, added, rechecked }) => ({
  type: "charter-amended", digest, from, rechecked, permissions: grantedPermissions(charter), limits: charter.limits, features: planned(charter, added),
})

/** FR-061: why another fix would not help, or "". Findings alone are never a reason. */
export function stuck(feature, limits) {
  if (feature.unchanged >= MAX_UNCHANGED) return `The builder found nothing to change ${feature.unchanged} times.`
  return feature.failedChecks > limits.fix_rounds ? `The checks failed ${feature.failedChecks} times in a row.` : ""
}

/** Start a new stage. `base` is the commit that this stage must improve on. */
function advance(feature, state) {
  Object.assign(feature, { state, base: feature.head, retries: 0, interrupted: 0, recheck: false, lastFailure: null })
}

/** FR-060: a pass of the old checks proves nothing under new ones. A slice that is approved already stays approved. */
function forgetChecks(state, feature) {
  if (feature.check?.passed) feature.check = null
  if (feature.job && state.jobs[feature.job].kind === "check") state.jobs[feature.job].oldChecks = true
  if (feature.state === "reviewing" && !feature.job) advance(feature, "checking")
  if (feature.parked?.from === "reviewing") feature.parked.from = "checking"
}

/** The slice is approved, and its checks passed. */
function finishSlice(state, feature) {
  Object.assign(feature, { repair: "", otherLab: false, fixRounds: 0, unchanged: 0, approval: null })
  feature.approvedInBatch += 1
  const last = feature.slice >= feature.slices
  if (last || feature.approvedInBatch >= state.limits.slices_per_feature) advance(feature, "finishing")
  else { feature.slice += 1; advance(feature, "building") }
}

/** The running job of `kind`, which the event must end for the current commit. */
function finishJob(state, event, kind) {
  const job = state.jobs[event.job]
  need(job && !job.endedAt, `Job ${event.job} is not running.`)
  need(job.kind === kind && job.feature === event.feature, `Job ${event.job} cannot record this result.`)
  const feature = state.features[job.feature]
  need(event.head === feature.head, `The result is not for the current commit of ${feature.id}.`)
  Object.assign(job, { endedAt: event.at, outcome: "completed" })
  feature.job = null
  return feature
}

/** FR-019: another lab reviews a commit that only the builder's lab approved. */
function planDebt(state, event, feature) {
  const debt = state.debt.find((entry) => entry.feature === feature.id && entry.head === event.head && !entry.paidBy)
  need(debt, "There is no open review debt for this commit.")
  need(!state.jobs[debt.job] || state.jobs[debt.job].endedAt, "This debt is being reviewed.")
  need(event.tier === "other-lab", "Only another lab can repay review debt.")
  need(event.reviewer && !sameName(event.reviewer, feature.builder), "The author may not review this work.")
  need(hasPlace(state, "debt"), "Every worker place is in use.")
  debt.job = event.job
  const { job, kind, attempt, head, reviewer, tier, unavailable } = event
  state.jobs[job] = { job, kind, feature: feature.id, slice: debt.slice, attempt, head, plannedAt: event.at, reviewer, tier, unavailable }
}

const newFeature = (feature) => ({
  ...feature, state: "queued", slice: 1, approvedInBatch: 0, fixRounds: 0, retries: 0, head: null, base: null, job: null, recheck: false, unchanged: 0, failedChecks: 0, lastFailure: null, hidden: null, hiddenFails: 0, repair: "", otherLab: false, interrupted: 0, parked: null, answer: "", asked: 0, approval: null,
})

const APPLY = {
  "run-started"(state, event) {
    need(state.status === "new", "The run already started.")
    const { digest, startedAt, permissions, limits } = event
    Object.assign(state, { status: "running", digest, startedAt, permissions, limits })
    for (const feature of event.features) state.features[feature.id] = newFeature(feature)
  },
  // Work that is done or waits keeps its state. Only what may happen next changes.
  "charter-amended"(state, event) {
    need(["running", "paused"].includes(state.status), `The run is ${state.status}.`)
    need(event.from === state.digest, "Another charter was confirmed in the meantime.")
    for (const { id } of event.features) need(!Object.hasOwn(state.features, id), `Feature ${id} already exists.`)
    const { digest, permissions, limits } = event
    Object.assign(state, { digest, permissions, limits })
    for (const feature of Object.values(state.features)) if (event.rechecked.includes(feature.repo)) forgetChecks(state, feature)
    for (const feature of event.features) state.features[feature.id] = newFeature(feature)
  },
  "run-paused"(state, event) {
    need(state.status === "running", `The run is ${state.status}.`)
    Object.assign(state, { status: "paused", reason: event.reason ?? "" })
  },
  "run-resumed"(state) {
    need(state.status === "paused", `The run is ${state.status}.`)
    Object.assign(state, { status: "running", reason: "" })
  },
  "run-ended"(state, event) {
    need(state.status !== "ended", "The run already ended.")
    Object.assign(state, { status: "ended", reason: event.reason ?? "" })
  },

  "job-planned"(state, event, feature) {
    need(state.status === "running", `The run is ${state.status}.`)
    need(!Object.hasOwn(state.jobs, event.job), `Job ${event.job} already exists.`)
    if (event.kind === "debt") { planDebt(state, event, feature); return }
    need(!feature.job, `Job ${feature.job} is still running for ${feature.id}.`)
    need(Object.hasOwn(JOB_STATES, event.kind), `Unknown job kind "${event.kind}".`)
    const again = event.kind === "check" && feature.recheck
    need(again || JOB_STATES[event.kind].includes(feature.state), `${feature.id} is ${feature.state}, so it cannot start a ${event.kind}.`)
    need(event.slice === feature.slice, `${feature.id} is on slice ${feature.slice}.`)
    need(COMMIT.test(event.head) && (!feature.head || event.head === feature.head), `The job is not for the current commit of ${feature.id}.`)
    for (const id of feature.dependsOn) need(state.features[id].state === "accepted", `${feature.id} waits for the owner to accept ${id}.`)
    const [limit, label] = BUSY[event.kind]
    need(hasPlace(state, event.kind), `The charter allows ${state.limits[limit]} ${label}${state.limits[limit] === 1 ? "" : "s"} at once.`)
    // FR-061: a reviewer's findings never run out of rounds. Checks that fail again and again do.
    if (event.kind === "fix") need(!stuck(feature, state.limits), `${feature.id} cannot get another fix. ${stuck(feature, state.limits)}`)
    const { reviewer, tier, unavailable } = event
    if (event.kind === "review") {
      need(TIERS.includes(tier), "A review must name the reviewer's lab tier.")
      need(reviewer && !sameName(reviewer, feature.builder), "The author may not review this work.")
      need(Array.isArray(unavailable), "A review must list the reviewers that may not be used.")
      // A review reads the clone's reviewer settings, which must not change under it.
      const other = Object.values(state.jobs).find((job) => !job.endedAt && job.kind === "review" && state.features[job.feature].repo === feature.repo)
      need(!other, `Another review is running in ${feature.repo}.`)
      if (tier === "same-lab") {
        need(state.permissions.includes(SAME_LAB_GRANT), "The charter does not allow same-lab review.")
        state.permissionsUsed.push({ action: "same-lab-review", charterKey: SAME_LAB_GRANT, digest: state.digest, feature: feature.id, at: event.at })
      }
    }
    if (feature.state === "queued") feature.state = "building"
    feature.head = event.head
    feature.base ??= event.head
    feature.job = event.job
    const { job, kind, slice, attempt, head } = event
    state.jobs[job] = {
      job, kind, feature: feature.id, slice, attempt, head, plannedAt: event.at, ...(kind === "review" ? { reviewer, tier, unavailable } : {}),
    }
  },
  "job-started"(state, event) {
    const job = state.jobs[event.job]
    need(job && !job.endedAt, `Job ${event.job} is not running.`)
    Object.assign(job, { startedAt: event.at, process: event.process })
  },
  "job-ended"(state, event) {
    const job = state.jobs[event.job]
    need(job && !job.endedAt, `Job ${event.job} is not running.`)
    const feature = state.features[job.feature]
    if (job.kind === "debt") {
      need(event.outcome === "failed" && Object.hasOwn(FAILURES, event.failure), "Use debt-paid for this job.")
      if (!FAILURES[event.failure].free) state.debt.find((entry) => entry.job === job.job).tries += 1
      Object.assign(job, { endedAt: event.at, outcome: "failed", failure: event.failure, evidence: event.evidence ?? null })
      return
    }
    if (event.outcome === "failed") {
      need(Object.hasOwn(FAILURES, event.failure), `Unknown failure "${event.failure}".`)
      if (!FAILURES[event.failure].free) feature.retries += 1
      else feature.interrupted += 1
      feature.lastFailure = { job: event.job, failure: event.failure, evidence: event.evidence ?? "" }
      // A builder can commit and then crash. The next attempt starts there.
      if (event.head !== undefined && ["build", "fix"].includes(job.kind)) {
        need(COMMIT.test(event.head), "The last commit is not valid.")
        feature.head = event.head
      }
      // The checks changed during this review. The next one needs a pass of the new ones.
      if (feature.state === "reviewing" && !feature.check?.passed) advance(feature, "checking")
    } else {
      need(event.outcome === "completed", `Unknown outcome "${event.outcome}".`)
      need(["build", "fix"].includes(job.kind), "Use check-recorded or verdict-recorded for this job.")
      need(COMMIT.test(event.head ?? ""), "A finished build needs its commit.")
      const same = event.unchanged === true
      need(!same || (job.kind === "fix" && event.head === feature.head), "Only a fix can end without a change.")
      need(same || event.head !== feature.base, "A finished build needs a new commit.")
      if (job.kind === "fix") feature.fixRounds += 1
      feature.unchanged = same ? feature.unchanged + 1 : 0
      feature.head = event.head
      // Nothing changed, so ask whoever wanted the change once more: the checks or the reviewer.
      const asked = feature.verdict?.head === feature.head || feature.repair
      advance(feature, same && asked && feature.check?.passed && feature.check.head === feature.head ? "reviewing" : "checking")
    }
    Object.assign(job, { endedAt: event.at, outcome: event.outcome, failure: event.failure ?? null, evidence: event.evidence ?? null })
    feature.job = null
  },
  "check-recorded"(state, event) {
    need(typeof event.passed === "boolean", "A check result must say whether it passed.")
    const feature = finishJob(state, event, "check")
    if (state.jobs[event.job].oldChecks) { advance(feature, "checking"); return }
    feature.check = { head: event.head, passed: event.passed, evidence: event.evidence ?? null }
    feature.failedChecks = event.passed ? 0 : feature.failedChecks + 1
    if (event.passed && feature.approval === event.head) { finishSlice(state, feature); return }
    feature.approval = null
    advance(feature, event.passed ? "reviewing" : "fixing")
  },
  "hidden-recorded"(state, event) {
    need(typeof event.passed === "boolean", "A scenario result must say whether it passed.")
    const feature = finishJob(state, event, "hidden")
    feature.hidden = { head: event.head, passed: event.passed, behaviors: event.behaviors ?? [] }
    if (event.passed) return
    feature.hiddenFails += 1
    // The builder gets one attempt. After that the owner decides.
    if (feature.hiddenFails === 1) advance(feature, "fixing")
  },
  "verdict-recorded"(state, event) {
    need(DECISIONS.includes(event.decision), `Unknown decision "${event.decision}".`)
    const feature = finishJob(state, event, "review")
    // A wrapper can die after btrain recorded the verdict. The next job then
    // reads it, and it must fit the review that produced it.
    const made = event.recoveredFrom === undefined ? state.jobs[event.job] : Object.hasOwn(state.jobs, event.recoveredFrom) && state.jobs[event.recoveredFrom]
    const { job: ownJob, slice } = state.jobs[event.job]
    need(made && (made.job === ownJob || (made.kind === "review" && made.outcome === "failed" && made.feature === feature.id && made.slice === slice && made.head === event.head)),
      "The recovered verdict is not from an earlier review of this commit.")
    if (made.job !== ownJob) state.jobs[ownJob].recoveredFrom = made.job
    need(event.tier === made.tier, "The reviewer's lab tier is not the one that this review was planned for.")
    need(!made.unavailable.some((name) => sameName(name, event.reviewer)), `${event.reviewer} was not available for this review.`)
    need(event.reviewer && !sameName(event.reviewer, feature.builder), "The author may not review this work.")
    const sameLab = event.tier === "same-lab"
    const { head, reviewer, tier, lane, decision } = event
    feature.verdict = { head, reviewer, tier, lane, decision }
    if (decision === "changes-requested") { advance(feature, "fixing"); return }
    // FR-018. The approval and its debt are one event, so neither can be lost.
    if (sameLab) state.debt.push({ feature: feature.id, slice: feature.slice, head, reviewer, openedAt: event.at, job: null, tries: 0, paidBy: null })
    // The checks changed during this review, so the approval counts when the new ones pass.
    if (!feature.check?.passed) { feature.approval = head; advance(feature, "checking"); return }
    finishSlice(state, feature)
  },
  "debt-paid"(state, event) {
    const job = state.jobs[event.job]
    need(job && !job.endedAt && job.kind === "debt" && job.head === event.head, `Job ${event.job} cannot record this result.`)
    const debt = state.debt.find((entry) => entry.feature === event.feature && entry.head === event.head && !entry.paidBy)
    need(debt, "There is no open review debt for this commit.")
    need(event.tier === "other-lab", "Only another lab can repay review debt.")
    need(event.reviewer && !sameName(event.reviewer, debt.reviewer), "The same reviewer may not repay this debt.")
    need(!sameName(event.reviewer, state.features[debt.feature].builder), "The author may not review this work.")
    need(DECISIONS.includes(event.decision), `Unknown decision "${event.decision}".`)
    Object.assign(debt, { paidBy: event.reviewer, paidAt: event.at, decision: event.decision, finding: event.finding ?? "", handled: false })
    Object.assign(job, { endedAt: event.at, outcome: "completed" })
  },
  // Another lab found a problem in work that was already approved.
  "repair-started"(state, event, feature) {
    need(["ready", "finishing"].includes(feature.state) && !feature.job, `${feature.id} is ${feature.state} and cannot be repaired now.`)
    const found = state.debt.filter((entry) => entry.feature === feature.id && entry.decision === "changes-requested" && !entry.handled)
    need(found.length, `${feature.id} has no open finding.`)
    for (const entry of found) entry.handled = true
    feature.repair = found.map((entry) => entry.finding).join("\n\n")
    advance(feature, "fixing")
  },

  // FR-061: the builder's own lab asked for changes twice, so only another lab may decide.
  "other-lab-needed"(state, event, feature) {
    need(feature.state === "reviewing" && !feature.job, `${feature.id} is ${feature.state}, so no review is due.`)
    Object.assign(feature, { otherLab: true, lastFailure: null })
  },

  "feature-ready"(state, event, feature) {
    need(feature.state === "finishing" && event.head === feature.head, `${feature.id} is ${feature.state} and cannot be ready at this commit.`)
    const { hidden } = feature
    need(!feature.hasHidden || feature.slice < feature.slices || (hidden?.passed && hidden.head === feature.head), `${feature.id} has hidden scenarios that did not pass.`)
    advance(feature, "ready")
    feature.asked += 1
  },
  "feature-parked"(state, event, feature) {
    need(!feature.job, `Job ${feature.job} is still running for ${feature.id}.`)
    need(!["ready", "parked", ...DECIDED].includes(feature.state), `${feature.id} is ${feature.state}.`)
    for (const key of ["question", "tried", "suggestedDefault"]) need(String(event[key] ?? "").trim(), `A parked feature needs ${key}.`)
    const { reason, question, tried, suggestedDefault } = event
    feature.parked = { reason, question, tried, suggestedDefault, from: feature.state }
    feature.state = "parked"
    feature.asked += 1
  },
  "owner-decision"(state, event, feature) {
    if (event.shown) need(Object.entries(shownWork(feature)).every(([key, value]) => (event.shown[key] ?? value) === value), `${feature.id} changed after I asked you. Look at it again.`)
    need(["ready", "parked"].includes(feature.state), `${feature.id} is ${feature.state}, so there is nothing to decide.`)
    feature.decision = event.decision
    feature.answer = event.note ?? ""
    if (event.decision === "accepted" || event.decision === "changed") { feature.state = "accepted"; return }
    if (event.decision === "rejected") { feature.state = "rejected"; return }
    need(event.decision === "continue", `Unknown decision "${event.decision}".`)
    if (feature.state === "ready") {
      need(feature.slice < feature.slices, `${feature.id} has no slice left.`)
      feature.slice += 1
      advance(feature, "building")
    } else {
      Object.assign(feature, { state: feature.parked.from, otherLab: feature.parked.reason === "other-lab", retries: 0, interrupted: 0, lastFailure: null, hidden: null, hiddenFails: 0 })
      // A check can fail because of the machine. The owner may have fixed that,
      // so the same commit can be checked once more. A reviewer's finding needs
      // a change, and the builder then gets the owner's answer.
      feature.recheck = feature.state === "fixing" && !feature.repair && feature.check?.head === feature.head && !feature.check.passed
      feature.parked = null
    }
    Object.assign(feature, { approvedInBatch: 0, fixRounds: 0, unchanged: 0, failedChecks: 0 })
  },

  // FR-043: direction for work that goes on. The next builder reads it.
  "owner-note"(state, event, feature) {
    need(![...DECIDED, "ready", "parked"].includes(feature.state), `${feature.id} is ${feature.state}. Use continue with your answer.`)
    need(String(event.note ?? "").trim(), "A note needs text.")
    feature.answer = [feature.answer, event.note.trim()].filter(Boolean).join("\n\n")
  },

  // FR-057: the charter lets the factory fix a few serious problems that it found.
  "fix-added"(state, event, feature) {
    need(state.status === "running", `The run is ${state.status}.`)
    const problem = state.problems.find(({ id }) => id === event.problem)
    need(problem && problem.feature === feature.id, `Unknown problem "${event.problem}".`)
    const reason = fixProblem(state, problem)
    need(!reason, `${problem.id} cannot be fixed now. ${reason}.`)
    const { id, repo, files, slices } = fixSpec(problem)
    need(!Object.hasOwn(state.features, id), `Feature ${id} already exists.`)
    state.features[id] = newFeature({ id, repo, files, slices: slices.length, builder: feature.builder, dependsOn: [], hasHidden: false, problem: problem.id })
    problem.fix = id
    state.permissionsUsed.push({ action: "found-fix", charterKey: "limits.found_fixes", digest: state.digest, feature: id, at: event.at })
  },

  "permission-used"(state, event) {
    need(event.digest === state.digest && state.permissions.includes(event.charterKey), `The charter does not grant "${event.charterKey}".`)
    const { action, charterKey, feature, at } = event
    state.permissionsUsed.push({ action, charterKey, digest: event.digest, feature, at })
  },
  "action-refused"(state, event) {
    const { action, reason, feature, at } = event
    state.refused.push({ action, reason, feature, at })
  },
}

function applyEvent(state, event) {
  need(Object.hasOwn(APPLY, event.type), `Unknown event "${event.type}".`)
  need(event.type === "run-started" || state.status !== "new", "The first event must be run-started.")
  let feature
  if (event.feature !== undefined) {
    need(Object.hasOwn(state.features, event.feature), `Unknown feature "${event.feature}".`)
    feature = state.features[event.feature]
  }
  APPLY[event.type](state, event, feature)
  // In the same event as the job's result, so a crash cannot lose them.
  if (event.problems) recordProblems(state, { feature: feature?.id ?? state.jobs[event.job].feature, job: event.job, seq: event.seq, at: event.at, list: event.problems })
  // Spec 030 FR-007. A record of another form is no reason to refuse the run's history.
  const { refusals } = event
  if (refusals && state.jobs[event.job]) {
    const { job, kind, feature: owner } = state.jobs[event.job]
    const commands = Array.isArray(refusals.commands) ? refusals.commands : []
    state.refusals.push({ job, kind, feature: owner, seq: event.seq, total: Number(refusals.total) || commands.length, commands, blocked: Array.isArray(refusals.blocked) ? refusals.blocked : [], unread: String(refusals.unread ?? "") })
  }
  state.seq = event.seq
}

export function foldEvents(events) {
  const state = { seq: 0, status: "new", reason: "", permissions: [], limits: {}, features: {}, jobs: {}, debt: [], problems: [], permissionsUsed: [], refused: [], refusals: [] }
  events.forEach((event, index) => {
    try {
      need(event?.seq === index + 1, "The event is out of order.")
      applyEvent(state, event)
    } catch (error) {
      throw new Error(`Run history line ${index + 1}: ${error.message}`, { cause: error })
    }
  })
  return state
}

const eventsPath = (runDir) => path.join(runDir, "events.jsonl")

export async function readEvents(runDir) {
  const text = await fs.readFile(eventsPath(runDir), "utf8").catch((error) => {
    if (error.code !== "ENOENT") throw error
    return ""
  })
  // Each write ends with a newline, so text after the last one was cut off.
  const whole = text.slice(0, text.lastIndexOf("\n") + 1)
  const events = whole.split("\n").slice(0, -1).map((line, index) => {
    try {
      return JSON.parse(line)
    } catch (error) {
      throw new Error(`Run history line ${index + 1} is damaged.`, { cause: error })
    }
  })
  return { events, bytes: Buffer.byteLength(whole) }
}

export async function readLedger(runDir) {
  return foldEvents((await readEvents(runDir)).events)
}

/** Check one event against the current state, save it, and return the new state. */
export async function appendEvent(runDir, event, { now = Date.now } = {}) {
  return withFileLock(`${eventsPath(runDir)}.lock`, async () => {
    const { events, bytes } = await readEvents(runDir)
    const full = { ...event, seq: events.length + 1, at: new Date(now()).toISOString() }
    const state = foldEvents(events)
    applyEvent(state, full)
    const file = await fs.open(eventsPath(runDir), "a", 0o600)
    try {
      await file.truncate(bytes)
      await file.appendFile(`${JSON.stringify(full)}\n`)
      await file.sync()
    } finally {
      await file.close()
    }
    return state
  })
}

/**
 * The work that a question to the owner was about: any change to it ends the
 * question. `asked` tells two equal questions apart. Older runs do not have it.
 */
export const shownWork = ({ state, slice, head, parked, asked }) => ({ state, slice, head: head ?? "", question: parked?.question ?? "", asked })

/** FR-029: files held for features the owner has not accepted or rejected. */
export function reservations(state) {
  return Object.values(state.features)
    .filter((feature) => feature.state !== "queued" && !DECIDED.includes(feature.state))
    .map(({ id, repo, files }) => ({ feature: id, repo, files }))
}
