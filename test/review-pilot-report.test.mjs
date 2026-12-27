import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { reviewPilot } from "../scripts/review-pilot-report.mjs"

const start = Date.UTC(2026, 9, 1)
const end = start + 14 * 86400000
const event = (type, offset, details = {}) => ({ type, recordedAt: new Date(start + offset).toISOString(), details })
const claim = { ...event("claim", -10), after: { owner: "writer" } }
const needs = { ...event("update", 0), before: { status: "in-progress" }, after: { status: "needs-review" } }
const attempt = (attemptId, tier) => event("review-attempt", 2, { attemptId, tier, reviewer: "peer" })
const fix = event("fix-applied", 8, { attemptId: "a", fixHead: "head" })
const confirm = how => ({ ...event("fix-confirmed", 10, { fixHead: "head", how }), actor: "writer" })

test("counts reused claims separately and ignores superseded verdicts and PR cleanup", () => {
  const log = [claim, needs, attempt("old", "other-lab"), attempt("a", "same-lab"),
    event("resolve", 4, { attemptId: "old" }), fix, confirm("amend"), confirm("amend"),
    attempt("next", "other-lab"), event("resolve", 20, { attemptId: "next" }), event("resolve", 30),
    claim, needs, attempt("b", "other-lab"), event("request-changes", 40, { attemptId: "b" }),
    claim, needs, attempt("pending", "other-lab")]
  const result = reviewPilot([log], start, end)
  assert.equal(result.claims, 3)
  assert.equal(result.withoutBoundVerdict, 1)
  assert.deepEqual(result.firstVerdictMs, [8, 40])
  assert.deepEqual(result.reviewedClaimsByTier, { "other-lab": 1, "same-lab": 0.5 })
  assert.equal(result.verdicts, 3)
  assert.equal(result.closedByConfirmedFix, 0)
  assert.equal(result.ownerAmendmentRate, 1)
})

test("matches a confirmation once by owner and head and separates pending fixes", () => {
  const base = [claim, needs, attempt("a", "other-lab"), fix]
  const other = { ...confirm("amend"), actor: "peer" }
  const stale = { ...confirm("amend"), details: { fixHead: "old", how: "amend" } }
  const result = reviewPilot([[...base, other, stale, confirm("confirm-fix")], base], start, end)
  assert.equal(result.closedByConfirmedFix, 0.5)
  assert.equal(result.pendingFixes, 1)
  assert.equal(result.ownerAmendmentRate, 0)
})

test("exposes partial coverage and rejects invalid dates or damaged events", () => {
  const log = [claim, needs, attempt("a", "other-lab"), fix]
  const result = reviewPilot([log], start, start + 6)
  assert.equal(result.windowElapsed, false)
  assert.equal(result.closedByConfirmedFix, null)
  assert.equal(result.ownerAmendmentRate, null)
  assert.equal(result.reviewedClaimsByTier["same-lab"], null)
  assert.throws(() => reviewPilot([], NaN, end))
  assert.throws(() => reviewPilot([[{}]], start, end))
  assert.equal(reviewPilot([log], start + 1, end).claims, 0)
  assert.equal(reviewPilot([log], start - (end - start), end).claims, 0)
})

test("a verdict before the first review transition cannot be attributed to a later review", () => {
  const log = [claim, attempt("before", "same-lab"), event("resolve", 5, { attemptId: "before" }),
    { ...needs, recordedAt: event("update", 6).recordedAt }, attempt("a", "other-lab"), fix, confirm("confirm-fix")]
  const result = reviewPilot([log], start, end)
  assert.equal(result.verdicts, 1)
  assert.deepEqual(result.firstVerdictMs, [2])
  assert.equal(result.closedByConfirmedFix, 1)
})

