import { describe, it, before, after, beforeEach, afterEach } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import {
  HARNESS_TRACE_FAILURE_CATEGORIES,
  HARNESS_TRACE_OUTCOMES,
  TRACE_BUNDLE_VERSION,
  createTraceBundle,
  finalizeTraceBundle,
  generateTraceRunId,
  getTraceBundleDir,
  isHarnessTraceFailureCategory,
  isHarnessTraceOutcome,
  isValidTraceRunId,
  listTraceBundles,
  normalizeAgentCardRef,
  normalizeHarnessTraceFailureCategory,
  normalizeHarnessTraceOutcome,
  readTraceBundleSummary,
  recordTraceEvent,
  writeTraceArtifact,
} from "../src/brain_train/harness/trace-bundle.mjs"

const exec = promisify(execFile)
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/brain_train/cli.mjs")

// The session that runs the tests may itself be lane-locked, which would stop
// `btrain harness` before it ever reads a bundle. These runs are unscoped.
function unscopedEnv() {
  const env = { ...process.env }
  for (const key of ["BTRAIN_AGENT", "BRAIN_TRAIN_AGENT", "BTRAIN_LANE", "BTRAIN_LANE_LOCKED", "BTRAIN_REPO", "BTRAIN_LOOP_ACTIVE"]) {
    delete env[key]
  }
  return env
}

function runCli(args) {
  return exec("node", [CLI_PATH, ...args], { env: unscopedEnv() })
}

async function makeTmpRepo() {
  return fs.mkdtemp(path.join(os.tmpdir(), "btrain-trace-test-"))
}

async function rmDir(dirPath) {
  await fs.rm(dirPath, { recursive: true, force: true })
}

describe("harness trace bundle constants", () => {
  it("exposes stable outcomes and failure categories", () => {
    assert.deepEqual([...HARNESS_TRACE_OUTCOMES], ["pass", "fail", "error", "skipped"])
    assert.ok(HARNESS_TRACE_FAILURE_CATEGORIES.includes("timeout"))
    assert.ok(HARNESS_TRACE_FAILURE_CATEGORIES.includes("delivery-failure"))
    assert.ok(HARNESS_TRACE_FAILURE_CATEGORIES.includes("unknown"))
  })

  it("freezes the category arrays so benchmark callers can depend on them", () => {
    assert.throws(() => {
      HARNESS_TRACE_OUTCOMES.push("new-outcome")
    })
    assert.throws(() => {
      HARNESS_TRACE_FAILURE_CATEGORIES.push("new-category")
    })
  })

  it("recognizes valid outcomes and categories", () => {
    assert.equal(isHarnessTraceOutcome("pass"), true)
    assert.equal(isHarnessTraceOutcome("bogus"), false)
    assert.equal(isHarnessTraceFailureCategory("timeout"), true)
    assert.equal(isHarnessTraceFailureCategory("not-a-category"), false)
  })

  it("normalizes unknown outcomes and categories to stable fallbacks", () => {
    assert.equal(normalizeHarnessTraceOutcome("", "fail"), "fail")
    assert.equal(normalizeHarnessTraceOutcome("unexpected", "pass"), "pass")
    assert.equal(normalizeHarnessTraceFailureCategory("", "unknown"), "unknown")
    assert.equal(normalizeHarnessTraceFailureCategory("not-real", "timeout"), "timeout")
  })
})

describe("generateTraceRunId", () => {
  it("generates deterministic prefixes for a fixed startedAt", () => {
    const startedAt = "2026-04-19T14:25:30Z"
    const runId = generateTraceRunId({ startedAt, suffix: "abc123" })
    assert.equal(runId, "run_20260419T142530Z_abc123")
    assert.equal(isValidTraceRunId(runId), true)
  })

  it("produces unique ids without a suffix", () => {
    const a = generateTraceRunId({ startedAt: "2026-04-19T14:25:30Z" })
    const b = generateTraceRunId({ startedAt: "2026-04-19T14:25:30Z" })
    assert.ok(isValidTraceRunId(a))
    assert.ok(isValidTraceRunId(b))
    assert.notEqual(a, b)
  })
})

describe("createTraceBundle", () => {
  let repoRoot = ""
  before(async () => {
    repoRoot = await makeTmpRepo()
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("creates the bundle skeleton under .btrain/harness/runs/<id>/", async () => {
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "writer-happy-path",
      profileId: "default",
      startedAt: "2026-04-19T14:25:30Z",
      context: { lane: "b" },
    })

    assert.equal(isValidTraceRunId(bundle.runId), true)
    assert.equal(bundle.bundleDir, getTraceBundleDir(repoRoot, bundle.runId))

    const summary = JSON.parse(await fs.readFile(bundle.summaryPath, "utf8"))
    assert.equal(summary.version, TRACE_BUNDLE_VERSION)
    assert.equal(summary.runId, bundle.runId)
    assert.equal(summary.scenarioId, "writer-happy-path")
    assert.equal(summary.profileId, "default")
    assert.equal(summary.startedAt, "2026-04-19T14:25:30Z")
    assert.equal(summary.outcome, "")
    assert.deepEqual(summary.context, { lane: "b" })

    for (const sub of ["events", "artifacts", "prompts"]) {
      const stat = await fs.stat(path.join(bundle.bundleDir, sub))
      assert.ok(stat.isDirectory(), `expected ${sub}/ directory`)
    }
  })

  it("rejects creating a bundle twice for the same run id", async () => {
    const runId = generateTraceRunId({ startedAt: "2026-04-19T14:25:30Z", suffix: "dup001" })
    await createTraceBundle({ repoRoot, runId, scenarioId: "dup", profileId: "default" })
    await assert.rejects(
      () => createTraceBundle({ repoRoot, runId, scenarioId: "dup", profileId: "default" }),
      /already exists/,
    )
  })

  it("rejects malformed run ids", async () => {
    await assert.rejects(
      () => createTraceBundle({ repoRoot, runId: "not-a-run-id" }),
      /Invalid trace run id/,
    )
  })
})

