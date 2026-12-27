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
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import path from "node:path"
import { resolveStateRoot } from "../worktree.mjs"
import fs from "node:fs/promises"
import { appendSourceSnapshots, createSourceSnapshot } from "../jev/evidence.mjs"
// No cycle: only pr-flow.mjs and cli.mjs import this module, and core.mjs
// imports neither (nothing in src imports cli.mjs; only cli.mjs imports
// pr-flow.mjs), so core.mjs finishes evaluating before this module needs it.
import { withFileLock } from "../core.mjs"

const execFileAsync = promisify(execFile)

const GH_MAX_BUFFER = 16 * 1024 * 1024

// Long enough for a crowd of lanes acknowledging together, short enough that a
// genuinely wedged holder is reported rather than waited on for ever.
const CURSOR_LOCK_TIMEOUT_MS = 30_000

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
  const parsed = await readCursorsDocument(p)
  if (parsed) return parsed
  // Reading the bytes and moving them aside are two steps, and a writer holding
  // the lock can replace the file in between: renaming on the strength of the
  // earlier read would carry off a valid file and every cursor just saved. So
  // look again under the same lock the writers take, and move nothing aside
  // unless the bytes there are still damaged.
  let failedInside = null
  try {
    return await withCursorsLock(p, async () => {
      try {
        return await readCursorsUnderLock(p)
      } catch (err) {
        failedInside = err
        throw err
      }
    })
  } catch (err) {
    if (failedInside) throw failedInside
    // A damaged file counts as no cursors however the lock went: throwing here
    // would stop every lane from reading its comments at all.
    console.error(
      `btrain: ${path.basename(p)} did not parse and the cursor lock could not be taken `
      + `(${err.message}); the file was left where it is and every lane starts again from no cursor.`,
    )
    return {}
  }
}

// Reads the cursors file for a caller that already holds the cursor lock, so
// nothing nests a second lock around the same path and deadlocks.
async function readCursorsUnderLock(cursorsPath) {
  const parsed = await readCursorsDocument(cursorsPath)
  if (parsed) return parsed
  await quarantineCursors(cursorsPath)
  return {}
}

// The parsed object, `{}` when there is no file yet, and null when the bytes
// that are there do not parse as one.
async function readCursorsDocument(cursorsPath) {
  let raw
  try {
    raw = await fs.readFile(cursorsPath, "utf8")
  } catch (err) {
    if (err.code === "ENOENT") return {}
    throw err
  }
  return parseCursorsDocument(raw)
}

function withCursorsLock(cursorsPath, fn) {
  return withFileLock(`${cursorsPath}.lock`, fn, { timeoutMs: CURSOR_LOCK_TIMEOUT_MS })
}

function parseCursorsDocument(raw) {
  try {
    const value = JSON.parse(raw)
    if (value && typeof value === "object" && !Array.isArray(value)) return value
  } catch {
    // The caller knows the path and does the reporting.
  }
  return null
}

// A cursors file that does not parse still is the only record of how far each
// lane had read, so it is moved aside and kept, never deleted. Throwing instead
// would stop every lane; deleting it would replay every comment as unread.
// Callers hold the cursor lock: the bytes renamed here are the bytes the caller
// read under that lock, never a valid file a writer put there since.
async function quarantineCursors(cursorsPath) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const kept = `${cursorsPath}.damaged-${stamp}-${process.pid}`
  try {
    await fs.rename(cursorsPath, kept)
  } catch (err) {
    // Another process moved the same damaged file aside first.
    if (err.code === "ENOENT") return
    console.error(
      `btrain: ${path.basename(cursorsPath)} did not parse and could not be moved aside: ${err.message}`,
    )
    return
  }
  console.error(
    `btrain: ${path.basename(cursorsPath)} did not parse; it was kept as ${path.basename(kept)} `
    + "and every lane starts again from no cursor.",
  )
}

export async function writeCursors(repoRoot, cursors) {
  const p = getPrCommentsCursorsPath(repoRoot)
  await fs.mkdir(path.dirname(p), { recursive: true })
  // One shared `.tmp` name lets two processes write over each other's bytes and
  // rename a file the other already moved. A name of this write's own, in the
  // same directory, keeps the rename atomic.
  const tmp = `${p}.${process.pid}-${randomUUID()}.tmp`
  try {
    await fs.writeFile(tmp, `${JSON.stringify(cursors, null, 2)}\n`, "utf8")
    await fs.rename(tmp, p)
  } catch (err) {
    await fs.rm(tmp, { force: true })
    throw err
  }
}