test("duplicate and stale fixes cannot hide confirmation, a new bound fix can", () => {
  const base = [claim, needs, attempt("a", "other-lab"), fix]
  const stale = event("fix-applied", 9, { attemptId: "old", fixHead: "old" })
  const answered = reviewPilot([[...base, fix, stale, confirm("amend")]], start, end)
  assert.equal(answered.pendingFixes, 0)
  assert.equal(answered.ownerAmendmentRate, 1)
  const next = event("fix-applied", 9, { attemptId: "b", fixHead: "next" })
  const pending = reviewPilot([[...base, attempt("b", "same-lab"), next, confirm("amend")]], start, end)
  assert.equal(pending.pendingFixes, 1)
  assert.equal(pending.supersededFixes, 1)
  const answer = { ...confirm("confirm-fix"), details: { fixHead: "next", how: "confirm-fix" } }
  const resolved = reviewPilot([[...base, attempt("b", "same-lab"), next, answer]], start, end)
  assert.equal(resolved.pendingFixes, 0)
  assert.equal(resolved.supersededFixes, 1)
  assert.equal(resolved.ownerAmendmentRate, 0)
})

test("fix closure counts all verdicts while amendment counts owner decisions", () => {
  const base = [claim, needs, attempt("a", "other-lab"), fix]
  const regular = [claim, needs, attempt("r", "other-lab"), event("resolve", 7, { attemptId: "r" })]
  const report = reviewPilot([[...base, confirm("confirm-fix")], [...base, confirm("amend")], base, regular], start, end)
  assert.equal(report.closedByConfirmedFix, 1 / 4)
  assert.equal(report.ownerAmendmentRate, 1 / 2)
  assert.equal(report.pendingFixes, 1)
  assert.equal(report.supersededFixes, 0)
})

test("follow the enrolled cohort past day fourteen through the observation time", () => {
  const elapsed = end - start + 100
  const log = [claim, needs, attempt("a", "other-lab"), event("resolve", elapsed, { attemptId: "a" })]
  assert.equal(reviewPilot([log], start, end).withoutBoundVerdict, 1)
  const later = reviewPilot([log], start, end + 100)
  assert.deepEqual(later.firstVerdictMs, [elapsed])
  assert.equal(later.withoutBoundVerdict, 0)
})

test("owner identity ignores case and surrounding space but never matches blank actors", () => {
  const log = (owner, actor) => [{ ...claim, after: { owner } }, needs, attempt("a", "other-lab"),
    fix, { ...confirm("amend"), actor }]
  assert.equal(reviewPilot([log(" Writer ", "WRITER")], start, end).ownerAmendmentRate, 1)
  assert.equal(reviewPilot([log(" ", " ")], start, end).pendingFixes, 1)
})

test("report CLI includes single-lane repo events and ignores unrelated journals", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "review-pilot-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const dir = path.join(cwd, ".btrain", "events")
  await mkdir(dir, { recursive: true })
  const events = [claim, needs, attempt("a", "other-lab"), event("resolve", 7, { attemptId: "a" })]
  await writeFile(path.join(dir, "repo.jsonl"), events.map(row => JSON.stringify(row)).join("\n"))
  await writeFile(path.join(dir, "other.jsonl"), "unrelated")
  const script = fileURLToPath(new URL("../scripts/review-pilot-report.mjs", import.meta.url))
  const report = JSON.parse(execFileSync(process.execPath, [script, new Date(start).toISOString()], { cwd }))
  assert.equal(report.claims, 1)
  assert.deepEqual(report.firstVerdictMs, [7])
})

// --- damaged logs, through the command ---------------------------------------

const script = fileURLToPath(new URL("../scripts/review-pilot-report.mjs", import.meta.url))
const good = [claim, needs, attempt("a", "other-lab"), event("resolve", 7, { attemptId: "a" })]
const lines = events => events.map(row => JSON.stringify(row)).join("\n") + "\n"

// Run the command on `files` in a folder of its own. The files never change.
async function report(t, files, { args = [new Date(start).toISOString()], before = async () => {} } = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), "review-pilot-"))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const dir = path.join(cwd, ".btrain", "events")
  if (files) await mkdir(dir, { recursive: true })
  for (const [name, text] of Object.entries(files ?? {})) await writeFile(path.join(dir, name), text)
  const restore = await before(dir)
  let run
  try {
    run = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" })
  } finally {
    await restore?.()
  }
  for (const [name, text] of Object.entries(files ?? {})) assert.equal(await readFile(path.join(dir, name), "utf8"), text)
  return { ...run, report: run.status === 0 ? JSON.parse(run.stdout) : null }
}

