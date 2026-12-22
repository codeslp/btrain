import "../helpers/session-env.mjs"
import test from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { symlinkSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { fixture } from "./repo.mjs"
import { example } from "./examples.mjs"

const cli = fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))
function invoke(f, args, status = 0) {
  const r = spawnSync(process.execPath, [cli, "scout", "--json", ...args], {
    cwd: f.repo, env: f.env, encoding: "utf8", timeout: 5000,
  })
  assert.equal(r.status, status, r.stderr)
  return JSON.parse(status ? r.stderr : r.stdout)
}

test("current working bytes, literal phrases and duplicate locations are deterministic", t => {
  const f = fixture(t, example)
  f.write("src/delivery.js", "export function retryDelivery() {}\n// queue [paused]")
  f.write("src/untracked.js", "queue [paused]")
  const args = ["--task", '"queue [paused]"']
  const result = invoke(f, args)
  assert.deepEqual(result, invoke(f, args))
  assert.deepEqual(result.sources.map(s => [s.path, s.line]), [["src/delivery.js", 2]])
  assert.equal(invoke(f, ["--task", "retryDelivery"]).sources[0].path, "src/delivery.js")
  assert.deepEqual(invoke(f, ["--task", "noSuchSymbolHere"]).sources, [])
})

test("filters private files, symlinks, missing files and oversized inputs", t => {
  const f = fixture(t, { ...example, "large.txt": "small", "binary": "marker\0", "link": "small" })
  f.write("large.txt", "marker".repeat(360000))
  unlinkSync(join(f.repo, "link"))
  symlinkSync(".env", join(f.repo, "link"))
  unlinkSync(join(f.repo, "src/provider.js"))
  const result = invoke(f, ["--task", "marker"])
  assert.deepEqual(result.sources, [])
  assert.ok(result.gaps.length)
  assert.doesNotMatch(JSON.stringify(result), /private marker|\.env/)
})

test("refuses out-of-root, unsupported, locked and peer requests before discovery", t => {
  const f = fixture(t, example)
  for (const args of [["--scope", "../"], ["--save", "--progressive"], ["--limit", "0"], ["--task", ""]]) {
    assert.equal(invoke(f, ["--task", "delivery", ...args], 2).schemaVersion, 1)
  }
  for (const key of ["BTRAIN_LANE_LOCKED", "BTRAIN_PEER_REVIEW"]) {
    invoke({ ...f, env: { ...f.env, [key]: "1" } }, ["--task", "delivery"], 2)
  }
  invoke(f, ["--task", "delivery", "--repo", f.base], 1)
})

test("reports truncated lines and scope, with stable citations and a result cap", t => {
  const f = fixture(t, {
    "src/generated.js": "a".repeat(9000) + "needle",
    "src/a.js": "function needle() {}",
    "src/b.js": "function needle() {}",
    "src-other/file.js": "function needle() {}",
  })
  const result = invoke(f, ["--task", "needle", "--scope", "src/", "--limit", "1"])
  assert.deepEqual(result.sources.map(s => s.path), ["src/a.js"])
  assert.equal(result.counts.matches, 2)
  assert.ok(result.gaps.some(gap => gap.includes("line")))
})

test("a quoted stop word can be located in a tracked file", t => {
  const f = fixture(t, { "code.js": "export const where = true" })
  const result = invoke(f, ["--task", '"where"'])
  assert.equal(result.sources[0].path, "code.js")
})

test("auto distinguishes a whole identifier from an absent or longer name", t => {
  const f = fixture(t, { ...example, "src/also.js": "function retryDeliveryLater() {}" })
  const exact = invoke(f, ["--task", "retryDelivery"])
  assert.equal(exact.searchMode, "exact")
  assert.deepEqual(exact.sources.map(s => s.path), ["src/delivery.js", "test/delivery.test.js"])
  const miss = invoke(f, ["--task", "retryDeliveryMissing"])
  assert.deepEqual(miss.sources, [])
  assert.match(miss.gaps.join(" "), /no exact/i)
  assert.ok(miss.alternatives.length > 0)
  assert.equal(miss.coverage, "unknown")
  const forced = invoke(f, ["--mode", "exact", "--task", "retryDeliveryMissing"])
  assert.deepEqual(forced.alternatives, [])
  assert.deepEqual(forced.sources, [])
  assert.ok(invoke(f, ["--mode", "discover", "--task", "retryDeliveryMissing"]).sources.length)
  invoke(f, ["--mode", "invented", "--task", "retry"], 2)
})