describe("recordTraceEvent and writeTraceArtifact", () => {
  let repoRoot = ""
  let bundle = null
  before(async () => {
    repoRoot = await makeTmpRepo()
    bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "events-test",
      profileId: "default",
      startedAt: "2026-04-19T14:25:30Z",
    })
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("appends trace events as jsonl", async () => {
    await recordTraceEvent(bundle.bundleDir, {
      type: "prompt",
      role: "writer",
      text: "initial prompt",
      ts: "2026-04-19T14:25:31Z",
    })
    await recordTraceEvent(bundle.bundleDir, {
      type: "tool",
      name: "handoff.claim",
    })

    const raw = await fs.readFile(bundle.eventsPath, "utf8")
    const lines = raw.split("\n").filter(Boolean)
    assert.equal(lines.length, 2)
    const first = JSON.parse(lines[0])
    assert.equal(first.type, "prompt")
    assert.equal(first.ts, "2026-04-19T14:25:31Z")
    assert.equal(first.role, "writer")
    const second = JSON.parse(lines[1])
    assert.equal(second.type, "tool")
    assert.ok(second.ts, "auto-fills ts when not provided")
  })

  it("refuses events without a type", async () => {
    await assert.rejects(
      () => recordTraceEvent(bundle.bundleDir, { name: "missing-type" }),
      /missing a type/,
    )
  })

  it("writes artifacts inside the bundle and refuses escape paths", async () => {
    const artifact = await writeTraceArtifact(bundle.bundleDir, "review/findings.json", { ok: true })
    const parsed = JSON.parse(await fs.readFile(artifact.path, "utf8"))
    assert.deepEqual(parsed, { ok: true })

    await assert.rejects(
      () => writeTraceArtifact(bundle.bundleDir, "../escape.txt", "nope"),
      /outside the bundle/,
    )
    await assert.rejects(
      () => writeTraceArtifact(bundle.bundleDir, "/absolute/escape.txt", "nope"),
      /outside the bundle/,
    )
  })
})

describe("finalizeTraceBundle", () => {
  let repoRoot = ""
  before(async () => {
    repoRoot = await makeTmpRepo()
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("writes summary.json and appends one index.jsonl line", async () => {
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "finalize-1",
      profileId: "default",
      startedAt: "2026-04-19T14:25:30Z",
    })

    const { summary, indexPath } = await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "wrote + acked",
      endedAt: "2026-04-19T14:25:45Z",
      metrics: { turns: 4, durationMs: 15000 },
      artifactRefs: ["review/findings.json"],
    })

    assert.equal(summary.outcome, "pass")
    assert.equal(summary.failureCategory, "")
    assert.equal(summary.endedAt, "2026-04-19T14:25:45Z")
    assert.equal(summary.summary, "wrote + acked")
    assert.equal(summary.metrics.turns, 4)
    assert.equal(summary.metrics.durationMs, 15000)
    assert.deepEqual(summary.artifactRefs, ["review/findings.json"])

    const onDisk = JSON.parse(await fs.readFile(bundle.summaryPath, "utf8"))
    assert.equal(onDisk.outcome, "pass")

    const indexRaw = await fs.readFile(indexPath, "utf8")
    const indexLines = indexRaw.split("\n").filter(Boolean)
    assert.equal(indexLines.length, 1)
    const entry = JSON.parse(indexLines[0])
    assert.equal(entry.runId, bundle.runId)
    assert.equal(entry.outcome, "pass")
    assert.equal(entry.summary, "wrote + acked")
  })

  it("normalizes unknown failure categories to 'unknown' on failure", async () => {
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "finalize-2",
      profileId: "default",
      startedAt: "2026-04-19T14:26:00Z",
    })

    const { summary } = await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "fail",
      summary: "reviewer missed seeded defect",
      failureCategory: "bogus-category",
    })

    assert.equal(summary.outcome, "fail")
    assert.equal(summary.failureCategory, "unknown")
  })

  it("clears failureCategory on pass outcomes", async () => {
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "finalize-3",
      profileId: "default",
      startedAt: "2026-04-19T14:26:10Z",
    })

    const { summary } = await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "all good",
      failureCategory: "timeout",
    })

    assert.equal(summary.outcome, "pass")
    assert.equal(summary.failureCategory, "")
  })

  it("stays idempotent across repeat finalize calls on the same bundle", async () => {
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "finalize-idempotent",
      profileId: "default",
      startedAt: "2026-04-19T14:26:20Z",
    })

    await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "fail",
      summary: "first pass",
      failureCategory: "timeout",
    })
    await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "second pass wins",
    })

    const listed = await listTraceBundles({ repoRoot })
    const matches = listed.runs.filter((run) => run.runId === bundle.runId)
    assert.equal(matches.length, 1, "a run id appears once regardless of how many times finalize wrote it")
    assert.equal(matches[0].outcome, "pass", "the most recent finalize wins")
    assert.equal(matches[0].failureCategory, "", "pass outcome clears the failure category")
    assert.equal(matches[0].summary, "second pass wins")
  })

  it("refuses finalize without a prior create", async () => {
    const bundleDir = getTraceBundleDir(repoRoot, generateTraceRunId({
      startedAt: "2026-04-19T14:27:00Z",
      suffix: "missing",
    }))
    await assert.rejects(
      () => finalizeTraceBundle(bundleDir, { repoRoot, outcome: "pass" }),
      /No trace bundle summary/,
    )
  })
})

