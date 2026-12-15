// Spec 024 FR-6, FR-7, FR-9, FR-13, FR-15: the card, the reply line of each
// kind, and the board. Pure. Imports nothing from core.mjs.
//
// Templates are data: strings with `{field}` placeholders. A placeholder is
// filled only from a field set that this module or events.mjs built with
// `prepareAgentText`, so no agent-written text reaches a message unescaped.
// `test/slack-render.test.mjs` checks that every placeholder of every template
// names a prepared field.
//
// btrain writes two kinds of markup itself, never from agent text: a mention
// of a configured ID (`<@U…>`) and the PR link of the `ready-to-merge` reply
// (`<https://github.com/…/pull/N|PR #N>`). Each is checked against a strict
// shape before it is written.
//
// Every reply starts with the repository name and the developer label (FR-14,
// FR-16, T025), so replies from several repositories and developers in one
// channel stay apart. The card carries both as FR-6 orders its fields.

import { capMessage, flattenLines, MAX_MESSAGE_CHARS, prepareAgentText, scrubSecrets } from "./text.mjs"
import { CARD_REFRESH, KIND_TABLE } from "./events.mjs"

export const DEFAULT_TASK_CHARS = 300

// FR-6 field order; FR-13 labels. One line per string.
export const CARD_LINES = Object.freeze([
  "{repo} · lane {lane} · {status}",
  "dev: {label}",
  "task: {task}",
  "owner: {owner}    reviewer: {reviewer}{tier}",
  "pr: {pr}    locks: {lockCount}",
  "updated: {updated}",
])

export const CARD_FIELDS = Object.freeze(["repo", "lane", "status", "label", "task", "owner", "reviewer", "tier", "pr", "lockCount", "updated"])

// One reply template per kind. A ` · ` segment whose placeholders are all
// empty is dropped, so a missing reason code leaves no empty segment.
export const REPLY_TEMPLATES = Object.freeze({
  "review-attempt": "review assigned · reviewer {reviewer}",
  "review-pickup": "review picked up · by {actor}",
  "review-unresponsive": "review attempt ended without a response",
  "review-fallback": "same-lab fallback · reviewer {reviewer}",
  "fix-applied": "reviewer fix applied · by {actor}",
  "fix-confirmed": "fix confirmed · by {actor}",
  "late-review": "late review · by {actor} · {verdict}",
  claimed: "{actor} claimed lane {lane}",
  "sent-to-review": "sent to review · reviewer {reviewer}",
  "changes-requested": "{actor} requested changes · {reasonCode} · \"{summary}\"",
  approved: "approved · {outcome}",
  "pr-linked": "PR #{prNumber} linked",
  "returned-to-pr": "changes pushed · PR #{prNumber} back in review",
  "ready-to-merge": "PR #{prNumber} clear · ready to merge",
  merged: "merged · lane resolved",
  abandoned: "lane resolved without a PR",
  "repair-needed": "needs repair · {reasonCode} · repair owner {repairOwner}",
  "repair-cleared": "repair cleared · back in progress",
  "repair-resolved": "lane resolved from repair",
  "repair-disposition": "repair disposition · {disposition}",
  "roles-changed": "owner {owner} · reviewer {reviewer}",
  "locks-changed": "locks now {lockCount}",
  override: "{actor} {overrideVerb} override · {overrideAction}",
  watchdog: "watchdog repair · {watchdogType}",
  "dispatch-failed": "reviewer dispatch failed · {reviewer}",
  "status-changed": "status {fromStatus} → {toStatus}",
})

// The start of every reply. Its fields come from the delivery context, not
// from the event, and are prepared here.
export const REPLY_PREFIX = "{repo} · dev: {label}"

// The fields events.mjs prepares (buildEventFields).
export const REPLY_FIELDS = Object.freeze([
  "lane", "actor", "owner", "reviewer", "fromStatus", "toStatus", "prNumber", "reasonCode", "repairOwner",
  "summary", "lockCount", "overrideAction", "overrideVerb", "watchdogType", "disposition", "outcome", "verdict",
])

