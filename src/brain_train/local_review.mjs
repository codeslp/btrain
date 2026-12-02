import fs from "node:fs/promises"
import path from "node:path"
import { appendWorkflowEvent, consumeOverride, getRepoPaths, listActiveOverrides } from "./core.mjs"
import { getReviewPolicy, parseDuration, stripTomlComment } from "./review/review-config.mjs"
import { classifyProviderQuota } from "./review/runner-table.mjs"

const PR_STATUSES = new Set(["ready-for-pr", "pr-review", "ready-to-merge"])
const WITHDRAWAL_EVENTS = new Set(["claim", "request-changes", "watchdog-repair"])

function laneEventLogPath(repoRoot, laneId = "") {
  const { eventsDir } = getRepoPaths(repoRoot)
  return path.join(eventsDir, laneId ? `lane-${laneId}.jsonl` : "repo.jsonl")
}

export async function readLaneEvents(repoRoot, laneId = "") {
  let content = ""
  try {
    content = await fs.readFile(laneEventLogPath(repoRoot, laneId), "utf8")
  } catch (error) {
    if (error?.code === "ENOENT") return []
    throw error
  }
  return content
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

// Log order, rather than timestamps, binds a pending grant to uninterrupted work.
export function isLocalReviewGrantCurrent(events, record) {
  let current = false
  for (const event of events) {
    if (event?.type === "override-granted" && event.details?.overrideId === record.id
      && event.details.action === "local-review" && event.details.scope === record.scope
      && (event.laneId || "") === (record.laneId || "")) current = true
    if (WITHDRAWAL_EVENTS.has(event?.type)
      || (event?.after?.status && !PR_STATUSES.has(event.after.status))) current = false
  }
  return current
}

// Local events record workflow decisions. GitHub enforces repository access.
function localReviewDecision(events, lane, laneId) {
  const owner = String(lane.owner || "").trim().toLowerCase()
  const reviewer = String(lane.reviewer || "").trim().toLowerCase()

  let consumedOverride = false
  for (const event of events.slice().reverse()) {
    const status = event?.after?.status
    if (WITHDRAWAL_EVENTS.has(event?.type) || (status && !PR_STATUSES.has(status))) return false

    // Consumption has no status snapshot. Only an earlier snapshot proves
    // it occurred inside this PR cycle, after all withdrawal checks above.
    if (consumedOverride && status) return "override"

    if (event?.type === "override-consumed" && event.details?.action === "local-review"
      && (event.laneId || "") === (laneId || "")
      && event.details.scope === (laneId ? "lane" : "repo")) consumedOverride = true

    if (event?.type === "resolve" && event.after?.status === "ready-for-pr") {
      const approved = Boolean(owner && reviewer && owner !== reviewer)
        && event.before?.status === "needs-review"
        && event.details?.localReviewApproved === true
        && !event.details["transition-advisory"]
        && String(event.actor || "").trim().toLowerCase() === reviewer
        && String(event.before.reviewer || "").trim().toLowerCase() === reviewer
        && String(event.before.owner || "").trim().toLowerCase() === owner
      return approved ? "peer" : false
    }
  }

  return false
}

// ---------------------------------------------------------------------------
// Reviewer dispatch policy
//
// A dispatched reviewer reviews locally. It must not speak for the lane on
// GitHub: a bot review is requested by `btrain pr request-review` after the
// merge gate, never by the reviewer itself. The job ends at one of the two
// btrain verdicts, so the lane always has a recorded decision.
//
// These lines are appended to the dispatch prompt. The prompt is the only
// instruction a `-p` runner reads that btrain controls, so the ban travels
// with the job instead of living in a file the runner may never open.
// ---------------------------------------------------------------------------

export const REVIEWER_DISPATCH_POLICY_LINES = Object.freeze([
  "Review locally only. Do not write anything on the pull request.",
  "Do not run `gh pr comment`, `gh pr review`, or any other command that posts to GitHub.",
  "Do not write `@codex review` or any other bot mention anywhere.",
  "End this job with `btrain handoff resolve` or `btrain handoff request-changes`. Nothing else ends it.",
])

/**
 * The prompt one dispatched reviewer receives: the lane's `bth` prompt and the
 * policy above. Pure, so the CLI-level test can compare it with the argv the
 * runner was given.
 */
export function buildReviewerDispatchPrompt(basePrompt, { laneId = "" } = {}) {
  const base = String(basePrompt || "").trim()
  const lane = String(laneId || "").trim()
  const laneArg = lane ? ` --lane ${lane}` : ""
  const lines = REVIEWER_DISPATCH_POLICY_LINES.map((line) => (
    line.startsWith("End this job")
      ? `End this job with \`btrain handoff resolve${laneArg}\` or `
        + `\`btrain handoff request-changes${laneArg}\`. Nothing else ends it.`
      : line
  ))
  return [base, ...lines].filter(Boolean).join("\n")
}

// ---------------------------------------------------------------------------
// Reviewer-unavailable evidence
//
// The automatic fallback replaces a peer review, so it needs proof that the
// peer could not run, not a report that it could not. Only a runner exit this
// process observed counts: an agent's prose, a lane note, and a summary are
// all text an agent can write, and an agent must not be able to author its
// own authorization.
// ---------------------------------------------------------------------------

export const EVIDENCE_SOURCE_RUNNER_EXIT = "runner-exit"
export const REVIEWER_UNAVAILABLE_EVENT = "reviewer-unavailable"
export const LOCAL_REVIEW_FALLBACK_EVENT = "local-review-fallback"
export const FALLBACK_WINDOW_DEFAULT_MS = 30 * 60_000
export const EXCERPT_MAX_CHARS = 240

export const EVIDENCE_REJECTIONS = Object.freeze({
  NO_AGENT: "no-agent",
  NO_EXECUTABLE: "no-executable",
  UNTRUSTED_SOURCE: "untrusted-source",
  NO_QUOTA_SIGNATURE: "no-quota-signature",
})

// A provider writes progress bars and color codes into its output. An audit
// entry keeps the words only.
function controlFree(text) {
  return Array.from(String(text), (char) => {
    const code = char.codePointAt(0)
    return code < 32 || code === 127 ? " " : char
  }).join("")
}

// A bounded, control-free copy of the one line the provider wrote. An audit
// entry records what the provider said, not a runner's transcript.
function boundedProviderExcerpt(text) {
  const clean = controlFree(String(text ?? "")).replace(/\s+/g, " ").trim()
  return clean.length > EXCERPT_MAX_CHARS ? `${clean.slice(0, EXCERPT_MAX_CHARS)}…` : clean
}

/**
 * Turn one observed runner exit into a reviewer-unavailable record, or say
 * why it is not evidence. `{ ok: false, reason }` is the fail-closed answer:
 * a generic crash, a network error, a timed-out dispatch, and a kill all land
 * there, because only a sourced quota signature of that executable, on that
 * provider's own channel, passes.
 *
 * `providerStderr` is the runner's standard error and `providerEvents` its
 * structured event stream. Neither is the runner's stdout transcript, and
 * neither may be a merge of the two.
 */
export function buildReviewerUnavailableEvidence({
  agent = "",
  executable = "",
  exitCode = 0,
  timedOut = false,
  providerStderr = "",
  providerEvents = [],
  observedAt = "",
  source = "",
} = {}) {
  const name = String(agent || "").trim().toLowerCase()
  const exe = String(executable || "").trim().toLowerCase()
  if (!name) return { ok: false, reason: EVIDENCE_REJECTIONS.NO_AGENT }
  if (!exe) return { ok: false, reason: EVIDENCE_REJECTIONS.NO_EXECUTABLE }
  if (source !== EVIDENCE_SOURCE_RUNNER_EXIT) return { ok: false, reason: EVIDENCE_REJECTIONS.UNTRUSTED_SOURCE }

  const quota = classifyProviderQuota({ executable: exe, exitCode, timedOut, providerStderr, providerEvents })
  if (!quota) return { ok: false, reason: EVIDENCE_REJECTIONS.NO_QUOTA_SIGNATURE }

  return {
    ok: true,
    evidence: {
      agent: name,
      executable: exe,
      errorClass: quota.outcome,
      kind: quota.kind,
      exitCode: Number(exitCode),
      channel: quota.channel,
      signature: { match: quota.match, sample: quota.sample, source: quota.source },
      excerpt: boundedProviderExcerpt(quota.excerpt),
      observedAt: String(observedAt || new Date().toISOString()),
      source: EVIDENCE_SOURCE_RUNNER_EXIT,
    },
  }
}

/**
 * The reviewers the fallback must clear, in order: the assigned peer first,
 * then every other configured reviewer from `[review].reviewer_order`. The
 * owner is never its own reviewer.
 */
export function resolveFallbackReviewerChain({ lane = {}, config = {} } = {}) {
  const owner = String(lane.owner || "").trim().toLowerCase()
  const chain = []
  const add = (value) => {
    const name = String(value || "").trim().toLowerCase()
    if (name && name !== owner && !chain.includes(name)) chain.push(name)
  }
  add(lane.reviewer)
  for (const name of getReviewPolicy(config).reviewerOrder || []) add(name)
  return chain
}

/** `[review].local_review_fallback_window`, 30 minutes by default. */
export function getLocalReviewFallbackWindowMs(config = {}) {
  const raw = stripTomlComment(config?.review?.local_review_fallback_window)
  return parseDuration(typeof raw === "string" ? raw : "") ?? FALLBACK_WINDOW_DEFAULT_MS
}

export const FALLBACK_REFUSALS = Object.freeze({
  NO_REVIEWERS: "no-configured-reviewers",
  MISSING_EVIDENCE: "missing-quota-evidence",
  STALE_EVIDENCE: "stale-quota-evidence",
})

/**
 * Whether the observations in hand authorize the fallback right now.
 *
 * Every configured reviewer needs its own current quota evidence. One
 * reviewer out of usage is not an outage: the request loop must try the next
 * one. An observation older than the window is not current either, so a
 * fallback is never authorized by an earlier cycle's outage.
 */
export function evaluateLocalReviewFallback({ reviewers = [], evidence = [], now = Date.now(), windowMs = FALLBACK_WINDOW_DEFAULT_MS } = {}) {
  const chain = reviewers.map((name) => String(name || "").trim().toLowerCase()).filter(Boolean)
  if (chain.length === 0) return { ok: false, reason: FALLBACK_REFUSALS.NO_REVIEWERS, missing: [], stale: [] }

  const current = new Map()
  const stale = []
  for (const item of evidence) {
    if (!item || item.source !== EVIDENCE_SOURCE_RUNNER_EXIT) continue
    if (item.errorClass !== "tool_unavailable" || item.kind !== "quota") continue
    const name = String(item.agent || "").trim().toLowerCase()
    if (!chain.includes(name)) continue
    const at = Date.parse(String(item.observedAt || ""))
    if (Number.isNaN(at)) continue
    if (now - at > windowMs || at > now) {
      stale.push(name)
      continue
    }
    current.set(name, item)
  }

  const missing = chain.filter((name) => !current.has(name))
  if (missing.length > 0) {
    return {
      ok: false,
      reason: stale.some((name) => missing.includes(name)) ? FALLBACK_REFUSALS.STALE_EVIDENCE : FALLBACK_REFUSALS.MISSING_EVIDENCE,
      missing,
      stale,
    }
  }
  return { ok: true, reason: "", missing: [], stale, reviewers: chain, evidence: chain.map((name) => current.get(name)) }
}

/** Append the structured reviewer-unavailable audit entry. */
export async function recordReviewerUnavailable(repoRoot, config, { laneId = "", actor = "", evidence } = {}) {
  if (!evidence || evidence.source !== EVIDENCE_SOURCE_RUNNER_EXIT) {
    throw new Error("A reviewer-unavailable entry needs evidence from an observed runner exit.")
  }
  return appendWorkflowEvent(repoRoot, config, {
    type: REVIEWER_UNAVAILABLE_EVENT,
    actor: actor || evidence.agent,
    laneId,
    details: { ...evidence },
  })
}

/**
 * Activate the fallback, or refuse. The activation entry records the window
 * it is valid for and the evidence of every reviewer it covers, so a reader
 * of the log can tell what authorized the next PR step.
 */
export async function activateLocalReviewFallback(repoRoot, config, { lane = {}, laneId = "", actor = "", evidence = [], now = Date.now() } = {}) {
  const windowMs = getLocalReviewFallbackWindowMs(config)
  const reviewers = resolveFallbackReviewerChain({ lane, config })
  const verdict = evaluateLocalReviewFallback({ reviewers, evidence, now, windowMs })
  if (!verdict.ok) return verdict

  const activatedAt = new Date(now).toISOString()
  await appendWorkflowEvent(repoRoot, config, {
    type: LOCAL_REVIEW_FALLBACK_EVENT,
    actor: actor || lane.owner || "",
    laneId,
    details: {
      action: "local-review-fallback",
      scope: laneId ? "lane" : "repo",
      activatedAt,
      expiresAt: new Date(now + windowMs).toISOString(),
      windowMs,
      reviewers: verdict.reviewers,
      evidence: verdict.evidence,
    },
  })
  return { ...verdict, activatedAt, windowMs }
}

// A dispatch that reached a reviewer, or any verdict, ends the outage: the
// fallback exists only while no reviewer can run.
const FALLBACK_REVOKING_TYPES = new Set(["resolve", "request-changes", "review-verdict"])

/**
 * The live fallback of a lane, or null. Log order binds it to uninterrupted
 * work, as it does an override grant: a new claim, a change request, a
 * watchdog repair, or a successful local dispatch retires it, and it expires
 * at the end of its window. Nothing carries over from an earlier claim.
 */
export function localReviewFallbackState(events, { laneId = "", now = Date.now() } = {}) {
  let active = null
  for (const event of events) {
    if (event?.type === LOCAL_REVIEW_FALLBACK_EVENT && (event.laneId || "") === (laneId || "")) {
      active = event.details || {}
      continue
    }
    if (WITHDRAWAL_EVENTS.has(event?.type) || FALLBACK_REVOKING_TYPES.has(event?.type)) {
      active = null
      continue
    }
    // A review attempt that ran is a successful dispatch unless it, too,
    // ended in an unavailable runner.
    if (event?.type === "review-attempt" && event.details?.outcome
      && event.details.outcome !== "tool_unavailable") active = null
  }
  if (!active) return null
  const activatedAt = Date.parse(String(active.activatedAt || ""))
  const windowMs = Number(active.windowMs) > 0 ? Number(active.windowMs) : FALLBACK_WINDOW_DEFAULT_MS
  if (Number.isNaN(activatedAt) || now - activatedAt > windowMs) return null
  return { ...active, expiresInMs: activatedAt + windowMs - now }
}

// ---------------------------------------------------------------------------
// A PR opened outside btrain
//
// `gh pr create --head <branch>` needs no btrain command and no push, so no
// btrain gate and no push hook sees it. It stays discoverable instead: the
// lane's branch is compared with the open PRs, and a PR that exists before
// the lane was reviewed is audited and warned about. The warning never
// becomes merge clearance.
// ---------------------------------------------------------------------------

export const PR_OPENED_BEFORE_REVIEW = "pr-opened-before-review"

function laneWasPeerApproved(events, lane, laneId) {
  return localReviewDecision(events, lane, laneId) === "peer"
}

// A PR's head is the lane's branch only when it is the same branch of the
// same repository. Branch names are case-sensitive in git and on GitHub, so
// they are compared verbatim, and a fork's branch of the same name belongs to
// another repository. A PR read without the head-repository fields is treated
// as same-repository: `gh pr list --head <branch>` already scopes the query to
// the repository that was asked.
function isLaneHeadPr(pr, laneBranch, laneRepo) {
  if (String(pr?.headRefName || "").trim() !== laneBranch) return false
  if (String(pr?.state || "OPEN").trim().toUpperCase() !== "OPEN") return false
  if (pr?.isCrossRepository === true) return false
  const owner = String(pr?.headRepositoryOwner?.login || pr?.headRepositoryOwner || "").trim().toLowerCase()
  const name = String(pr?.headRepository?.name || pr?.headRepository || "").trim().toLowerCase()
  if (laneRepo.owner && owner && owner !== laneRepo.owner) return false
  if (laneRepo.name && name && name !== laneRepo.name) return false
  return true
}

/**
 * The finding for a lane whose branch already has an open PR that local
 * review did not clear, or null. Pure: the caller supplies the open PRs, so
 * `handoff`, `status`, and `doctor` can each pass what they already fetched.
 *
 * A linked PR that a current local-review fallback authorized is not a
 * finding: the fallback is the authorization, and it already carries the
 * provider evidence in the lane log. When it expires, the PR is audited again.
 */
export function detectPrOpenedBeforeReview({
  lane = {},
  laneId = "",
  events = [],
  openPrs = [],
  branch = "",
  repo = {},
  now = Date.now(),
} = {}) {
  // The lane's head branch only. `lane.base` is the merge target, so a lane
  // based on `main` must never be matched against a PR whose head is `main`.
  const laneBranch = String(branch || lane.branch || lane.headBranch || "").trim()
  if (!laneBranch) return null
  const laneRepo = {
    owner: String(repo.owner || "").trim().toLowerCase(),
    name: String(repo.name || "").trim().toLowerCase(),
  }
  const match = (Array.isArray(openPrs) ? openPrs : []).find((pr) => isLaneHeadPr(pr, laneBranch, laneRepo))
  if (!match) return null
  const linked = String(lane.prNumber || "").trim()
  const number = String(match.number ?? "").trim()
  const isLinked = Boolean(linked && linked === number)
  const peerApproved = laneWasPeerApproved(events, lane, laneId)
  if (isLinked && (peerApproved || localReviewFallbackState(events, { laneId, now }))) return null

  return {
    audit: PR_OPENED_BEFORE_REVIEW,
    laneId,
    branch: laneBranch,
    prNumber: number,
    url: String(match.url || ""),
    linked: isLinked,
    peerApproved,
    mergeClearance: false,
    warning: `Lane ${laneId || "(single)"} has open PR #${number || "?"} on ${laneBranch} `
      + "without a current local peer review. The PR carries no merge clearance. "
      + `Run btrain handoff update${laneId ? ` --lane ${laneId}` : ""} --status needs-review and let the assigned peer resolve it.`,
  }
}

/** Append the audit entry for a PR that was opened before local review. */
export async function recordPrOpenedBeforeReview(repoRoot, config, { laneId = "", actor = "", finding } = {}) {
  if (!finding || finding.audit !== PR_OPENED_BEFORE_REVIEW) {
    throw new Error("A pr-opened-before-review entry needs a finding from detectPrOpenedBeforeReview.")
  }
  return appendWorkflowEvent(repoRoot, config, {
    type: PR_OPENED_BEFORE_REVIEW,
    actor,
    laneId,
    details: {
      branch: finding.branch,
      prNumber: finding.prNumber,
      url: finding.url,
      linked: finding.linked,
      peerApproved: finding.peerApproved,
      mergeClearance: false,
    },
  })
}

export const LOCAL_REVIEW_FALLBACK_USED_EVENT = "local-review-fallback-used"

// Each PR step reads the fallback again, so an activation authorizes the step
// in hand and nothing later: once the window closes, or a reviewer runs, the
// lane is back to normal peer review. Every use is audited, because a reader
// of the log must be able to tell which PR steps ran without a peer.
async function fallbackAuthorizes(repoRoot, config, { events, lane, laneId, stage }) {
  const state = localReviewFallbackState(events, { laneId })
  if (!state) return false
  await appendWorkflowEvent(repoRoot, config, {
    type: LOCAL_REVIEW_FALLBACK_USED_EVENT,
    actor: lane.owner || "",
    laneId,
    details: {
      stage,
      activatedAt: state.activatedAt,
      expiresAt: state.expiresAt,
      expiresInMs: state.expiresInMs,
      reviewers: state.reviewers || [],
    },
  })
  return true
}

export async function enforceLocalReview(repoRoot, config, { lane, laneId, stage, headSha }) {
  const laneLabel = laneId || "(single)"
  if (PR_STATUSES.has(lane.status)) {
    const events = await readLaneEvents(repoRoot, laneId)
    const decision = localReviewDecision(events, lane, laneId)
    if (decision === "override") return
    let headMismatch = ""
    if (decision === "peer") {
      const reviewedHead = String(lane.reviewHead || "").trim().toLowerCase()
      const targetHead = String(headSha || "").trim().toLowerCase()
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(reviewedHead) && reviewedHead === targetHead) return
      headMismatch = `${stage} refused for lane ${laneLabel}: peer approval covers ${reviewedHead || "(missing)"}, `
        + `but the PR head is ${targetHead || "(missing)"}. Hand the new head back for review.`
    }

    // The audited override is not bound to a head, so a pending grant also
    // covers a head the peer did not review.
    const pending = (await listActiveOverrides(repoRoot)).find((record) => record.action === "local-review"
      && (record.laneId || "") === (laneId || "")
      && record.scope === (laneId ? "lane" : "repo"))
    if (pending) {
      await consumeOverride(repoRoot, {
        config, action: "local-review", laneId, overrideId: pending.id, actor: lane.owner,
      })
      return
    }

    // No peer approval and no override: a current, evidenced fallback stands
    // in for the review until it expires. A head the peer did not review is a
    // different refusal and keeps its message.
    if (!headMismatch && await fallbackAuthorizes(repoRoot, config, { events, lane, laneId, stage })) return
    if (headMismatch) throw new Error(headMismatch)
  }

  const message = `${stage} needs a current local peer review for lane ${laneLabel}.`
  const laneArg = laneId ? ` --lane ${laneId}` : ""
  throw new Error(
    `${message} `
    + `Run btrain handoff update${laneArg} --status needs-review. `
    + `After reviewing, the assigned peer runs btrain handoff resolve${laneArg}. `
    + "Relink an existing PR from ready-for-pr before requesting bot review. "
    + `For an audited override, run btrain override grant --action local-review${laneArg} `
    + '--requested-by <agent> --confirmed-by <human> --reason "...".'
  )
}
