import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { listTraces, showTrace } from "../src/brain_train/harness/trace-discovery.mjs"
import {
  createTraceBundle,
  finalizeTraceBundle,
} from "../src/brain_train/harness/trace-bundle.mjs"

const run = promisify(execFile)
const CLI = fileURLToPath(new URL("../src/brain_train/cli.mjs", import.meta.url))

async function makeTmpRepo() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-trace-discovery-"))
  await fs.mkdir(path.join(root, ".btrain"), { recursive: true })
  return root
}

async function rmRepo(root) {
  await fs.rm(root, { recursive: true, force: true })
}

async function writeEventsJsonl(repoRoot, laneId, events) {
  const dir = path.join(repoRoot, ".btrain", "events")
  await fs.mkdir(dir, { recursive: true })
  const body = events.map((e) => JSON.stringify(e)).join("\n") + "\n"
  await fs.writeFile(path.join(dir, `lane-${laneId}.jsonl`), body, "utf8")
}

async function writeIndexJsonl(repoRoot, entries) {
  const dir = path.join(repoRoot, ".btrain", "traces")
  await fs.mkdir(dir, { recursive: true })
  const body = entries.map((e) => JSON.stringify(e)).join("\n") + "\n"
  await fs.writeFile(path.join(dir, "index.jsonl"), body, "utf8")
}

// Raw writer for index/event files that must contain blank or malformed lines.
async function writeRawLines(filePath, lines) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8")
}

async function writeRunSummary(repoRoot, runId, body) {
  const dir = path.join(repoRoot, ".btrain", "harness", "runs", runId)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, "summary.json"),
    typeof body === "string" ? body : JSON.stringify(body),
    "utf8",
  )
  return path.join(dir, "summary.json")
}

describe("listTraces: empty repo", () => {
  let repoRoot
  before(async () => { repoRoot = await makeTmpRepo() })
  after(async () => { await rmRepo(repoRoot) })

  it("returns zero records and the source paths", async () => {
    const result = await listTraces({ repoRoot })
    assert.equal(result.total, 0)
    assert.equal(result.returned, 0)
    assert.deepEqual(result.records, [])
    assert.ok(result.sources.eventsDir.endsWith(".btrain/events"))
    assert.ok(result.sources.harnessRunsDir.endsWith(".btrain/harness/runs"))
    assert.ok(result.sources.tracesIndexPath.endsWith(".btrain/traces/index.jsonl"))
  })

  it("throws a structured error when repoRoot is missing", async () => {
    await assert.rejects(() => listTraces({}), /repoRoot/)
  })
})