export const BOARD_HEADER = "board · dev: {label}"
export const BOARD_REPO_LINE = "{repo}{stale}"
export const BOARD_LANE_LINE = "  lane {lane} · {status} · owner: {owner} · reviewer: {reviewer} · pr: {pr}"
export const BOARD_EMPTY_LINE = "  no active lanes"
export const BOARD_FIELDS = Object.freeze(["label", "repo", "stale", "lane", "status", "owner", "reviewer", "pr"])

// Statuses a board does not list.
const INACTIVE_STATUSES = new Set(["", "idle", "resolved"])

const MENTION_ID = /^[UW][A-Z0-9]{2,20}$/
// More IDs than this in one message is a misconfiguration, not a team.
const MAX_MENTIONS = 10
const GITHUB_PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}\/pull\/(\d{1,9})$/

/** The `{name}` placeholders of a template, in order. */
export function templateFields(template) {
  return [...String(template).matchAll(/\{([A-Za-z]+)\}/g)].map((match) => match[1])
}

// A second, idempotent guard on every substituted value: a value that came
// through prepareAgentText is unchanged by it (it holds no secret match, no
// control character, no `<`, `>`, or `://`), and one that did not, from a
// caller that built its own fields, still cannot produce markup, a link, a
// second line, or a secret. `&` is left alone so prepared text is not escaped
// twice.
function inert(value) {
  let text = scrubSecrets(String(value)).text
  text = flattenLines(text).text
  return text.replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("://", "[:]//")
}

function fill(template, fields) {
  return String(template).replace(/\{([A-Za-z]+)\}/g, (_, name) => (Object.hasOwn(fields, name) ? inert(fields[name]) : ""))
}

// Drop the ` · ` segments whose placeholders are all empty.
function fillSegments(template, fields) {
  const kept = []
  for (const segment of String(template).split(" · ")) {
    const names = templateFields(segment)
    if (names.length > 0 && names.every((name) => !fields[name])) continue
    kept.push(fill(segment, fields))
  }
  return kept.join(" · ")
}

