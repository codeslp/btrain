// pr-comments.mjs — `btrain handoff pull-pr` handler.
//
// Fetches GitHub PR comment surfaces (issue, review, inline) via `gh` CLI,
// shapes them into uniform records, persists deltas to an append-only JSONL
// log, and tracks per-surface cursors so subsequent pulls only return new
// content. Optional --show prints new comments inline; --acknowledge advances
// the cursor (marks new as read).
//
// Phase 1: subcommand only. The `btrain handoff` status surface and the
// CHANGES_REQUESTED pre-push gate are deliberate phase-2 follow-ups.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import path from "node:path"
import { resolveStateRoot } from "../worktree.mjs"
import fs from "node:fs/promises"
import { appendSourceSnapshots, createSourceSnapshot } from "../jev/evidence.mjs"

const execFileAsync = promisify(execFile)

const GH_MAX_BUFFER = 16 * 1024 * 1024

// ---- path helpers ----

export function getPrCommentsDir(repoRoot) {
  // Lane state: a linked worktree shares its main checkout's log.
  return path.join(resolveStateRoot(repoRoot), ".btrain", "pr-comments")
}

export function getPrCommentsLogPath(repoRoot, laneId, prNumber) {
  return path.join(getPrCommentsDir(repoRoot), `lane-${laneId}-${prNumber}.jsonl`)
}

export function getPrCommentsCursorsPath(repoRoot) {
  return path.join(getPrCommentsDir(repoRoot), "cursors.json")
}

export function getCursorKey(laneId, prNumber) {
  return `lane-${laneId}-${prNumber}`
}

// ---- cursor I/O ----

export async function readCursors(repoRoot) {
  const p = getPrCommentsCursorsPath(repoRoot)
  try {
    const raw = await fs.readFile(p, "utf8")
    return JSON.parse(raw)
  } catch (err) {
    if (err.code === "ENOENT") return {}
    throw err
  }
}