// Reading every lane's cursor, waiting for the network and writing the whole
// object back drops the cursor of every lane that acknowledged in between. The
// write re-reads the file under a short exclusive lock and changes only this
// lane and pull request. A cursor only ever moves forward.
export async function advanceStoredCursor(repoRoot, laneId, prNumber, comments) {
  const cursorsPath = getPrCommentsCursorsPath(repoRoot)
  await fs.mkdir(path.dirname(cursorsPath), { recursive: true })
  return withCursorsLock(cursorsPath, async () => {
    const cursors = await readCursorsUnderLock(cursorsPath)
    const key = getCursorKey(laneId, prNumber)
    const advanced = advanceCursor(cursors[key] || {}, comments || [])
    cursors[key] = advanced
    await writeCursors(repoRoot, cursors)
    return advanced
  })
}

// ---- JSONL log I/O ----

// Dedup-on-append: any comment whose (surface, id) pair already exists in the
// log is skipped, unless it has been edited since the stored version — an edit
// replaces the text the agent read, so the new text is kept beside the old one.
// Returns the records that were actually appended so callers can report an
// accurate "N new" number independent of the read-cursor.
export async function appendComments(repoRoot, laneId, prNumber, comments) {
  if (!Array.isArray(comments) || comments.length === 0) return []
  const existing = await readComments(repoRoot, laneId, prNumber)
  // The last record of a pair is the version the log currently holds.
  const stored = new Map(existing.map((c) => [`${c.surface}:${c.id}`, c]))
  const fresh = []
  for (const c of comments) {
    const key = `${c.surface}:${c.id}`
    const previous = stored.get(key)
    if (previous && !isEditOf(c, previous)) continue
    stored.set(key, c)
    fresh.push(c)
  }
  if (fresh.length === 0) return []
  const logPath = getPrCommentsLogPath(repoRoot, laneId, prNumber)
  await fs.mkdir(path.dirname(logPath), { recursive: true })
  const lines = fresh.map((c) => JSON.stringify(c)).join("\n")
  // A log whose last write was cut off has no final line break. Appending
  // straight after the last byte would join the new record to the damaged one
  // and lose both, so the new record starts on a line of its own.
  const separator = (await endsWithNewline(logPath)) ? "" : "\n"
  await fs.appendFile(logPath, `${separator}${lines}\n`, "utf8")
  return fresh
}

// A later edit time on its own is not an edit: GitHub moves updated_at for
// reactions and other changes that leave the text alone, and a log that grew a
// record per poll would bury the comments. The text has to differ too. A record
// stored before comments carried updatedAt counts as the same version as long
// as its body is the same, so the first run after this change does not store
// the whole history again.
function isEditOf(comment, previous) {
  if ((comment.body || "") === (previous.body || "")) return false
  const now = Date.parse(comment.updatedAt ?? "")
  const before = Date.parse(previous.updatedAt ?? previous.at ?? "")
  if (!Number.isFinite(now)) return false
  return !Number.isFinite(before) || now > before
}

async function endsWithNewline(filePath) {
  let handle
  try {
    handle = await fs.open(filePath, "r")
    const { size } = await handle.stat()
    if (size === 0) return true
    const tail = Buffer.alloc(1)
    await handle.read(tail, 0, 1, size - 1)
    return tail[0] === 0x0a
  } catch (err) {
    if (err.code === "ENOENT") return true
    throw err
  } finally {
    await handle?.close()
  }
}

// A record this log can be used for: a JSON object carrying the (surface, id)
// pair every reader keys on. Half a line, or a line an unrelated writer left
// behind, is neither a comment nor a reason to hide the rest of the log.
function isCommentRecord(value) {
  return !!value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof value.surface === "string"
    && value.surface !== ""
    && value.id !== undefined
    && value.id !== null
}