test("exact mode treats punctuation literally and preserves case", t => {
  const f = fixture(t, { "src/x.js": "const ready = 'Queue [v1].*'" })
  for (const [value, count] of [["Queue [v1].*", 1], ["queue [v1].*", 0], ["Queue .*", 0]]) {
    assert.equal(invoke(f, ["--mode", "exact", "--task", value]).sources.length, count)
  }
})

test("specific tracked guidance is readable but scope never opens protected files", t => {
  const allowed = [".agents/skills/demo/SKILL.md", ".claude/skills/demo/SKILL.md",
    ".github/workflows/ci.yml", ".specify/templates/spec-template.md", ".specify/memory/constitution.md",
    "AGENTS.md", "CLAUDE.md"]
  const denied = [".agents/skills/demo/private.md", ".claude/settings.json", ".claude/collab/private.md",
    ".btrain/private.md", ".github/workflows/secrets.yml", ".specify/templates/.env",
    ".specify/templates/credentials.md", ".agents/skills/.internal/SKILL.md", "src/.env", "src/id_rsa"]
  const f = fixture(t, Object.fromEntries([...allowed, ...denied].map(name => [name, "guidanceMarker"])))
  const args = ["--task", "guidanceMarker", "--limit", "20"]
  const hits = invoke(f, args).sources.map(s => s.path).sort()
  assert.deepEqual(hits, allowed.sort())
  assert.deepEqual(invoke(f, [...args, ...denied.flatMap(path => ["--scope", path])]).sources, [])
})

test("explanations identify syntax, references and test leads without citing execution", t => {
  const f = fixture(t, { ...example, "src/use.js": "retryDelivery()", "docs/a.md": "retryDelivery" })
  const summary = invoke(f, ["--task", "retryDelivery", "--explain"])
  assert.deepEqual(new Set(summary.sources.map(s => s.basis)), new Set(["definition", "reference", "documentation", "candidate-test"]))
  assert.equal(summary.verified, false)
  assert.equal(summary.sources[0].symbol, "retryDelivery")
})

test("reads a nested directory in a linked worktree without changing the main checkout", t => {
  const f = fixture(t, example)
  const linked = join(f.base, "linked")
  f.git("worktree", "add", "--quiet", "--detach", linked)
  f.write("src/delivery.js", "mainOnly()")
  const result = invoke(f, ["--repo", join(linked, "src"), "--task", "retryDelivery"])
  assert.equal(result.sources[0].path, "src/delivery.js")
  assert.equal(invoke(f, ["--task", "mainOnly"]).sources.length, 1)
})

test("cancelled and expired scans cannot imply a complete miss", async t => {
  const { scout } = await import("../../src/context_scout/scout.mjs")
  const f = fixture(t, example)
  for (const options of [{ signal: AbortSignal.abort() }, { timeoutMs: 0 }]) {
    const result = await scout({ repo: f.repo, task: "retryDelivery", ...options })
    assert.equal(result.partial, true)
    assert.equal(result.counts.scanned, 0)
    assert.match(result.gaps.join(" "), /cancel|time/i)
    assert.doesNotMatch(result.gaps.join(" "), /no exact/i)
  }
})

test("unscanned files and incomplete results are visible at the byte limit", t => {
  const files = { "a.js": "function marker() {}", "z.js": "function marker() {}" }
  const chunk = "/*" + " ".repeat(2044) + "*/"
  for (let i = 0; i < 17; i++) files["m" + i + ".js"] = chunk.repeat(1024)
  const f = fixture(t, files)
  const result = invoke(f, ["--task", "marker", "--mode", "exact"])
  assert.ok(result.partial)
  assert.ok(result.gaps.includes("Skipped input: byte limit"))
  assert.ok(result.counts.skipped >= 2)
  assert.ok(result.counts.bytes <= result.limits.totalBytes)
  assert.equal(result.sources[0].path, "a.js")
})

test("a minified input and a deleted path cannot produce a definitive negative", t => {
  const f = fixture(t, { "min.js": "a".repeat(9000), "deleted.js": "target" })
  unlinkSync(join(f.repo, "deleted.js"))
  const result = invoke(f, ["--task", "target"])
  assert.equal(result.partial, true)
  assert.deepEqual(result.sources, [])
  assert.equal(result.counts.skipped, 1)
  assert.ok(result.gaps.includes("Skipped long lines"))
  assert.doesNotMatch(result.gaps.join(" "), /no exact/i)
  invoke(f, ["--task", "target", "--timeout-ms", "0"], 2)
})

