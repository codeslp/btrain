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
// Linking a PR to a lane
//
// A linked PR is the lane's claim on a GitHub review, so it waits for the
// local peer. The authorization is read from the lane log, never from the
// caller: `--actor` is a label, and the status a caller asks for is what the
// caller wants, not what happened. Only three things authorize a link: a
// recorded peer resolve into `ready-for-pr`, an audited human override, and a
// current evidenced fallback.
// ---------------------------------------------------------------------------

export const PR_LINK_REFUSAL_MESSAGE = "Local peer review must finish before linking a PR."

export function prLinkRefusalFix(laneId = "") {
  const laneArg = laneId ? ` --lane ${laneId}` : ""
  return `Run btrain handoff update${laneArg} --status needs-review, let the assigned peer run `
    + `btrain handoff resolve${laneArg}, then link the PR from ready-for-pr. `
    + `For an audited override, run btrain override grant --action local-review${laneArg} `
    + '--requested-by <agent> --confirmed-by <human> --reason "...".'
}

/**
 * The refusal a hand-run `--pr` gets when the lane's history authorizes
 * nothing, or null when it may link. `handoff update` calls this before the
 * write and again at publication inside the registry lock, because a
 * concurrent claim or change request between the two withdraws the approval
 * the first read saw.
 *
 * btrain's own PR commands link through `transitionEvent` (`pr-create`,
 * `pr-poll`) after passing `enforceLocalReview`, and that path stays open.
 */
export async function refusePrLinkWithoutReview(repoRoot, { lane, laneId = "", prFlowEnabled = true, prNumber = "", transitionEvent = "" } = {}) {
  if (!prFlowEnabled || transitionEvent || !String(prNumber || "").trim()) return null
  const verdict = await authorizePrLink(repoRoot, { lane, laneId })
  if (verdict.ok) return null
  return {
    message: PR_LINK_REFUSAL_MESSAGE,
    reason: `Lane ${laneId || "(single)"} has no recorded peer approval, audited override, or current `
      + "reviewer-outage fallback, so nothing authorizes a linked PR.",
    fix: prLinkRefusalFix(laneId),
  }
}

/**
 * Contract row 21's fact (spec 002 "The evidenced reviewer-outage fallback"):
 * the fold over the lane log, so the transition gate reads the same evidence
 * the PR steps do.
 */
export async function readLocalReviewFallbackCurrent(repoRoot, { laneId = "", prFlowEnabled = true } = {}) {
  if (!prFlowEnabled) return false
  return Boolean(localReviewFallbackState(await readLaneEvents(repoRoot, laneId), { laneId }))
}

/**
 * Whether the lane's own history authorizes linking a PR right now.
 *
 * `{ ok: false, reason }` is the fail-closed answer. A fresh claim can never
 * reach `ok: true`: `claim` is a withdrawal event, so no earlier approval,
 * grant, or fallback survives it.
 */
