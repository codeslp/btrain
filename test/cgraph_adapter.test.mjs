import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { clearStateRootCache } from "../src/brain_train/worktree.mjs"
import {
  createAdapter,
  daemonAnswerNeedsSubprocess,
  execCommand,
  failOpen,
  hasCommand,
  resolveBinary,
  resolveTimeouts,
  tryDaemon,
  MAX_BUFFER,
  TIMEOUTS,
} from "../src/brain_train/cgraph_adapter.mjs"

// ──────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────

const exec = promisify(execFile)

async function makeTmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "btrain-cgraph-test-"))
}

async function rmDir(dirPath) {
  await fs.rm(dirPath, { recursive: true, force: true })
}

/**
 * Write a fake kkg binary that returns canned output.
 * @param {string} dir - Directory to write the script in
 * @param {object} opts
 * @param {string} [opts.stdout] - What to write to stdout
 * @param {number} [opts.exitCode] - Exit code (default 0)
 * @param {number} [opts.sleepMs] - Artificial delay before responding
 * @param {string} [opts.stderr] - What to write to stderr
 */
async function writeFakeBinary(dir, opts = {}) {
  const binPath = path.join(dir, "kkg")
  const exitCode = opts.exitCode ?? 0
  const sleepMs = opts.sleepMs ?? 0
  const stdout = opts.stdout ?? ""
  const stderr = opts.stderr ?? ""

  const script = [
    "#!/usr/bin/env node",
    `const sleep = (ms) => new Promise(r => setTimeout(r, ms));`,
    `(async () => {`,
    sleepMs > 0 ? `  await sleep(${sleepMs});` : "",
    stderr ? `  process.stderr.write(${JSON.stringify(stderr)});` : "",
    stdout ? `  process.stdout.write(${JSON.stringify(stdout)});` : "",
    `  process.exit(${exitCode});`,
    `})();`,
  ].filter(Boolean).join("\n")

  await fs.writeFile(binPath, script)
  await fs.chmod(binPath, 0o755)
  return binPath
}

// The fake kkg is a Node script, and starting a process can take longer than
// the real 200 ms advise budget on a loaded machine. Tests that are not about
// budgets give every command kind a minute instead (see "timeout overrides").
const GENEROUS_TIMEOUTS = Object.fromEntries(Object.entries(TIMEOUTS).map(([kind, ms]) => [kind, String(Math.max(ms, 60_000))]))

/** Minimal valid manifest payload */
function fakeManifest(commands = []) {
  return {
    ok: true,
    kind: "manifest",
    schema_version: "1.0",
    project: null,
    commands,
    envelope_schema: "envelope.json",
    total_commands: commands.length,
  }
}

function fakeManifestWithCommands() {
  return fakeManifest([
    { name: "review-packet", summary: "Generate review packet", project_aware: true, touches_kuzu: true, output_modes: ["json"], server: false, prereqs: ["KUZUDB_PATH"] },
    { name: "audit", summary: "Run code audit", project_aware: true, touches_kuzu: true, output_modes: ["json", "summary"], server: false, prereqs: ["KUZUDB_PATH"] },
    { name: "blast-radius", summary: "Blast radius analysis", project_aware: true, touches_kuzu: true, output_modes: ["json"], server: false, prereqs: ["KUZUDB_PATH"] },
    { name: "advise", summary: "Situational tip", project_aware: false, touches_kuzu: false, output_modes: ["json"], server: false, prereqs: [] },
    { name: "drift-check", summary: "Drift detection", project_aware: true, touches_kuzu: true, output_modes: ["json"], server: false, prereqs: ["KUZUDB_PATH"] },
    { name: "sync-check", summary: "Fork sync status", project_aware: false, touches_kuzu: false, output_modes: ["json"], server: false, prereqs: [] },
    { name: "health", summary: "Graph health", project_aware: true, touches_kuzu: true, output_modes: ["json"], server: false, prereqs: ["KUZUDB_PATH"] },
  ])
}

// ──────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────