test("binary probes count consumed bytes and reject NULs beyond the prefix", t => {
  const late = "x".repeat(8192) + "marker\0"
  const text = " ".repeat(8191) + "\nmarker"
  const f = fixture(t, { "early.bin": Buffer.alloc(65536), "late.bin": late, "text.js": text })
  const result = invoke(f, ["--task", "marker"])
  assert.deepEqual(result.sources.map(s => s.path), ["text.js"])
  assert.equal(result.counts.bytes, 8192 + late.length + text.length)
  assert.equal(result.counts.skipped, 2)
  assert.equal(result.partial, false)
})

test("a matching action outranks a generic declaration for a past-tense question", t => {
  const f = fixture(t, {
    "a.js": "function billingInvoice() {}",
    "billing/z.js": "function calculateInvoice() {}",
  })
  const r = invoke(f, ["--task", "How is a billing invoice calculated?"])
  assert.equal(r.sources[0].path, "billing/z.js")
  assert.equal(invoke(f, ["--task", "calculated", "--mode", "exact"]).sources.length, 0)
})

test("selective reads prioritize scoped paths, count omissions and never imply absence", t => {
  const f = fixture(t, {
    "src/a.js": "function refundInvoice() {}",
    "src/refund_invoice.js": "function placeholder() {}",
    "outside/refund_invoice.js": "function refundInvoice() {}",
    ".env": "refundInvoice",
  })
  const args = ["--task", "refundInvoice", "--scope", "src"]
  const limited = invoke(f, [...args, "--read-limit", "1"])
  assert.equal(limited.counts.scanned, 1)
  assert.equal(limited.counts.omitted, 1)
  assert.equal(limited.sources.length, 0)
  assert.equal(limited.partial, true)
  assert.ok(limited.gaps.some(g => /read limit/i.test(g)))
  assert.deepEqual(invoke(f, args).sources.map(h => h.path), ["src/a.js"])
  assert.equal(invoke(f, [...args, "--read-limit", "3"]).partial, false)
  invoke(f, [...args, "--read-limit", "1", "--history"], 2)
  for (const n of ["0", "1.5", "10001"]) invoke(f, [...args, "--read-limit", n], 2)
})

test("progressive JSON streams provisional lexical leads then the normal final result", t => {
  const f = fixture(t, {
    "a.js": "enqueueParcel(input)",
    "z.js": "export function enqueueParcel(input) { return input }",
  })
  const args = ["--task", "enqueueParcel"]
  const stream = extra => {
    const r = spawnSync(process.execPath, [cli, "scout", "--progressive", "--json", ...args, ...extra],
      { cwd: f.repo, env: f.env, encoding: "utf8" })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout.trim().split("\n").map(line => JSON.parse(line))
  }
  for (const extra of [[], ["--compact"]]) {
    const [preview, last, unexpected] = stream(extra)
    assert.equal(unexpected, undefined)
    assert.equal(preview.phase, "preview")
    assert.equal(preview.partial, true)
    assert.equal(preview.verified, false)
    assert.equal(preview.sources[0].path, "a.js")
    assert.equal(last.phase, "final")
    assert.equal(last.sources[0].path, "z.js")
    assert.deepEqual(last, { ...invoke(f, [...args, ...extra]), phase: "final" })
  }
  assert.deepEqual(stream(["--scope", "absent"]).map(r => r.phase), ["final"])
  invoke(f, [...args, "--progressive", "--read-limit", "1"], 2)
})

test("progressive mode never previews a related alternative, skip or invalid profile", t => {
  const f = fixture(t, { "src/parcel.js": "enqueueParcel(input)" })
  const args = ["--progressive", "--task", "enqueueParcel"]
  const gap = invoke(f, [...args.slice(0, 2), "enqueueParcelMissing"])
  assert.equal(gap.phase, "final")
  assert.equal(gap.sources.length, 0)
  assert.equal(invoke(f, [...args, "--kind", "routine"]).action, "skip")
  const invalid = spawnSync(process.execPath, [cli, "scout", "--json", ...args, "--profile", "invalid"],
    { cwd: f.repo, env: f.env, encoding: "utf8" })
  assert.equal(invalid.status, 2)
  assert.equal(invalid.stdout, "")
})