function formatUpdated(lastUpdated) {
  const match = /(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(String(lastUpdated || ""))
  return match ? `${match[1]} ${match[2]} UTC` : "unknown"
}

function lockCountText(lockedFiles) {
  const count = Array.isArray(lockedFiles) ? lockedFiles.length : 0
  return `${count} ${count === 1 ? "file" : "files"}`
}

function displayStatus(lane) {
  return lane?.review?.display || lane?.display || lane?.displayStatus || lane?.status || "unknown"
}

/** The card's fields from current lane state, each prepared once. */
export function buildCardFields(lane = {}, context = {}) {
  const tier = lane.review?.tier || lane.reviewTier || context.reviewTier || ""
  const raw = {
    repo: context.repoName || "repository",
    lane: lane.lane || lane.laneId || lane._laneId || context.laneId || "",
    status: displayStatus(lane),
    label: context.label || "",
    task: lane.task || "",
    owner: lane.owner || "none",
    reviewer: lane.reviewer || "none",
    pr: lane.prNumber ? `#${lane.prNumber}` : "none",
    lockCount: lockCountText(lane.lockedFiles),
    updated: formatUpdated(lane.lastUpdated),
  }
  const fields = {}
  for (const [name, value] of Object.entries(raw)) {
    fields[name] = prepareAgentText(value, { maxChars: name === "task" ? context.taskChars || DEFAULT_TASK_CHARS : 200, singleLine: true })
  }
  fields.tier = tier ? ` (${prepareAgentText(tier, { maxChars: 40, singleLine: true })})` : ""
  return fields
}

/** The card: the thread's top message, rendered from current lane state (FR-6). */
export function renderCard(lane, context = {}) {
  const fields = buildCardFields(lane, context)
  return capMessage(CARD_LINES.map((line) => fill(line, fields)).join("\n"))
}

function mentionPrefix(context) {
  const ids = Array.isArray(context.mention) ? context.mention.map(String).filter((id) => MENTION_ID.test(id)) : []
  const kept = [...new Set(ids)].slice(0, MAX_MENTIONS)
  return kept.length > 0 ? `${kept.map((id) => `<@${id}>`).join(" ")} ` : ""
}

function prLink(context) {
  const match = GITHUB_PR_URL.exec(String(context.prUrl || ""))
  if (!match) return ""
  return ` · <${context.prUrl}|PR #${match[1]}>`
}

/**
 * `line` after the repository name and the developer label of `context`. A
 * missing name or label drops its segment. `line` must already be inert.
 */
export function prefixReply(line, context = {}) {
  const prefix = fillSegments(REPLY_PREFIX, {
    repo: prepareAgentText(context.repoName || "", { maxChars: 120, singleLine: true }),
    label: prepareAgentText(context.label || "", { maxChars: 80, singleLine: true }),
  })
  return prefix ? `${prefix} · ${line}` : line
}

/**
 * One reply line for a classified event (FR-7), or "" for `card-refresh`.
 * A mention is written only when the kind's row decided one and a configured
 * ID has the shape of a Slack user ID. The PR link is written only for
 * `ready-to-merge` and only for a GitHub pull request URL.
 */
export function renderReply(classified, context = {}) {
  const kind = classified?.kind
  if (!kind || kind === CARD_REFRESH || !Object.hasOwn(REPLY_TEMPLATES, kind)) {
    return ""
  }
  const fields = classified.fields && typeof classified.fields === "object" ? classified.fields : {}
  const line = prefixReply(fillSegments(REPLY_TEMPLATES[kind], fields), context)
  const link = kind === "ready-to-merge" ? prLink(context) : ""
  const mention = classified.mention ? mentionPrefix(context) : ""
  // Only the line is cut: the mention and the link are btrain's own markup
  // and are appended whole, so a cut never lands inside them.
  return `${mention}${capMessage(line, MAX_MESSAGE_CHARS - mention.length - link.length)}${link}`
}

/**
 * The board for one developer in one channel (FR-9): active lanes grouped by
 * repository. `repos` is `[{ repoName, lanes, stale }]`; a repository whose
 * state could not be read keeps its last lanes with `stale: true`.
 */
export function renderBoard(repos = [], context = {}) {
  const lines = [fill(BOARD_HEADER, { label: prepareAgentText(context.label || "", { maxChars: 80, singleLine: true }) })]
  for (const repo of Array.isArray(repos) ? repos : []) {
    lines.push(fill(BOARD_REPO_LINE, {
      repo: prepareAgentText(repo?.repoName || "repository", { maxChars: 120, singleLine: true }),
      stale: repo?.stale ? " (not refreshed)" : "",
    }))
    const active = (Array.isArray(repo?.lanes) ? repo.lanes : []).filter((lane) => !INACTIVE_STATUSES.has(lane?.status || ""))
    if (active.length === 0) {
      lines.push(BOARD_EMPTY_LINE)
      continue
    }
    for (const lane of active) {
      const fields = {}
      for (const [name, value] of Object.entries({
        lane: lane.lane || lane.laneId || lane._laneId || "",
        status: displayStatus(lane),
        owner: lane.owner || "none",
        reviewer: lane.reviewer || "none",
        pr: lane.prNumber ? `#${lane.prNumber}` : "none",
      })) {
        fields[name] = prepareAgentText(value, { maxChars: 120, singleLine: true })
      }
      lines.push(fill(BOARD_LANE_LINE, fields))
    }
  }
  return capMessage(lines.join("\n"))
}

/** Every kind of the table has a reply template; used by the tests. */
export function kindsWithoutTemplate() {
  return KIND_TABLE.map((row) => row.kind).filter((kind) => !Object.hasOwn(REPLY_TEMPLATES, kind))
}