export async function authorizePrLink(repoRoot, { lane = {}, laneId = "", now = Date.now() } = {}) {
  const events = await readLaneEvents(repoRoot, laneId)
  const decision = localReviewDecision(events, lane, laneId)
  if (decision) return { ok: true, reason: decision }

  const grant = (await listActiveOverrides(repoRoot)).find((record) => record.action === "local-review"
    && (record.laneId || "") === (laneId || "")
    && record.scope === (laneId ? "lane" : "repo")
    && isLocalReviewGrantCurrent(events, record))
  if (grant) return { ok: true, reason: "override-granted", overrideId: grant.id }

  if (localReviewFallbackState(events, { laneId, now })) return { ok: true, reason: "fallback" }
  return { ok: false, reason: "no-local-review" }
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

/**
 * The reviewer-unavailable observations of the current claim, newest last.
 *
 * Scoped to the claim because the fallback stands in for *this* lane's review:
 * an outage observed before the lane was claimed again authorizes nothing.
 */
export function currentClaimOutageEvidence(events, { laneId = "" } = {}) {
  const evidence = []
  for (const event of events) {
    if (WITHDRAWAL_EVENTS.has(event?.type)) {
      evidence.length = 0
      continue
    }
    if (event?.type === REVIEWER_UNAVAILABLE_EVENT && (event.laneId || "") === (laneId || "")
      && event.details?.source === EVIDENCE_SOURCE_RUNNER_EXIT) evidence.push(event.details)
  }
  return evidence
}

/** One line for `btrain handoff` when a lane runs on the fallback. */
export function describeLocalReviewFallback(state) {
  if (!state) return ""
  const minutes = Math.max(1, Math.round(Number(state.expiresInMs || 0) / 60_000))
  const reviewers = (state.reviewers || []).join(", ") || "(none recorded)"
  return `Local-review fallback active (${minutes}m left, expires ${state.expiresAt}). `
    + `No configured reviewer could run: ${reviewers}. `
    + "PR steps are authorized without a peer and every use is audited. "
    + "A reviewer that runs again revokes it."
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

/**
 * Audit the finding once per branch and PR number within the current claim,
 * and report whether this call wrote the entry. `handoff`, `status`, and
 * `doctor` all probe, and an agent runs them repeatedly, so an un-deduplicated
 * audit would bury the lane log in copies of one finding. The warning is still
 * printed every time: deduplication is about the log, not the reader.
 */
export async function recordPrOpenedBeforeReviewOnce(repoRoot, config, { laneId = "", actor = "", finding, events } = {}) {
  const log = Array.isArray(events) ? events : await readLaneEvents(repoRoot, laneId)
  let seen = false
  for (const event of log) {
    if (WITHDRAWAL_EVENTS.has(event?.type)) {
      seen = false
      continue
    }
    if (event?.type === PR_OPENED_BEFORE_REVIEW && (event.laneId || "") === (laneId || "")
      && String(event.details?.branch || "") === String(finding?.branch || "")
      && String(event.details?.prNumber || "") === String(finding?.prNumber || "")) seen = true
  }
  if (seen) return { recorded: false }
  await recordPrOpenedBeforeReview(repoRoot, config, { laneId, actor, finding })
  return { recorded: true }
}

// ---------------------------------------------------------------------------
// The probe the user-facing commands run
//
// `btrain handoff`, `btrain status`, and `btrain doctor` compare each lane's
// recorded head branch with the repository's open PRs. It lives here, and the
// CLI calls it, because it reaches the network: a lane read must stay a read,
// so no internal caller of the state functions pays for it or depends on it.
//
// Best-effort and bounded throughout: no `gh`, no network, or no GitHub
// remote reports no finding instead of failing the command that asked. A
// finding is a warning and an audit entry, never merge clearance.
// ---------------------------------------------------------------------------

const PR_PROBE_STATUSES = new Set([
  "in-progress", "needs-review", "changes-requested", "repair-needed",
  "fix-confirmation", "ready-for-pr", "pr-review", "ready-to-merge",
])

export async function collectPrBeforeReviewFindings(repoRoot, config, { lanes = [], actor = "", prFlowEnabled = true } = {}) {
  if (!prFlowEnabled) return []
  const candidates = lanes.filter((lane) => PR_PROBE_STATUSES.has(lane?.status) && String(lane?.headBranch || "").trim())
  if (candidates.length === 0) return []

  let prFlow
  try {
    prFlow = await import("./pr-flow.mjs")
  } catch {
    return []
  }

  const findings = []
  for (const lane of candidates) {
    const laneId = lane._laneId || ""
    const branch = String(lane.headBranch).trim()
    // The lane's own repository: its pinned PR association when it has one,
    // so a probe never leaves the repository the lane's PR lives in.
    const prRepo = await prFlow.resolvePrRepository(repoRoot, {
      laneId: laneId || null,
      prNumber: String(lane.prNumber || ""),
      linked: Boolean(lane.prNumber),
    }).catch(() => "")
    const rest = prFlow.restIdentityFor(prRepo)
    const repo = rest ? { owner: rest.owner, name: rest.repo } : {}
    const openPrs = await prFlow.listOpenPrsForBranch(repoRoot, branch, prRepo).catch(() => [])
    if (openPrs.length === 0) continue
    const events = await readLaneEvents(repoRoot, laneId).catch(() => [])
    const finding = detectPrOpenedBeforeReview({ lane, laneId, events, openPrs, branch, repo })
    if (!finding) continue
    await recordPrOpenedBeforeReviewOnce(repoRoot, config, { laneId, actor, finding, events }).catch(() => {})
    findings.push(finding)
  }
  return findings
}

/** The `handoff`/`status` lines for the findings, empty when there are none. */
export function formatPrBeforeReviewWarnings(findings, { indent = "  " } = {}) {
  if (!findings || findings.length === 0) return ""
  return `\n\nPR audit:\n${findings.map((finding) => `${indent}${PR_OPENED_BEFORE_REVIEW}: ${finding.warning}`).join("\n")}`
}

/** The `handoff` lines for every probed lane that runs on the fallback. */
export async function collectLocalReviewFallbackNotes(repoRoot, lanes = []) {
  const notes = []
  for (const lane of lanes) {
    const laneId = lane?._laneId || ""
    const events = await readLaneEvents(repoRoot, laneId).catch(() => [])
    const state = localReviewFallbackState(events, { laneId })
    if (state) notes.push(`  ${laneId || "(single)"}: ${describeLocalReviewFallback(state)}`)
  }
  return notes
}

/**
 * Everything the local-review policy adds to a `btrain handoff` dump: the
 * live fallback of each probed lane, then the PRs no local review cleared.
 */
export async function buildLocalReviewGuidance(repoRoot, config, { lanes = [], actor = "", prFlowEnabled = true } = {}) {
  const notes = await collectLocalReviewFallbackNotes(repoRoot, lanes)
  const findings = await collectPrBeforeReviewFindings(repoRoot, config, { lanes, actor, prFlowEnabled })
  return {
    findings,
    text: (notes.length > 0 ? `\n\nActive local-review fallback:\n${notes.join("\n")}` : "")
      + formatPrBeforeReviewWarnings(findings),
  }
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

/**
 * The prompt one dispatch receives. A reviewer's turn carries the review
 * policy; a writer's turn is untouched.
 */
export function dispatchPromptFor(loopPrompt, { laneId = "", status = "" } = {}) {
  return status === "needs-review" ? buildReviewerDispatchPrompt(loopPrompt, { laneId }) : loopPrompt
}

// ---------------------------------------------------------------------------
// A reviewer that could not run
//
// The fallback stands in for a peer review, so btrain's own observations
// authorize it and nothing else: the exit of a runner this process started,
// carrying a sourced quota signature on the provider's own channel. A generic
// crash, a network error, a timeout, and a kill keep the behavior they always
// had — the lane stays `needs-review` and the dispatch reports a failure.
//
// One reviewer out of usage is not an outage. The driver walks the configured
// chain and dispatches each candidate, and activates the fallback only once
// every reviewer has fresh proof in the current claim. A candidate the lane
// does not name cannot end the review, and an automatic dispatch must not
// hand the reviewer role to another agent, so `reassign` records that the
// lane needs it and the owner decides. A candidate the lane *does* name
// reviews as usual, and its verdict ends the round.
//
// The loop injects what it already has (`dispatch`, `reassign`, `readLane`,
// `serialize`), so this stays the policy and the loop stays the mechanism.
// ---------------------------------------------------------------------------

function runnerExitEvidence({ agent, executable, result }) {
  return buildReviewerUnavailableEvidence({
    agent,
    executable,
    exitCode: result.exitCode,
    timedOut: result.timedOut === true || result.status === "timed-out",
    providerStderr: result.providerStderr || "",
    providerEvents: result.providerEvents || "",
    source: EVIDENCE_SOURCE_RUNNER_EXIT,
  })
}

/**
 * Dispatch one candidate reviewer with the loop's own runner tools, and
 * report what was observed: whether its process ran at all, which executable
 * it was, and how it exited. A notify-only reviewer never runs, so it can
 * never contribute evidence.
 */
async function dispatchCandidate(candidate, candidateLane, { laneId, runners, onEvent }) {
  const runner = runners.resolve(candidate, {
    prompt: dispatchPromptFor(runners.loopPrompt, { laneId, status: candidateLane.status }),
    permissionPhase: runners.permissionPhase(candidateLane),
    peerReview: candidateLane.status === "needs-review",
  })
  if (runner.type !== "cli") return { ran: false, reason: "no-runner" }
  try {
    return {
      ran: true,
      executable: path.basename(runner.command || ""),
      result: await runners.execute(candidate, runner, { reviewState: candidateLane }),
    }
  } catch (error) {
    onEvent(`reviewer ${candidate} could not be dispatched: ${error.message}`)
    return { ran: false, reason: "dispatch-error" }
  }
}

export async function driveReviewerOutage(repoRoot, config, {
  laneId = "",
  lane,
  agent,
  executable,
  result,
  runners,
  reassign,
  readLane,
  serialize,
  beforeFingerprint,
  onEvent = () => {},
} = {}) {
  const first = runnerExitEvidence({ agent, executable, result })
  if (!first.ok) return { evidence: false, reason: first.reason }

  const actor = lane.owner || agent
  await recordReviewerUnavailable(repoRoot, config, { laneId, actor: agent, evidence: first.evidence })
  onEvent(`reviewer unavailable: ${agent} (${first.evidence.kind} on ${first.evidence.channel}): ${first.evidence.excerpt}`)

  const originalReviewer = String(lane.reviewer || "").trim()
  let reassigned = false

  for (const candidate of resolveFallbackReviewerChain({ lane, config })) {
    const covered = new Set(currentClaimOutageEvidence(await readLaneEvents(repoRoot, laneId), { laneId })
      .map((item) => String(item.agent || "").trim().toLowerCase()))
    if (covered.has(candidate)) continue

    // A backup can only end a review the lane names it for. The need is
    // recorded, and the dispatch runs either way: its exit is the evidence
    // the fallback needs.
    reassigned = await reassign({ reviewer: candidate, actor }) || reassigned
    const attempt = await dispatchCandidate(candidate, await readLane(), { laneId, runners, onEvent })
    if (!attempt.ran) {
      onEvent(`the fallback needs an observed exit from ${candidate}: ${attempt.reason}`)
      return { evidence: true, activated: false, reason: attempt.reason, reassigned, originalReviewer }
    }

    // The backup reviewed: its verdict is the lane's, and no fallback is
    // needed. The reassignment stays, recorded, because the lane's reviewer
    // really did change.
    const after = await readLane()
    if (serialize(after) !== beforeFingerprint && after.status !== "needs-review") {
      onEvent(`reviewer ${candidate} completed the review after ${agent} was unavailable`)
      return { evidence: true, activated: false, verdict: after, reassigned: true, originalReviewer }
    }

    const next = runnerExitEvidence({ agent: candidate, executable: attempt.executable, result: attempt.result })
    if (!next.ok) {
      onEvent(`reviewer ${candidate} failed without a provider outage (${next.reason}); no fallback`)
      return { evidence: true, activated: false, reason: next.reason, reassigned, originalReviewer }
    }
    await recordReviewerUnavailable(repoRoot, config, { laneId, actor: candidate, evidence: next.evidence })
    onEvent(`reviewer unavailable: ${candidate} (${next.evidence.kind} on ${next.evidence.channel}): ${next.evidence.excerpt}`)
  }

  const activation = await activateLocalReviewFallback(repoRoot, config, {
    lane,
    laneId,
    actor,
    evidence: currentClaimOutageEvidence(await readLaneEvents(repoRoot, laneId), { laneId }),
  })
  onEvent(activation.ok
    ? `local-review fallback active for ${Math.round(activation.windowMs / 60_000)}m: `
      + `no configured reviewer could run (${(activation.reviewers || []).join(", ")})`
    : `local-review fallback refused: ${activation.reason}`)
  return { evidence: true, activated: activation.ok, reason: activation.reason, reassigned, originalReviewer }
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
