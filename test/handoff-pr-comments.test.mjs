import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import path from "node:path"
import os from "node:os"
import fs from "node:fs/promises"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import {
  parseConcatenatedJsonArrays,
  shapeComments,
  filterDeltas,
  advanceCursor,
  advanceStoredCursor,
  countUnread,
  formatComment,
  readCursors,
  writeCursors,
  appendComments,
  readComments,
  getPrCommentsDir,
  getPrCommentsLogPath,
  getPrCommentsCursorsPath,
  getCursorKey,
  persistCapturedComments,
} from "../src/brain_train/handoff/pr-comments.mjs"
import { readEvidence } from "../src/brain_train/jev/evidence.mjs"
import { withFileLock } from "../src/brain_train/core.mjs"

const exec = promisify(execFile)
const commentsModule = new URL("../src/brain_train/handoff/pr-comments.mjs", import.meta.url).href
const posix = { skip: process.platform === "win32" }
// Root may write to a folder that its mode closes.
const notRoot = { skip: posix.skip || process.getuid?.() === 0 }

// A throwaway checkout: `.git` as a directory makes it a primary worktree, so
// state paths resolve to the directory itself in this process and in children.
async function makeTempRepo(prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  await fs.mkdir(path.join(root, ".git"))
  return root
}

// Reports about damaged state go to console.error. Tests read them back to
// check both the count and that no comment text travelled with it.
async function captureErrors(fn) {
  const lines = []
  const original = console.error
  console.error = (...args) => lines.push(args.map(String).join(" "))
  try {
    return { result: await fn(), lines }
  } finally {
    console.error = original
  }
}

describe("parseConcatenatedJsonArrays", () => {
  it("returns [] on empty input", () => {
    assert.deepEqual(parseConcatenatedJsonArrays(""), [])
    assert.deepEqual(parseConcatenatedJsonArrays("   \n"), [])
  })

  it("parses a single JSON array as-is", () => {
    assert.deepEqual(parseConcatenatedJsonArrays('[{"a":1},{"a":2}]'), [{ a: 1 }, { a: 2 }])
  })

  it("parses multiple concatenated JSON arrays (gh --paginate output)", () => {
    const input = '[{"a":1}][{"a":2},{"a":3}]'
    assert.deepEqual(parseConcatenatedJsonArrays(input), [{ a: 1 }, { a: 2 }, { a: 3 }])
  })

  it("handles arrays separated by whitespace", () => {
    const input = '[{"a":1}]\n[{"a":2}]'
    assert.deepEqual(parseConcatenatedJsonArrays(input), [{ a: 1 }, { a: 2 }])
  })

  it("wraps a non-array JSON value in an array", () => {
    assert.deepEqual(parseConcatenatedJsonArrays('{"a":1}'), [{ a: 1 }])
  })
})

// A comment body is free text: it may hold a lone `[`, a lone `]`, quotes and
// backslashes. The page splitter counts brackets, so it has to know when it is
// inside a JSON string and when a backslash escapes the next character.
describe("parseConcatenatedJsonArrays with brackets inside comment text", () => {
  const page = (...comments) => JSON.stringify(comments)
  const bodies = (rows) => rows.map((row) => row.body)

  it("keeps both pages when a body holds a single opening bracket", () => {
    const input = page({ id: 1, body: "see [this" }) + page({ id: 2, body: "second page" })
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), ["see [this", "second page"])
  })

  it("keeps both pages when a body holds a single closing bracket", () => {
    const input = page({ id: 1, body: "see ] this" }) + page({ id: 2, body: "second page" })
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), ["see ] this", "second page"])
  })

  it("keeps three pages of unbalanced brackets, quotes and backslashes in order", () => {
    const input = [
      page({ id: 1, body: 'a [ and a " quote' }, { id: 2, body: "b ]]] close" }),
      page({ id: 3, body: 'trailing backslash \\' }, { id: 4, body: '\\" looks like a quote' }),
      page({ id: 5, body: "plain" }),
    ].join("")
    assert.deepEqual(parseConcatenatedJsonArrays(input).map((row) => row.id), [1, 2, 3, 4, 5])
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), [
      'a [ and a " quote',
      "b ]]] close",
      "trailing backslash \\",
      '\\" looks like a quote',
      "plain",
    ])
  })

  it("keeps a body that ends in an escaped backslash right before the closing quote", () => {
    // The closing `"` must still end the string: the backslash before it is
    // itself escaped, so it does not escape the quote.
    const input = page({ id: 1, body: "C:\\path\\" }) + page({ id: 2, body: "next" })
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), ["C:\\path\\", "next"])
  })

  it("keeps a fenced code block that contains JSON", () => {
    const body = '```json\n{"items": [1, 2, 3], "note": "unbalanced ] here"}\n```'
    const input = page({ id: 1, body }) + page({ id: 2, body: "ack" })
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), [body, "ack"])
  })

  it("keeps non-ASCII text across pages", () => {
    const input = page({ id: 1, body: "日本語のコメント ✅ café [未完" })
      + page({ id: 2, body: "второй ответ ]" })
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), [
      "日本語のコメント ✅ café [未完",
      "второй ответ ]",
    ])
  })

  it("allows whitespace and line breaks between pages that contain brackets", () => {
    const input = `${page({ id: 1, body: "[" })}\n\n  ${page({ id: 2, body: "]" })}\n`
    assert.deepEqual(bodies(parseConcatenatedJsonArrays(input)), ["[", "]"])
  })
})

describe("parseConcatenatedJsonArrays on truncated gh output", () => {
  const page = (...comments) => JSON.stringify(comments)
  const secret = "do-not-leak-this-body"

  const assertIncomplete = (input) => {
    let error
    try {
      const result = parseConcatenatedJsonArrays(input)
      assert.fail(`expected an error, got ${JSON.stringify(result)}`)
    } catch (err) {
      error = err
    }
    assert.ok(error instanceof Error, `expected an Error, got ${error}`)
    assert.equal(error.code, undefined, "an assertion failure, not a parser error")
    assert.match(error.message, /GitHub output was incomplete/)
    assert.ok(
      !error.message.includes(secret),
      `error message must not quote comment text: ${error.message}`,
    )
    return error
  }

  it("throws when the output is cut in the middle of a string", () => {
    const full = page({ id: 1, body: "first" }) + page({ id: 2, body: secret })
    assertIncomplete(full.slice(0, full.indexOf(secret) + 5))
  })

  it("throws when the last array never closes", () => {
    const full = page({ id: 1, body: "first" }) + page({ id: 2, body: secret })
    assertIncomplete(full.slice(0, full.length - 1))
  })

  it("throws when a single page never closes", () => {
    assertIncomplete(`[{"id":1,"body":${JSON.stringify(secret)}}`)
  })

  it("throws on text left over after the last complete array", () => {
    const full = page({ id: 1, body: secret }) + `{"id":2,"body":${JSON.stringify(secret)}`
    assertIncomplete(full)
  })

  it("throws rather than returning a short list", () => {
    const full = page({ id: 1, body: "first" }, { id: 2, body: secret })
    assertIncomplete(full.slice(0, full.indexOf(secret)))
  })

  it("throws on a stray closing bracket from a damaged page", () => {
    assertIncomplete(`${page({ id: 1, body: secret })}]`)
  })
})