test("a line cut off at the end is left out and located, and its content is not shown", async t => {
  const run = await report(t, { "lane-a.jsonl": lines(good), "lane-b.jsonl": `${lines(good)}\n{"type":"resolve","details":{"note":"SENTINEL-SECRET` })
  assert.equal(run.status, 0, run.stderr)
  assert.equal(run.report.claims, 2)
  assert.deepEqual(run.report.damagedLines, { count: 1, where: [{ file: "lane-b.jsonl", line: 6 }] })
  assert.equal(run.report.partial, true)
  assert.doesNotMatch(run.stdout + run.stderr, /SENTINEL/)
})

test("a damaged line in the middle keeps the later events, and a line that is not an object is damaged", async t => {
  const [first, ...rest] = good.map(row => JSON.stringify(row))
  const run = await report(t, { "lane-a.jsonl": [first, '{"half', "", "null", "7", "[]", '"text"', ...rest].join("\n") })
  assert.deepEqual(run.report.firstVerdictMs, [7])
  assert.deepEqual(run.report.damagedLines, { count: 5, where: [2, 4, 5, 6, 7].map(line => ({ file: "lane-a.jsonl", line })) })
})

test("at most twenty places are listed, and all are counted", async t => {
  const run = await report(t, { "lane-a.jsonl": "{\n".repeat(30) + lines(good), "lane-b.jsonl": "{\n" })
  assert.equal(run.report.damagedLines.count, 31)
  assert.deepEqual(run.report.damagedLines.where.map(({ line }) => line), Array.from({ length: 20 }, (_, i) => i + 1))
})

test("clean logs give the report without the new keys", async t => {
  const run = await report(t, { "lane-a.jsonl": lines(good), "lane-b.jsonl": `\n${lines(good)}\n  \n` })
  const { observedAt } = run.report
  assert.equal(run.stdout, `${JSON.stringify(reviewPilot([good, good], start, Date.parse(observedAt)), null, 2)}\n`)
})

test("each failure has its own message", async t => {
  const logs = { "lane-a.jsonl": lines(good) }
  for (const date of ["2026-13-45T00:00:00Z", "yesterday", "2999-01-01T00:00:00Z"]) {
    const run = await report(t, logs, { args: [date] })
    assert.equal(run.status, 1)
    assert.match(run.stderr, /pilot start/i)
    assert.ok(run.stderr.includes(date), run.stderr)
  }
  const none = await report(t, logs, { args: [] })
  assert.deepEqual([none.status, /pilot start/i.test(none.stderr)], [1, true])
  const folder = await report(t, null)
  assert.deepEqual([folder.status, /event folder.*ENOENT/i.test(folder.stderr)], [1, true], folder.stderr)
  const shape = await report(t, { ...logs, "lane-b.jsonl": lines([{ type: "claim", note: "SENTINEL" }]) })
  assert.deepEqual([shape.status, /invalid shape.*lane-b\.jsonl/.test(shape.stderr), /SENTINEL/.test(shape.stderr)], [1, true, false], shape.stderr)
  const directory = await report(t, logs, { before: dir => mkdir(path.join(dir, "lane-c.jsonl")).then(() => {}) })
  assert.deepEqual([directory.status, /lane-c\.jsonl.*regular file/.test(directory.stderr)], [1, true], directory.stderr)
})

test("a log that cannot be read is named", { skip: process.getuid?.() === 0 && "root reads every file" }, async t => {
  const run = await report(t, { "lane-a.jsonl": lines(good), "lane-b.jsonl": lines(good) }, {
    before: async dir => {
      await chmod(path.join(dir, "lane-b.jsonl"), 0o000)
      return () => chmod(path.join(dir, "lane-b.jsonl"), 0o600)
    },
  })
  assert.deepEqual([run.status, run.stdout], [1, ""])
  assert.match(run.stderr, /lane-b\.jsonl.*EACCES/)
})