export async function readComments(repoRoot, laneId, prNumber) {
  const logPath = getPrCommentsLogPath(repoRoot, laneId, prNumber)
  let raw
  try {
    raw = await fs.readFile(logPath, "utf8")
  } catch (err) {
    if (err.code === "ENOENT") return []
    throw err
  }
  const records = []
  let skipped = 0
  for (const line of raw.split("\n")) {
    const text = line.trim()
    if (!text) continue
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      skipped++
      continue
    }
    if (!isCommentRecord(parsed)) {
      skipped++
      continue
    }
    records.push(parsed)
  }
  if (skipped > 0) {
    // One line per read, carrying counts only: a damaged line can hold half a
    // comment body, and this log is read on every poll.
    console.error(
      `btrain: ${path.basename(logPath)}: skipped ${skipped} unreadable log line(s); `
      + `kept ${records.length} complete comment(s).`,
    )
  }
  return records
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
  // An inline comment written in a pending review carries the draft's
  // created_at, which can be days before anyone could read it. The review's
  // submitted_at is when it became visible.
  const submittedAtByReviewId = new Map((reviews || [])
    .filter((review) => review.id != null && review.submitted_at)
    .map((review) => [review.id, review.submitted_at]))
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
    const submittedAt = submittedAtByReviewId.get(c.pull_request_review_id)
    out.push({
      surface: "inline",
      id: c.id,
      author: c.user?.login || "unknown",
      body: c.body || "",
      url: c.html_url,
      at: c.created_at,
      // Only when the review is in the list: without it there is nothing to
      // say the comment was held back, and `at` is the best time there is.
      ...(submittedAt ? { visibleAt: laterTime(c.created_at, submittedAt) } : {}),
      updatedAt: c.updated_at || null,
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

// The later of two timestamps, keeping the string the caller gave: a time that
// does not parse never wins, so a damaged field cannot push a cursor forward.
function laterTime(first, second) {
  if (!first) return second
  if (!second) return first
  return new Date(second).getTime() > new Date(first).getTime() ? second : first
}

// When a comment counts as new. A comment is visible from `visibleAt` if the
// review that carried it was submitted later than it was written, and an edit
// makes it worth reading again from the time it was edited.
function readableAt(c) {
  return laterTime(c.visibleAt || c.at, c.updatedAt)
}

export function filterDeltas(comments, surfaceCursors) {
  return comments.filter((c) => {
    const cursor = surfaceCursors?.[c.surface]
    if (!cursor) return true
    return new Date(readableAt(c)).getTime() > new Date(cursor).getTime()
  })
}

export function advanceCursor(surfaceCursors, comments) {
  const updated = { ...(surfaceCursors || {}) }
  for (const c of comments) {
    const prev = updated[c.surface]
    const at = readableAt(c)
    if (!prev || new Date(at).getTime() > new Date(prev).getTime()) {
      updated[c.surface] = at
    }
  }
  return updated
}

export function countUnread(comments, surfaceCursors) {
  let unread = 0
  let changesRequested = 0
  for (const c of comments) {
    const cursor = surfaceCursors?.[c.surface]
    const isNew = !cursor || new Date(readableAt(c)).getTime() > new Date(cursor).getTime()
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
  const stamp = (value) => value.replace("T", " ").replace("Z", "")
  const at = c.at ? stamp(c.at) : "(no timestamp)"
  // The text on screen is not the text the agent read last time: say so, and
  // say when, so a reply to the old wording is not written by mistake.
  const edited = c.updatedAt && c.at && new Date(c.updatedAt).getTime() > new Date(c.at).getTime()
    ? ` (edited ${stamp(c.updatedAt)})`
    : ""
  const header = c.surface === "review"
    ? `[${c.surface}:${c.state || "?"}] ${c.author} @ ${at}${edited}`
    : c.surface === "inline"
      ? `[${c.surface}] ${c.author} @ ${at}${edited} on ${c.file || "?"}:${c.line ?? "?"}`
      : `[${c.surface}] ${c.author} @ ${at}${edited}`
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
  const surfaceCursors = cursors[getCursorKey(laneId, prNumber)] || {}

  const appended = await persistCapturedComments(repoRoot, {
    identity, laneId, prNumber, comments: shaped, captureHead,
    capturedAt: new Date().toISOString(),
  })

  // Counts reflect "unread vs current cursor" (pre-acknowledge).
  const { unread, changesRequested } = countUnread(shaped, surfaceCursors)

  if (acknowledge) {
    // Not `cursors`, which was read before the network call: a lane that
    // acknowledged meanwhile would lose its own cursor to this stale copy.
    await advanceStoredCursor(repoRoot, laneId, prNumber, shaped)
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