describe("listTraces: multi-source merge", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()

    // Handoff events — two list-worthy types and one filtered-out type.
    await writeEventsJsonl(repoRoot, "a", [
      {
        version: 1,
        recordedAt: "2026-04-20T10:00:00.000Z",
        type: "claim",
        actor: "claude",
        laneId: "a",
        after: { task: "Trace discovery library", status: "in-progress", lane: "a" },
      },
      {
        version: 1,
        recordedAt: "2026-04-20T11:00:00.000Z",
        type: "lock",
        actor: "claude",
        laneId: "a",
        details: {},
      },
      {
        version: 1,
        recordedAt: "2026-04-20T12:00:00.000Z",
        type: "resolve",
        actor: "codex",
        laneId: "a",
        before: { status: "needs-review" },
        after: { status: "resolved", task: "Trace discovery library", lane: "a" },
      },
    ])

    // Harness bundle.
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "writer-lane-discipline",
      profileId: "default",
      kind: "harness-run",
      startedAt: "2026-04-20T11:30:00.000Z",
    })
    await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "all checks green",
      endedAt: "2026-04-20T11:35:00.000Z",
    })

    // Agentchattr index lines.
    await writeIndexJsonl(repoRoot, [
      {
        ts: "2026-04-20T09:00:00.000Z",
        kind: "agentchattr",
        id: "ac-aaa1",
        event: "routing_decision",
        lane: "",
        agent: "user",
        route: "claude",
        summary: "user @general: human-mentions → claude",
      },
      {
        ts: "2026-04-20T13:00:00.000Z",
        kind: "agentchattr",
        id: "ac-bbb2",
        event: "routing_decision",
        lane: "",
        agent: "claude",
        route: "codex",
        summary: "claude @general: agent-mentions → codex",
      },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("returns records from all three sources, chronologically descending", async () => {
    const result = await listTraces({ repoRoot })
    assert.equal(result.total, 5, `expected 5 records, got ${result.total}`)
    const timestamps = result.records.map((r) => r.ts)
    const sorted = [...timestamps].sort().reverse()
    assert.deepEqual(timestamps, sorted, "records must be descending by ts")
  })

  it("excludes bulk event types (lock/unlock) from list view", async () => {
    const result = await listTraces({ repoRoot })
    const eventTypes = result.records
      .filter((r) => r.kind === "handoff")
      .map((r) => r.eventType)
    assert.ok(!eventTypes.includes("lock"), "lock events must not appear in list")
  })

  it("filters by kind", async () => {
    const onlyHarness = await listTraces({ repoRoot, kind: "harness" })
    assert.equal(onlyHarness.records.length, 1)
    assert.equal(onlyHarness.records[0].kind, "harness")
    assert.equal(onlyHarness.records[0].outcome, "pass")

    const onlyAgentchattr = await listTraces({ repoRoot, kind: "agentchattr" })
    assert.equal(onlyAgentchattr.records.length, 2)
    for (const r of onlyAgentchattr.records) {
      assert.equal(r.kind, "agentchattr")
    }
  })

  it("filters by lane", async () => {
    const laneA = await listTraces({ repoRoot, lane: "a" })
    assert.ok(laneA.records.every((r) => r.lane === "a"))
    assert.ok(laneA.records.length >= 2, "lane a should include claim + resolve")
  })

  it("filters by since", async () => {
    const recent = await listTraces({ repoRoot, since: "2026-04-20T12:00:00.000Z" })
    assert.ok(recent.records.every((r) => r.ts >= "2026-04-20T12:00:00.000Z"))
    assert.ok(recent.records.length >= 2)
  })

  it("applies limit while reporting total correctly", async () => {
    const limited = await listTraces({ repoRoot, limit: 2 })
    assert.equal(limited.records.length, 2)
    assert.equal(limited.returned, 2)
    assert.equal(limited.total, 5)
  })
})

describe("showTrace: dispatch by id prefix", () => {
  let repoRoot
  let harnessRunId
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeEventsJsonl(repoRoot, "c", [
      {
        version: 1,
        recordedAt: "2026-04-20T10:00:00.000Z",
        type: "claim",
        actor: "claude",
        laneId: "c",
        after: { task: "Show dispatch test", status: "in-progress", lane: "c" },
      },
    ])
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "show-dispatch",
      kind: "harness-run",
      startedAt: "2026-04-20T11:00:00.000Z",
    })
    harnessRunId = bundle.runId
    await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "show dispatch",
      endedAt: "2026-04-20T11:05:00.000Z",
    })
    await writeIndexJsonl(repoRoot, [
      {
        ts: "2026-04-20T12:00:00.000Z",
        kind: "agentchattr",
        id: "ac-show1",
        event: "routing_decision",
        agent: "user",
        route: "claude",
        summary: "dispatch test",
      },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("resolves a harness id to a bundle summary", async () => {
    const out = await showTrace({ repoRoot, id: harnessRunId })
    assert.equal(out.kind, "harness")
    assert.equal(out.detail.summary.outcome, "pass")
    assert.equal(out.detail.summary.scenarioId, "show-dispatch")
  })

  it("resolves an agentchattr id to its raw index line", async () => {
    const out = await showTrace({ repoRoot, id: "ac-show1" })
    assert.equal(out.kind, "agentchattr")
    assert.equal(out.detail.record.id, "ac-show1")
    assert.equal(out.detail.raw.event, "routing_decision")
  })

  it("resolves a handoff id to the raw event record", async () => {
    // List to discover the generated handoff id, then show it.
    const listed = await listTraces({ repoRoot, kind: "handoff" })
    const hit = listed.records.find((r) => r.eventType === "claim")
    assert.ok(hit, "claim record must be discoverable via list")
    const out = await showTrace({ repoRoot, id: hit.id })
    assert.equal(out.kind, "handoff")
    assert.equal(out.detail.raw.type, "claim")
  })

  it("discovers loop-dispatch traces by the lane recorded in bundle context", async () => {
    const bundle = await createTraceBundle({
      repoRoot,
      scenarioId: "loop-lane-discovery",
      kind: "loop-dispatch",
      startedAt: "2026-04-20T13:00:00.000Z",
      context: { laneId: "z" },
    })
    await finalizeTraceBundle(bundle.bundleDir, {
      repoRoot,
      outcome: "pass",
      summary: "loop lane discovery",
      endedAt: "2026-04-20T13:01:00.000Z",
    })

    const listed = await listTraces({ repoRoot, lane: "z" })
    assert.ok(
      listed.records.some((record) => record.id === bundle.runId),
      "a loop trace's context lane must make it discoverable via traces list --lane",
    )
    const shown = await showTrace({ repoRoot, id: bundle.runId, lane: "z" })
    assert.equal(shown.kind, "harness")
  })

  it("rejects a lane-scoped lookup for a trace belonging to another lane", async () => {
    const listed = await listTraces({ repoRoot, kind: "handoff" })
    const hit = listed.records.find((r) => r.eventType === "claim")
    assert.ok(hit, "claim record must be discoverable via list")

    const scoped = await showTrace({ repoRoot, id: hit.id, lane: "c" })
    assert.equal(scoped.kind, "handoff")

    await assert.rejects(
      () => showTrace({ repoRoot, id: hit.id, lane: "b" }),
      /does not belong to lane b/,
    )
  })

  it("throws a structured error for an unknown id prefix", async () => {
    await assert.rejects(
      () => showTrace({ repoRoot, id: "xyz-nope" }),
      /Could not dispatch/,
    )
  })

  it("throws a structured error for a missing harness id", async () => {
    await assert.rejects(
      () => showTrace({ repoRoot, id: "run_29991231T000000Z_deadbeef" }),
      /No trace bundle/,
    )
  })

  it("throws a structured error for a missing agentchattr id", async () => {
    await assert.rejects(
      () => showTrace({ repoRoot, id: "ac-notthere" }),
      /No agentchattr trace/,
    )
  })

  it("throws when id is missing", async () => {
    await assert.rejects(() => showTrace({ repoRoot }), /requires a trace id/)
  })
})

