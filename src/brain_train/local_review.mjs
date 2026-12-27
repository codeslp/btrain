import { confirmedApproval } from "./review/fix-proof.mjs"
import fs from "node:fs/promises"
import { reviewedHeadFlag } from "./review/verdict-intent.mjs"
import path from "node:path"
import { BtrainError, appendWorkflowEvent, consumeOverride, detectCurrentAgent, getRepoPaths, listActiveOverrides, patchHandoff } from "./core.mjs"
import { getReviewPolicy, parseDuration, stripTomlComment } from "./review/review-config.mjs"
import { orderCandidates } from "./review/labs.mjs"
import { verdictStamp } from "./review/continuity.mjs"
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

    if (event?.type === "fix-confirmed" && status === "ready-for-pr") {
      return confirmedApproval(events, event, lane, laneId || "") ? "peer" : false
    }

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
async function authorizePrLink(repoRoot, { lane = {}, laneId = "", now = Date.now() } = {}) {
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
  "End this job with `btrain handoff resolve` or `btrain handoff request-changes`. Stop after recording the verdict, even if the lane shows another action.",
])

/**
 * The prompt one dispatched reviewer receives: the lane's `bth` prompt and the
 * policy above. Pure, so the CLI-level test can compare it with the argv the
 * runner was given.
 */