describe("cgraph_adapter", () => {

  describe("resolveBinary", () => {
    let tmpDir

    before(async () => { tmpDir = await makeTmpDir() })
    after(async () => { await rmDir(tmpDir) })

    it("returns null when no binary is found", async () => {
      const result = await resolveBinary({ cgraph: { bin_path: "/nonexistent/kkg" } })
      assert.equal(result, null)
    })

    it("uses bin_path from config when executable", async () => {
      const binPath = await writeFakeBinary(tmpDir, { stdout: "{}" })
      const result = await resolveBinary({ cgraph: { bin_path: binPath } })
      assert.equal(result, binPath)
    })
  })

  describe("hasCommand", () => {
    it("returns true for existing command", () => {
      const manifest = fakeManifestWithCommands()
      assert.equal(hasCommand(manifest, "audit"), true)
    })

    it("returns false for missing command", () => {
      const manifest = fakeManifestWithCommands()
      assert.equal(hasCommand(manifest, "nonexistent"), false)
    })

    it("returns false for null manifest", () => {
      assert.equal(hasCommand(null, "audit"), false)
    })
  })

  describe("execCommand", () => {
    let tmpDir

    before(async () => { tmpDir = await makeTmpDir() })
    after(async () => { await rmDir(tmpDir) })

    it("parses valid JSON from stdout", async () => {
      const payload = { ok: true, kind: "audit", counts: { warn: 1, hard: 0 } }
      const binPath = await writeFakeBinary(tmpDir, {
        stdout: JSON.stringify(payload) + "\n",
      })

      const result = await execCommand(binPath, ["audit", "--format", "json"], "audit", { skipDaemon: true })
      assert.equal(result.ok, true)
      assert.equal(result.kind, "audit")
      assert.deepEqual(result.payload, payload)
      assert.equal(result.timed_out, false)
      assert.equal(result.unavailable, false)
      assert.equal(result.source, "subprocess")
      assert.equal(typeof result.latency_ms, "number")
    })

    it("treats malformed JSON as failure", async () => {
      const binPath = await writeFakeBinary(tmpDir, {
        stdout: "this is not json\n",
      })

      const result = await execCommand(binPath, ["audit"], "audit", { skipDaemon: true })
      assert.equal(result.ok, false, "malformed stdout must be ok=false")
      assert.equal(result.payload, null)
      assert.equal(result.timed_out, false)
      assert.equal(result.unavailable, false, "malformed JSON is not an availability problem")
      assert.equal(result.source, "subprocess")
    })

    it("detects timeout", async () => {
      const binPath = await writeFakeBinary(tmpDir, {
        stdout: "{}",
        sleepMs: 5_000,
      })

      const result = await execCommand(binPath, ["audit"], "audit", {
        skipDaemon: true,
        // Override timeout via a short custom timeout by using manifest kind
      })
      // The default audit timeout is 180s, so we can't easily test real timeout
      // Instead, test with a direct execCommand using a very short timeout
      // We'll test the timeout detection path separately
      assert.equal(typeof result.latency_ms, "number")
    })

    it("captures stderr", async () => {
      const binPath = await writeFakeBinary(tmpDir, {
        stdout: '{"ok":false,"kind":"audit","error":"db missing"}\n',
        stderr: "WARNING: KùzuDB store not found at /Volumes/zombie/cgraph/db",
        exitCode: 1,
      })

      const result = await execCommand(binPath, ["audit"], "audit", { skipDaemon: true })
      assert.equal(result.ok, false)
      assert.match(result.stderr_summary, /KùzuDB/)
    })

    it("handles non-zero exit with JSON payload as command failure, not unavailable", async () => {
      const payload = { ok: false, kind: "audit", error: "hard violations found", counts: { warn: 0, hard: 2 }, hard_zero: false }
      const binPath = await writeFakeBinary(tmpDir, {
        stdout: JSON.stringify(payload) + "\n",
        exitCode: 1,
      })

      const result = await execCommand(binPath, ["audit", "--require-hard-zero"], "audit", { skipDaemon: true })
      assert.equal(result.ok, false)
      assert.deepEqual(result.payload, payload)
      assert.equal(result.unavailable, false, "non-zero exit with valid JSON is a command failure, not unavailability")
      assert.equal(result.timed_out, false)
    })

    it("marks ENOENT as unavailable", async () => {
      const result = await execCommand("/nonexistent/kkg", ["audit"], "audit", { skipDaemon: true })
      assert.equal(result.ok, false)
      assert.equal(result.unavailable, true, "missing binary should be unavailable")
      assert.equal(result.payload, null)
    })
  })

  describe("failOpen", () => {
    it("returns result on success", async () => {
      const result = await failOpen(async () => ({ ok: true, data: 42 }))
      assert.deepEqual(result, { ok: true, data: 42 })
    })

    it("returns null on error", async () => {
      const result = await failOpen(async () => { throw new Error("boom") })
      assert.equal(result, null)
    })
  })

  describe("createAdapter", () => {
    let tmpDir

    before(async () => { tmpDir = await makeTmpDir() })
    after(async () => { await rmDir(tmpDir) })

    it("returns null when cgraph.enabled is false", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { enabled: false } })
      assert.equal(adapter, null)
    })

    it("returns null when binary is not found", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { bin_path: "/nonexistent/kkg" } })
      assert.equal(adapter, null)
    })

    it("creates adapter with valid binary and manifest", async () => {
      const manifest = fakeManifestWithCommands()
      const binPath = await writeFakeBinary(tmpDir, {
        stdout: JSON.stringify(manifest) + "\n",
      })

      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      assert.notEqual(adapter, null)
      assert.equal(adapter.supports("audit"), true)
      assert.equal(adapter.supports("review-packet"), true)
      assert.equal(adapter.supports("nonexistent"), false)
    })
  })

  describe("CgraphAdapter", () => {
    let tmpDir, binPath, logPath

    before(async () => {
      tmpDir = await makeTmpDir()
      logPath = path.join(tmpDir, "kkg-calls.jsonl")
      // Create a fake binary that responds to different commands
      binPath = path.join(tmpDir, "kkg")
      const script = [
        "#!/usr/bin/env node",
        `const fs = require("fs");`,
        `const args = process.argv.slice(2);`,
        `const cmd = args[0];`,
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ cmd, argv: args.slice(1) }) + "\\n");`,
        `if (cmd === "manifest") {`,
        `  process.stdout.write(JSON.stringify(${JSON.stringify(fakeManifestWithCommands())}));`,
        `} else if (cmd === "blast-radius") {`,
        `  process.stdout.write(JSON.stringify({`,
        `    ok: true, kind: "blast_radius", schema_version: "1.0",`,
        `    files: ["src/foo.py"], nodes_in_scope: [], transitive_callers: [], transitive_callees: [],`,
        `    cross_module_impact: [], lock_overlaps: [], advisories: [],`,
        `    summary: { files_requested: 1, nodes_in_scope: 3, transitive_callers: 2, transitive_callees: 1, lock_overlaps: 0 }`,
        `  }));`,
        `} else if (cmd === "audit") {`,
        `  process.stdout.write(JSON.stringify({`,
        `    ok: true, kind: "audit", schema_version: "1.0",`,
        `    standards_evaluated: 20, advisories: [{ kind: "test", severity: "warn", standard_id: "C01", offenders: [] }],`,
        `    counts: { warn: 1, hard: 0 }, hard_zero: true,`,
        `    scope_source: args.includes("--files") ? "explicit_files" : "git",`,
        `    files_requested: args.includes("--files") ? args[args.indexOf("--files") + 1].split(",").filter(Boolean).length : 0`,
        `  }));`,
        `} else if (cmd === "advise") {`,
        `  process.stdout.write(JSON.stringify({`,
        `    situation: args[1],`,
        `    advisory_id: "adv_test_123",`,
        `    suggestion: "Run kkg drift-check --lane a",`,
        `    rationale: "test rationale",`,
        `  }));`,
        `} else if (cmd === "drift-check") {`,
        `  process.stdout.write(JSON.stringify({`,
        `    ok: true, kind: "drift_check", schema_version: "1.0",`,
        `    since: args.includes("--since") ? args[args.indexOf("--since") + 1] : "",`,
        `    drifted: [{ uid: "n1" }, { uid: "n2" }],`,
        `    neighbor_files: ["src/dependency.py"],`,
        `    advisories: []`,
        `  }));`,
        `} else if (cmd === "sync-check") {`,
        `  process.stdout.write(JSON.stringify({`,
        `    upstream: "CodeGraphContext/CodeGraphContext",`,
        `    behind_by: 2,`,
        `    new_commits: [{ sha: "abc", subject: "Test commit" }, { sha: "def", subject: "Another commit" }],`,
        `  }));`,
        `} else if (cmd === "health") {`,
        `  process.stdout.write(JSON.stringify({`,
        `    ok: true, kind: "health", schema_version: "1.0",`,
        `    grade: "B", stale_index: false`,
        `  }));`,
        `} else {`,
        `  process.stdout.write(JSON.stringify({ ok: true, kind: cmd }));`,
        `}`,
      ].join("\n")

      await fs.writeFile(binPath, script)
      await fs.chmod(binPath, 0o755)
    })

    after(async () => { await rmDir(tmpDir) })

    it("blastRadius returns parsed result", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const result = await adapter.blastRadius(["src/foo.py"], "a")
      assert.equal(result.ok, true)
      assert.equal(result.payload.summary.nodes_in_scope, 3)
    })

    it("audit returns parsed result", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const result = await adapter.audit({ scope: "lane", files: ["src/foo.py", "src/bar.py"] })
      assert.equal(result.ok, true)
      assert.equal(result.payload.counts.warn, 1)
      assert.equal(result.payload.counts.hard, 0)
      assert.equal(result.payload.scope_source, "explicit_files")
      assert.equal(result.payload.files_requested, 2)

      const calls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      const auditCalls = calls.filter((entry) => entry.cmd === "audit")
      const auditCall = auditCalls[auditCalls.length - 1]
      assert.deepEqual(auditCall?.argv, ["--format", "json", "--scope", "lane", "--files", "src/foo.py,src/bar.py"])
    })

    it("audit omits --files when given an empty file list", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const beforeCalls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean).length

      const result = await adapter.audit({ scope: "all", files: [] })
      assert.equal(result.ok, true)
      assert.equal(result.payload.scope_source, "git")
      assert.equal(result.payload.files_requested, 0)

      const calls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      const auditCalls = calls.filter((entry) => entry.cmd === "audit")
      assert.ok(auditCalls.length >= 2)
      const auditCall = auditCalls[auditCalls.length - 1]
      assert.equal(calls.length, beforeCalls + 1)
      assert.deepEqual(auditCall.argv, ["--format", "json", "--scope", "all"])
    })

    it("audit indexes each in-scope file before running rules", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const beforeCalls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean).length

      const result = await adapter.audit({ scope: "lane", files: ["src/foo.py", "src/bar.py"] })
      assert.equal(result.ok, true)

      const newCalls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .slice(beforeCalls)
      const indexCalls = newCalls.filter((entry) => entry.cmd === "index")
      assert.equal(indexCalls.length, 2)
      assert.deepEqual(indexCalls.map((c) => c.argv[0]).sort(), ["src/bar.py", "src/foo.py"])
      // Audit fires after index step
      assert.equal(newCalls[newCalls.length - 1].cmd, "audit")
    })

    it("advise uses positional situation and optional context", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const result = await adapter.advise("lock_overlap", "a", { files: "src/foo.py" })
      assert.equal(result.ok, true)
      assert.equal(result.payload.situation, "lock_overlap")

      const calls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      const adviseCalls = calls.filter((entry) => entry.cmd === "advise")
      const adviseCall = adviseCalls[adviseCalls.length - 1]
      assert.deepEqual(adviseCall.argv, ["lock_overlap", "--context", "{\"files\":\"src/foo.py\"}", "--lane", "a"])
    })

    it("driftCheck passes the since cursor through to cgraph", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const result = await adapter.driftCheck(["src/foo.py"], "a", "2026-04-20T00:00:00.000Z")
      assert.equal(result.ok, true)
      assert.equal(result.payload.since, "2026-04-20T00:00:00.000Z")

      const calls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      const driftCalls = calls.filter((entry) => entry.cmd === "drift-check")
      const driftCall = driftCalls[driftCalls.length - 1]
      assert.deepEqual(driftCall.argv, ["--files", "src/foo.py", "--since", "2026-04-20T00:00:00.000Z", "--lane", "a"])
    })

    it("syncCheck returns parsed result", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath, source_checkout: "/tmp/cgraph" } })
      const result = await adapter.syncCheck({ sourceDir: "/tmp/cgraph" })
      assert.equal(result.ok, true)
      assert.equal(result.payload.behind_by, 2)

      const calls = (await fs.readFile(logPath, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      const syncCalls = calls.filter((entry) => entry.cmd === "sync-check")
      const syncCall = syncCalls[syncCalls.length - 1]
      assert.deepEqual(syncCall.argv, ["--source-dir", "/tmp/cgraph"])
    })

    it("buildEventMetadata produces correct shape", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })

      const reviewResult = {
        ok: true, kind: "review_packet", payload: {
          source: "diff", touched_nodes: [{ uid: "a" }, { uid: "b" }],
          advisories: [{ level: "warn", kind: "stale_index", detail: "test" }],
          truncated: false,
        }, timed_out: false, unavailable: false, latency_ms: 500, source: "subprocess",
      }
      const auditResult = {
        ok: true, kind: "audit", payload: {
          counts: { warn: 1, hard: 0 }, standards_evaluated: 20,
        }, timed_out: false, unavailable: false, latency_ms: 800, source: "subprocess",
      }

      const meta = adapter.buildEventMetadata({
        reviewPacket: reviewResult,
        reviewPacketArtifact: ".btrain/artifacts/cgraph/review-packets/lane-a/2026-04-20.json",
        audit: auditResult,
        auditArtifact: ".btrain/artifacts/cgraph/audits/lane-a/2026-04-20.json",
      }, "working/a")

      assert.equal(meta.status, "ok")
      assert.equal(meta.review_packet.source, "diff")
      assert.equal(meta.review_packet.touched_nodes, 2)
      assert.equal(meta.review_packet.advisory_count, 1)
      assert.equal(meta.audit.warn, 1)
      assert.equal(meta.audit.hard, 0)
      assert.equal(meta.graph_mode, "working/a")
      assert.equal(meta.latency_ms.review_packet, 500)
      assert.equal(meta.latency_ms.audit, 800)
    })

    it("buildEventMetadata marks degraded on timeout", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })

      const meta = adapter.buildEventMetadata({
        reviewPacket: {
          ok: false, kind: "review_packet", payload: null,
          timed_out: true, unavailable: false, latency_ms: 15000, source: "subprocess",
        },
      }, "shared-working")

      assert.equal(meta.status, "degraded")
      assert.equal(meta.degraded_reason, "review-packet timed out")
    })

    it("persistReviewPacket writes artifact file", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const payload = { source: "diff", touched_nodes: [], advisories: [] }
      const artifactPath = await adapter.persistReviewPacket("a", payload)

      assert.notEqual(artifactPath, null)
      assert.match(artifactPath, /\.btrain\/artifacts\/cgraph\/review-packets\/lane-a\//)
      assert.match(artifactPath, /needs-review\.json$/)

      // Verify file exists and is valid JSON
      const fullPath = path.join(tmpDir, artifactPath)
      const content = JSON.parse(await fs.readFile(fullPath, "utf8"))
      assert.deepEqual(content, payload)
    })

    it("doctorSummary reports binary and daemon status", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
      const summary = await adapter.doctorSummary()

      assert.equal(summary.ok, true)
      assert.ok(summary.info.some((l) => l.includes("cgraph binary:")))
      assert.ok(summary.info.some((l) => l.includes("daemon:")))
      assert.ok(summary.info.some((l) => l.includes("artifact dir:")))
    })

    it("startupSummary includes sync-check state when available", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath, source_checkout: "/tmp/cgraph" } })
      const summary = await adapter.startupSummary()

      assert.ok(summary.some((line) => line.includes("graph health: B")))
      assert.ok(summary.some((line) => line.includes("sync-check: 2 commits behind CodeGraphContext/CodeGraphContext")))
    })
  })

  // Spec 020 WS1, corrected after review. cgraph matches entity paths EXACTLY
  // and never expands directories, so nodes_in_scope==0 has several causes and
  // the payload cannot tell them apart. btrain therefore does not diagnose the
  // cause; it only refuses to read "0 overlaps" off an answer with no nodes.
  describe("blastRadius inconclusive answers", () => {
    let tmpDir

    before(async () => { tmpDir = await makeTmpDir() })
    after(async () => { await rmDir(tmpDir) })

    async function adapterReporting(summary, name, payloadExtra = {}) {
      const dir = path.join(tmpDir, name)
      await fs.mkdir(dir, { recursive: true })
      const binPath = path.join(dir, "kkg")
      const payload = {
        ok: true, kind: "blast_radius", schema_version: "1.0",
        files: ["src/brain_train/core.mjs"],
        nodes_in_scope: [], transitive_callers: [], transitive_callees: [],
        lock_overlaps: [], advisories: [], cross_module_impact: [],
        summary,
        ...payloadExtra,
      }
      const script = [
        "#!/usr/bin/env node",
        `const args = process.argv.slice(2);`,
        `if (args[0] === "manifest") {`,
        `  process.stdout.write(JSON.stringify(${JSON.stringify(fakeManifestWithCommands())}));`,
        `} else {`,
        `  process.stdout.write(JSON.stringify(${JSON.stringify(payload)}));`,
        `}`,
      ].join("\n")
      await fs.writeFile(binPath, script)
      await fs.chmod(binPath, 0o755)
      return createAdapter(dir, { cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })
    }

    it("flags an answer with no entities as inconclusive", async () => {
      const adapter = await adapterReporting(
        { files_requested: 1, nodes_in_scope: 0, lock_overlaps: 0, transitive_callers: 0, transitive_callees: 0 },
        "empty",
      )
      const result = await adapter.blastRadius(["src/brain_train/core.mjs"], "a")

      assert.equal(result.blast_radius_inconclusive, true)
      assert.match(result.inconclusive_reason, /matched no code entities/)
      // ok and unavailable keep their own meanings: the call ran, the binary was
      // there. Asserting those alone would be vacuous -- execCommand sets them
      // on every successful call -- so they are checked beside the real signal.
      assert.equal(result.ok, true)
      assert.equal(result.unavailable, false)
    })

    it("flags entities-without-edges, which is the state a fresh index produces", async () => {
      // cgraph derives lock_overlaps solely from the transitive caller/callee
      // lists, which come from CALLS edges; nodes_in_scope is a separate node
      // query. So entities present with no edges yields "0 overlaps" computed
      // from nothing. btrain has exactly this graph today, and adding a
      // tsconfig.json makes it MORE likely by moving the repo from no entities
      // to entities-with-few-edges. An earlier test asserted this case was
      // conclusive, which encoded the bug.
      const adapter = await adapterReporting(
        { files_requested: 1, nodes_in_scope: 42, lock_overlaps: 0, transitive_callers: 0, transitive_callees: 0 },
        "nodesnoedges",
      )
      const result = await adapter.blastRadius(["src/brain_train/core.mjs"], "a")

      assert.equal(result.blast_radius_inconclusive, true)
      assert.match(result.inconclusive_reason, /no call edges/)
    })

    it("accepts an answer whose call traversal produced something", async () => {
      const adapter = await adapterReporting(
        { files_requested: 1, nodes_in_scope: 12, lock_overlaps: 0, transitive_callers: 4, transitive_callees: 2 },
        "withedges",
      )
      const result = await adapter.blastRadius(["src/brain_train/leaf.mjs"], "a")

      assert.notEqual(result.blast_radius_inconclusive, true, "callers and callees are real evidence")
      assert.equal(result.ok, true)
    })

    it("accepts cross_module_impact as independent evidence of a populated graph", async () => {
      // cross_module_impact comes from IMPORTS edges, a different edge type, so
      // it witnesses that the graph holds relationships even when this file has
      // no callers of its own.
      const adapter = await adapterReporting(
        { files_requested: 1, nodes_in_scope: 12, lock_overlaps: 0, transitive_callers: 0, transitive_callees: 0 },
        "crossmod",
        { cross_module_impact: [{ module: "other" }] },
      )
      const result = await adapter.blastRadius(["src/brain_train/leaf.mjs"], "a")

      assert.notEqual(result.blast_radius_inconclusive, true)
    })

    it("does not flag an empty request", async () => {
      const adapter = await adapterReporting(
        { files_requested: 0, nodes_in_scope: 0, lock_overlaps: 0, transitive_callers: 0, transitive_callees: 0 },
        "nofiles",
      )
      const result = await adapter.blastRadius([], "a")

      assert.notEqual(result.blast_radius_inconclusive, true)
    })
  })

  // Spec 005 / cgraph adapter limits. audit() used to fan its index step out
  // with Promise.all, which starts one cgraph process per in-scope file at the
  // same time against a single graph store, with no shared budget. These tests
  // read a start/end log written by the fake binary itself, so they measure
  // real process overlap rather than how the adapter was written.
  describe("audit indexes files one at a time inside one budget", () => {
    let tmpDir

    before(async () => { tmpDir = await makeTmpDir() })
    after(async () => { await rmDir(tmpDir) })

    /**
     * A fake kkg that brackets every non-manifest call with a "start" and an
     * "end" line in a shared log. A call killed by its timeout never writes
     * "end", which is how a skipped-vs-killed file is told apart.
     */
    async function writeIndexProbe(name, opts = {}) {
      const dir = path.join(tmpDir, name)
      await fs.mkdir(dir, { recursive: true })
      const binPath = path.join(dir, "kkg")
      const logPath = path.join(dir, "calls.jsonl")
      const indexSleepMs = opts.indexSleepMs ?? 0
      const failFiles = opts.failFiles ?? []

      const script = [
        "#!/usr/bin/env node",
        `const fs = require("fs");`,
        `const args = process.argv.slice(2);`,
        `const cmd = args[0];`,
        `const note = (phase) => fs.appendFileSync(${JSON.stringify(logPath)},`,
        `  JSON.stringify({ phase, cmd, file: args[1] || "", argv: args, pid: process.pid, at: Date.now() }) + "\\n");`,
        `(async () => {`,
        `  if (cmd === "manifest") {`,
        `    process.stdout.write(JSON.stringify(${JSON.stringify(fakeManifestWithCommands())}));`,
        `    return;`,
        `  }`,
        `  note("start");`,
        `  if (cmd === "index" && ${indexSleepMs} > 0) await new Promise(r => setTimeout(r, ${indexSleepMs}));`,
        `  const failed = cmd === "index" && ${JSON.stringify(failFiles)}.includes(args[1]);`,
        `  note("end");`,
        `  process.stdout.write(JSON.stringify({ ok: !failed, kind: cmd }));`,
        `  process.exit(failed ? 1 : 0);`,
        `})();`,
      ].join("\n")

      await fs.writeFile(binPath, script)
      await fs.chmod(binPath, 0o755)

      const readLog = async () => {
        let raw = ""
        try { raw = await fs.readFile(logPath, "utf8") } catch { return [] }
        return raw.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      }
      return { dir, binPath, readLog }
    }

    /** Highest number of index processes alive at the same moment, from the log. */
    function peakIndexOverlap(entries) {
      let live = 0
      let peak = 0
      for (const entry of entries) {
        if (entry.cmd !== "index") continue
        if (entry.phase === "start") { live += 1; peak = Math.max(peak, live) } else { live -= 1 }
      }
      return peak
    }

    it("never runs two index processes at the same time, and a failing file does not stop the rest", async () => {
      const probe = await writeIndexProbe("serial", { indexSleepMs: 80, failFiles: ["src/bad.py"] })
      const adapter = await createAdapter(probe.dir, {
        cgraph: { timeouts: { ...GENEROUS_TIMEOUTS, index: "60000" }, bin_path: probe.binPath },
      })

      const files = ["src/a.py", "src/bad.py", "src/b.py", "src/c.py", "src/d.py"]
      const result = await adapter.audit({ scope: "lane", files })

      const entries = await probe.readLog()
      assert.equal(peakIndexOverlap(entries), 1, "at most one index process may be alive at a time")

      const indexStarts = entries.filter((e) => e.cmd === "index" && e.phase === "start")
      assert.deepEqual(indexStarts.map((e) => e.file), files, "every file is indexed, in order")
      const pids = new Set(indexStarts.map((e) => e.pid))
      assert.equal(pids.size, files.length, "each file gets its own process, not a reused one")

      // The failing file is reported, and the files after it still ran.
      assert.deepEqual(result.index, { indexed: 4, failed: 1, skipped: 0 })
      // Indexing is best effort: audit itself still runs, after the index step.
      assert.equal(result.ok, true)
      assert.equal(entries[entries.length - 1].cmd, "audit")
    })

    it("stops indexing when the shared index budget is used, and still audits", async () => {
      // One index call sleeps far past the whole budget, so after it is killed
      // the budget is certainly gone and every later file is skipped.
      const probe = await writeIndexProbe("budget", { indexSleepMs: 5_000 })
      const adapter = await createAdapter(probe.dir, {
        cgraph: { timeouts: { ...GENEROUS_TIMEOUTS, index: "300" }, bin_path: probe.binPath },
      })

      const started = Date.now()
      const result = await adapter.audit({ scope: "lane", files: ["src/a.py", "src/b.py", "src/c.py"] })
      const elapsed = Date.now() - started

      assert.deepEqual(result.index, { indexed: 0, failed: 1, skipped: 2 })
      assert.ok(elapsed < 5_000, `the whole index step stays near its budget, took ${elapsed} ms`)

      const entries = await probe.readLog()
      const indexEntries = entries.filter((e) => e.cmd === "index")
      assert.equal(indexEntries.filter((e) => e.phase === "start").length, 1, "only the first file is started")
      assert.equal(indexEntries.filter((e) => e.phase === "end").length, 0, "that file was killed by the budget")
      assert.equal(result.ok, true, "audit still runs after the index budget is used")
    })

    it("indexes a duplicate or empty file name only once", async () => {
      const probe = await writeIndexProbe("dedupe")
      const adapter = await createAdapter(probe.dir, {
        cgraph: { timeouts: { ...GENEROUS_TIMEOUTS, index: "60000" }, bin_path: probe.binPath },
      })

      const result = await adapter.audit({
        scope: "lane",
        files: ["src/a.py", "src/a.py", "", "   ", "src/b.py", "src/a.py"],
      })

      const indexed = (await probe.readLog())
        .filter((e) => e.cmd === "index" && e.phase === "start")
        .map((e) => e.file)
      assert.deepEqual(indexed, ["src/a.py", "src/b.py"])
      assert.deepEqual(result.index, { indexed: 2, failed: 0, skipped: 0 })
    })

    it("reports no index work when every name is empty, and no index field without files", async () => {
      const probe = await writeIndexProbe("nofiles")
      const adapter = await createAdapter(probe.dir, {
        cgraph: { timeouts: { ...GENEROUS_TIMEOUTS, index: "60000" }, bin_path: probe.binPath },
      })

      const blank = await adapter.audit({ scope: "lane", files: ["", "  "] })
      assert.deepEqual(blank.index, { indexed: 0, failed: 0, skipped: 0 })

      const none = await adapter.audit({ scope: "all" })
      assert.equal("index" in none, false, "no files given means no index field")
      assert.equal(none.ok, true)

      const empty = await adapter.audit({ scope: "all", files: [] })
      assert.equal("index" in empty, false)

      const starts = (await probe.readLog()).filter((e) => e.cmd === "index")
      assert.deepEqual(starts, [], "no index process runs without a usable file name")
    })

    it("_exec leaves the argument array its caller passed alone", async () => {
      const probe = await writeIndexProbe("args")
      const adapter = await createAdapter(probe.dir, {
        cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: probe.binPath, project: "btrain" },
      })

      const args = ["health"]
      await adapter._exec(args, "health")
      await adapter._exec(args, "health")

      assert.deepEqual(args, ["health"], "the caller's array must not grow a --project flag")
      const calls = (await probe.readLog()).filter((e) => e.cmd === "health" && e.phase === "start")
      assert.equal(calls.length, 2)
      for (const call of calls) {
        assert.deepEqual(call.argv, ["health", "--project", "btrain"], "each call still carries --project once")
      }
    })
  })

  // Spec 005 / cgraph adapter limits. tryDaemon had one fixed 1 s limit for
  // connecting AND answering, so every command with a smaller budget -- advise
  // has 200 ms -- blew straight through it whenever a daemon accepted the
  // connection and then went quiet. These tests run a real Unix socket server,
  // so they measure what the adapter does on the wire rather than how it reads.
  describe("daemon budget, fallback and framing", () => {
    let dir
    let okBin
    let socketSeq = 0

    before(async () => {
      // A Unix socket address holds about 104 bytes on macOS, and the per-test
      // os.tmpdir() is already most of that, so these sockets live under /tmp.
      dir = await fs.mkdtemp("/tmp/btrain-cgd-")
      okBin = await writeFakeBinaryIn("ok", { stdout: JSON.stringify({ ok: true, kind: "advise", via: "cli" }) })
    })
    after(async () => { await rmDir(dir) })

    /** writeFakeBinary, but in its own subdirectory so several can coexist. */
    async function writeFakeBinaryIn(name, opts) {
      const binDir = path.join(dir, name)
      await fs.mkdir(binDir, { recursive: true })
      return writeFakeBinary(binDir, opts)
    }

    /**
     * A one-connection-per-client daemon. `handler(socket, request)` runs once
     * the newline-terminated request line has arrived and decides what, if
     * anything, to answer.
     */
    async function startDaemon(handler) {
      const socketPath = path.join(dir, `d${socketSeq++}.sock`)
      const live = new Set()
      const server = net.createServer((socket) => {
        live.add(socket)
        // The adapter drops the connection on its time limit and on an
        // oversized answer; the write that was in flight then fails here.
        socket.on("error", () => {})
        socket.on("close", () => live.delete(socket))
        let request = ""
        socket.on("data", (chunk) => {
          request += chunk.toString()
          const newline = request.indexOf("\n")
          if (newline === -1) return
          const line = request.slice(0, newline)
          request = ""
          handler(socket, JSON.parse(line))
        })
      })
      await new Promise((resolve, reject) => {
        const onError = (err) => reject(err)
        server.once("error", onError)
        server.listen(socketPath, () => {
          server.off("error", onError)
          server.on("error", () => {})
          resolve()
        })
      })
      return {
        socketPath,
        async close() {
          for (const socket of live) socket.destroy()
          await new Promise((resolve) => server.close(resolve))
        },
      }
    }

    const answering = (payload) => (socket) => socket.end(JSON.stringify(payload))
    const silent = () => {}

    it("a silent daemon no longer costs advise a full second", async () => {
      const daemon = await startDaemon(silent)
      try {
        const started = Date.now()
        const result = await execCommand(okBin, ["advise", "lock_overlap"], "advise", {
          socketPath: daemon.socketPath,
          timeouts: { advise: 200 },
        })
        const elapsed = Date.now() - started

        assert.equal(result.source, "subprocess", "a daemon that never answers must not swallow the command")
        assert.ok(elapsed < 900, `advise on a 200 ms budget took ${elapsed} ms; the fixed 1 s daemon wait is gone`)
      } finally { await daemon.close() }
    })

    it("keeps daemon and subprocess together near the command's own budget", async () => {
      // Both ends hang. The daemon half is capped at half the budget and the
      // subprocess gets the rest, so the pair lands near 600 ms rather than at
      // a fixed second plus the full 600 ms.
      const daemon = await startDaemon(silent)
      const hungBin = await writeFakeBinaryIn("hung", { stdout: "{}", sleepMs: 30_000 })
      try {
        const started = Date.now()
        const result = await execCommand(hungBin, ["advise", "lock_overlap"], "advise", {
          socketPath: daemon.socketPath,
          timeouts: { advise: 600 },
        })
        const elapsed = Date.now() - started

        assert.equal(result.timed_out, true)
        assert.ok(elapsed >= 400, `the subprocess kept a real slice of the budget; whole call took ${elapsed} ms`)
        assert.ok(elapsed < 1_500, `whole call took ${elapsed} ms, near the 600 ms budget rather than 1 s on top of it`)
      } finally { await daemon.close() }
    })

    it("uses the daemon's answer and never starts the subprocess", async () => {
      const daemon = await startDaemon(answering({ ok: true, kind: "advise", suggestion: "warm" }))
      try {
        // A binary that cannot be spawned: `unavailable` would give the
        // subprocess away.
        const result = await execCommand("/nonexistent/kkg", ["advise", "lock_overlap"], "advise", {
          socketPath: daemon.socketPath,
          timeouts: { advise: 5_000 },
        })

        assert.equal(result.source, "daemon")
        assert.equal(result.ok, true)
        assert.equal(result.payload.suggestion, "warm")
        assert.equal(result.unavailable, false, "the missing binary proves no subprocess ran")
        assert.equal(result.timed_out, false)
      } finally { await daemon.close() }
    })

    it("runs the subprocess when the daemon does not know the command", async () => {
      const answers = [
        { ok: false, code: "UNKNOWN_COMMAND" },
        { ok: false, code: "unknown-command" },
        { ok: false, error: "Unknown command: advise" },
        { ok: false, error: "unsupported" },
        { ok: false, error: "not implemented" },
        // What kkg's own daemon answers: the reason is in `kind`.
        { ok: false, kind: "unknown_command", detail: "Daemon does not handle command 'advise'." },
        { ok: false, code: "ERR_UNSUPPORTED_COMMAND", error: "this build is older than btrain" },
      ]
      for (const answer of answers) {
        const daemon = await startDaemon(answering(answer))
        try {
          const result = await execCommand(okBin, ["advise", "lock_overlap"], "advise", {
            socketPath: daemon.socketPath,
            timeouts: { advise: 10_000 },
          })
          assert.equal(result.source, "subprocess", `${JSON.stringify(answer)} must fall back`)
          assert.equal(result.ok, true)
          assert.equal(result.payload.via, "cli")
        } finally { await daemon.close() }
      }
    })

    it("falls back as soon as a daemon that keeps the connection open rejects the command", async () => {
      // kkg's daemon answers with one line and leaves the connection open for
      // the next request. Waiting for the end of the stream spent the whole
      // daemon share of the budget, once for every file of the index step.
      const daemon = await startDaemon((socket) => {
        const line = Buffer.from('{"detail": "Daemon does not handle command \'index\'.", "kind": "unknown_command", "ok": false}\n')
        socket.write(line.subarray(0, 20))
        setTimeout(() => socket.write(line.subarray(20)), 25)
      })
      try {
        const started = Date.now()
        const answer = await tryDaemon(daemon.socketPath, "index", ["src/a.py"], 20_000)
        const elapsed = Date.now() - started

        assert.equal(answer?.kind, "unknown_command")
        assert.ok(elapsed < 5_000, `the rejection was on the wire, yet the wait took ${elapsed} ms`)
      } finally { await daemon.close() }
    })

    it("reads an answer that spans several lines to its end", async () => {
      const answer = { ok: false, kind: "audit", counts: { hard: 1 } }
      const daemon = await startDaemon((socket) => socket.end(JSON.stringify(answer, null, 2)))
      try {
        assert.deepEqual(await tryDaemon(daemon.socketPath, "audit", [], 20_000), answer)
      } finally { await daemon.close() }
    })

    it("keeps a real failed answer from the daemon and does not run it again", async () => {
      const answer = {
        ok: false, kind: "audit", error: "hard violations found",
        counts: { warn: 0, hard: 2 }, hard_zero: false,
      }
      const daemon = await startDaemon(answering(answer))
      try {
        const result = await execCommand("/nonexistent/kkg", ["audit", "--require-hard-zero"], "audit", {
          socketPath: daemon.socketPath,
        })

        assert.equal(result.source, "daemon")
        assert.equal(result.ok, false)
        assert.deepEqual(result.payload, answer)
        assert.equal(result.timed_out, false)
        assert.equal(result.unavailable, false, "re-running the audit would have hit the missing binary")
      } finally { await daemon.close() }
    })

    it("falls back when the answer is not a JSON object", async () => {
      for (const raw of ["[1,2,3]", '"nope"', "17", "not json at all", ""]) {
        const daemon = await startDaemon((socket) => socket.end(raw))
        try {
          const result = await execCommand(okBin, ["advise", "lock_overlap"], "advise", {
            socketPath: daemon.socketPath,
            timeouts: { advise: 10_000 },
          })
          assert.equal(result.source, "subprocess", `${JSON.stringify(raw)} is not an answer`)
          assert.equal(result.ok, true)
        } finally { await daemon.close() }
      }
    })

    it("daemonAnswerNeedsSubprocess separates 'I do not know that' from a real verdict", () => {
      const fallBack = [
        null, undefined, 17, "ok", true, [], [{ ok: true }],
        { ok: false, code: "UNKNOWN_COMMAND" },
        { ok: false, code: "unknown_command" },
        { ok: false, code: "Unknown-Command" },
        { ok: false, code: "unknown" },
        { ok: false, code: "UNSUPPORTED" },
        { ok: false, code: "unsupported_command" },
        { ok: false, code: "NOT_IMPLEMENTED" },
        { ok: false, code: "unimplemented" },
        { ok: false, error: "unknown command: review-packet" },
        { ok: false, error: "No such command 'sync-check'." },
        { ok: false, error: "command not found" },
        { ok: false, error: "method not found" },
        { ok: false, error: "Unsupported operation." },
        { ok: false, kind: "unknown_command", detail: "Daemon does not handle command 'index'." },
        { ok: false, error: "unknown subcommand" },
      ]
      for (const answer of fallBack) {
        assert.equal(daemonAnswerNeedsSubprocess(answer), true, `${JSON.stringify(answer) ?? String(answer)} must fall back`)
      }

      const keep = [
        { ok: true },
        { ok: true, counts: { hard: 0 } },
        {},
        { ok: false },
        { ok: false, error: "hard violations found" },
        { ok: false, code: "HARD_VIOLATIONS" },
        { ok: false, error: "audit failed" },
        { ok: false, error: "unknown standard id C99" },
        { ok: false, error: "the graph has unknown nodes" },
        { ok: false, code: 1 },
        { ok: false, code: null, error: null },
        { ok: false, error: "KùzuDB store not found" },
      ]
      for (const answer of keep) {
        assert.equal(daemonAnswerNeedsSubprocess(answer), false, `${JSON.stringify(answer)} is a real result`)
      }
    })

    it("keeps a real verdict that happens to contain a fall-back word", () => {
      // The forms are whole words, and inside a sentence a hyphen binds a
      // compound into one of them: `command-line` is not `command`. A daemon
      // that rejected a flag, or named an unknown standard, has produced a
      // verdict; running the same command again would spend the work twice and
      // replace that verdict with the second run's.
      const keep = [
        { ok: false, error: "Unknown command-line option: --require-hard-zero" },
        { ok: false, error: "unknown command-line flag --scope" },
        { ok: false, error: "unsupported-format value for --format" },
        { ok: false, error: "audit found an unknown-standard id" },
        { ok: false, error: "not-implemented checks were skipped" },
        { ok: false, error: "unsupported characters in the project path" },
        { ok: false, error: "the file was not found" },
        { ok: false, code: "UNKNOWN_STANDARD" },
        { ok: false, code: "UNSUPPORTED_PROFILE" },
        { ok: false, code: "NOT_FOUND", error: "lane c has no indexed files" },
        { ok: false, error: "Unknown command line option: --scope" },
        // Graph answers name methods, commands and standards of the user's
        // code, so these phrases count only when they are the whole reason.
        { ok: false, error: "Method not found: Parser.parse" },
        { ok: false, error: "command not found: git" },
        { ok: false, error: "standard C99 is not implemented" },
        { ok: false, error: "unsupported operation in src/a.py line 4" },
        { ok: false, kind: "internal_error", detail: "KeyError: 'unknown command'" },
      ]
      for (const answer of keep) {
        assert.equal(daemonAnswerNeedsSubprocess(answer), false, `${JSON.stringify(answer)} is a real result`)
      }

      // The same words, this time as the daemon's way of saying it does not
      // know the command.
      const fallBack = [
        { ok: false, error: "Unknown command: audit" },
        { ok: false, error: "Error: unknown command 'audit'" },
        { ok: false, code: "ERR_UNKNOWN_COMMAND" },
      ]
      for (const answer of fallBack) {
        assert.equal(daemonAnswerNeedsSubprocess(answer), true, `${JSON.stringify(answer)} must fall back`)
      }
    })

    it("does not re-run a daemon failure that only names a command-line flag", async () => {
      const answer = {
        ok: false, kind: "audit",
        error: "Unknown command-line option: --require-hard-zero",
      }
      const daemon = await startDaemon(answering(answer))
      try {
        const result = await execCommand("/nonexistent/kkg", ["audit", "--require-hard-zero"], "audit", {
          socketPath: daemon.socketPath,
        })

        assert.equal(result.source, "daemon")
        assert.equal(result.ok, false)
        assert.deepEqual(result.payload, answer)
        assert.equal(result.unavailable, false, "a second run would have hit the missing binary")
      } finally { await daemon.close() }
    })

    it("decodes an answer split across packets, even inside one letter", async () => {
      const answer = { ok: true, kind: "advise", note: "KùzuDB ✓ — re-index first" }
      const body = Buffer.from(JSON.stringify(answer), "utf8")
      const tick = body.indexOf(Buffer.from("✓", "utf8"))
      assert.ok(tick > 0, "the fixture must contain a multi-byte character")

      // Cut one byte into a three-byte character, which is exactly what a
      // packet boundary does. Decoding each packet on its own turns both
      // halves into replacement characters.
      const daemon = await startDaemon((socket) => {
        socket.write(body.subarray(0, tick + 1))
        setTimeout(() => socket.end(body.subarray(tick + 1)), 25)
      })
      try {
        const result = await execCommand("/nonexistent/kkg", ["advise", "lock_overlap"], "advise", {
          socketPath: daemon.socketPath,
          timeouts: { advise: 5_000 },
        })
        assert.equal(result.source, "daemon")
        assert.deepEqual(result.payload, answer)
      } finally { await daemon.close() }
    })

    it("drops an answer past MAX_BUFFER and falls back to the subprocess", async () => {
      const junk = Buffer.alloc(1024 * 1024, 0x20)
      const chunkLimit = Math.ceil(MAX_BUFFER / junk.length) + 2
      const daemon = await startDaemon((socket) => {
        socket.write('{"ok":true,"kind":"advise","pad":"')
        let sent = 0
        const pump = () => {
          while (sent < chunkLimit && socket.writable) {
            sent += 1
            if (!socket.write(junk)) return
          }
        }
        socket.on("drain", pump)
        pump()
      })
      try {
        const result = await execCommand(okBin, ["advise", "lock_overlap"], "advise", {
          socketPath: daemon.socketPath,
          timeouts: { advise: 20_000 },
        })
        assert.equal(result.source, "subprocess", "an unbounded answer must not be buffered into the heap")
        assert.equal(result.ok, true)
        assert.equal(result.payload.via, "cli")
      } finally { await daemon.close() }
    })

    it("clears its timer and closes the socket, on an answer and on an error", async () => {
      // A leaked 30 s timer would still be pending the moment tryDaemon
      // resolves, and would hold the event loop open long after the caller
      // has given up on the daemon.
      const pendingTimers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length

      const daemon = await startDaemon(answering({ ok: true, kind: "ping" }))
      try {
        let before = pendingTimers()
        assert.deepEqual(await tryDaemon(daemon.socketPath, "ping", [], 30_000), { ok: true, kind: "ping" })
        assert.ok(pendingTimers() <= before, "the timer must not outlive the answer")

        before = pendingTimers()
        const started = Date.now()
        assert.equal(await tryDaemon(path.join(dir, "no-such.sock"), "ping", [], 30_000), null)
        assert.ok(pendingTimers() <= before, "the timer must not outlive a connection error")
        assert.ok(Date.now() - started < 1_000, "a missing socket fails at once, it does not wait out the limit")
      } finally { await daemon.close() }
    })

    it("tryDaemon still honours the fixed ceiling when no limit is given", async () => {
      const daemon = await startDaemon(silent)
      try {
        const started = Date.now()
        assert.equal(await tryDaemon(daemon.socketPath, "ping", []), null)
        const elapsed = Date.now() - started
        assert.ok(elapsed >= 800, `a silent daemon waits out the default ceiling, took ${elapsed} ms`)
        assert.ok(elapsed < 2_500, `and no longer, took ${elapsed} ms`)
      } finally { await daemon.close() }
    })

    it("a subprocess stopped for writing too much is not reported as a timeout", async () => {
      const binDir = path.join(dir, "flood")
      await fs.mkdir(binDir, { recursive: true })
      const floodBin = path.join(binDir, "kkg")
      await fs.writeFile(floodBin, [
        "#!/usr/bin/env node",
        `const chunk = Buffer.alloc(1024 * 1024, 120);`,
        `for (let i = 0; i < ${Math.ceil(MAX_BUFFER / (1024 * 1024)) + 2}; i++) process.stdout.write(chunk);`,
      ].join("\n"))
      await fs.chmod(floodBin, 0o755)

      const result = await execCommand(floodBin, ["audit"], "audit", {
        skipDaemon: true,
        timeouts: { audit: 60_000 },
      })

      assert.equal(result.ok, false)
      assert.equal(result.timed_out, false, "too much output is not a clock problem; raising the budget would not help")
      assert.equal(result.unavailable, false)
      assert.equal(result.payload, null)
    })

    it("reports timed_out as a boolean on every path", async () => {
      const daemon = await startDaemon(answering({ ok: false, kind: "audit", counts: { hard: 1 } }))
      const slowBin = await writeFakeBinaryIn("slow", { stdout: "{}", sleepMs: 5_000 })
      try {
        const results = [
          await execCommand(okBin, ["advise", "x"], "advise", { skipDaemon: true, timeouts: { advise: 10_000 } }),
          await execCommand("/nonexistent/kkg", ["audit"], "audit", { skipDaemon: true }),
          await execCommand(slowBin, ["audit"], "audit", { skipDaemon: true, timeouts: { audit: 300 } }),
          await execCommand("/nonexistent/kkg", ["audit"], "audit", { socketPath: daemon.socketPath }),
        ]
        for (const result of results) {
          assert.equal(typeof result.timed_out, "boolean", JSON.stringify(result))
        }
        assert.equal(results[2].timed_out, true, "a killed-by-the-clock subprocess is a timeout")
        assert.equal(results[3].source, "daemon")
      } finally { await daemon.close() }
    })
  })

  // Spec 005 / cgraph adapter limits. An artifact name was the millisecond
  // alone, so two artifacts of one lane inside one millisecond shared a file
  // name: the second overwrote the first while the first lane's event still
  // pointed at it, and the reviewer opened the other lane's evidence.
  describe("artifact names and paths", () => {
    let tmpDir
    let binPath

    before(async () => {
      // realpath: /var/folders on macOS is a symlink, and these tests compare
      // the returned path against the directory they created.
      tmpDir = await fs.realpath(await makeTmpDir())
      binPath = await writeFakeBinary(tmpDir, { stdout: JSON.stringify(fakeManifestWithCommands()) })
    })
    after(async () => { await rmDir(tmpDir) })

    const cgraphConfig = () => ({ cgraph: { timeouts: GENEROUS_TIMEOUTS, bin_path: binPath } })

    /** An adapter over its own empty repo root, so each test owns its artifacts. */
    async function adapterFor(name) {
      const repoRoot = path.join(tmpDir, name)
      await fs.mkdir(repoRoot, { recursive: true })
      return { repoRoot, adapter: await createAdapter(repoRoot, cgraphConfig()) }
    }

    const laneDir = (repoRoot, category) =>
      path.join(repoRoot, ".btrain", "artifacts", "cgraph", category, "lane-a")

    async function exists(target) {
      try { await fs.access(target); return true } catch { return false }
    }

    it("gives 20 artifacts of one lane in one millisecond 20 different files", async () => {
      const { repoRoot, adapter } = await adapterFor("same-millisecond")
      // The stamp is the part that used to be the whole name. Frozen here, the
      // random part is the only thing keeping these 20 apart.
      adapter._artifactTimestamp = () => "2026-12-27T12-00-00-000"

      const payloads = Array.from({ length: 20 }, (_, seq) => ({ source: "diff", seq }))
      const paths = await Promise.all(payloads.map((payload) => adapter.persistReviewPacket("a", payload)))

      assert.equal(paths.filter((p) => p === null).length, 0, "every artifact is persisted")
      assert.equal(new Set(paths).size, 20, "every artifact gets its own name")

      for (const [seq, relative] of paths.entries()) {
        assert.match(
          relative,
          /^\.btrain\/artifacts\/cgraph\/review-packets\/lane-a\/2026-12-27T12-00-00-000-[0-9a-f]+-needs-review\.json$/,
          "the random part sits between the stamp and -needs-review.json",
        )
        const content = JSON.parse(await fs.readFile(path.resolve(repoRoot, relative), "utf8"))
        assert.deepEqual(content, payloads[seq], "no artifact was overwritten by a later one")
      }

      const written = await fs.readdir(laneDir(repoRoot, "review-packets"))
      assert.equal(written.length, 20, `no temporary file is left behind: ${written.join(", ")}`)
    })

    it("tries another random part when the name it drew is already there", async () => {
      const { repoRoot, adapter } = await adapterFor("retry")
      adapter._artifactTimestamp = () => "2026-12-27T12-00-00-000"
      // The second artifact draws the first one's name, then a free one.
      const parts = ["aaaa1111", "aaaa1111", "bbbb2222"]
      let draw = 0
      adapter._artifactSuffix = () => parts[Math.min(draw++, parts.length - 1)]

      const first = await adapter.persistAuditSummary("a", { counts: { warn: 1, hard: 0 } })
      const second = await adapter.persistAuditSummary("a", { counts: { warn: 7, hard: 0 } })

      assert.match(first, /2026-12-27T12-00-00-000-aaaa1111-needs-review\.json$/)
      assert.match(second, /2026-12-27T12-00-00-000-bbbb2222-needs-review\.json$/)
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.resolve(repoRoot, first), "utf8")),
        { counts: { warn: 1, hard: 0 } },
        "the first artifact still holds its own evidence",
      )
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.resolve(repoRoot, second), "utf8")),
        { counts: { warn: 7, hard: 0 } },
      )
    })

    it("claims the name and renames onto it where hard links are refused", async () => {
      const { repoRoot, adapter } = await adapterFor("no-hard-links")
      adapter._artifactTimestamp = () => "2026-12-27T12-00-00-000"
      const parts = ["dddd4444", "dddd4444", "eeee5555"]
      let draw = 0
      adapter._artifactSuffix = () => parts[Math.min(draw++, parts.length - 1)]
      adapter._hardLink = async () => {
        const error = new Error("hard links are not supported here")
        error.code = "EPERM"
        throw error
      }

      const first = await adapter.persistReviewPacket("a", { source: "diff", seq: 1 })
      const second = await adapter.persistReviewPacket("a", { source: "diff", seq: 2 })

      assert.match(first, /-dddd4444-needs-review\.json$/)
      assert.match(second, /-eeee5555-needs-review\.json$/, "a claimed name is not handed out twice")
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.resolve(repoRoot, first), "utf8")),
        { source: "diff", seq: 1 },
      )
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.resolve(repoRoot, second), "utf8")),
        { source: "diff", seq: 2 },
      )
      const written = await fs.readdir(laneDir(repoRoot, "review-packets"))
      assert.equal(written.length, 2, `no temporary file is left behind: ${written.join(", ")}`)
    })

    // Where hard links are refused the name has to be claimed before the
    // finished file is renamed onto it. Claiming it with an empty
    // `-needs-review.json` would publish a name an event can already point at
    // while the file behind it is not evidence yet.
    it("never leaves an unfinished artifact under a name a reader follows", async () => {
      const { repoRoot, adapter } = await adapterFor("no-placeholder")
      adapter._artifactTimestamp = () => "2026-12-27T12-00-00-000"
      adapter._hardLink = async () => {
        const error = new Error("hard links are not supported here")
        error.code = "ENOTSUP"
        throw error
      }
      const dir = laneDir(repoRoot, "review-packets")
      const seenBeforeRename = []
      let renames = 0
      let renamedFrom = null
      adapter._rename = async (from, to) => {
        renames += 1
        renamedFrom = await fs.readFile(from, "utf8")
        // Everything a reader could open by the artifact naming rule, at the
        // one moment the destination is not yet in place.
        for (const entry of await fs.readdir(dir)) {
          if (!entry.endsWith("-needs-review.json")) continue
          seenBeforeRename.push([entry, await fs.readFile(path.join(dir, entry), "utf8")])
        }
        return fs.rename(from, to)
      }

      const artifact = await adapter.persistReviewPacket("a", { source: "diff", seq: 1 })

      assert.notEqual(artifact, null, "the fallback still publishes the artifact")
      assert.equal(renames, 1, "the artifact is published by one rename, not written into place under its own name")
      assert.deepEqual(
        seenBeforeRename, [],
        `no artifact name exists before the finished file is in place: ${JSON.stringify(seenBeforeRename)}`,
      )
      assert.deepEqual(
        JSON.parse(renamedFrom), { source: "diff", seq: 1 },
        "what is renamed into place is already the whole payload",
      )
      assert.deepEqual(
        JSON.parse(await fs.readFile(path.resolve(repoRoot, artifact), "utf8")),
        { source: "diff", seq: 1 },
      )
    })

    it("leaves nothing behind when publishing is interrupted where hard links are refused", async () => {
      const { repoRoot, adapter } = await adapterFor("interrupted")
      adapter._artifactTimestamp = () => "2026-12-27T12-00-00-000"
      adapter._hardLink = async () => {
        const error = new Error("hard links are not supported here")
        error.code = "ENOTSUP"
        throw error
      }
      // The process stops between claiming the name and putting the file in place.
      adapter._rename = async () => { throw Object.assign(new Error("interrupted"), { code: "EIO" }) }

      assert.equal(await adapter.persistReviewPacket("a", { source: "diff", seq: 1 }), null)

      const written = await fs.readdir(laneDir(repoRoot, "review-packets"))
      assert.deepEqual(written, [], `an interrupted artifact leaves no evidence file: ${written.join(", ")}`)
    })

    it("reports nothing rather than overwriting when no free name is left", async () => {
      const { repoRoot, adapter } = await adapterFor("exhausted")
      adapter._artifactTimestamp = () => "2026-12-27T12-00-00-000"
      adapter._artifactSuffix = () => "cccc3333"

      const first = await adapter.persistReviewPacket("a", { source: "diff", seq: 1 })
      assert.notEqual(first, null)
      assert.equal(await adapter.persistReviewPacket("a", { source: "diff", seq: 2 }), null)

      assert.deepEqual(
        JSON.parse(await fs.readFile(path.resolve(repoRoot, first), "utf8")),
        { source: "diff", seq: 1 },
      )
      const written = await fs.readdir(laneDir(repoRoot, "review-packets"))
      assert.deepEqual(written, [path.basename(first)], "the failed attempt leaves nothing behind")
    })

    it("returns an absolute path when lane state lives in another checkout", async () => {
      const root = path.join(tmpDir, "worktree-case")
      const repo = path.join(root, "repo")
      await fs.mkdir(repo, { recursive: true })
      await exec("git", ["init", "-q", "-b", "main", repo])
      await exec("git", ["-C", repo, "config", "user.email", "test@example.com"])
      await exec("git", ["-C", repo, "config", "user.name", "Test Bot"])
      await exec("git", ["-C", repo, "config", "commit.gpgsign", "false"])
      await fs.writeFile(path.join(repo, "README.md"), "base\n")
      await exec("git", ["-C", repo, "add", "-A"])
      await exec("git", ["-C", repo, "commit", "-q", "-m", "base"])
      const worktree = path.join(root, "lane-a")
      await exec("git", ["-C", repo, "worktree", "add", "-q", "-b", "lane-a", worktree])
      clearStateRootCache()

      const adapter = await createAdapter(worktree, cgraphConfig())
      const artifact = await adapter.persistAuditSummary("a", { counts: { warn: 0, hard: 0 } })

      // path.relative would answer `../repo/.btrain/...`, which resolves from
      // the wrong place and from nowhere at all once the worktree is gone.
      assert.equal(path.isAbsolute(artifact), true, `artifact path must be absolute, got ${artifact}`)
      assert.equal(artifact.startsWith(path.join(repo, ".btrain") + path.sep), true, artifact)
      assert.deepEqual(JSON.parse(await fs.readFile(artifact, "utf8")), { counts: { warn: 0, hard: 0 } })

      await exec("git", ["-C", repo, "worktree", "remove", "--force", worktree])
      assert.equal(await exists(artifact), true, "the evidence outlives the worktree it was produced in")

      // The main checkout keeps the relative form the handoff output prints.
      clearStateRootCache()
      const mainAdapter = await createAdapter(repo, cgraphConfig())
      const relative = await mainAdapter.persistAuditSummary("a", { counts: { warn: 0, hard: 0 } })
      assert.equal(path.isAbsolute(relative), false, relative)
      assert.equal(await exists(path.resolve(repo, relative)), true)
    })

    it("refuses a lane id that is not a folder name of its own", async () => {
      const { repoRoot, adapter } = await adapterFor("lane-ids")
      for (const laneId of ["a/b", "../../etc", "..", ".", "a\\b", "", "  ", "a\0b", null, undefined, 7]) {
        assert.equal(
          await adapter.persistReviewPacket(laneId, { source: "diff" }),
          null,
          `lane id ${JSON.stringify(laneId)} must be refused`,
        )
      }
      assert.equal(await exists(path.join(repoRoot, ".btrain")), false, "a refused lane id writes nothing")

      // An ordinary lane id is unaffected.
      assert.notEqual(await adapter.persistReviewPacket("a", { source: "diff" }), null)
    })

    it("reports nothing when the artifact folder cannot be written", {
      skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs a non-root POSIX user" : false,
    }, async () => {
      const { repoRoot, adapter } = await adapterFor("read-only")
      const category = path.join(repoRoot, ".btrain", "artifacts", "cgraph", "review-packets")
      await fs.mkdir(category, { recursive: true })
      await fs.chmod(category, 0o500)
      try {
        // The lane folder cannot even be created.
        assert.equal(await adapter.persistReviewPacket("a", { source: "diff" }), null)
      } finally {
        await fs.chmod(category, 0o700)
      }

      // And where the lane folder is already there but closed to writing, the
      // temporary file is the step that fails. Same answer, nothing left.
      const lane = laneDir(repoRoot, "review-packets")
      await fs.mkdir(lane, { recursive: true })
      await fs.chmod(lane, 0o500)
      try {
        assert.equal(await adapter.persistReviewPacket("a", { source: "diff" }), null)
        assert.deepEqual(await fs.readdir(lane), [], "a refused write leaves no file behind")
      } finally {
        await fs.chmod(lane, 0o700)
      }
    })

    it("reports nothing without a payload", async () => {
      const { repoRoot, adapter } = await adapterFor("no-payload")
      for (const payload of [null, undefined, 0, ""]) {
        assert.equal(await adapter.persistReviewPacket("a", payload), null)
      }
      assert.equal(await exists(path.join(repoRoot, ".btrain")), false)
    })
  })

  describe("timeout overrides", () => {
    it("resolveTimeouts accepts only positive integers a timer can hold", () => {
      const kind = "advise"
      const accepted = [[1000, 1000], ["1000", 1000], [" 1000 ", 1000], [1, 1], [2_147_483_647, 2_147_483_647]]
      for (const [raw, expected] of accepted) {
        assert.equal(resolveTimeouts({ [kind]: raw })[kind], expected, `accepts ${JSON.stringify(raw)}`)
      }
      // 2^31 ms and above overflow Node's timer, which then fires after 1 ms.
      const rejected = [0, "0", -5, "-5", 1.5, "1.5", "1e3", "0x10", "abc", "", " ", null, true, {}, [], NaN, Infinity,
        2_147_483_648, "2147483648", Number.MAX_SAFE_INTEGER, "99999999999999999999"]
      for (const raw of rejected) {
        assert.equal(resolveTimeouts({ [kind]: raw })[kind], TIMEOUTS[kind], `rejects ${String(JSON.stringify(raw) ?? raw)}`)
      }
    })

    it("resolveTimeouts keeps every default without a usable table and ignores unknown kinds", () => {
      for (const table of [undefined, null, "advise=1000", 1000]) {
        assert.deepEqual(resolveTimeouts(table), TIMEOUTS)
      }
      const resolved = resolveTimeouts({ advise: "900", bogus: "900" })
      assert.deepEqual(Object.keys(resolved).sort(), Object.keys(TIMEOUTS).sort())
      assert.equal(resolved.advise, 900)
      for (const kind of Object.keys(TIMEOUTS).filter((name) => name !== "advise")) {
        assert.equal(resolved[kind], TIMEOUTS[kind], `${kind} keeps its default`)
      }
      assert.notEqual(resolveTimeouts({}), TIMEOUTS, "callers get a copy, not the shared defaults")
    })

    // A fake kkg that answers every command, manifest included, after 600 ms:
    // longer than the 200 ms advise budget on any machine, so these cases do
    // not depend on how fast a process starts.
    let tmpDir
    let binPath
    before(async () => {
      tmpDir = await makeTmpDir()
      binPath = await writeFakeBinary(tmpDir, { stdout: JSON.stringify(fakeManifestWithCommands()), sleepMs: 600 })
    })
    after(async () => { await rmDir(tmpDir) })

    it("keeps the default budget without [cgraph.timeouts]", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { bin_path: binPath } })
      const result = await adapter.advise("lock_overlap", "a")
      assert.equal(result.timed_out, true)
    })

    it("extends a command's budget from [cgraph.timeouts], as TOML strings or numbers", async () => {
      for (const advise of ["30000", 30000]) {
        const adapter = await createAdapter(tmpDir, { cgraph: { bin_path: binPath, timeouts: { advise } } })
        const result = await adapter.advise("lock_overlap", "a")
        assert.equal(result.timed_out, false, `advise = ${JSON.stringify(advise)}`)
        assert.equal(result.ok, true)
      }
    })

    it("applies the manifest override to the startup probe", async () => {
      const adapter = await createAdapter(tmpDir, { cgraph: { bin_path: binPath, timeouts: { manifest: "100" } } })
      assert.equal(adapter, null, "a 100 ms manifest budget must reject a 600 ms manifest probe")
    })

    it("ignores invalid overrides and keeps the default", async () => {
      for (const advise of ["0", "-5", "1.5", "fast", "", true]) {
        const adapter = await createAdapter(tmpDir, { cgraph: { bin_path: binPath, timeouts: { advise, unknown_kind: "5" } } })
        const result = await adapter.advise("lock_overlap", "a")
        assert.equal(result.timed_out, true, `advise = ${JSON.stringify(advise)} must fall back to 200 ms`)
      }
    })
  })

  describe("timeout constants", () => {
    it("all timeout values are positive integers", () => {
      for (const [key, value] of Object.entries(TIMEOUTS)) {
        assert.equal(typeof value, "number", `${key} should be a number`)
        assert.ok(value > 0, `${key} should be positive`)
        assert.ok(Number.isInteger(value), `${key} should be an integer`)
      }
    })
  })
})