describe("comment capture and Jev evidence composition", () => {
  it("keeps submitted comments when GitHub also returns a pending review", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-pending-"))
    try {
      const at = "2026-09-01T10:00:00Z"
      const comments = shapeComments({
        issueComments: [{ id: 9, user: { login: "bot" }, body: "Review done", html_url: "https://example.test/9", created_at: at }],
        reviewComments: [{ id: 11, user: { login: "reviewer" }, body: "draft inline", html_url: "https://example.test/11", created_at: at, pull_request_review_id: 10 }],
        reviews: [{ id: 10, user: { login: "reviewer" }, body: "draft", state: "PENDING", html_url: "https://example.test/10", submitted_at: null }],
      })
      await persistCapturedComments(root, { identity: { owner: "o", repo: "r" }, laneId: "a", prNumber: "7", comments, captureHead: { head: "a".repeat(40), observedAt: at }, capturedAt: at })
      assert.deepEqual((await readEvidence(root)).snapshots.map((row) => row.eventId), ["9"])
      assert.deepEqual((await readComments(root, "a", "7")).map((row) => row.id), [9])
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("still logs comments when Jev evidence capture fails", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-evidence-bad-"))
    try {
      const dir = path.join(root, ".btrain", "jev", "evidence", "source-snapshots")
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(path.join(dir, `${"f".repeat(64)}.json`), "{not json")
      const at = "2026-09-01T10:00:00Z"
      const comment = { surface: "issue", id: 5, author: "bot", body: "Fix it", url: "https://example.test/5", at }
      const added = await persistCapturedComments(root, { identity: { owner: "o", repo: "r" }, laneId: "a", prNumber: "7", comments: [comment], captureHead: { head: "a".repeat(40), observedAt: at }, capturedAt: at })
      assert.equal(added.length, 1)
      assert.deepEqual((await readComments(root, "a", "7")).map((row) => row.id), [5])
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("writes provenance and the original comment once across repeated pulls", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-evidence-"))
    try {
      const comment = { surface: "review", id: 8, author: "bot", body: "Fix test", url: "https://example.test/8", at: "2026-09-01T10:00:00Z", state: "CHANGES_REQUESTED", reviewedCommit: "a".repeat(40) }
      const args = { identity: { owner: "o", repo: "r" }, laneId: "a", prNumber: "7", comments: [comment], captureHead: { head: "b".repeat(40), observedAt: "2026-09-01T10:05:00Z" }, capturedAt: "2026-09-01T10:05:01Z" }
      assert.equal((await persistCapturedComments(root, args)).length, 1)
      assert.equal((await persistCapturedComments(root, args)).length, 0)
      const evidence = await readEvidence(root)
      assert.equal(evidence.snapshots.length, 1)
      assert.equal(evidence.snapshots[0].eventHead, "unknown")
      assert.equal(evidence.snapshots[0].captureHead, "b".repeat(40))
      assert.equal(evidence.snapshots[0].reviewedCommit, "a".repeat(40))
      assert.equal((await readComments(root, "a", "7"))[0].body, "Fix test")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it("pins an unedited issue comment's full reviewed commit through the capture pipeline", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-evidence-"))
    try {
      const at = "2026-09-01T10:00:00Z"
      const raw = { issueComments: [{ id: 9, user: { login: "bot" }, body: `**Reviewed commit:** \`${"c".repeat(40)}\``, html_url: "https://example.test/9", created_at: at, updated_at: at }] }
      const comments = shapeComments(raw)
      await persistCapturedComments(root, { identity: { owner: "o", repo: "r" }, laneId: "a", prNumber: "7", comments, captureHead: { head: "d".repeat(40), observedAt: "2026-09-01T10:05:00Z" }, capturedAt: "2026-09-01T10:05:01Z" })
      const { snapshots } = await readEvidence(root)
      assert.equal(snapshots[0].reviewedCommit, "c".repeat(40))
      assert.equal(snapshots[0].updatedAt, at)
      assert.equal(snapshots[0].eventHead, "unknown")
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe("shapeComments", () => {
  it("shapes issue, inline, and review surfaces uniformly", () => {
    const raw = {
      issueComments: [
        { id: 1, user: { login: "alice" }, body: "ship it", html_url: "u1", created_at: "2026-05-01T00:00:00Z" },
      ],
      reviewComments: [
        {
          id: 10,
          user: { login: "bob" },
          body: "nit: fix typo",
          html_url: "u2",
          created_at: "2026-05-02T00:00:00Z",
          path: "src/foo.ts",
          line: 42,
          pull_request_review_id: 99,
          commit_id: "a".repeat(40),
        },
      ],
      reviews: [
        { id: 100, user: { login: "carol" }, body: "blocking", state: "CHANGES_REQUESTED", html_url: "u3", submitted_at: "2026-05-03T00:00:00Z", commit_id: "b".repeat(40) },
      ],
    }
    const out = shapeComments(raw)
    assert.equal(out.length, 3)
    assert.deepEqual(
      out.map((c) => ({ surface: c.surface, author: c.author })),
      [
        { surface: "issue", author: "alice" },
        { surface: "inline", author: "bob" },
        { surface: "review", author: "carol" },
      ],
    )
    assert.equal(out[1].file, "src/foo.ts")
    assert.equal(out[1].line, 42)
    assert.equal(out[2].state, "CHANGES_REQUESTED")
    assert.equal(out[1].reviewedCommit, "a".repeat(40))
    assert.equal(out[2].reviewedCommit, "b".repeat(40))
  })

  it("records an inline comment's original commit, not the head GitHub re-anchored it to", () => {
    const writtenOn = "a".repeat(40)
    const laterHead = "b".repeat(40)
    const out = shapeComments({
      reviewComments: [
        {
          id: 11,
          user: { login: "bot" },
          body: "still broken",
          html_url: "u",
          created_at: "2026-05-02T00:00:00Z",
          path: "src/foo.ts",
          line: 7,
          pull_request_review_id: 99,
          original_commit_id: writtenOn,
          commit_id: laterHead,
        },
      ],
    })
    assert.equal(out[0].reviewedCommit, writtenOn)
  })

  it("sorts by timestamp ascending, then by id", () => {
    const raw = {
      issueComments: [
        { id: 2, user: { login: "a" }, body: "later", html_url: "u", created_at: "2026-05-02T00:00:00Z" },
        { id: 1, user: { login: "a" }, body: "earlier", html_url: "u", created_at: "2026-05-01T00:00:00Z" },
      ],
      reviewComments: [],
      reviews: [],
    }
    const out = shapeComments(raw)
    assert.equal(out[0].id, 1)
    assert.equal(out[1].id, 2)
  })

  it("drops empty-body COMMENTED reviews (line comments carry the content)", () => {
    const raw = {
      issueComments: [],
      reviewComments: [
        { id: 1, user: { login: "a" }, body: "real comment", html_url: "u", created_at: "2026-05-01T00:00:00Z" },
      ],
      reviews: [
        { id: 100, user: { login: "a" }, body: "", state: "COMMENTED", html_url: "u", submitted_at: "2026-05-01T00:00:00Z" },
        { id: 101, user: { login: "a" }, body: "real review body", state: "COMMENTED", html_url: "u", submitted_at: "2026-05-02T00:00:00Z" },
      ],
    }
    const out = shapeComments(raw)
    // Only the inline + the review-with-body should survive
    assert.equal(out.length, 2)
    assert.equal(out.find((c) => c.surface === "review").id, 101)
  })

  it("keeps CHANGES_REQUESTED and APPROVED reviews even with empty bodies", () => {
    const raw = {
      issueComments: [],
      reviewComments: [],
      reviews: [
        { id: 100, user: { login: "a" }, body: "", state: "CHANGES_REQUESTED", html_url: "u", submitted_at: "2026-05-01T00:00:00Z" },
        { id: 101, user: { login: "a" }, body: "", state: "APPROVED", html_url: "u", submitted_at: "2026-05-02T00:00:00Z" },
      ],
    }
    const out = shapeComments(raw)
    assert.equal(out.length, 2)
    assert.equal(out[0].state, "CHANGES_REQUESTED")
    assert.equal(out[1].state, "APPROVED")
  })

  it("handles missing user gracefully", () => {
    const raw = {
      issueComments: [{ id: 1, user: null, body: "x", html_url: "u", created_at: "2026-05-01T00:00:00Z" }],
      reviewComments: [],
      reviews: [],
    }
    const out = shapeComments(raw)
    assert.equal(out[0].author, "unknown")
  })
})

describe("filterDeltas", () => {
  const comments = [
    { surface: "issue", at: "2026-05-01T00:00:00Z" },
    { surface: "issue", at: "2026-05-03T00:00:00Z" },
    { surface: "review", at: "2026-05-02T00:00:00Z" },
  ]

  it("returns all comments when no cursor exists", () => {
    assert.equal(filterDeltas(comments, {}).length, 3)
    assert.equal(filterDeltas(comments, undefined).length, 3)
    assert.equal(filterDeltas(comments, null).length, 3)
  })

  it("filters per-surface — only newer than the surface's cursor", () => {
    const cursors = { issue: "2026-05-01T00:00:00Z" }
    const out = filterDeltas(comments, cursors)
    // issue at 05-01 is NOT strictly newer; issue at 05-03 IS; review has no cursor → returned
    assert.equal(out.length, 2)
    assert.ok(out.some((c) => c.surface === "issue" && c.at === "2026-05-03T00:00:00Z"))
    assert.ok(out.some((c) => c.surface === "review"))
  })

  it("returns nothing when all surfaces' cursors are at-or-after every comment", () => {
    const cursors = {
      issue: "2026-05-03T00:00:00Z",
      review: "2026-05-02T00:00:00Z",
    }
    assert.equal(filterDeltas(comments, cursors).length, 0)
  })
})

describe("advanceCursor", () => {
  it("seeds new surfaces from the comments", () => {
    const out = advanceCursor({}, [
      { surface: "issue", at: "2026-05-01T00:00:00Z" },
      { surface: "review", at: "2026-05-02T00:00:00Z" },
    ])
    assert.deepEqual(out, {
      issue: "2026-05-01T00:00:00Z",
      review: "2026-05-02T00:00:00Z",
    })
  })

  it("only advances forward (never backwards)", () => {
    const before = { issue: "2026-05-05T00:00:00Z" }
    const out = advanceCursor(before, [{ surface: "issue", at: "2026-05-01T00:00:00Z" }])
    assert.equal(out.issue, "2026-05-05T00:00:00Z")
  })

  it("advances to the max timestamp per surface", () => {
    const out = advanceCursor({}, [
      { surface: "issue", at: "2026-05-01T00:00:00Z" },
      { surface: "issue", at: "2026-05-03T00:00:00Z" },
      { surface: "issue", at: "2026-05-02T00:00:00Z" },
    ])
    assert.equal(out.issue, "2026-05-03T00:00:00Z")
  })

  it("preserves cursors for surfaces not in the delta", () => {
    const out = advanceCursor({ inline: "2026-04-01T00:00:00Z" }, [
      { surface: "issue", at: "2026-05-01T00:00:00Z" },
    ])
    assert.equal(out.inline, "2026-04-01T00:00:00Z")
    assert.equal(out.issue, "2026-05-01T00:00:00Z")
  })
})

describe("countUnread", () => {
  it("counts everything when no cursor is set", () => {
    const comments = [
      { surface: "issue", at: "2026-05-01T00:00:00Z" },
      { surface: "review", state: "CHANGES_REQUESTED", at: "2026-05-02T00:00:00Z" },
    ]
    const r = countUnread(comments, {})
    assert.equal(r.unread, 2)
    assert.equal(r.changesRequested, 1)
  })

  it("counts only new-since-cursor", () => {
    const comments = [
      { surface: "issue", at: "2026-05-01T00:00:00Z" },
      { surface: "issue", at: "2026-05-03T00:00:00Z" },
      { surface: "review", state: "APPROVED", at: "2026-05-02T00:00:00Z" },
    ]
    const r = countUnread(comments, { issue: "2026-05-01T00:00:00Z" })
    // Only the 05-03 issue is unread; review has no cursor → unread; APPROVED doesn't bump CR
    assert.equal(r.unread, 2)
    assert.equal(r.changesRequested, 0)
  })

  it("flags CHANGES_REQUESTED only on review surface", () => {
    const comments = [
      { surface: "review", state: "CHANGES_REQUESTED", at: "2026-05-01T00:00:00Z" },
      { surface: "review", state: "APPROVED", at: "2026-05-02T00:00:00Z" },
      { surface: "review", state: "CHANGES_REQUESTED", at: "2026-05-03T00:00:00Z" },
    ]
    const r = countUnread(comments, {})
    assert.equal(r.unread, 3)
    assert.equal(r.changesRequested, 2)
  })
})

describe("formatComment", () => {
  it("formats an issue-level comment", () => {
    const out = formatComment({
      surface: "issue",
      author: "alice",
      at: "2026-05-01T12:34:56Z",
      url: "https://github.com/x/y/issues/1#c",
      body: "ship it",
    })
    assert.match(out, /\[issue\] alice/)
    assert.match(out, /ship it/)
    assert.match(out, /https:\/\/github\.com\/x\/y\/issues\/1#c/)
  })

  it("includes file:line for inline comments", () => {
    const out = formatComment({
      surface: "inline",
      author: "bob",
      at: "2026-05-02T00:00:00Z",
      url: "u",
      body: "nit",
      file: "src/foo.ts",
      line: 42,
    })
    assert.match(out, /\[inline\] bob/)
    assert.match(out, /src\/foo\.ts:42/)
  })

  it("includes review state for review surface", () => {
    const out = formatComment({
      surface: "review",
      state: "CHANGES_REQUESTED",
      author: "carol",
      at: "2026-05-03T00:00:00Z",
      url: "u",
      body: "blocking",
    })
    assert.match(out, /\[review:CHANGES_REQUESTED\] carol/)
  })

  it("indents multi-line body bodies under the header", () => {
    const out = formatComment({
      surface: "issue",
      author: "a",
      at: "2026-05-01T00:00:00Z",
      url: "u",
      body: "line one\nline two",
    })
    assert.match(out, /  line one/)
    assert.match(out, /  line two/)
  })
})

describe("getCursorKey", () => {
  it("composes lane id and PR number", () => {
    assert.equal(getCursorKey("a", "3"), "lane-a-3")
    assert.equal(getCursorKey("d", "42"), "lane-d-42")
  })
})

describe("cursor I/O round-trip", () => {
  let tmpRoot
  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-comments-"))
  })
  after(async () => {
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it("readCursors returns {} when the cursors file does not exist", async () => {
    const out = await readCursors(tmpRoot)
    assert.deepEqual(out, {})
  })

  it("write then read returns the same shape", async () => {
    const cursors = {
      "lane-a-3": { issue: "2026-05-01T00:00:00Z", review: "2026-05-02T00:00:00Z" },
      "lane-b-4": { inline: "2026-05-03T00:00:00Z" },
    }
    await writeCursors(tmpRoot, cursors)
    const back = await readCursors(tmpRoot)
    assert.deepEqual(back, cursors)
  })

  it("writes atomically (no leftover .tmp files)", async () => {
    await writeCursors(tmpRoot, { "lane-c-5": { issue: "2026-05-04T00:00:00Z" } })
    const cursorsPath = getPrCommentsCursorsPath(tmpRoot)
    const tmpPath = `${cursorsPath}.tmp`
    const tmpExists = await fs.access(tmpPath).then(() => true).catch(() => false)
    assert.equal(tmpExists, false, "cursor write should clean up its .tmp file")
  })
})

describe("comment log append + read round-trip", () => {
  let tmpRoot
  before(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-pr-comments-log-"))
  })
  after(async () => {
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true })
  })

  it("readComments returns [] when the log does not exist", async () => {
    const out = await readComments(tmpRoot, "a", "1")
    assert.deepEqual(out, [])
  })

  it("appends and reads back JSONL records", async () => {
    const records = [
      { surface: "issue", id: 1, author: "alice", body: "hello", url: "u1", at: "2026-05-01T00:00:00Z" },
      { surface: "review", id: 2, author: "bob", state: "APPROVED", body: "", url: "u2", at: "2026-05-02T00:00:00Z" },
    ]
    await appendComments(tmpRoot, "a", "1", records)
    const back = await readComments(tmpRoot, "a", "1")
    assert.deepEqual(back, records)
  })

  it("appends additional records without truncating prior log content", async () => {
    await appendComments(tmpRoot, "a", "1", [
      { surface: "inline", id: 3, author: "carol", body: "nit", url: "u3", at: "2026-05-03T00:00:00Z", file: "f", line: 1 },
    ])
    const all = await readComments(tmpRoot, "a", "1")
    assert.equal(all.length, 3)
    assert.equal(all[2].id, 3)
  })

  it("appendComments is a no-op when given an empty array", async () => {
    const before = await readComments(tmpRoot, "a", "1")
    const appended = await appendComments(tmpRoot, "a", "1", [])
    const after = await readComments(tmpRoot, "a", "1")
    assert.equal(before.length, after.length)
    assert.deepEqual(appended, [])
  })

  it("dedups on (surface, id) — re-appending the same records is a no-op", async () => {
    const records = [
      { surface: "issue", id: 1, author: "alice", body: "first", url: "u", at: "2026-05-01T00:00:00Z" },
      { surface: "review", id: 2, author: "bob", state: "APPROVED", body: "", url: "u", at: "2026-05-02T00:00:00Z" },
    ]
    // Use a fresh path so we're not entangled with the prior tests in this suite.
    await appendComments(tmpRoot, "dedup", "9", records)
    const beforeLen = (await readComments(tmpRoot, "dedup", "9")).length
    const appended = await appendComments(tmpRoot, "dedup", "9", records)
    const afterLen = (await readComments(tmpRoot, "dedup", "9")).length
    assert.deepEqual(appended, [])
    assert.equal(beforeLen, afterLen)
  })

  it("dedups partial overlaps and returns only the actually-appended records", async () => {
    const first = [
      { surface: "issue", id: 1, author: "a", body: "x", url: "u", at: "2026-05-01T00:00:00Z" },
    ]
    const overlap = [
      { surface: "issue", id: 1, author: "a", body: "x", url: "u", at: "2026-05-01T00:00:00Z" },
      { surface: "issue", id: 2, author: "a", body: "y", url: "u", at: "2026-05-02T00:00:00Z" },
      { surface: "review", id: 1, author: "a", state: "APPROVED", body: "", url: "u", at: "2026-05-03T00:00:00Z" },
    ]
    await appendComments(tmpRoot, "dedup", "10", first)
    const appended = await appendComments(tmpRoot, "dedup", "10", overlap)
    // (issue, 1) was already present; (issue, 2) and (review, 1) are new.
    assert.equal(appended.length, 2)
    const ids = appended.map((c) => `${c.surface}:${c.id}`).sort()
    assert.deepEqual(ids, ["issue:2", "review:1"])
  })

  it("uses the lane-id + pr-number naming convention", async () => {
    await appendComments(tmpRoot, "z", "99", [
      { surface: "issue", id: 1, author: "a", body: "x", url: "u", at: "2026-05-01T00:00:00Z" },
    ])
    const expectedPath = getPrCommentsLogPath(tmpRoot, "z", "99")
    const exists = await fs.access(expectedPath).then(() => true).catch(() => false)
    assert.equal(exists, true)
    assert.match(expectedPath, /lane-z-99\.jsonl$/)
  })
})

// A log line can be cut in half: the writer was killed, the disk filled up, or
// an editor saved a partial file. One such line used to make every later
// pull-pr and `btrain pr poll` of that pull request fail, which hid every
// comment in the log. Every complete record has to survive it.
describe("readComments on a damaged log", () => {
  const secret = "do-not-leak-this-body"
  const record = (id, body = "ok") => ({
    surface: "issue", id, author: "a", body, url: "u", at: `2026-05-0${id}T00:00:00Z`,
  })

  async function writeRawLog(root, raw) {
    const logPath = getPrCommentsLogPath(root, "a", "1")
    await fs.mkdir(path.dirname(logPath), { recursive: true })
    await fs.writeFile(logPath, raw, "utf8")
    return logPath
  }

  async function withRepo(fn) {
    const root = await makeTempRepo("btrain-pr-log-damaged-")
    try {
      return await fn(root)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  it("keeps every complete record when the last line was cut off", async () => {
    await withRepo(async (root) => {
      await writeRawLog(root, [
        JSON.stringify(record(1)),
        JSON.stringify(record(2)),
        `{"surface":"issue","id":3,"body":"${secret}`,
      ].join("\n"))
      const { result, lines } = await captureErrors(() => readComments(root, "a", "1"))
      assert.deepEqual(result.map((row) => row.id), [1, 2])
      assert.equal(lines.length, 1, `expected one report, got ${JSON.stringify(lines)}`)
      assert.match(lines[0], /\b1\b/)
      assert.ok(!lines[0].includes(secret), `report must not quote comment text: ${lines[0]}`)
    })
  })

  it("skips lines that are not a JSON object with a surface and an id", async () => {
    await withRepo(async (root) => {
      await writeRawLog(root, [
        '"just a string"',
        "42",
        "[1,2]",
        "null",
        '{"surface":"issue"}',
        '{"id":7}',
        JSON.stringify(record(4)),
      ].join("\n"))
      const { result, lines } = await captureErrors(() => readComments(root, "a", "1"))
      assert.deepEqual(result.map((row) => row.id), [4])
      assert.equal(lines.length, 1)
      assert.match(lines[0], /\b6\b/)
    })
  })

  it("reports the skipped lines once, not once per line", async () => {
    await withRepo(async (root) => {
      await writeRawLog(root, ["{broken", "{also broken", JSON.stringify(record(5)), "{"].join("\n"))
      const { result, lines } = await captureErrors(() => readComments(root, "a", "1"))
      assert.deepEqual(result.map((row) => row.id), [5])
      assert.equal(lines.length, 1)
      assert.match(lines[0], /\b3\b/)
    })
  })

  it("reports nothing when every line is a complete record", async () => {
    await withRepo(async (root) => {
      await writeRawLog(root, `${[record(1), record(2)].map((r) => JSON.stringify(r)).join("\n")}\n`)
      const { result, lines } = await captureErrors(() => readComments(root, "a", "1"))
      assert.deepEqual(result.map((row) => row.id), [1, 2])
      assert.deepEqual(lines, [])
    })
  })
})

// Appending straight after the last byte joins the new record to a half-written
// one, losing both. A log that does not end in a line break gets one first.
describe("appendComments after a log that does not end in a line break", () => {
  const record = (id, body = "ok") => ({
    surface: "issue", id, author: "a", body, url: "u", at: `2026-05-0${id}T00:00:00Z`,
  })

  async function withRepo(fn) {
    const root = await makeTempRepo("btrain-pr-log-append-")
    try {
      return await fn(root)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  it("does not join a new record to a cut-off last line", async () => {
    await withRepo(async (root) => {
      const logPath = getPrCommentsLogPath(root, "a", "1")
      await fs.mkdir(path.dirname(logPath), { recursive: true })
      await fs.writeFile(logPath, `${JSON.stringify(record(1))}\n{"surface":"issue","id":2,"bo`, "utf8")
      const { result } = await captureErrors(() => appendComments(root, "a", "1", [record(3)]))
      assert.deepEqual(result.map((row) => row.id), [3])
      const { result: back } = await captureErrors(() => readComments(root, "a", "1"))
      assert.deepEqual(back.map((row) => row.id), [1, 3])
      const raw = await fs.readFile(logPath, "utf8")
      assert.ok(raw.includes('{"surface":"issue","id":2,"bo\n'), "the damaged line is kept on its own line")
    })
  })

  it("keeps a complete last line that has no trailing line break readable", async () => {
    await withRepo(async (root) => {
      const logPath = getPrCommentsLogPath(root, "a", "1")
      await fs.mkdir(path.dirname(logPath), { recursive: true })
      await fs.writeFile(logPath, JSON.stringify(record(1)), "utf8")
      await appendComments(root, "a", "1", [record(2)])
      const { result, lines } = await captureErrors(() => readComments(root, "a", "1"))
      assert.deepEqual(result.map((row) => row.id), [1, 2])
      assert.deepEqual(lines, [], "nothing was damaged, so nothing is reported")
    })
  })

  it("adds no blank line to a log that already ends in a line break", async () => {
    await withRepo(async (root) => {
      await appendComments(root, "a", "1", [record(1)])
      await appendComments(root, "a", "1", [record(2)])
      const raw = await fs.readFile(getPrCommentsLogPath(root, "a", "1"), "utf8")
      assert.equal(raw.split("\n").filter((line) => line === "").length, 1, "only the final newline")
    })
  })
})

// Two lanes writing cursors at the same moment used to race over one shared
// `cursors.json.tmp`: one overwrote the other's bytes, or renamed a file the
// other had already moved away.
describe("writeCursors temporary file", () => {
  async function withRepo(fn) {
    const root = await makeTempRepo("btrain-pr-cursor-tmp-")
    try {
      return await fn(root)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  it("does not reuse the one shared temporary name", async () => {
    await withRepo(async (root) => {
      const cursorsPath = getPrCommentsCursorsPath(root)
      await fs.mkdir(`${cursorsPath}.tmp`, { recursive: true })
      await writeCursors(root, { "lane-a-1": { issue: "2026-05-01T00:00:00Z" } })
      assert.deepEqual(await readCursors(root), { "lane-a-1": { issue: "2026-05-01T00:00:00Z" } })
    })
  })

  it("leaves no temporary file behind after parallel writes", async () => {
    await withRepo(async (root) => {
      await Promise.all([1, 2, 3, 4, 5, 6].map((n) => writeCursors(root, {
        [`lane-a-${n}`]: { issue: "2026-05-01T00:00:00Z" },
      })))
      const left = (await fs.readdir(getPrCommentsDir(root))).filter((name) => name !== "cursors.json")
      assert.deepEqual(left, [], `leftover temporary files: ${left.join(", ")}`)
      assert.equal(Object.keys(await readCursors(root)).length, 1)
    })
  })

  it("removes its temporary file when the rename fails", async () => {
    await withRepo(async (root) => {
      const cursorsPath = getPrCommentsCursorsPath(root)
      // A non-empty directory where the file belongs: rename cannot replace it.
      await fs.mkdir(cursorsPath, { recursive: true })
      await fs.writeFile(path.join(cursorsPath, "blocker"), "x", "utf8")
      await assert.rejects(writeCursors(root, { "lane-a-1": {} }))
      const left = (await fs.readdir(getPrCommentsDir(root))).filter((name) => name !== "cursors.json")
      assert.deepEqual(left, [], `leftover temporary files: ${left.join(", ")}`)
    })
  })
})

// A cursors file that does not parse must not throw away the read state of
// every lane, and must not be deleted either: it is the only record of where
// each lane had got to.
describe("readCursors on a damaged cursors.json", () => {
  async function withDamaged(raw, fn) {
    const root = await makeTempRepo("btrain-pr-cursor-damaged-")
    try {
      const cursorsPath = getPrCommentsCursorsPath(root)
      await fs.mkdir(path.dirname(cursorsPath), { recursive: true })
      await fs.writeFile(cursorsPath, raw, "utf8")
      return await fn(root, cursorsPath)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  it("counts as no cursors and reports once", async () => {
    await withDamaged('{"lane-a-1": {"issue": "2026-05-0', async (root) => {
      const { result, lines } = await captureErrors(() => readCursors(root))
      assert.deepEqual(result, {})
      assert.equal(lines.length, 1, `expected one report, got ${JSON.stringify(lines)}`)
      assert.match(lines[0], /cursors\.json/)
    })
  })

  it("renames the damaged file beside itself and keeps its bytes", async () => {
    const raw = '{"lane-a-1": {"issue": "2026-05-0'
    await withDamaged(raw, async (root, cursorsPath) => {
      await captureErrors(() => readCursors(root))
      await assert.rejects(fs.stat(cursorsPath), { code: "ENOENT" })
      const kept = (await fs.readdir(getPrCommentsDir(root))).filter((name) => name !== "cursors.json")
      assert.equal(kept.length, 1, `expected one quarantined file, got ${kept.join(", ")}`)
      assert.match(kept[0], /^cursors\.json\./)
      assert.equal(await fs.readFile(path.join(getPrCommentsDir(root), kept[0]), "utf8"), raw)
    })
  })

  it("treats JSON that is not an object as damaged", async () => {
    await withDamaged('["lane-a-1"]', async (root) => {
      const { result, lines } = await captureErrors(() => readCursors(root))
      assert.deepEqual(result, {})
      assert.equal(lines.length, 1)
    })
  })

  it("lets the next write start a fresh cursors file", async () => {
    await withDamaged("not json at all", async (root) => {
      await captureErrors(() => readCursors(root))
      await writeCursors(root, { "lane-b-2": { issue: "2026-05-02T00:00:00Z" } })
      assert.deepEqual(await readCursors(root), { "lane-b-2": { issue: "2026-05-02T00:00:00Z" } })
    })
  })
})

// Reading the bytes and moving them aside are two steps. Between them a lane
// that holds the cursor lock can replace the file with a valid one, so a
// rename decided on the earlier read carries off cursors that were just
// acknowledged. The decision belongs under the lock the writers take.
describe("readCursors moves damaged bytes aside under the cursor lock", () => {
  const damaged = '{"lane-a-1": {"issue": "2026-05-0'

  async function withDamagedRepo(fn) {
    const root = await makeTempRepo("btrain-pr-cursor-quarantine-")
    const cursorsPath = getPrCommentsCursorsPath(root)
    try {
      await fs.mkdir(path.dirname(cursorsPath), { recursive: true })
      await fs.writeFile(cursorsPath, damaged, "utf8")
      return await fn(root, cursorsPath)
    } finally {
      await fs.chmod(path.dirname(cursorsPath), 0o700).catch(() => {})
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  // Lock held by this test = the writer lane; the reader must wait for it and
  // then look again, instead of renaming away what the writer left behind.
  async function readWhileLocked(root, cursorsPath, insideLock) {
    let pending
    await withFileLock(`${cursorsPath}.lock`, async () => {
      pending = captureErrors(() => readCursors(root))
      pending.catch(() => {}) // the assertions below report the real failure
      await delay(150)
      await insideLock()
    }, { timeoutMs: 10_000 })
    return pending
  }

  it("returns the cursors a writer saved while it was waiting", async () => {
    await withDamagedRepo(async (root, cursorsPath) => {
      const saved = { "lane-b-7": { issue: "2026-05-02T00:00:00Z" } }
      const { result, lines } = await readWhileLocked(root, cursorsPath, () => writeCursors(root, saved))
      assert.deepEqual(result, saved, "the valid replacement must not be renamed away")
      assert.deepEqual(lines, [], "nothing was damaged by the time it looked, so nothing is reported")
      assert.deepEqual(await readCursors(root), saved)
      const kept = (await fs.readdir(getPrCommentsDir(root))).filter((name) => name !== "cursors.json")
      assert.deepEqual(kept, [], `nothing should have been moved aside: ${kept.join(", ")}`)
    })
  })

  it("still keeps the bytes aside when they are damaged once the lock is free", async () => {
    await withDamagedRepo(async (root, cursorsPath) => {
      const { result, lines } = await readWhileLocked(root, cursorsPath, async () => {})
      assert.deepEqual(result, {})
      assert.equal(lines.length, 1, `expected one report, got ${JSON.stringify(lines)}`)
      await assert.rejects(fs.stat(cursorsPath), { code: "ENOENT" })
      const kept = (await fs.readdir(getPrCommentsDir(root))).filter((name) => name !== "cursors.json")
      assert.equal(kept.length, 1, `expected one quarantined file, got ${kept.join(", ")}`)
      assert.equal(await fs.readFile(path.join(getPrCommentsDir(root), kept[0]), "utf8"), damaged)
    })
  })

  it("counts as no cursors, and keeps the bytes, when the lock cannot be taken", notRoot, async () => {
    await withDamagedRepo(async (root, cursorsPath) => {
      // No new entries in this directory: the lock cannot be created at all.
      await fs.chmod(path.dirname(cursorsPath), 0o500)
      const { result, lines } = await captureErrors(() => readCursors(root))
      assert.deepEqual(result, {}, "a damaged file counts as no cursors, it never throws")
      assert.equal(lines.length, 1, `expected one report, got ${JSON.stringify(lines)}`)
      assert.match(lines[0], /cursors\.json/)
      assert.equal(await fs.readFile(cursorsPath, "utf8"), damaged, "the bytes are kept")
    })
  })

  it("keeps every lane's cursor when parallel lanes start from a damaged file", async () => {
    await withDamagedRepo(async (root) => {
      const lanes = ["a", "b", "c", "d", "e", "f"]
      await Promise.all(lanes.map((lane) => exec(process.execPath, ["--input-type=module", "-e", `
        const [root, lane] = process.argv.slice(1)
        const { advanceStoredCursor } = await import(${JSON.stringify(commentsModule)})
        await advanceStoredCursor(root, lane, "7", [{ surface: "issue", at: "2026-05-01T00:00:00Z" }])
      `, root, lane])))
      const { result } = await captureErrors(() => readCursors(root))
      assert.deepEqual(Object.keys(result).sort(), lanes.map((lane) => `lane-${lane}-7`))
      const kept = (await fs.readdir(getPrCommentsDir(root))).filter((name) => name !== "cursors.json")
      assert.equal(kept.length, 1, `the damaged bytes are kept exactly once: ${kept.join(", ")}`)
    })
  })
})

// Read-everything / wait for the network / write-everything-back loses the
// cursor of every lane that acknowledged in between. The locked helper re-reads
// the file and touches only its own key.
describe("advanceStoredCursor", () => {
  const comment = (at, surface = "issue") => ({ surface, at })

  async function withRepo(fn) {
    const root = await makeTempRepo("btrain-pr-cursor-update-")
    try {
      return await fn(root)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  it("creates the cursors file when there is none", async () => {
    await withRepo(async (root) => {
      const out = await advanceStoredCursor(root, "a", "7", [comment("2026-05-01T00:00:00Z")])
      assert.deepEqual(out, { issue: "2026-05-01T00:00:00Z" })
      assert.deepEqual(await readCursors(root), { "lane-a-7": { issue: "2026-05-01T00:00:00Z" } })
    })
  })

  it("changes only the key of this lane and pull request", async () => {
    await withRepo(async (root) => {
      await writeCursors(root, {
        "lane-a-7": { issue: "2026-04-01T00:00:00Z" },
        "lane-b-7": { issue: "2026-04-02T00:00:00Z" },
        "lane-a-8": { review: "2026-04-03T00:00:00Z" },
      })
      await advanceStoredCursor(root, "a", "7", [comment("2026-05-01T00:00:00Z")])
      assert.deepEqual(await readCursors(root), {
        "lane-a-7": { issue: "2026-05-01T00:00:00Z" },
        "lane-b-7": { issue: "2026-04-02T00:00:00Z" },
        "lane-a-8": { review: "2026-04-03T00:00:00Z" },
      })
    })
  })

  it("never moves a cursor back", async () => {
    await withRepo(async (root) => {
      await writeCursors(root, { "lane-a-7": { issue: "2026-05-05T00:00:00Z", review: "2026-05-06T00:00:00Z" } })
      const out = await advanceStoredCursor(root, "a", "7", [comment("2026-05-01T00:00:00Z")])
      assert.deepEqual(out, { issue: "2026-05-05T00:00:00Z", review: "2026-05-06T00:00:00Z" })
    })
  })

  it("re-reads the file under the lock instead of trusting a stale copy", async () => {
    await withRepo(async (root) => {
      // What a lane that read before the network call would hold.
      await writeCursors(root, { "lane-a-7": { issue: "2026-04-01T00:00:00Z" } })
      const stale = await readCursors(root)
      await writeCursors(root, { ...stale, "lane-z-9": { issue: "2026-04-09T00:00:00Z" } })
      await advanceStoredCursor(root, "a", "7", [comment("2026-05-01T00:00:00Z")])
      const after = await readCursors(root)
      assert.equal(after["lane-z-9"].issue, "2026-04-09T00:00:00Z")
      assert.equal(after["lane-a-7"].issue, "2026-05-01T00:00:00Z")
    })
  })

  it("starts from no cursors when the file on disk is damaged", async () => {
    await withRepo(async (root) => {
      const cursorsPath = getPrCommentsCursorsPath(root)
      await fs.mkdir(path.dirname(cursorsPath), { recursive: true })
      await fs.writeFile(cursorsPath, "{not json", "utf8")
      const { result } = await captureErrors(() => advanceStoredCursor(root, "a", "7", [comment("2026-05-01T00:00:00Z")]))
      assert.deepEqual(result, { issue: "2026-05-01T00:00:00Z" })
      const { result: back } = await captureErrors(() => readCursors(root))
      assert.deepEqual(back, { "lane-a-7": { issue: "2026-05-01T00:00:00Z" } })
    })
  })

  it("does not wait for ever on a lock left by a stopped process", posix, async () => {
    await withRepo(async (root) => {
      const lock = `${getPrCommentsCursorsPath(root)}.lock`
      await fs.mkdir(lock, { recursive: true })
      const host = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 16)
      // Above every platform's process-id limit: nothing can still own it.
      const owner = path.join(lock, `owner-${host}-2147483647-00000000-0000-4000-8000-000000000000`)
      await fs.writeFile(owner, "", "utf8")
      const past = new Date(Date.now() - 31_000)
      await fs.utimes(owner, past, past)
      const out = await advanceStoredCursor(root, "a", "7", [comment("2026-05-01T00:00:00Z")])
      assert.deepEqual(out, { issue: "2026-05-01T00:00:00Z" })
    })
  })

  it("keeps all eight cursors when eight lanes acknowledge at the same time", async () => {
    const root = await makeTempRepo("btrain-pr-cursor-lanes-")
    const lanes = ["a", "b", "c", "d", "e", "f", "g", "h"]
    try {
      await Promise.all(lanes.map((lane) => exec(process.execPath, ["--input-type=module", "-e", `
        const [root, lane] = process.argv.slice(1)
        const { advanceStoredCursor } = await import(${JSON.stringify(commentsModule)})
        await advanceStoredCursor(root, lane, "7", [{ surface: "issue", at: "2026-05-01T00:00:00Z" }])
      `, root, lane])))
      const cursors = await readCursors(root)
      assert.deepEqual(Object.keys(cursors).sort(), lanes.map((lane) => `lane-${lane}-7`))
      for (const lane of lanes) {
        assert.deepEqual(cursors[`lane-${lane}-7`], { issue: "2026-05-01T00:00:00Z" })
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

// An inline comment written inside a pending review keeps the draft's
// created_at. Its reviewer may submit the review days later: by then the cursor
// has moved past that created_at, and the comment would count as already read.
// It becomes visible when the review is submitted, so that is the time to read
// it by.
describe("shapeComments gives an inline comment a visibleAt", () => {
  const draft = (overrides = {}) => ({
    id: 11,
    user: { login: "bob" },
    body: "nit: fix typo",
    html_url: "u",
    created_at: "2026-05-01T00:00:00Z",
    path: "src/foo.ts",
    line: 7,
    pull_request_review_id: 99,
    ...overrides,
  })
  const review = (overrides = {}) => ({
    id: 99,
    user: { login: "bob" },
    body: "",
    state: "COMMENTED",
    html_url: "r",
    submitted_at: "2026-05-03T00:00:00Z",
    ...overrides,
  })

  it("takes the submitted_at of the review that carried the draft", () => {
    const [inline] = shapeComments({ reviewComments: [draft()], reviews: [review()] })
    assert.equal(inline.surface, "inline")
    assert.equal(inline.at, "2026-05-01T00:00:00Z")
    assert.equal(inline.visibleAt, "2026-05-03T00:00:00Z")
  })

  it("keeps created_at when the comment is the later of the two", () => {
    const [inline] = shapeComments({
      reviewComments: [draft({ created_at: "2026-05-04T00:00:00Z" })],
      reviews: [review()],
    })
    assert.equal(inline.visibleAt, "2026-05-04T00:00:00Z")
  })

  it("sets no visibleAt when the review is not in the list", () => {
    const [inline] = shapeComments({ reviewComments: [draft()], reviews: [] })
    assert.equal(inline.visibleAt, undefined)
    assert.equal(inline.at, "2026-05-01T00:00:00Z")
  })

  it("sets no visibleAt on issue and review surfaces", () => {
    const out = shapeComments({
      issueComments: [{ id: 1, user: { login: "a" }, body: "x", html_url: "u", created_at: "2026-05-01T00:00:00Z" }],
      reviews: [review({ body: "blocking", state: "CHANGES_REQUESTED" })],
    })
    assert.deepEqual(out.map((c) => c.visibleAt), [undefined, undefined])
  })

  it("still drops a draft whose review has not been submitted", () => {
    const out = shapeComments({
      reviewComments: [draft()],
      reviews: [review({ state: "PENDING", submitted_at: null })],
    })
    assert.deepEqual(out, [])
  })
})

describe("shapeComments carries updated_at on every comment surface", () => {
  it("gives an inline comment its updatedAt, as an issue comment has", () => {
    const [inline] = shapeComments({
      reviewComments: [{
        id: 11, user: { login: "bob" }, body: "nit", html_url: "u",
        created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-02T00:00:00Z",
      }],
    })
    assert.equal(inline.at, "2026-05-01T00:00:00Z")
    assert.equal(inline.updatedAt, "2026-05-02T00:00:00Z")
  })

  it("gives an inline comment with no updated_at a null updatedAt", () => {
    const [inline] = shapeComments({
      reviewComments: [{ id: 11, user: { login: "bob" }, body: "nit", html_url: "u", created_at: "2026-05-01T00:00:00Z" }],
    })
    assert.equal(inline.updatedAt, null)
  })
})

describe("reading by visibleAt", () => {
  const late = { surface: "inline", id: 11, at: "2026-05-01T00:00:00Z", visibleAt: "2026-05-03T00:00:00Z" }
  const cursors = { inline: "2026-05-02T00:00:00Z" }

  it("filterDeltas shows a comment submitted after the cursor", () => {
    assert.deepEqual(filterDeltas([late], cursors), [late])
  })

  it("countUnread counts a comment submitted after the cursor", () => {
    assert.deepEqual(countUnread([late], cursors), { unread: 1, changesRequested: 0 })
  })

  it("advanceCursor moves the cursor to visibleAt, not to created_at", () => {
    assert.deepEqual(advanceCursor(cursors, [late]), { inline: "2026-05-03T00:00:00Z" })
  })

  it("acknowledging leaves nothing unread", () => {
    const advanced = advanceCursor(cursors, [late])
    assert.deepEqual(filterDeltas([late], advanced), [])
    assert.equal(countUnread([late], advanced).unread, 0)
  })

  it("falls back to at when there is no visibleAt", () => {
    const plain = { surface: "inline", id: 12, at: "2026-05-01T00:00:00Z" }
    assert.deepEqual(filterDeltas([plain], cursors), [])
    assert.deepEqual(advanceCursor({}, [plain]), { inline: "2026-05-01T00:00:00Z" })
  })
})

// An edit rewrites a comment the agent has already read. The new text is new
// feedback, so the comment is unread again from the time it was edited.
describe("reading an edited comment", () => {
  const edited = {
    surface: "issue", id: 1, at: "2026-05-01T00:00:00Z", updatedAt: "2026-05-03T00:00:00Z",
  }
  const cursors = { issue: "2026-05-02T00:00:00Z" }

  it("filterDeltas shows a comment edited after the cursor", () => {
    assert.deepEqual(filterDeltas([edited], cursors), [edited])
  })

  it("countUnread counts it, and a CHANGES_REQUESTED edit once", () => {
    assert.deepEqual(countUnread([edited], cursors), { unread: 1, changesRequested: 0 })
    const review = { surface: "review", id: 5, state: "CHANGES_REQUESTED", at: "2026-05-01T00:00:00Z", updatedAt: "2026-05-03T00:00:00Z" }
    assert.deepEqual(countUnread([review], { review: "2026-05-02T00:00:00Z" }), { unread: 1, changesRequested: 1 })
  })

  it("advanceCursor moves the cursor to the edit time", () => {
    assert.deepEqual(advanceCursor(cursors, [edited]), { issue: "2026-05-03T00:00:00Z" })
  })

  it("moves the cursor to the latest of visibleAt and updatedAt", () => {
    const inline = { surface: "inline", id: 11, at: "2026-05-01T00:00:00Z", visibleAt: "2026-05-03T00:00:00Z", updatedAt: "2026-05-05T00:00:00Z" }
    assert.deepEqual(advanceCursor({}, [inline]), { inline: "2026-05-05T00:00:00Z" })
    const unedited = { surface: "inline", id: 12, at: "2026-05-01T00:00:00Z", visibleAt: "2026-05-04T00:00:00Z", updatedAt: "2026-05-01T00:00:00Z" }
    assert.deepEqual(advanceCursor({}, [unedited]), { inline: "2026-05-04T00:00:00Z" })
  })

  it("leaves a comment read when updatedAt only repeats created_at", () => {
    const untouched = { surface: "issue", id: 2, at: "2026-05-01T00:00:00Z", updatedAt: "2026-05-01T00:00:00Z" }
    assert.deepEqual(filterDeltas([untouched], { issue: "2026-05-01T00:00:00Z" }), [])
    assert.equal(countUnread([untouched], { issue: "2026-05-01T00:00:00Z" }).unread, 0)
  })

  it("leaves a comment read when it has no updatedAt at all", () => {
    const old = { surface: "issue", id: 3, at: "2026-05-01T00:00:00Z", updatedAt: null }
    assert.deepEqual(filterDeltas([old], { issue: "2026-05-01T00:00:00Z" }), [])
  })
})

// The log is append-only: an edit is a second record of the same comment, kept
// beside the text it replaced. Storing it on every poll would grow the log
// without bound, so only a real edit is stored again.
describe("appendComments stores an edited comment again", () => {
  const comment = (overrides = {}) => ({
    surface: "issue", id: 1, author: "alice", body: "first", url: "u",
    at: "2026-05-01T00:00:00Z", updatedAt: "2026-05-01T00:00:00Z", ...overrides,
  })

  async function withRepo(fn) {
    const root = await makeTempRepo("btrain-pr-comments-edit-")
    try {
      return await fn(root)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }

  it("appends the new text and keeps the old record", async () => {
    await withRepo(async (root) => {
      await appendComments(root, "a", "7", [comment()])
      const second = comment({ body: "second", updatedAt: "2026-05-02T00:00:00Z" })
      const appended = await appendComments(root, "a", "7", [second])
      assert.deepEqual(appended, [second])
      const stored = await readComments(root, "a", "7")
      assert.deepEqual(stored.map((row) => row.body), ["first", "second"])
    })
  })

  it("appends nothing when the same input arrives a second time", async () => {
    await withRepo(async (root) => {
      const rows = [comment(), comment({ surface: "inline", id: 11, body: "nit", updatedAt: "2026-05-02T00:00:00Z" })]
      assert.equal((await appendComments(root, "a", "7", rows)).length, 2)
      assert.deepEqual(await appendComments(root, "a", "7", rows), [])
      assert.equal((await readComments(root, "a", "7")).length, 2)
    })
  })

  it("appends nothing when the edit time moves but the body does not", async () => {
    await withRepo(async (root) => {
      await appendComments(root, "a", "7", [comment()])
      const touched = comment({ updatedAt: "2026-05-02T00:00:00Z" })
      assert.deepEqual(await appendComments(root, "a", "7", [touched]), [])
      assert.equal((await readComments(root, "a", "7")).length, 1)
    })
  })

  it("appends nothing when the body differs but the edit time does not", async () => {
    await withRepo(async (root) => {
      await appendComments(root, "a", "7", [comment()])
      assert.deepEqual(await appendComments(root, "a", "7", [comment({ body: "second" })]), [])
      assert.equal((await readComments(root, "a", "7")).length, 1)
    })
  })

  it("compares against the newest stored record, not the first", async () => {
    await withRepo(async (root) => {
      await appendComments(root, "a", "7", [comment()])
      await appendComments(root, "a", "7", [comment({ body: "second", updatedAt: "2026-05-02T00:00:00Z" })])
      // Same as the stored second version: nothing to add.
      assert.deepEqual(await appendComments(root, "a", "7", [comment({ body: "second", updatedAt: "2026-05-02T00:00:00Z" })]), [])
      // An older version arriving late is not a new edit either.
      assert.deepEqual(await appendComments(root, "a", "7", [comment()]), [])
      assert.equal((await readComments(root, "a", "7")).length, 2)
    })
  })

  it("does not store the whole history again on the first run after this change", async () => {
    await withRepo(async (root) => {
      // Records written before comments carried updatedAt.
      const logPath = getPrCommentsLogPath(root, "a", "7")
      await fs.mkdir(path.dirname(logPath), { recursive: true })
      const old = [
        { surface: "issue", id: 1, author: "alice", body: "first", url: "u", at: "2026-05-01T00:00:00Z" },
        { surface: "inline", id: 11, author: "bob", body: "nit", url: "u", at: "2026-05-01T00:00:00Z" },
      ]
      await fs.writeFile(logPath, `${old.map((row) => JSON.stringify(row)).join("\n")}\n`, "utf8")
      const now = [
        comment({ updatedAt: "2026-05-04T00:00:00Z" }),
        comment({ surface: "inline", id: 11, author: "bob", body: "nit", updatedAt: "2026-05-04T00:00:00Z" }),
      ]
      assert.deepEqual(await appendComments(root, "a", "7", now), [])
      assert.equal((await readComments(root, "a", "7")).length, 2)
    })
  })

  it("stores an edit of a record written before updatedAt existed, once", async () => {
    await withRepo(async (root) => {
      const logPath = getPrCommentsLogPath(root, "a", "7")
      await fs.mkdir(path.dirname(logPath), { recursive: true })
      const old = { surface: "issue", id: 1, author: "alice", body: "first", url: "u", at: "2026-05-01T00:00:00Z" }
      await fs.writeFile(logPath, `${JSON.stringify(old)}\n`, "utf8")
      const rewritten = comment({ body: "rewritten", updatedAt: "2026-05-04T00:00:00Z" })
      assert.equal((await appendComments(root, "a", "7", [rewritten])).length, 1)
      assert.deepEqual(await appendComments(root, "a", "7", [rewritten]), [])
      assert.deepEqual((await readComments(root, "a", "7")).map((row) => row.body), ["first", "rewritten"])
    })
  })
})

describe("formatComment marks an edited comment", () => {
  it("says edited when the comment changed after it was written", () => {
    const out = formatComment({
      surface: "issue", author: "alice", at: "2026-05-01T12:00:00Z",
      updatedAt: "2026-05-02T09:30:00Z", url: "u", body: "rewritten",
    })
    assert.match(out, /edited/)
    assert.match(out, /rewritten/)
  })

  it("says nothing about edits when updatedAt only repeats the write time", () => {
    const out = formatComment({
      surface: "inline", author: "bob", at: "2026-05-01T12:00:00Z",
      updatedAt: "2026-05-01T12:00:00Z", url: "u", body: "nit", file: "f", line: 1,
    })
    assert.doesNotMatch(out, /edited/)
  })

  it("says nothing about edits when there is no updatedAt", () => {
    const out = formatComment({ surface: "issue", author: "alice", at: "2026-05-01T12:00:00Z", url: "u", body: "x" })
    assert.doesNotMatch(out, /edited/)
  })
})

// The whole path, from prepared GitHub records to what a lane is shown, with no
// network: a reviewer drafts an inline comment, the lane reads and
// acknowledges, the reviewer submits the review and edits an issue comment.
describe("a late review and an edit through the capture pipeline", () => {
  it("shows both as unread after the lane had acknowledged everything", async () => {
    const root = await makeTempRepo("btrain-pr-late-review-")
    try {
      const identity = { owner: "o", repo: "r" }
      const issueComment = (body, updatedAt) => ({
        id: 1, user: { login: "alice" }, body, html_url: "https://example.test/1",
        created_at: "2026-05-01T00:00:00Z", updated_at: updatedAt,
      })
      const inlineComment = (id, body, createdAt, reviewId) => ({
        id, user: { login: "bob" }, body, html_url: `https://example.test/${id}`,
        created_at: createdAt, updated_at: createdAt, path: "src/foo.ts", line: 7,
        pull_request_review_id: reviewId,
      })
      // Review 98 was submitted before the lane read; 99 is still a draft.
      const submittedReview = { id: 98, user: { login: "bob" }, body: "", state: "COMMENTED", html_url: "https://example.test/98", submitted_at: "2026-05-02T00:00:00Z" }
      const draftReview = { id: 99, user: { login: "bob" }, body: "", state: "PENDING", html_url: "https://example.test/99", submitted_at: null }
      const reviewComments = [
        inlineComment(10, "earlier nit", "2026-05-01T05:00:00Z", 98),
        inlineComment(11, "late nit", "2026-05-01T06:00:00Z", 99),
      ]

      const firstPull = shapeComments({
        issueComments: [issueComment("ship it", "2026-05-01T00:00:00Z")],
        reviewComments,
        reviews: [submittedReview, draftReview],
      })
      await persistCapturedComments(root, {
        identity, laneId: "a", prNumber: "7", comments: firstPull,
        captureHead: { head: "a".repeat(40), observedAt: "2026-05-02T06:00:00Z" },
        capturedAt: "2026-05-02T06:00:00Z",
      })
      await advanceStoredCursor(root, "a", "7", firstPull)

      // The reviewer submits review 99 and rewrites the issue comment.
      const secondPull = shapeComments({
        issueComments: [issueComment("hold on", "2026-05-03T00:00:00Z")],
        reviewComments,
        reviews: [submittedReview, { ...draftReview, state: "COMMENTED", submitted_at: "2026-05-03T00:00:00Z" }],
      })
      const appended = await persistCapturedComments(root, {
        identity, laneId: "a", prNumber: "7", comments: secondPull,
        captureHead: { head: "a".repeat(40), observedAt: "2026-05-04T00:00:00Z" },
        capturedAt: "2026-05-04T00:00:00Z",
      })
      const surfaceCursors = (await readCursors(root))[getCursorKey("a", "7")]
      assert.equal(surfaceCursors.inline, "2026-05-02T00:00:00Z")
      const unread = filterDeltas(secondPull, surfaceCursors)
      assert.deepEqual(unread.map((c) => `${c.surface}:${c.id}`).sort(), ["inline:11", "issue:1"])
      assert.equal(countUnread(secondPull, surfaceCursors).unread, 2)
      // The edited issue comment is stored beside its earlier text; the late
      // inline comment was never stored while its review was pending.
      assert.deepEqual(appended.map((c) => `${c.surface}:${c.id}`), ["issue:1", "inline:11"])
      assert.deepEqual((await readComments(root, "a", "7")).map((c) => c.body), ["ship it", "earlier nit", "hold on", "late nit"])
      assert.match(formatComment(unread.find((c) => c.surface === "issue")), /edited/)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})