describe("listTraces: damaged harness summaries", () => {
  let repoRoot
  let truncatedPath
  let nonObjectPath
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeRunSummary(repoRoot, "run_20260420T090000Z_aaaaaaaa", {
      runId: "run_20260420T090000Z_aaaaaaaa",
      kind: "harness-run",
      scenarioId: "healthy",
      outcome: "pass",
      summary: "healthy bundle",
      startedAt: "2026-04-20T09:00:00.000Z",
      endedAt: "2026-04-20T09:05:00.000Z",
    })
    // Truncated mid-write: a valid prefix with no closing brace.
    truncatedPath = await writeRunSummary(
      repoRoot,
      "run_20260420T100000Z_bbbbbbbb",
      '{"runId": "run_20260420T100000Z_bbbbbbbb", "outcome": "pa',
    )
    // Valid JSON, but not a record object.
    nonObjectPath = await writeRunSummary(repoRoot, "run_20260420T110000Z_cccccccc", '"just a string"')
    await writeEventsJsonl(repoRoot, "a", [
      {
        version: 1,
        recordedAt: "2026-04-20T12:00:00.000Z",
        type: "claim",
        actor: "claude",
        laneId: "a",
        after: { task: "survives damaged bundles", status: "in-progress", lane: "a" },
      },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("returns every readable record instead of rejecting the whole list", async () => {
    const result = await listTraces({ repoRoot })
    assert.equal(result.total, 2)
    const ids = result.records.map((r) => r.id)
    assert.ok(ids.includes("run_20260420T090000Z_aaaaaaaa"), `healthy bundle missing from ${ids}`)
    assert.ok(ids.some((id) => id.startsWith("lane-a-")), `handoff record missing from ${ids}`)
  })

  it("names each skipped summary file in warnings without leaking its contents", async () => {
    const result = await listTraces({ repoRoot })
    assert.ok(Array.isArray(result.warnings), "warnings must be an array")
    assert.equal(result.warnings.length, 2)
    const bySource = new Map(result.warnings.map((w) => [w.sourcePath, w]))
    assert.ok(bySource.has(truncatedPath), `warnings must name ${truncatedPath}`)
    assert.ok(bySource.has(nonObjectPath), `warnings must name ${nonObjectPath}`)
    for (const warning of result.warnings) {
      assert.deepEqual(Object.keys(warning).sort(), ["reason", "sourcePath"])
      assert.equal(typeof warning.reason, "string")
      assert.ok(warning.reason.length > 0)
      assert.ok(!warning.reason.includes("bbbbbbbb"), "reason must not quote file contents")
      assert.ok(!warning.reason.includes("just a string"), "reason must not quote file contents")
    }
  })

  it("prints each skipped file in the list, also when nothing matches", async () => {
    for (const lane of ["a", "z"]) {
      const { stdout } = await run(process.execPath, [CLI, "traces", "list", "--repo", repoRoot, "--lane", lane], { env: { ...process.env, BRAIN_TRAIN_HOME: path.join(repoRoot, "home") } })
      assert.equal(stdout.includes("(no records match)"), lane === "z")
      for (const file of [truncatedPath, nonObjectPath]) assert.ok(stdout.includes(`warning: ${file}: Skipped this run`), stdout)
    }
  })

  it("still filters and limits around the skipped runs", async () => {
    const harnessOnly = await listTraces({ repoRoot, kind: "harness" })
    assert.equal(harnessOnly.records.length, 1)
    assert.equal(harnessOnly.records[0].outcome, "pass")
    assert.equal(harnessOnly.warnings.length, 2)
  })
})

describe("listTraces: clean repo warnings", () => {
  let repoRoot
  before(async () => { repoRoot = await makeTmpRepo() })
  after(async () => { await rmRepo(repoRoot) })

  it("reports an empty warnings array when nothing was skipped", async () => {
    const result = await listTraces({ repoRoot })
    assert.deepEqual(result.warnings, [])
  })
})

describe("showTrace: agentchattr index with mixed lines", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeRawLines(path.join(repoRoot, ".btrain", "traces", "index.jsonl"), [
      JSON.stringify({ ts: "2026-04-20T08:00:00.000Z", kind: "handoff", summary: "other kind" }),
      "",
      "{not json at all",
      JSON.stringify({
        ts: "2026-04-20T09:00:00.000Z",
        kind: "agentchattr",
        id: "ac-first",
        event: "startup",
        summary: "first real line",
      }),
      "   ",
      JSON.stringify({ ts: "2026-04-20T09:30:00.000Z", kind: "startup-noise", summary: "other kind again" }),
      JSON.stringify({
        ts: "2026-04-20T10:00:00.000Z",
        kind: "agentchattr",
        id: "ac-second",
        event: "routing_decision",
        route: "codex",
        summary: "second real line",
      }),
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("lists only agentchattr lines", async () => {
    const result = await listTraces({ repoRoot })
    assert.deepEqual(result.records.map((r) => r.id), ["ac-second", "ac-first"])
  })

  it("shows the raw line of the matched record, not of a neighbour", async () => {
    const first = await showTrace({ repoRoot, id: "ac-first" })
    assert.equal(first.detail.record.id, "ac-first")
    assert.equal(first.detail.raw.id, "ac-first")
    assert.equal(first.detail.raw.event, "startup")

    const second = await showTrace({ repoRoot, id: "ac-second" })
    assert.equal(second.detail.record.id, "ac-second")
    assert.equal(second.detail.raw.id, "ac-second")
    assert.equal(second.detail.raw.route, "codex")
  })
})

describe("showTrace: handoff events around blank and invalid lines", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeRawLines(path.join(repoRoot, ".btrain", "events", "lane-d.jsonl"), [
      "",
      "{broken",
      JSON.stringify({
        version: 1,
        recordedAt: "2026-04-20T10:00:00.000Z",
        type: "lock",
        actor: "claude",
        laneId: "d",
      }),
      JSON.stringify({
        version: 1,
        recordedAt: "2026-04-20T11:00:00.000Z",
        type: "claim",
        actor: "claude",
        laneId: "d",
        after: { task: "after the noise", status: "in-progress", lane: "d" },
      }),
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("returns the claim's own raw event", async () => {
    const listed = await listTraces({ repoRoot, kind: "handoff" })
    assert.equal(listed.records.length, 1)
    const out = await showTrace({ repoRoot, id: listed.records[0].id })
    assert.equal(out.detail.raw.type, "claim")
    assert.equal(out.detail.raw.recordedAt, "2026-04-20T11:00:00.000Z")
  })
})

describe("listTraces: events sharing one timestamp", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeEventsJsonl(repoRoot, "e", [
      {
        version: 1,
        recordedAt: "2026-04-20T10:00:00.000Z",
        type: "claim",
        actor: "claude",
        laneId: "e",
        after: { task: "same stamp first", status: "in-progress", lane: "e" },
      },
      {
        version: 1,
        recordedAt: "2026-04-20T10:00:00.000Z",
        type: "update",
        actor: "claude",
        laneId: "e",
        before: { status: "in-progress" },
        after: { task: "same stamp second", status: "needs-review", lane: "e" },
      },
      {
        version: 1,
        recordedAt: "2026-04-20T10:00:00.000Z",
        type: "resolve",
        actor: "codex",
        laneId: "e",
        before: { status: "needs-review" },
        after: { task: "same stamp third", status: "resolved", lane: "e" },
      },
      {
        version: 1,
        recordedAt: "2026-04-20T12:00:00.000Z",
        type: "resolve",
        actor: "codex",
        laneId: "e",
        before: { status: "needs-review" },
        after: { task: "unique stamp", status: "resolved", lane: "e" },
      },
    ])
    await writeIndexJsonl(repoRoot, [
      { ts: "2026-04-20T14:00:00.000Z", kind: "agentchattr", event: "startup", summary: "twin one" },
      { ts: "2026-04-20T14:00:00.000Z", kind: "agentchattr", event: "context_fetch", summary: "twin two" },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("keeps the plain id for an event with a unique timestamp", async () => {
    const listed = await listTraces({ repoRoot, kind: "handoff" })
    const unique = listed.records.find((r) => r.ts === "2026-04-20T12:00:00.000Z")
    assert.equal(unique.id, "lane-e-2026-04-20T12-00-00-000Z")
  })

  it("gives each same-timestamp handoff event its own id, in file order", async () => {
    const listed = await listTraces({ repoRoot, kind: "handoff" })
    const twins = listed.records.filter((r) => r.ts === "2026-04-20T10:00:00.000Z")
    assert.equal(twins.length, 3)
    const ids = twins.map((r) => r.id)
    assert.equal(new Set(ids).size, 3, `ids must be unique: ${ids}`)
    const byType = new Map(twins.map((r) => [r.eventType, r.id]))
    assert.equal(byType.get("claim"), "lane-e-2026-04-20T10-00-00-000Z")
  })

  it("shows the right event for each same-timestamp id", async () => {
    const listed = await listTraces({ repoRoot, kind: "handoff" })
    const twins = listed.records.filter((r) => r.ts === "2026-04-20T10:00:00.000Z")
    for (const record of twins) {
      const out = await showTrace({ repoRoot, id: record.id })
      assert.equal(out.detail.raw.type, record.eventType)
      assert.equal(out.detail.record.id, record.id)
    }
  })

  it("gives each same-timestamp agentchattr line without an id its own id", async () => {
    const listed = await listTraces({ repoRoot, kind: "agentchattr" })
    assert.equal(listed.records.length, 2)
    const ids = listed.records.map((r) => r.id)
    assert.equal(new Set(ids).size, 2, `ids must be unique: ${ids}`)
    assert.ok(ids.includes("ac-2026-04-20T14-00-00-000Z"), `first id must be unchanged: ${ids}`)
    for (const record of listed.records) {
      const out = await showTrace({ repoRoot, id: record.id })
      assert.equal(out.detail.raw.event, record.event)
    }
  })
})

describe("listTraces: since compares instants", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeEventsJsonl(repoRoot, "f", [
      {
        version: 1,
        // 10:00Z written with an offset — lexically later than the cutoff below.
        recordedAt: "2026-04-20T12:00:00+02:00",
        type: "claim",
        actor: "claude",
        laneId: "f",
        after: { task: "offset stamp", status: "in-progress", lane: "f" },
      },
      {
        version: 1,
        recordedAt: "2026-04-20T11:30:00.000Z",
        type: "update",
        actor: "claude",
        laneId: "f",
        before: { status: "in-progress" },
        after: { task: "after cutoff", status: "needs-review", lane: "f" },
      },
      {
        version: 1,
        recordedAt: "",
        type: "resolve",
        actor: "codex",
        laneId: "f",
        after: { status: "resolved", task: "no stamp", lane: "f" },
      },
      {
        version: 1,
        recordedAt: "whenever",
        type: "resolve",
        actor: "codex",
        laneId: "f",
        after: { status: "resolved", task: "unreadable stamp", lane: "f" },
      },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("accepts an ISO cutoff with an offset and compares instants", async () => {
    const result = await listTraces({ repoRoot, since: "2026-04-20T13:00:00+02:00" })
    assert.deepEqual(result.records.map((r) => r.ts), ["2026-04-20T11:30:00.000Z"])
  })

  it("keeps an offset record whose instant is at or after the cutoff", async () => {
    const result = await listTraces({ repoRoot, since: "2026-04-20T10:00:00.000Z" })
    const stamps = result.records.map((r) => r.ts).sort()
    assert.deepEqual(stamps, ["2026-04-20T11:30:00.000Z", "2026-04-20T12:00:00+02:00"])
  })

  it("leaves out records without a readable time when since is set", async () => {
    const result = await listTraces({ repoRoot, since: "1970-01-01T00:00:00.000Z" })
    assert.equal(result.total, 2)
    assert.ok(!result.records.some((r) => r.ts === "" || r.ts === "whenever"))
  })

  it("keeps records without a readable time when since is unset", async () => {
    const result = await listTraces({ repoRoot })
    assert.equal(result.total, 4)
  })

  it("refuses an invalid since and names the option", async () => {
    await assert.rejects(() => listTraces({ repoRoot, since: "last tuesday" }), /since/)
    await assert.rejects(() => listTraces({ repoRoot, since: "last tuesday" }), { name: "BtrainError" })
  })
})

describe("listTraces: order across time zones", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeIndexJsonl(repoRoot, [
      { ts: "whenever", kind: "agentchattr", id: "ac-unreadable" },
      { ts: "2026-04-20T12:00:00+02:00", kind: "agentchattr", id: "ac-1000z" },
      { ts: "2026-04-20T10:30:00.000Z", kind: "agentchattr", id: "ac-1030z" },
      { ts: "2026-04-20T05:45:00-05:00", kind: "agentchattr", id: "ac-1045z" },
      { ts: "", kind: "agentchattr", id: "ac-missing" },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("puts the newest instant first and unreadable times last", async () => {
    const { records } = await listTraces({ repoRoot })
    assert.deepEqual(records.map((r) => r.id), [
      "ac-1045z", "ac-1030z", "ac-1000z", "ac-unreadable", "ac-missing",
    ])
  })

  it("keeps the newest record when limited to one", async () => {
    const { records } = await listTraces({ repoRoot, limit: 1 })
    assert.deepEqual(records.map((r) => r.id), ["ac-1045z"])
  })
})

describe("traces: repeated explicit agentchattr ids", () => {
  let repoRoot
  before(async () => {
    repoRoot = await makeTmpRepo()
    await writeIndexJsonl(repoRoot, [
      { ts: "2026-04-20T09:00:00.000Z", kind: "agentchattr", id: "ac-deadbeef", summary: "first" },
      { ts: "2026-04-20T10:00:00.000Z", kind: "agentchattr", id: "ac-deadbeef", summary: "second", lane: "b" },
      // Already unique, and equal to the first suffix the repeat would try.
      { ts: "2026-04-20T11:00:00.000Z", kind: "agentchattr", id: "ac-deadbeef-2", summary: "own id" },
      // A derived id that a later line carries explicitly.
      { ts: "2026-04-20T12:00:00.000Z", kind: "agentchattr", summary: "derived" },
      { ts: "2026-04-20T13:00:00.000Z", kind: "agentchattr", id: "ac-2026-04-20T12-00-00-000Z", summary: "explicit" },
    ])
  })
  after(async () => { await rmRepo(repoRoot) })

  it("suffixes only the repeats and leaves unique ids alone", async () => {
    const { records } = await listTraces({ repoRoot })
    assert.deepEqual(Object.fromEntries(records.map((r) => [r.summary, r.id])), {
      first: "ac-deadbeef",
      second: "ac-deadbeef-3",
      "own id": "ac-deadbeef-2",
      derived: "ac-2026-04-20T12-00-00-000Z-2",
      explicit: "ac-2026-04-20T12-00-00-000Z",
    })
  })

  it("shows the record that each listed id names", async () => {
    const { records } = await listTraces({ repoRoot })
    for (const record of records) {
      const { detail } = await showTrace({ repoRoot, id: record.id })
      assert.deepEqual(detail.record, record)
      assert.equal(detail.raw.summary, record.summary)
    }
  })

  it("uses the same ids for a lane-scoped lookup", async () => {
    const { records } = await listTraces({ repoRoot, lane: "b" })
    assert.deepEqual(records.map((r) => r.id), ["ac-deadbeef-3"])
    const { detail } = await showTrace({ repoRoot, id: "ac-deadbeef-3", lane: "b" })
    assert.equal(detail.raw.summary, "second")
  })
})