export function buildReviewerDispatchPrompt(basePrompt, { laneId = "", reviewHead = "" } = {}) {
  const base = String(basePrompt || "").trim()
  const lane = String(laneId || "").trim()
  const laneArg = lane ? ` --lane ${lane}` : ""
  const headFlag = reviewedHeadFlag(reviewHead)
  const verdictArg = headFlag ? `${laneArg} ${headFlag}` : laneArg
  const lines = REVIEWER_DISPATCH_POLICY_LINES.map((line) => (
    line.startsWith("End this job")
      ? `End this job with \`btrain handoff resolve${verdictArg} --summary "..."\` or `
        + `\`btrain handoff request-changes${verdictArg} --reason-code <code> --summary "..."\`. `
        + `The first verdict is final, so never run either to test it. Stop after recording the verdict, even if the lane shows another action.`
      : line
  ))
  lines.unshift(`For reproducible local tests use \`btrain review check${laneArg} -- npm test\` or \`btrain review check${laneArg} -- node --test <files>\`. Repeat each command on retry to validate and reuse matching results. Use --fresh before -- to rerun. Run other checks directly.`)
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
export const LOCAL_REVIEW_FALLBACK_REVOKED_EVENT = "local-review-fallback-revoked"
const REVIEWER_OUTAGE_ENDED_EVENT = "reviewer-outage-ended"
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
 * then the rest.
 *
 * `[review].reviewer_order` decides the rest when it is configured. Most
 * deployments never wrote one, and reading the chain as "the assigned peer
 * alone" there turned that peer's own quota error into a repository-wide
 * outage — the fallback then stood on one provider's failure while a
 * configured reviewer from another lab was sitting there able to run. So
 * without an order the chain is derived: every configured agent with a `cli`
 * runner that could review this lane, other-lab first, then same-lab
 * (spec 023 FR-2 order). A `notify` runner never runs and so is never a
 * backup; a prior author and the owner are not candidates.
 *
 * A name in an explicit order is kept as configured, `notify` included: the
 * operator named it, and a reviewer that cannot run keeps the fallback shut,
 * which is the safe direction.
 */
export function resolveFallbackReviewerChain({ lane = {}, config = {} } = {}) {
  const owner = String(lane.owner || "").trim().toLowerCase()
  const chain = []
  const add = (value) => {
    const name = String(value || "").trim().toLowerCase()
    if (name && name !== owner && !chain.includes(name)) chain.push(name)
  }
  add(lane.reviewer)
  const configured = getReviewPolicy(config).reviewerOrder || []
  if (configured.length > 0) {
    for (const name of configured) add(name)
    return chain
  }
  const candidates = orderCandidates(config, { owner: lane.owner || "" })
  for (const name of [...candidates.otherLab, ...candidates.sameLab]) add(name)
  return chain
}

/** `[review].local_review_fallback_window`, 30 minutes by default. */
export function getLocalReviewFallbackWindowMs(config = {}) {
  const raw = stripTomlComment(config?.review?.local_review_fallback_window)
  return parseDuration(typeof raw === "string" ? raw : "") ?? FALLBACK_WINDOW_DEFAULT_MS
}

export const FALLBACK_REFUSALS = Object.freeze({
  NO_REVIEWERS: "no-configured-reviewers",
  NO_BACKUP: "no-configured-backup",
  MISSING_EVIDENCE: "missing-quota-evidence",
  STALE_EVIDENCE: "stale-quota-evidence",
})

/** The fix text for a repository whose roster offers the lane no backup. */
export function describeMissingBackupReviewer(laneId = "") {
  const laneArg = laneId ? ` --lane ${laneId}` : ""
  return "The automatic fallback needs a second reviewer to be out of usage too, and this repository "
    + "configures none for the lane. Register another reviewer with a cli runner and a lab "
    + '(`[agents.runners]`, `[agents.labs]`), or name the order explicitly in `[review].reviewer_order`. '
    + `For this lane now, ask a human: btrain override grant --action local-review${laneArg} `
    + '--requested-by <agent> --confirmed-by <human> --reason "...".'
}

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
  // The assigned peer alone is not a chain. One provider's quota error is
  // that provider being out, not every reviewer being out, and a repository
  // that configures no backup gets the refusal and the audited human
  // override — never an automatic bypass of peer review.
  if (chain.length < 2) return { ok: false, reason: FALLBACK_REFUSALS.NO_BACKUP, missing: [], stale: [], reviewers: chain }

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
// fallback exists only while no reviewer can run. `local-review-fallback-revoked`
// is the entry the loop writes when a dispatched reviewer's provider answered,
// so a reader of the log sees the outage end where it ended.
const FALLBACK_REVOKING_TYPES = new Set([
  "resolve", "request-changes", "review-verdict", LOCAL_REVIEW_FALLBACK_REVOKED_EVENT, REVIEWER_OUTAGE_ENDED_EVENT,
])

// The statuses an outage observation, and the fallback it authorizes, may
// legitimately stand in: the review they stand in for, and the PR flow they
// admitted the lane to (LaneLock `OutageOnlyWhileAuthorized`).
const FALLBACK_LIVE_STATUSES = new Set([...PR_STATUSES, "needs-review"])

/**
 * Whether `event` withdraws the authorization of the review attempt in hand.
 * The two folds below — the live fallback and the outage evidence of the
 * current attempt — ask this one question, because an attempt's authorization
 * and the observations that produced it always end together.
 *
 * Two shapes of entry say so:
 *
 * - an event type: a fresh claim, a local change request, a watchdog repair,
 *   or a reviewer that ran;
 * - a status snapshot that leaves local review and the PR flow. GitHub
 *   feedback arrives only in this shape: `btrain pr poll --apply` records an
 *   `update` event with `details.transitionEvent` "pr-poll" and `after.status`
 *   "changes-requested", never the handoff `request-changes` event. The bots
 *   sending the work back ends the cycle the fallback authorized, so the next
 *   head needs its own authorization — a peer, or a fresh outage with current
 *   evidence.
 *
 * `needs-review` is the review attempt itself, so an ordinary update there
 * withdraws nothing. The decision and grant folds above are stricter: any
 * non-PR snapshot retires a peer approval or an override grant, and neither
 * has a status it lives in.
 */
function withdrawsReviewAuthorization(event) {
  if (WITHDRAWAL_EVENTS.has(event?.type) || FALLBACK_REVOKING_TYPES.has(event?.type)) return true
  const status = String(event?.after?.status || "")
  return Boolean(status) && !FALLBACK_LIVE_STATUSES.has(status)
}

/**
 * The live fallback of a lane, or null. Log order binds it to uninterrupted
 * work, as it does an override grant: a new claim, a change request, a
 * watchdog repair, a successful local dispatch, or bot feedback that sends the
 * work back (`withdrawsReviewAuthorization`) retires it, and it expires at the
 * end of its window. Nothing carries over from an earlier claim or cycle.
 */
export function localReviewFallbackState(events, { laneId = "", now = Date.now() } = {}) {
  let active = null
  for (const event of events) {
    if (event?.type === LOCAL_REVIEW_FALLBACK_EVENT && (event.laneId || "") === (laneId || "")) {
      active = event.details || {}
      continue
    }
    if (withdrawsReviewAuthorization(event)) {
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

// A PR's head is the lane's branch only when it is the same branch in the
// repository the lane's branch lives in. Branch names are case-sensitive in
// git and on GitHub, so they are compared verbatim.
//
// A lane that pushes to a fork opens a cross-repository PR, and that PR is
// the lane's own: `laneRepo.head` is where this branch pushes, resolved from
// git, and a cross-repository head must match it exactly. Any other fork, and
// a head repository GitHub did not report, is not this lane's branch — the
// lane's own head is a thing btrain can name, so an unnameable one is never
// assumed. A same-repository PR read without the head fields is the
// repository `gh pr list --head <branch>` was asked about.
function isLaneHeadPr(pr, laneBranch, laneRepo) {
  if (String(pr?.headRefName || "").trim() !== laneBranch) return false
  if (String(pr?.state || "OPEN").trim().toUpperCase() !== "OPEN") return false
  const owner = String(pr?.headRepositoryOwner?.login || pr?.headRepositoryOwner || "").trim().toLowerCase()
  const name = String(pr?.headRepository?.name || pr?.headRepository || "").trim().toLowerCase()
  if (pr?.isCrossRepository === true) {
    const head = laneRepo.head || {}
    if (!head.owner || !head.name || !owner || !name) return false
    return owner === head.owner && name === head.name
  }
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
    head: repo.head
      ? {
        owner: String(repo.head.owner || "").trim().toLowerCase(),
        name: String(repo.head.name || "").trim().toLowerCase(),
      }
      : null,
  }
  const match = (Array.isArray(openPrs) ? openPrs : []).find((pr) => isLaneHeadPr(pr, laneBranch, laneRepo))
  if (!match) return null
  const linked = String(lane.prNumber || "").trim()
  const number = String(match.number ?? "").trim()
  const isLinked = Boolean(linked && linked === number)
  const peerApproved = laneWasPeerApproved(events, lane, laneId)
  // The PR heads the very commit the peer approved. It was not opened before
  // review: it is reviewed and not linked, which this audit does not report.
  // Only the recorded approval and the two revisions decide; a PR read without
  // a head revision is audited as before.
  const reviewedHead = String(lane.reviewHead || "").trim().toLowerCase()
  const prHead = String(match.headRefOid || "").trim().toLowerCase()
  const headsApprovedCommit = Boolean(peerApproved && reviewedHead && prHead && reviewedHead === prHead)
  if (peerApproved && (isLinked || headsApprovedCommit)) return null
  if (isLinked && localReviewFallbackState(events, { laneId, now })) return null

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
 * The reviewer-unavailable observations of the live review attempt, newest
 * last.
 *
 * Scoped three ways, because the fallback stands in for *one* review of
 * *this* claim:
 *
 * - a withdrawal (a fresh claim, a change request, a watchdog repair, bot
 *   feedback that sends the work back) clears it: an outage observed before it
 *   authorizes nothing;
 * - so does the end of a review attempt — a verdict, or a reviewer whose
 *   provider answered — because the next attempt is a new question;
 * - with `windowMs`, an observation older than the window is dropped. It is
 *   no longer current, so it can neither authorize a fallback nor stand in
 *   for the observation this attempt still owes.
 */
export function currentClaimOutageEvidence(events, { laneId = "", now = Date.now(), windowMs = 0 } = {}) {
  const evidence = []
  for (const event of events) {
    if (withdrawsReviewAuthorization(event)) {
      evidence.length = 0
      continue
    }
    if (event?.type === REVIEWER_UNAVAILABLE_EVENT && (event.laneId || "") === (laneId || "")
      && event.details?.source === EVIDENCE_SOURCE_RUNNER_EXIT) evidence.push(event.details)
  }
  if (!(windowMs > 0)) return evidence
  return evidence.filter((item) => {
    const at = Date.parse(String(item?.observedAt || ""))
    return !Number.isNaN(at) && at <= now && now - at <= windowMs
  })
}

/** One line for `btrain handoff` when a lane runs on the fallback. */
function describeLocalReviewFallback(state) {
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
async function recordPrOpenedBeforeReviewOnce(repoRoot, config, { laneId = "", actor = "", finding, events } = {}) {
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
    // Where this branch pushes, which is the fork for a fork-based lane and
    // the PR target otherwise. Resolved separately from the target so a PR on
    // the lane's own fork is still the lane's PR.
    const headRest = prFlow.restIdentityFor(
      await prFlow.resolveBranchHeadRepository(repoRoot, branch).catch(() => ""),
    )
    const repo = {
      ...(rest ? { owner: rest.owner, name: rest.repo } : {}),
      ...(headRest ? { head: { owner: headRest.owner, name: headRest.repo } } : {}),
    }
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
function formatPrBeforeReviewWarnings(findings, { indent = "  " } = {}) {
  if (!findings || findings.length === 0) return ""
  return `\n\nPR audit:\n${findings.map((finding) => `${indent}${PR_OPENED_BEFORE_REVIEW}: ${finding.warning}`).join("\n")}`
}

/** The `handoff` lines for every probed lane that runs on the fallback. */
async function collectLocalReviewFallbackNotes(repoRoot, lanes = []) {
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
 *
 * `findings` and `fallbacks` travel with the text so a caller can ask whether
 * there is anything to report without reading the prose. `btrain handoff
 * --since` needs exactly that: a PR opened by hand moves no field of the lane
 * record, so the state hash still matches, and the compact "unchanged" answer
 * must stay compact for a lane that has nothing to report.
 */
export async function buildLocalReviewGuidance(repoRoot, config, { lanes = [], actor = "", prFlowEnabled = true } = {}) {
  const fallbacks = await collectLocalReviewFallbackNotes(repoRoot, lanes)
  const findings = await collectPrBeforeReviewFindings(repoRoot, config, { lanes, actor, prFlowEnabled })
  return {
    findings,
    fallbacks,
    reportable: findings.length > 0 || fallbacks.length > 0,
    text: (fallbacks.length > 0 ? `\n\nActive local-review fallback:\n${fallbacks.join("\n")}` : "")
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

/** The live fallback of a lane read from its log, or null. */
export async function readLocalReviewFallback(repoRoot, { laneId = "", now = Date.now() } = {}) {
  return localReviewFallbackState(await readLaneEvents(repoRoot, laneId), { laneId, now })
}

// An explicit retry after a full provider outage rechecks the assigned
// chain. An expired outage is a routing hint only. It grants no authority.
export async function readReviewerRecovery(repoRoot, laneId) {
  const events = await readLaneEvents(repoRoot, laneId)
  const boundary = events.findLast(event => event.type === "review-request" ||
    event.type === LOCAL_REVIEW_FALLBACK_EVENT || withdrawsReviewAuthorization(event))
  return {
    standingFallback: localReviewFallbackState(events, { laneId }),
    retryOutage: boundary?.type === LOCAL_REVIEW_FALLBACK_EVENT && (boundary.laneId || "") === laneId,
  }
}

/**
 * Retire the lane's fallback because a dispatched reviewer's provider
 * answered, and report whether this call wrote the entry.
 *
 * The fallback exists only while no reviewer can run, so a reviewer that ran
 * ends it at once instead of leaving the window open: a dispatch that
 * submitted the verdict, and a review report that exits 0 and leaves the
 * verdict to the peer, are both a reviewer that ran. A runner that failed
 * generically never reaches here, and never grants the fallback either.
 *
 * `state` is the fallback the caller saw *before* the dispatch, because a
 * verdict submitted during it already retires the fallback and the log then
 * no longer says one was standing. The entry names which dispatch ended it.
 */
export async function revokeLocalReviewFallback(repoRoot, config, { laneId = "", actor = "", reason = "reviewer-ran", state } = {}) {
  const standing = state === undefined ? await readLocalReviewFallback(repoRoot, { laneId }) : state
  if (!standing) {
    const events = await readLaneEvents(repoRoot, laneId)
    if (currentClaimOutageEvidence(events, { laneId }).length) {
      await appendWorkflowEvent(repoRoot, config, {
        type: REVIEWER_OUTAGE_ENDED_EVENT, actor, laneId, details: { reason },
      })
    }
    return { revoked: false }
  }
  await appendWorkflowEvent(repoRoot, config, {
    type: LOCAL_REVIEW_FALLBACK_REVOKED_EVENT,
    actor,
    laneId,
    details: {
      reason,
      activatedAt: standing.activatedAt,
      expiresAt: standing.expiresAt,
      reviewers: standing.reviewers || [],
    },
  })
  return { revoked: true, activatedAt: standing.activatedAt }
}

/**
 * Name a backup reviewer on the lane through the ordinary reassignment, so
 * the backup's verdict is the assigned peer's.
 *
 * The orchestrator decides *that* a backup is tried; this is how the lane
 * learns it, and it is the same `handoff update --reviewer` a person runs. All
 * of that command's guards apply — author separation (spec 005 FR-5), the
 * same-lab rule and its audited override (spec 023 FR-3), and the transition
 * gate — so a backup the policy refuses stays refused and the caller gets the
 * reason. Nothing here can hand the role to an agent the ordinary command
 * would not.
 */
export async function assignBackupReviewer(repoRoot, { laneId = "", reviewer = "", actor = "" } = {}) {
  try {
    // An inline literal with no spread, so the internal-options scan can read
    // every key this passes (test/cli-internal-options.test.mjs). Both keys
    // are documented `handoff update` flags, not internal options.
    await patchHandoff(repoRoot, { lane: laneId || undefined, reviewer, actor })
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: error?.message || String(error) }
  }
}

/**
 * The prompt one dispatch receives. A reviewer's turn carries the review
 * policy; a writer's turn is untouched.
 */
export function dispatchPromptFor(loopPrompt, { laneId = "", status = "", reviewHead, reviewBase, formal = "" } = {}) {
  if (["in-progress", "changes-requested"].includes(status) && formal) return [loopPrompt, formal].join("\n")
  if (status === "fix-confirmation") {
    return [loopPrompt, "Review only git diff " + reviewBase + ".." + reviewHead + ". Confirm with btrain handoff confirm-fix or commit your amendment and hand off for review."].join("\n")
  }
  if (status !== "needs-review") return loopPrompt
  const prompt = [buildReviewerDispatchPrompt(loopPrompt, { laneId, reviewHead }), formal].filter(Boolean).join("\n")
  if (!reviewHead || !reviewBase) return prompt
  return `${prompt}\nReview the pinned commits with \`git diff ${reviewBase}...${reviewHead}\`.`
}

export function codexPeerReviewArgs(args, { model, npx, repoRoot, prompt }) {
  const reasoning = args.find((arg) => /^model_reasoning_effort=(?:"(?:minimal|low|medium|high|xhigh)"|(?:minimal|low|medium|high|xhigh))$/.test(arg))
  const reviewPrompt = prompt.split("\n").filter((line) => !line.startsWith("End this job") && !line.startsWith("For reproducible local tests")).join("\n")
  return [
    ...(npx ? ["@openai/codex"] : []),
    "exec", "--json", "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules",
    "--disable", "apps", "--disable", "plugins",
    "-c", 'approval_policy="never"', "-c", "mcp_servers={}",
    ...(model && !model.startsWith("-") ? ["--model", model] : []),
    ...(reasoning ? ["-c", reasoning] : []),
    "-C", repoRoot,
    `${reviewPrompt}\nYour shell is read-only. Return exactly one JSON object as your final answer. `
      + 'Use {"verdict":"resolve","summary":"..."} to approve. '
      + 'Use {"verdict":"request-changes","summary":"...","reasonCode":"spec-mismatch"} to request changes. '
      + "btrain records this local verdict after you exit. End your review there.",
  ]
}

// Codex cannot write the repository in its read-only sandbox. The parent
// accepts only the final agent message and routes it through the scoped CLI.
export function codexPeerVerdictArgs(events, { reviewHead = "" } = {}) {
  let message
  for (const line of events.split("\n")) {
    try {
      const event = JSON.parse(line)
      if (event.type === "item.completed" && event.item?.type === "agent_message") message = event.item.text
    } catch {
      // Ignore diagnostics and malformed event lines.
    }
  }
  if (typeof message !== "string") return
  try {
    const { verdict, summary, reasonCode } = JSON.parse(message)
    if (!["resolve", "request-changes"].includes(verdict) || typeof summary !== "string"
      || !summary.trim() || summary.trim().startsWith("--")) return
    const args = ["handoff", verdict, "--summary", summary.trim()]
    // The final JSON answer is already a deliberate verdict on this head.
    if (reviewHead) args.push("--reviewed-head", reviewHead)
    if (verdict === "request-changes") {
      const reason = typeof reasonCode === "string" && /^[a-z][a-z-]*$/.test(reasonCode) ? reasonCode : "spec-mismatch"
      args.push("--reason-code", reason)
    }
    return args
  } catch {
    return undefined
  }
}

export function requirePrOwner(config, lane, { command, actor, allow, flag }) {
  const identity = detectCurrentAgent(config)
  // An explicit runtime pin still names an actor outside the configured roster.
  const runtime = identity.status === "verified"
    ? identity.agentName
    : String(process.env.BTRAIN_AGENT || process.env.BRAIN_TRAIN_AGENT || "").trim()
  const named = String(actor || "").trim()
  const acting = runtime || named
  const owner = String(lane.owner || "").trim()
  if (runtime && named && runtime.toLowerCase() !== named.toLowerCase()) {
    throw new BtrainError({
      message: `\`${command}\` was asked to act as ${named}, but the runtime agent is ${runtime}.`,
      fix: `Ask the lane owner (${owner || "unassigned"}) to run it with their own identity.`,
    })
  }
  const reviewOnly = process.env.BTRAIN_PEER_REVIEW === "1"
  if (!reviewOnly && (allow || !owner || !acting || acting.toLowerCase() === owner.toLowerCase())) return
  throw new BtrainError({
    message: `\`${command}\` is not available to ${acting || "this session"} on this lane.`,
    reason: reviewOnly ? "This session is limited to dispatched peer review." : "This step requires the lane owner.",
    fix: `Ask the lane owner (${owner || "unassigned"}) to run it.`
      + (reviewOnly ? "" : ` An explicitly authorized delegate can pass ${flag}.`),
  })
}

export function validateDispatchedVerdict(current, actor) {
  if (process.env.BTRAIN_PEER_REVIEW !== "1") return
  if (current.status !== "needs-review" || current.lastUpdated !== verdictStamp(actor)
    || String(current.reviewer || "").trim().toLowerCase() !== String(actor || "").trim().toLowerCase()) {
    throw new BtrainError({
      message: "The dispatched peer review has ended.",
      fix: `Ask the lane owner (${current.owner || "unassigned"}) to take the next action.`,
    })
  }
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
// can name is named through the ordinary reassignment, so its verdict is the
// assigned peer's; a candidate the reassignment refuses is still dispatched,
// because its exit is the evidence the fallback needs.
//
// A backup whose provider answered is a reviewer that ran, not an outage and
// not a runner failure. It is the same reviewer the loop would have started
// directly, so it leaves by the same door: `reviewerRan` hands the dispatch
// back to the loop's own result handling — a Cursor review report ends the
// round as a review report, and any other completed dispatch ends it as a
// completed dispatch — instead of this module restating either outcome.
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
 *
 * A backup dispatch is a review, so it is always built as one: the reviewer's
 * prompt, the reviewer's read-only phase, and `peerReview`. Reading the phase
 * off the lane's current status would widen it the moment the status moves —
 * a peer that approves mid-chain turns `needs-review` into `ready-for-pr`,
 * and the loop's table answers "pr" for that. The phase still comes from the
 * loop's own table, asked about a lane in review, so one place keeps the
 * mapping.
 */
async function dispatchCandidate(candidate, candidateLane, { laneId, runners, onEvent, repoRoot, config }) {
  const formal = await (await import("./formal/index.mjs")).guidance(repoRoot, config, laneId, candidateLane)
  const runner = runners.resolve(candidate, {
    prompt: dispatchPromptFor(runners.loopPrompt, { ...candidateLane, laneId, status: "needs-review", formal }),
    permissionPhase: runners.permissionPhase({ ...candidateLane, status: "needs-review" }),
    peerReview: true,
  })
  if (runner.type !== "cli") return { ran: false, reason: "no-runner" }
  try {
    return {
      ran: true,
      executable: path.basename(runner.command || ""),
      // What the loop needs to finish this round as the dispatch it was: the
      // runner's own report mode and how it is named in a history entry.
      reviewReport: runner.reviewReport === true,
      displayCommand: runner.displayCommand || "",
      result: await runners.execute(candidate, runner, { reviewState: candidateLane }),
    }
  } catch (error) {
    onEvent(`reviewer ${candidate} could not be dispatched: ${error.message}`)
    return { ran: false, reason: "dispatch-error" }
  }
}

export async function driveReviewerOutage(repoRoot, config, {
  allowBackup = true,
  backupBudget = Infinity,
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
  // Read before any backup is dispatched: a backup that reviews submits the
  // verdict, which retires the fallback on its own, and the entry below is
  // what names the dispatch that ended it.
  const standingFallback = await readLocalReviewFallback(repoRoot, { laneId })
  const windowMs = getLocalReviewFallbackWindowMs(config)
  const observations = async () => currentClaimOutageEvidence(await readLaneEvents(repoRoot, laneId), {
    laneId, now: Date.now(), windowMs,
  })
  await recordReviewerUnavailable(repoRoot, config, { laneId, actor: agent, evidence: first.evidence })
  onEvent(`reviewer unavailable: ${agent} (${first.evidence.kind} on ${first.evidence.channel}): ${first.evidence.excerpt}`)

  const originalReviewer = String(lane.reviewer || "").trim()
  // Keep the assigned provider's evidence, but a linked PR cannot rotate
  // reviewers or open a new outage fallback from this failure.
  if (lane.prNumber) {
    return { evidence: true, activated: false, reason: "pr-linked", reassigned: false, originalReviewer }
  }
  let reassigned = false

  /**
   * The result to return when `state` shows the review already finished, or
   * null to carry on with this candidate. A reviewer reviewed, so a standing
   * fallback is retired here as it is after a backup's own verdict.
   */
  const stopForVerdict = async (state, candidate) => {
    if (serialize(state) === beforeFingerprint || state.status === "needs-review") return null
    onEvent(`lane left local review while ${agent} was unavailable; ${candidate} was not dispatched`)
    await revokeLocalReviewFallback(repoRoot, config, {
      laneId, actor: state.reviewer || actor, reason: "reviewer-ran", state: standingFallback,
    })
    return { evidence: true, activated: false, verdict: state, reassigned, originalReviewer }
  }

  for (const candidate of resolveFallbackReviewerChain({ lane, config })) {
    // Only a current observation of this review attempt covers a candidate.
    // An expired one proves nothing about the provider now, so skipping the
    // candidate for it would refuse the fallback for stale evidence it could
    // have replaced with fresh evidence.
    const covered = new Set((await observations()).map((item) => String(item.agent || "").trim().toLowerCase()))
    if (covered.has(candidate)) continue
    if (!allowBackup || backupBudget <= 0) {
      onEvent("Review round limit reached. Run the loop again to try another reviewer.")
      return { evidence: true, activated: false, reason: "round-limit", reassigned, originalReviewer }
    }

    // Walking the chain takes time, and the assigned peer can finish the
    // review inside it — its own runner failing is not the peer giving up.
    // The live review is checked before the lane is reassigned and again
    // before a runner is selected, because the reassignment takes time too: a
    // lane that has left `needs-review` gets no backup at all. Reassigning or
    // dispatching then would act on another claim's work, and the verdict in
    // hand is the lane's.
    const stale = await stopForVerdict(await readLane(), candidate)
    if (stale) return stale

    // A backup can only end a review the lane names it for, so the lane is
    // asked to name it. The ordinary reassignment decides: when it refuses —
    // a same-lab backup with no audited override, a prior author — the need
    // is recorded instead and the dispatch still runs, because its exit is
    // the evidence the fallback needs.
    reassigned = await reassign({ reviewer: candidate, actor }) || reassigned
    const snapshot = await readLane()
    const raced = await stopForVerdict(snapshot, candidate)
    if (raced) return raced
    const attempt = await dispatchCandidate(candidate, snapshot, { laneId, runners, onEvent, repoRoot, config })
    if (!attempt.ran) {
      onEvent(`the fallback needs an observed exit from ${candidate}: ${attempt.reason}`)
      return { evidence: true, activated: false, reason: attempt.reason, reassigned, originalReviewer }
    }

    backupBudget -= 1

    // The backup reviewed: its verdict is the lane's, and no fallback is
    // needed. The reassignment stays, recorded, because the lane's reviewer
    // really did change.
    const after = await readLane()
    if (serialize(after) !== beforeFingerprint && after.status !== "needs-review") {
      onEvent(`reviewer ${candidate} completed the review after ${agent} was unavailable`)
      // A reviewer reviewed, so any fallback an earlier attempt left standing
      // is over: this lane has a peer verdict again.
      await revokeLocalReviewFallback(repoRoot, config, {
        laneId, actor: candidate, reason: "reviewer-ran", state: standingFallback,
      })
      return { evidence: true, activated: false, verdict: after, reassigned: true, originalReviewer }
    }

    // The backup's provider answered without a verdict: a Cursor review
    // report, or any dispatch that simply exited 0. A reviewer ran, so the
    // outage is over and the round is that dispatch's to finish — the loop
    // hands it to the same handling an assigned reviewer's dispatch gets.
    if (attempt.result?.status === "completed") {
      onEvent(`reviewer ${candidate} ran after ${agent} was unavailable; no fallback`)
      await revokeLocalReviewFallback(repoRoot, config, {
        laneId, actor: candidate, reason: "reviewer-ran", state: standingFallback,
      })
      return {
        evidence: true,
        activated: false,
        reassigned,
        originalReviewer,
        reviewerRan: {
          agent: candidate,
          reviewReport: attempt.reviewReport === true,
          displayCommand: attempt.displayCommand,
          result: attempt.result,
        },
      }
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
    evidence: await observations(),
  })
  onEvent(activation.ok
    ? `local-review fallback active for ${Math.round(activation.windowMs / 60_000)}m: `
      + `no configured reviewer could run (${(activation.reviewers || []).join(", ")})`
    : `local-review fallback refused: ${activation.reason}`
      + (activation.reason === FALLBACK_REFUSALS.NO_BACKUP ? `. ${describeMissingBackupReviewer(laneId)}` : ""))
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