describe("listTraceBundles", () => {
  let repoRoot = ""
  before(async () => {
    repoRoot = await makeTmpRepo()
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("returns an empty list for a fresh repo", async () => {
    const result = await listTraceBundles({ repoRoot })
    assert.equal(result.total, 0)
    assert.deepEqual(result.runs, [])
  })

  it("returns runs newest-first and respects limit", async () => {
    const first = await createTraceBundle({
      repoRoot,
      scenarioId: "list-1",
      profileId: "default",
      startedAt: "2026-04-19T10:00:00Z",
    })
    await finalizeTraceBundle(first.bundleDir, { repoRoot, outcome: "pass", summary: "first" })

    const second = await createTraceBundle({
      repoRoot,
      scenarioId: "list-2",
      profileId: "default",
      startedAt: "2026-04-19T12:00:00Z",
    })
    await finalizeTraceBundle(second.bundleDir, {
      repoRoot,
      outcome: "fail",
      summary: "second",
      failureCategory: "timeout",
    })

    const all = await listTraceBundles({ repoRoot })
    assert.equal(all.total, 2)
    assert.equal(all.runs[0].runId, second.runId)
    assert.equal(all.runs[0].outcome, "fail")
    assert.equal(all.runs[0].failureCategory, "timeout")
    assert.equal(all.runs[1].runId, first.runId)

    const limited = await listTraceBundles({ repoRoot, limit: 1 })
    assert.equal(limited.runs.length, 1)
    assert.equal(limited.runs[0].runId, second.runId)
  })

  it("reconstructs entries from summary.json when the index is missing", async () => {
    const fresh = await makeTmpRepo()
    try {
      const bundle = await createTraceBundle({
        repoRoot: fresh,
        scenarioId: "reconstruct",
        profileId: "default",
        startedAt: "2026-04-19T13:00:00Z",
      })
      await finalizeTraceBundle(bundle.bundleDir, {
        repoRoot: fresh,
        outcome: "pass",
        summary: "indexed",
      })

      await fs.rm(path.join(fresh, ".btrain", "harness", "index.jsonl"))
      const result = await listTraceBundles({ repoRoot: fresh })
      assert.equal(result.total, 1)
      assert.equal(result.runs[0].runId, bundle.runId)
      assert.equal(result.runs[0].outcome, "pass")
    } finally {
      await rmDir(fresh)
    }
  })
})

describe("listTraceBundles with a damaged bundle", () => {
  let repoRoot = ""
  let healthy = null
  const damagedRunId = "run_20260419T110000Z_dmg001"

  // The damaged file carries a marker so the tests can prove no error or list
  // entry ever quotes the contents of an unreadable summary.json.
  const DAMAGED_MARKER = "do-not-quote-this-content"

  async function writeRawSummary(runId, body) {
    const bundleDir = getTraceBundleDir(repoRoot, runId)
    await fs.mkdir(bundleDir, { recursive: true })
    await fs.writeFile(path.join(bundleDir, "summary.json"), body, "utf8")
    return path.join(bundleDir, "summary.json")
  }

  before(async () => {
    repoRoot = await makeTmpRepo()
    healthy = await createTraceBundle({
      repoRoot,
      scenarioId: "healthy",
      profileId: "default",
      startedAt: "2026-04-19T10:00:00Z",
    })
    await finalizeTraceBundle(healthy.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "healthy run",
      endedAt: "2026-04-19T10:05:00Z",
    })
    await writeRawSummary(damagedRunId, `{"runId": "${DAMAGED_MARKER}", "outcome": `)
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("lists every other run plus one error entry for the damaged run", async () => {
    const result = await listTraceBundles({ repoRoot })
    assert.equal(result.total, 2)

    const damaged = result.runs.find((run) => run.runId === damagedRunId)
    assert.ok(damaged, "the damaged run appears in the list")
    assert.equal(damaged.outcome, "error")
    assert.equal(damaged.failureCategory, "artifact-missing")
    assert.equal(damaged.summary, "Damaged summary.json")
    assert.equal(damaged.startedAt, "2026-04-19T11:00:00Z", "start time comes from the run id")

    const ok = result.runs.find((run) => run.runId === healthy.runId)
    assert.ok(ok, "a damaged neighbour never hides a healthy run")
    assert.equal(ok.outcome, "pass")
    assert.equal(ok.summary, "healthy run")

    assert.ok(
      !JSON.stringify(result).includes(DAMAGED_MARKER),
      "list entries never carry the contents of the damaged file",
    )
  })

  it("keeps the damaged entry in start-time order", async () => {
    const result = await listTraceBundles({ repoRoot })
    assert.deepEqual(
      result.runs.map((run) => run.runId),
      [damagedRunId, healthy.runId],
      "11:00 damaged run sorts above the 10:00 healthy run",
    )
  })

  it("treats a summary.json that parses but is not an object as damaged", async () => {
    const fresh = await makeTmpRepo()
    try {
      const arrayRunId = "run_20260419T120000Z_arr001"
      const scalarRunId = "run_20260419T130000Z_str001"
      for (const [runId, body] of [[arrayRunId, "[1, 2, 3]\n"], [scalarRunId, '"not-an-object"\n']]) {
        const bundleDir = getTraceBundleDir(fresh, runId)
        await fs.mkdir(bundleDir, { recursive: true })
        await fs.writeFile(path.join(bundleDir, "summary.json"), body, "utf8")
      }

      const result = await listTraceBundles({ repoRoot: fresh })
      assert.equal(result.total, 2)
      for (const run of result.runs) {
        assert.equal(run.outcome, "error")
        assert.equal(run.failureCategory, "artifact-missing")
        assert.equal(run.summary, "Damaged summary.json")
      }
      assert.equal(result.runs[0].runId, scalarRunId)
      assert.equal(result.runs[1].runId, arrayRunId)
    } finally {
      await rmDir(fresh)
    }
  })

  it("treats a summary.json whose runId does not match its folder as damaged", async () => {
    const fresh = await makeTmpRepo()
    try {
      const folderRunId = "run_20260419T140000Z_mix001"
      const bundleDir = getTraceBundleDir(fresh, folderRunId)
      await fs.mkdir(bundleDir, { recursive: true })
      await fs.writeFile(
        path.join(bundleDir, "summary.json"),
        `${JSON.stringify({
          version: TRACE_BUNDLE_VERSION,
          runId: "run_20260101T000000Z_other1",
          outcome: "pass",
          summary: "claims to be another run",
          startedAt: "2026-01-01T00:00:00Z",
        }, null, 2)}\n`,
        "utf8",
      )

      const result = await listTraceBundles({ repoRoot: fresh })
      assert.equal(result.total, 1)
      assert.equal(result.runs[0].runId, folderRunId, "the folder name wins over the recorded run id")
      assert.equal(result.runs[0].outcome, "error")
      assert.equal(result.runs[0].failureCategory, "artifact-missing")
      assert.equal(result.runs[0].startedAt, "2026-04-19T14:00:00Z")
    } finally {
      await rmDir(fresh)
    }
  })

  it("skips folders whose name is not a valid run id", async () => {
    const fresh = await makeTmpRepo()
    try {
      const strayDir = getTraceBundleDir(fresh, "not-a-run-id")
      await fs.mkdir(strayDir, { recursive: true })
      await fs.writeFile(path.join(strayDir, "summary.json"), "{ broken", "utf8")

      const result = await listTraceBundles({ repoRoot: fresh })
      assert.equal(result.total, 0)
      assert.deepEqual(result.runs, [])
    } finally {
      await rmDir(fresh)
    }
  })

  it("still throws when reading a summary fails for another reason", async () => {
    const fresh = await makeTmpRepo()
    try {
      // A directory where summary.json belongs reads as EISDIR, not ENOENT:
      // an unreadable bundle is not a damaged one and must surface.
      const runId = "run_20260419T150000Z_eis001"
      await fs.mkdir(path.join(getTraceBundleDir(fresh, runId), "summary.json"), { recursive: true })
      await assert.rejects(() => listTraceBundles({ repoRoot: fresh }), (err) => err.code === "EISDIR")
    } finally {
      await rmDir(fresh)
    }
  })

  it("still throws when the bundle directory cannot be read", async (t) => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      t.skip("root bypasses directory permissions")
      return
    }
    const fresh = await makeTmpRepo()
    const runId = "run_20260419T160000Z_perm01"
    const bundleDir = getTraceBundleDir(fresh, runId)
    try {
      await fs.mkdir(bundleDir, { recursive: true })
      await fs.writeFile(path.join(bundleDir, "summary.json"), "{}", "utf8")
      await fs.chmod(bundleDir, 0o000)
      await assert.rejects(() => listTraceBundles({ repoRoot: fresh }), (err) => err.code === "EACCES")
    } finally {
      await fs.chmod(bundleDir, 0o755).catch(() => {})
      await rmDir(fresh)
    }
  })

  it("never rewrites or removes the damaged file", async () => {
    const summaryPath = path.join(getTraceBundleDir(repoRoot, damagedRunId), "summary.json")
    const onDisk = await fs.readFile(summaryPath, "utf8")
    assert.equal(onDisk, `{"runId": "${DAMAGED_MARKER}", "outcome": `)
  })
})

describe("index.jsonl recovery", () => {
  let repoRoot = ""
  before(async () => {
    repoRoot = await makeTmpRepo()
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("starts a new line when index.jsonl was cut off mid-line", async () => {
    const indexPath = path.join(repoRoot, ".btrain", "harness", "index.jsonl")
    const cutOff = await createTraceBundle({
      repoRoot,
      scenarioId: "cut-off",
      profileId: "default",
      startedAt: "2026-04-19T09:00:00Z",
    })
    await finalizeTraceBundle(cutOff.bundleDir, {
      repoRoot,
      outcome: "fail",
      summary: "cut off run",
      failureCategory: "timeout",
    })
    // Simulate a write that stopped before its newline landed.
    const intact = await fs.readFile(indexPath, "utf8")
    await fs.writeFile(indexPath, intact.replace(/\n$/, ""), "utf8")

    const later = await createTraceBundle({
      repoRoot,
      scenarioId: "after-cut-off",
      profileId: "default",
      startedAt: "2026-04-19T09:30:00Z",
    })
    await finalizeTraceBundle(later.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "finished after the cut-off line",
    })

    const raw = await fs.readFile(indexPath, "utf8")
    const lines = raw.split("\n").filter(Boolean)
    assert.equal(lines.length, 2, "the new record lands on its own line")
    for (const line of lines) {
      assert.doesNotThrow(() => JSON.parse(line), "neither line is fused with the other")
    }

    const result = await listTraceBundles({ repoRoot })
    const listed = result.runs.find((run) => run.runId === later.runId)
    assert.ok(listed, "a run finished after a cut-off index line is listed")
    assert.equal(listed.outcome, "pass")
    assert.equal(listed.summary, "finished after the cut-off line")
    const earlier = result.runs.find((run) => run.runId === cutOff.runId)
    assert.equal(earlier.outcome, "fail")
    assert.equal(earlier.failureCategory, "timeout")
  })

  it("prefers summary.json when an index line carries no outcome", async () => {
    const fresh = await makeTmpRepo()
    try {
      const bundle = await createTraceBundle({
        repoRoot: fresh,
        scenarioId: "index-pending",
        profileId: "default",
        startedAt: "2026-04-19T08:00:00Z",
      })
      await finalizeTraceBundle(bundle.bundleDir, {
        repoRoot: fresh,
        outcome: "fail",
        summary: "the real result",
        failureCategory: "review-miss",
        endedAt: "2026-04-19T08:10:00Z",
      })

      // An index line that was written before the run closed names no outcome.
      const indexPath = path.join(fresh, ".btrain", "harness", "index.jsonl")
      await fs.writeFile(
        indexPath,
        `${JSON.stringify({
          version: TRACE_BUNDLE_VERSION,
          runId: bundle.runId,
          scenarioId: "index-pending",
          profileId: "default",
          kind: "harness-run",
          outcome: "",
          failureCategory: "",
          startedAt: "2026-04-19T08:00:00Z",
          endedAt: "",
          summary: "",
        })}\n`,
        "utf8",
      )

      const result = await listTraceBundles({ repoRoot: fresh })
      assert.equal(result.total, 1)
      assert.equal(result.runs[0].outcome, "fail", "summary.json is the primary source")
      assert.equal(result.runs[0].failureCategory, "review-miss")
      assert.equal(result.runs[0].summary, "the real result")
      assert.equal(result.runs[0].endedAt, "2026-04-19T08:10:00Z")
    } finally {
      await rmDir(fresh)
    }
  })
})

describe("damaged summary.json on read and finalize", () => {
  let repoRoot = ""
  const runId = "run_20260419T170000Z_dmg002"
  const DAMAGED_BODY = '{"runId": "secret-run-contents", "outcome": "pa'
  let summaryPath = ""

  before(async () => {
    repoRoot = await makeTmpRepo()
    const bundleDir = getTraceBundleDir(repoRoot, runId)
    await fs.mkdir(bundleDir, { recursive: true })
    summaryPath = path.join(bundleDir, "summary.json")
    await fs.writeFile(summaryPath, DAMAGED_BODY, "utf8")
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  function assertDamagedError(err) {
    assert.equal(err.name, "BtrainError", "callers get this module's error, not a JSON parser message")
    assert.ok(err.message.includes(summaryPath), "the error names the damaged path")
    assert.ok(/Fix:/.test(err.message), "the error offers a way to correct it")
    assert.ok(!/JSON\.parse|Unexpected (token|end of JSON)/.test(err.message), "no parser message leaks")
    assert.ok(!err.message.includes("secret-run-contents"), "the error never quotes the file contents")
    return true
  }

  it("readTraceBundleSummary throws a btrain error with the path and a fix", async () => {
    await assert.rejects(() => readTraceBundleSummary({ repoRoot, runId }), assertDamagedError)
    assert.equal(await fs.readFile(summaryPath, "utf8"), DAMAGED_BODY, "the damaged file is untouched")
  })

  it("finalizeTraceBundle throws a btrain error and leaves the file alone", async () => {
    const bundleDir = getTraceBundleDir(repoRoot, runId)
    await assert.rejects(
      () => finalizeTraceBundle(bundleDir, { repoRoot, outcome: "pass", summary: "overwrite attempt" }),
      assertDamagedError,
    )
    assert.equal(await fs.readFile(summaryPath, "utf8"), DAMAGED_BODY, "the damaged file is untouched")
  })

  it("createTraceBundle refuses to overwrite a damaged summary.json", async () => {
    await assert.rejects(
      () => createTraceBundle({ repoRoot, runId, scenarioId: "overwrite" }),
      /already exists/,
    )
    assert.equal(await fs.readFile(summaryPath, "utf8"), DAMAGED_BODY, "the damaged file is untouched")
  })
})

describe("summary.json that names another run on read and finalize", () => {
  let repoRoot = ""
  const folderRunId = "run_20260419T190000Z_mix002"
  const foreignRunId = "run_20260101T000000Z_other2"
  let summaryPath = ""
  let indexPath = ""
  let damagedBody = ""

  before(async () => {
    repoRoot = await makeTmpRepo()
    const bundleDir = getTraceBundleDir(repoRoot, folderRunId)
    await fs.mkdir(path.join(bundleDir, "events"), { recursive: true })
    summaryPath = path.join(bundleDir, "summary.json")
    indexPath = path.join(repoRoot, ".btrain", "harness", "index.jsonl")
    damagedBody = `${JSON.stringify({
      version: TRACE_BUNDLE_VERSION,
      runId: foreignRunId,
      scenarioId: "belongs-to-another-run",
      profileId: "default",
      kind: "harness-run",
      startedAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-01T00:10:00Z",
      outcome: "pass",
      failureCategory: "",
      summary: "secret-other-run-contents",
      metrics: {},
      artifactRefs: [],
      context: {},
    }, null, 2)}\n`
    await fs.writeFile(summaryPath, damagedBody, "utf8")
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  function assertMismatchError(err) {
    assert.equal(err.name, "BtrainError", "callers get this module's error, not the other run's data")
    assert.ok(err.message.includes(summaryPath), "the error names the damaged path")
    assert.ok(/Fix:/.test(err.message), "the error offers a way to correct it")
    assert.ok(!err.message.includes(foreignRunId), "the error never quotes the recorded run id")
    assert.ok(
      !err.message.includes("secret-other-run-contents"),
      "the error never quotes the file contents",
    )
    return true
  }

  it("readTraceBundleSummary refuses to hand back the other run's data", async () => {
    await assert.rejects(
      () => readTraceBundleSummary({ repoRoot, runId: folderRunId }),
      assertMismatchError,
    )
    assert.equal(await fs.readFile(summaryPath, "utf8"), damagedBody, "the damaged file is untouched")
  })

  it("finalizeTraceBundle refuses to overwrite the mismatched summary", async () => {
    await assert.rejects(
      () => finalizeTraceBundle(getTraceBundleDir(repoRoot, folderRunId), {
        repoRoot,
        outcome: "fail",
        summary: "overwrite attempt",
        failureCategory: "timeout",
      }),
      assertMismatchError,
    )
    assert.equal(await fs.readFile(summaryPath, "utf8"), damagedBody, "the damaged file is untouched")
    await assert.rejects(
      () => fs.readFile(indexPath, "utf8"),
      (err) => err.code === "ENOENT",
      "no index line is written for a run that was never finalized",
    )
  })

  it("still lists the folder as one damaged entry after both refusals", async () => {
    const result = await listTraceBundles({ repoRoot })
    assert.equal(result.total, 1)
    assert.equal(result.runs[0].runId, folderRunId)
    assert.equal(result.runs[0].outcome, "error")
    assert.equal(result.runs[0].failureCategory, "artifact-missing")
    assert.ok(
      !JSON.stringify(result).includes("secret-other-run-contents"),
      "the list never carries the contents of the damaged file",
    )
  })
})

// The list entry for a damaged bundle has to survive the readers that consume
// it, so these drive the real `btrain harness trace` commands end to end.
describe("a listed field that is not text", () => {
  let repoRoot = ""
  let wrong = null
  let healthy = null

  beforeEach(async () => {
    repoRoot = await makeTmpRepo()
    wrong = await createTraceBundle({ repoRoot, scenarioId: "wrong", profileId: "default", startedAt: "2026-04-19T17:00:00Z" })
    healthy = await createTraceBundle({ repoRoot, scenarioId: "healthy", profileId: "default", startedAt: "2026-04-19T18:00:00Z" })
  })
  afterEach(async () => {
    await rmDir(repoRoot)
  })

  for (const [field, value] of [["startedAt", 123], ["summary", { text: "x" }], ["outcome", ["pass"]]]) {
    it(`lists every run when a summary holds a wrong type in ${field}`, async () => {
      const summaryPath = path.join(wrong.bundleDir, "summary.json")
      const record = JSON.parse(await fs.readFile(summaryPath, "utf8"))
      const damaged = JSON.stringify({ ...record, [field]: value })
      await fs.writeFile(summaryPath, damaged, "utf8")

      const { runs } = await listTraceBundles({ repoRoot })
      assert.deepEqual(runs.map((run) => run.runId), [healthy.runId, wrong.runId])
      assert.equal(runs[1].summary, "Damaged summary.json")
      await assert.rejects(readTraceBundleSummary({ repoRoot, runId: wrong.runId }), /Damaged trace bundle summary/)
      await assert.rejects(finalizeTraceBundle(wrong.bundleDir, { repoRoot, outcome: "pass" }), /Damaged trace bundle summary/)
      assert.equal(await fs.readFile(summaryPath, "utf8"), damaged, "the file is left as it was")
    })
  }

  it("passes over an index line with a wrong type and keeps the run from its summary", async () => {
    const indexPath = (await listTraceBundles({ repoRoot })).indexPath
    await fs.mkdir(path.dirname(indexPath), { recursive: true })
    await fs.appendFile(indexPath, `${JSON.stringify({ runId: wrong.runId, startedAt: 5 })}\n`
      + `${JSON.stringify({ runId: "run_20260419T190000Z_gone01", startedAt: 6 })}\n`, "utf8")
    const { runs } = await listTraceBundles({ repoRoot })
    assert.deepEqual(runs.map((run) => run.runId), [healthy.runId, wrong.runId])
  })
})

describe("btrain harness trace with a damaged bundle", () => {
  let repoRoot = ""
  let healthy = null
  const damagedRunId = "run_20260419T180000Z_cli001"
  const DAMAGED_MARKER = "do-not-print-this-content"
  let summaryPath = ""

  before(async () => {
    repoRoot = await makeTmpRepo()
    healthy = await createTraceBundle({
      repoRoot,
      scenarioId: "healthy-cli",
      profileId: "default",
      startedAt: "2026-04-19T17:00:00Z",
    })
    await finalizeTraceBundle(healthy.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "healthy cli run",
      endedAt: "2026-04-19T17:05:00Z",
    })
    const bundleDir = getTraceBundleDir(repoRoot, damagedRunId)
    await fs.mkdir(bundleDir, { recursive: true })
    summaryPath = path.join(bundleDir, "summary.json")
    await fs.writeFile(summaryPath, `{"runId": "${DAMAGED_MARKER}", "outcome"`, "utf8")
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("lists every run, with the damaged one marked as an error", async () => {
    const { stdout } = await runCli(["harness", "trace", "list", "--repo", repoRoot])
    assert.match(stdout, /total runs: 2/)
    assert.ok(stdout.includes(healthy.runId), "the healthy run is still listed")
    assert.ok(stdout.includes("healthy cli run"))
    assert.match(
      stdout,
      new RegExp(`${damagedRunId} \\[error, artifact-missing\\]`),
      "the damaged run is listed once, as an error",
    )
    assert.match(stdout, /Damaged summary\.json/)
    assert.ok(!stdout.includes(DAMAGED_MARKER), "the damaged file's contents are never printed")
  })

  it("explains how to correct the damaged run when it is opened by id", async () => {
    const failure = await runCli(["harness", "trace", "show", "--run-id", damagedRunId, "--repo", repoRoot])
      .then(() => null, (err) => err)
    assert.ok(failure, "opening a damaged run must fail")
    assert.notEqual(failure.code, 0)
    const output = `${failure.stdout || ""}${failure.stderr || ""}`
    assert.ok(output.includes(summaryPath), "the message names the damaged path")
    assert.match(output, /Fix:/, "the message offers a way to correct it")
    assert.ok(
      !/JSON\.parse|Unexpected (token|end of JSON)/.test(output),
      "a parser message never reaches the terminal",
    )
    assert.ok(!output.includes(DAMAGED_MARKER), "the damaged file's contents are never printed")
  })

  it("still shows a healthy run beside the damaged one", async () => {
    const { stdout } = await runCli(["harness", "trace", "show", "--run-id", healthy.runId, "--repo", repoRoot])
    assert.ok(stdout.includes(healthy.runId))
    assert.match(stdout, /pass/)
  })
})

describe("readTraceBundleSummary", () => {
  let repoRoot = ""
  let runId = ""
  before(async () => {
    repoRoot = await makeTmpRepo()
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "show-1",
      profileId: "default",
      startedAt: "2026-04-19T14:00:00Z",
    })
    runId = bundle.runId
    await recordTraceEvent(bundle.bundleDir, { type: "prompt", role: "writer" })
    await recordTraceEvent(bundle.bundleDir, { type: "tool", name: "harness.list" })
    await writeTraceArtifact(bundle.bundleDir, "review/findings.json", { ok: true })
    await writeTraceArtifact(bundle.bundleDir, "raw/transcript.txt", "line 1\nline 2\n")
    await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "covered",
      metrics: { turns: 2 },
    })
  })
  after(async () => {
    await rmDir(repoRoot)
  })

  it("returns summary plus artifact and event counts", async () => {
    const result = await readTraceBundleSummary({ repoRoot, runId })
    assert.equal(result.runId, runId)
    assert.equal(result.summary.outcome, "pass")
    assert.equal(result.summary.metrics.turns, 2)
    assert.equal(result.eventCount, 2)
    assert.equal(result.artifactCount, 2)
  })

  it("throws when the run id is unknown", async () => {
    await assert.rejects(
      () => readTraceBundleSummary({
        repoRoot,
        runId: generateTraceRunId({ startedAt: "2026-04-19T15:00:00Z", suffix: "absent" }),
      }),
      /No trace bundle/,
    )
  })

  it("throws when the run id is malformed", async () => {
    await assert.rejects(
      () => readTraceBundleSummary({ repoRoot, runId: "nope" }),
      /Invalid trace run id/,
    )
  })
})

describe("normalizeAgentCardRef", () => {
  it("returns an empty shape when the input is missing or malformed", () => {
    assert.deepEqual(normalizeAgentCardRef(undefined), { agentName: "", role: "", summary: "" })
    assert.deepEqual(normalizeAgentCardRef(null), { agentName: "", role: "", summary: "" })
    assert.deepEqual(normalizeAgentCardRef([1, 2]), { agentName: "", role: "", summary: "" })
  })

  it("extracts and trims recognized fields", () => {
    const ref = normalizeAgentCardRef({
      agentName: "  claude  ",
      role: "reviewer ",
      summary: " meta-harness reviewer card ",
    })
    assert.deepEqual(ref, {
      agentName: "claude",
      role: "reviewer",
      summary: "meta-harness reviewer card",
    })
  })

  it("accepts 'name' and 'description' as aliases", () => {
    const ref = normalizeAgentCardRef({ name: "codex", description: "primary writer" })
    assert.deepEqual(ref, {
      agentName: "codex",
      role: "",
      summary: "primary writer",
    })
  })
})

describe("createTraceBundle taskEnvelope + agentCardRef persistence", () => {
  let repoRoot

  before(async () => {
    repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-trace-envelope-"))
  })

  after(async () => {
    await rmDir(repoRoot)
  })

  it("defaults to an empty envelope and empty card ref when omitted", async () => {
    const handle = await createTraceBundle({ repoRoot, scenarioId: "writer-lane-discipline" })
    const bundle = await readTraceBundleSummary({ repoRoot, runId: handle.runId })
    assert.equal(bundle.summary.taskEnvelope.task, "")
    assert.equal(bundle.summary.taskEnvelope.laneId, "")
    assert.deepEqual(bundle.summary.taskEnvelope.artifactRefs, [])
    assert.deepEqual(bundle.summary.agentCardRef, {
      agentName: "",
      role: "",
      summary: "",
    })
  })

  it("round-trips a provided taskEnvelope through summary.json", async () => {
    const handle = await createTraceBundle({
      repoRoot,
      scenarioId: "reviewer-seeded-defects",
      taskEnvelope: {
        kind: "review",
        laneId: "b",
        task: "Review benchmark registry slice",
        status: "needs-review",
        actor: "codex",
        owner: "claude",
        reviewer: "codex",
        summary: "Inspect benchmark-registry.mjs + fixtures",
        artifactRefs: [
          { kind: "spec", label: "plan", path: "specs/010-...md", note: "WS6" },
        ],
      },
    })

    const bundle = await readTraceBundleSummary({ repoRoot, runId: handle.runId })
    const envelope = bundle.summary.taskEnvelope
    assert.equal(envelope.kind, "review")
    assert.equal(envelope.laneId, "b")
    assert.equal(envelope.task, "Review benchmark registry slice")
    assert.equal(envelope.status, "needs-review")
    assert.equal(envelope.actor, "codex")
    assert.equal(envelope.owner, "claude")
    assert.equal(envelope.reviewer, "codex")
    assert.equal(envelope.summary, "Inspect benchmark-registry.mjs + fixtures")
    assert.equal(envelope.artifactRefs.length, 1)
    assert.equal(envelope.artifactRefs[0].label, "plan")
  })

  it("round-trips an agentCardRef through summary.json", async () => {
    const handle = await createTraceBundle({
      repoRoot,
      scenarioId: "writer-lane-discipline",
      agentCardRef: {
        agentName: "claude",
        role: "writer",
        summary: "Primary writer for the current workstream",
      },
    })

    const bundle = await readTraceBundleSummary({ repoRoot, runId: handle.runId })
    assert.deepEqual(bundle.summary.agentCardRef, {
      agentName: "claude",
      role: "writer",
      summary: "Primary writer for the current workstream",
    })
  })

  it("preserves envelope + card across finalizeTraceBundle", async () => {
    const handle = await createTraceBundle({
      repoRoot,
      scenarioId: "diffless-research-evidence",
      taskEnvelope: {
        kind: "diffless-output",
        task: "Research: harness benchmarks",
        actor: "claude",
      },
      agentCardRef: { agentName: "claude", role: "researcher" },
    })

    await finalizeTraceBundle(handle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "Research completed",
    })

    const bundle = await readTraceBundleSummary({ repoRoot, runId: handle.runId })
    assert.equal(bundle.summary.outcome, "pass")
    assert.equal(bundle.summary.taskEnvelope.kind, "diffless-output")
    assert.equal(bundle.summary.taskEnvelope.task, "Research: harness benchmarks")
    assert.equal(bundle.summary.agentCardRef.agentName, "claude")
    assert.equal(bundle.summary.agentCardRef.role, "researcher")
  })

  it("normalizes a messy card ref to the stable shape", async () => {
    const handle = await createTraceBundle({
      repoRoot,
      agentCardRef: { agentName: "  codex  ", role: null, summary: 42 },
    })
    const bundle = await readTraceBundleSummary({ repoRoot, runId: handle.runId })
    assert.deepEqual(bundle.summary.agentCardRef, {
      agentName: "codex",
      role: "",
      summary: "",
    })
  })

  it("derives envelope fields from lane-style input via buildTaskArtifactEnvelope", async () => {
    const handle = await createTraceBundle({
      repoRoot,
      scenarioId: "reviewer-seeded-defects",
      taskEnvelope: {
        _laneId: "b",
        task: "Review benchmark slice",
        status: "needs-review",
        "active agent": "claude",
        "peer reviewer": "codex",
      },
    })
    const bundle = await readTraceBundleSummary({ repoRoot, runId: handle.runId })
    const envelope = bundle.summary.taskEnvelope
    assert.equal(envelope.laneId, "b", "laneId should derive from _laneId")
    assert.equal(envelope.task, "Review benchmark slice")
    assert.equal(envelope.status, "needs-review")
    assert.equal(envelope.owner, "claude", "owner should derive from 'active agent'")
    assert.equal(envelope.reviewer, "codex", "reviewer should derive from 'peer reviewer'")
  })

  it("normalizes legacy bundles that predate the envelope + card fields on read", async () => {
    const runId = generateTraceRunId()
    const bundleDir = getTraceBundleDir(repoRoot, runId)
    await fs.mkdir(path.join(bundleDir, "events"), { recursive: true })
    await fs.mkdir(path.join(bundleDir, "artifacts"), { recursive: true })
    const legacyRaw = {
      version: TRACE_BUNDLE_VERSION,
      runId,
      scenarioId: "writer-lane-discipline",
      profileId: "default",
      kind: "harness-run",
      startedAt: "2026-04-19T00:00:00.000Z",
      endedAt: "",
      outcome: "",
      failureCategory: "",
      summary: "",
      metrics: {},
      artifactRefs: [],
      context: {},
      // Intentionally no taskEnvelope or agentCardRef — simulates a bundle
      // written by code before this lane.
    }
    await fs.writeFile(
      path.join(bundleDir, "summary.json"),
      `${JSON.stringify(legacyRaw, null, 2)}\n`,
      "utf8",
    )

    const bundle = await readTraceBundleSummary({ repoRoot, runId })
    assert.ok(bundle.summary.taskEnvelope, "taskEnvelope should be present after read")
    assert.equal(bundle.summary.taskEnvelope.task, "")
    assert.equal(bundle.summary.taskEnvelope.laneId, "")
    assert.deepEqual(bundle.summary.taskEnvelope.artifactRefs, [])
    assert.deepEqual(bundle.summary.agentCardRef, {
      agentName: "",
      role: "",
      summary: "",
    })
    // Pre-existing fields must not be stripped by the normalization layer.
    assert.equal(bundle.summary.scenarioId, "writer-lane-discipline")
    assert.equal(bundle.summary.profileId, "default")
  })
})