export async function writeCursors(repoRoot, cursors) {
  const p = getPrCommentsCursorsPath(repoRoot)
  await fs.mkdir(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(cursors, null, 2)}\n`, "utf8")
  await fs.rename(tmp, p)
}

// ---- JSONL log I/O ----

// Dedup-on-append: any comment whose (surface, id) pair already exists in the
// log is skipped. Returns the records that were actually appended so callers
// can report an accurate "N new" number independent of the read-cursor.
export async function appendComments(repoRoot, laneId, prNumber, comments) {
  if (!Array.isArray(comments) || comments.length === 0) return []
  const existing = await readComments(repoRoot, laneId, prNumber)
  const seen = new Set(existing.map((c) => `${c.surface}:${c.id}`))
  const fresh = comments.filter((c) => !seen.has(`${c.surface}:${c.id}`))
  if (fresh.length === 0) return []
  const logPath = getPrCommentsLogPath(repoRoot, laneId, prNumber)
  await fs.mkdir(path.dirname(logPath), { recursive: true })
  const lines = fresh.map((c) => JSON.stringify(c)).join("\n")
  await fs.appendFile(logPath, `${lines}\n`, "utf8")
  return fresh
}

export async function readComments(repoRoot, laneId, prNumber) {
  const logPath = getPrCommentsLogPath(repoRoot, laneId, prNumber)
  try {
    const raw = await fs.readFile(logPath, "utf8")
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch (err) {
    if (err.code === "ENOENT") return []
    throw err
  }
}

// ---- gh shellouts ----

export async function isGhAvailable() {
  try {
    await execFileAsync("gh", ["--version"])
    return true
  } catch {
    return false
  }
}

export async function getRepoIdentity(repoRoot) {
  const { stdout } = await execFileAsync(
    "gh",
    ["repo", "view", "--json", "owner,name,url", "-q", '.url + " " + .owner.login + "/" + .name'],
    { cwd: repoRoot, maxBuffer: GH_MAX_BUFFER },
  )
  // The URL is asked for so the host can travel with the pair, but it is not
  // required: an answer carrying only `owner/repo` is read the way it always
  // was, and the request simply goes to gh's own host.
  const fields = stdout.trim().split(/\s+/).filter(Boolean)
  const isUrl = (value) => /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
  const slug = fields.find((field) => !isUrl(field) && field.includes("/"))
  if (!slug) {
    throw new Error(`Could not parse repo identity from gh: "${stdout.trim()}"`)
  }
  const [owner, repo] = slug.split("/")
  return { host: hostFromUrl(fields.find(isUrl)), owner, repo }
}

function hostFromUrl(url) {
  try {
    return new URL(String(url || "")).host
  } catch {
    return ""
  }
}

// `gh api` sends to the host gh last authenticated against unless it is told
// otherwise, so a repository on an enterprise host is addressed by name
// alone and the request goes to github.com. The host travels with the
// repository everywhere below.
export function ghHostArgs(host) {
  const value = String(host || "").trim()
  return value ? ["--hostname", value] : []
}

async function ghApiPaginated(endpoint, cwd, host = "") {
  const { stdout } = await execFileAsync(
    "gh",
    ["api", endpoint, ...ghHostArgs(host), "--paginate"],
    { cwd, maxBuffer: GH_MAX_BUFFER },
  )
  // --paginate concatenates JSON arrays as adjacent arrays; gh joins with no
  // delimiter for arrays. Safest: split by newlines that begin a new array,
  // or just rely on gh's stitching which already returns valid JSON for each
  // page. In practice the output is one valid array per page; we wrap in a
  // tolerant parse.
  return parseConcatenatedJsonArrays(stdout)
}

// Truncated or damaged output must never look like "no comments": a short
// list would silently hide review feedback. The message carries counts only —
// never a slice of the output — so comment text stays out of logs.
function incompleteGhOutputError(pagesParsed, characters) {
  return new Error(
    "GitHub output was incomplete: gh --paginate returned "
    + `${characters} characters holding ${pagesParsed} complete page(s) plus unparsed trailing data. `
    + "Re-run the fetch.",
  )
}

export function parseConcatenatedJsonArrays(text) {
  // gh --paginate emits each page as a separate JSON array (arrays joined
  // with no separator). Split into individual arrays and concatenate.
  const trimmed = String(text ?? "").trim()
  if (!trimmed) return []
  // If it's a single valid JSON value, return as-is.
  try {
    const parsed = JSON.parse(trimmed)
    return Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    // Fall through to multi-array parser.
  }
  const out = []
  let pages = 0
  let depth = 0
  let start = -1
  let consumed = 0
  // A comment body may hold any number of unmatched brackets, so only
  // brackets outside JSON strings are counted. Inside a string a backslash
  // escapes the next character, including a quote or another backslash.
  let inString = false
  let escaped = false
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      if (depth === 0) throw incompleteGhOutputError(pages, trimmed.length)
      inString = true
    } else if (ch === "[") {
      if (depth === 0) start = i
      depth++
    } else if (ch === "]") {
      if (depth === 0) throw incompleteGhOutputError(pages, trimmed.length)
      depth--
      if (depth === 0) {
        const slice = trimmed.slice(start, i + 1)
        let parsed
        try {
          parsed = JSON.parse(slice)
        } catch {
          throw new Error(
            `GitHub output was incomplete: page ${pages + 1} of gh --paginate output `
            + `(${slice.length} characters) was not valid JSON. Re-run the fetch.`,
          )
        }
        out.push(...parsed)
        pages++
        start = -1
        consumed = i + 1
      }
    } else if (depth === 0 && ch.trim() !== "") {
      // Only whitespace is allowed between pages.
      throw incompleteGhOutputError(pages, trimmed.length)
    }
  }
  // An array that never closed, a string that never closed, or anything but
  // whitespace after the last complete page means the output was cut short.
  if (depth !== 0 || inString || trimmed.slice(consumed).trim() !== "") {
    throw incompleteGhOutputError(pages, trimmed.length)
  }
  return out
}

export async function fetchAllComments({ owner, repo, prNumber, cwd, host = "" }) {
  const issueComments = await ghApiPaginated(
    `repos/${owner}/${repo}/issues/${prNumber}/comments`,
    cwd,
    host,
  )
  const reviewComments = await ghApiPaginated(
    `repos/${owner}/${repo}/pulls/${prNumber}/comments`,
    cwd,
    host,
  )
  const reviews = await ghApiPaginated(
    `repos/${owner}/${repo}/pulls/${prNumber}/reviews`,
    cwd,
    host,
  )
  return { issueComments, reviewComments, reviews }
}

export async function fetchCaptureHead({ owner, repo, prNumber, cwd, host = "" }) {
  try {
    const { stdout } = await execFileAsync("gh", ["api", `repos/${owner}/${repo}/pulls/${prNumber}`, ...ghHostArgs(host), "--jq", ".head.sha"], { cwd, maxBuffer: GH_MAX_BUFFER })
    const head = stdout.trim()
    return /^[a-f0-9]{40}$/i.test(head) ? { head, observedAt: new Date().toISOString() } : { head: null, observedAt: null }
  } catch {
    // Evidence capture remains useful without a polling-time head.
    return { head: null, observedAt: null }
  }
}

// ---- comment shaping ----

export function shapeComments({ issueComments, reviewComments, reviews }) {
  const out = []
  const unsubmittedReviewIds = new Set((reviews || [])
    .filter((review) => review.id != null && (review.state === "PENDING" || !review.submitted_at))
    .map((review) => review.id))
  for (const c of issueComments || []) {
    out.push({
      surface: "issue",
      id: c.id,
      author: c.user?.login || "unknown",
      body: c.body || "",
      url: c.html_url,
      at: c.created_at,
      updatedAt: c.updated_at || null,
    })
  }
  for (const c of reviewComments || []) {
    if (unsubmittedReviewIds.has(c.pull_request_review_id)) continue
    out.push({
      surface: "inline",
      id: c.id,
      author: c.user?.login || "unknown",
      body: c.body || "",
      url: c.html_url,
      at: c.created_at,
      file: c.path || null,
      line: c.line ?? c.original_line ?? null,
      review_id: c.pull_request_review_id || null,
      // GitHub moves commit_id forward to newer heads; original_commit_id keeps
      // the commit the comment was written on (same order as pr-flow.mjs).
      reviewedCommit: c.original_commit_id || c.commit_id || null,
    })
  }
  for (const r of reviews || []) {
    if (r.state === "PENDING" || !r.submitted_at) continue
    // Reviews without a body and without state CHANGES_REQUESTED/APPROVED are
    // usually empty wrappers — skip those, the line comments carry the content.
    if (!r.body && r.state === "COMMENTED") continue
    out.push({
      surface: "review",
      id: r.id,
      author: r.user?.login || "unknown",
      body: r.body || "",
      state: r.state || null,
      url: r.html_url,
      at: r.submitted_at,
      reviewedCommit: r.commit_id || null,
    })
  }
  out.sort((a, b) => {
    const ta = new Date(a.at || 0).getTime()
    const tb = new Date(b.at || 0).getTime()
    if (ta !== tb) return ta - tb
    return (a.id || 0) - (b.id || 0)
  })
  return out
}

// ---- delta + cursor logic ----

export function filterDeltas(comments, surfaceCursors) {
  return comments.filter((c) => {
    const cursor = surfaceCursors?.[c.surface]
    if (!cursor) return true
    return new Date(c.at).getTime() > new Date(cursor).getTime()
  })
}

export function advanceCursor(surfaceCursors, comments) {
  const updated = { ...(surfaceCursors || {}) }
  for (const c of comments) {
    const prev = updated[c.surface]
    if (!prev || new Date(c.at).getTime() > new Date(prev).getTime()) {
      updated[c.surface] = c.at
    }
  }
  return updated
}

export function countUnread(comments, surfaceCursors) {
  let unread = 0
  let changesRequested = 0
  for (const c of comments) {
    const cursor = surfaceCursors?.[c.surface]
    const isNew = !cursor || new Date(c.at).getTime() > new Date(cursor).getTime()
    if (!isNew) continue
    unread++
    if (c.surface === "review" && c.state === "CHANGES_REQUESTED") {
      changesRequested++
    }
  }
  return { unread, changesRequested }
}

// ---- formatting for --show ----

export function formatComment(c) {
  const at = c.at ? c.at.replace("T", " ").replace("Z", "") : "(no timestamp)"
  const header = c.surface === "review"
    ? `[${c.surface}:${c.state || "?"}] ${c.author} @ ${at}`
    : c.surface === "inline"
      ? `[${c.surface}] ${c.author} @ ${at} on ${c.file || "?"}:${c.line ?? "?"}`
      : `[${c.surface}] ${c.author} @ ${at}`
  const body = (c.body || "").trim() || "(no body)"
  return `${header}\n  ${c.url}\n  ${body.split("\n").join("\n  ")}`
}

export async function persistCapturedComments(repoRoot, { identity, laneId, prNumber, comments, captureHead, capturedAt }) {
  // Store evidence before the comment log so a failed log append can be
  // retried. Existing historical comments are safely backfilled as unknown.
  // Jev evidence is optional: a capture failure is reported, never allowed to
  // block the deterministic comment log or cursor.
  if (comments.length) {
    try {
      const snapshots = comments.map((comment) => createSourceSnapshot({
        repository: `${identity.owner}/${identity.repo}`,
        prNumber,
        laneId,
        comment,
        capturedAt,
        captureHead: captureHead.head,
        captureHeadObservedAt: captureHead.observedAt,
      }))
      await appendSourceSnapshots(repoRoot, snapshots)
    } catch (error) {
      console.error(`btrain: Jev evidence capture skipped: ${error?.message || error}`)
    }
  }
  return appendComments(repoRoot, laneId, prNumber, comments)
}

// ---- main entry ----

export async function pullPrComments(repoRoot, options) {
  const laneId = String(options.lane || "").trim()
  const prNumber = String(options.pr || "").trim()
  const acknowledge = !!options.acknowledge
  const show = !!options.show

  if (!laneId) {
    throw new Error("`btrain handoff pull-pr` requires --lane <id>")
  }
  if (!prNumber) {
    throw new Error("`btrain handoff pull-pr` requires --pr <number>")
  }

  if (!(await isGhAvailable())) {
    console.error("gh CLI not installed; pull-pr requires gh. Skipping.")
    return { skipped: "gh-not-installed", laneId, prNumber }
  }

  let identity
  try {
    identity = await getRepoIdentity(repoRoot)
  } catch (err) {
    console.error(`Could not resolve repo identity (gh repo view): ${err.message}`)
    return { skipped: "no-repo-identity", laneId, prNumber }
  }

  let raw
  try {
    raw = await fetchAllComments({ ...identity, prNumber, cwd: repoRoot })
  } catch (err) {
    console.error(`gh API fetch failed: ${err.message}`)
    return { skipped: "fetch-failed", laneId, prNumber }
  }

  const shaped = shapeComments(raw)
  const captureHead = await fetchCaptureHead({ ...identity, prNumber, cwd: repoRoot })

  const cursors = await readCursors(repoRoot)
  const cursorKey = getCursorKey(laneId, prNumber)
  const surfaceCursors = cursors[cursorKey] || {}

  const appended = await persistCapturedComments(repoRoot, {
    identity, laneId, prNumber, comments: shaped, captureHead,
    capturedAt: new Date().toISOString(),
  })

  // Counts reflect "unread vs current cursor" (pre-acknowledge).
  const { unread, changesRequested } = countUnread(shaped, surfaceCursors)

  if (acknowledge) {
    cursors[cursorKey] = advanceCursor(surfaceCursors, shaped)
    await writeCursors(repoRoot, cursors)
  }

  console.log(
    `pull-pr lane=${laneId} pr=${prNumber}: fetched ${shaped.length} total, appended ${appended.length} new to log`,
  )
  console.log(
    `unread (since cursor): ${unread} | changes-requested reviews: ${changesRequested}${acknowledge ? " — cursor advanced, all marked read" : ""}`,
  )

  // Show what's unread (against cursor) rather than what was just appended.
  // The log is forever; "what's new for the agent to read" is the cursor delta.
  if (show) {
    const unreadRecords = filterDeltas(shaped, surfaceCursors)
    if (unreadRecords.length > 0) {
      console.log("")
      console.log(`--- unread comments (${unreadRecords.length}) ---`)
      for (const c of unreadRecords) {
        console.log("")
        console.log(formatComment(c))
      }
    }
  }

  return {
    laneId,
    prNumber,
    fetched: shaped.length,
    appendedToLog: appended.length,
    unread,
    changesRequested,
    acknowledged: acknowledge,
  }
}
