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
  for (const args of [["--scope", "../"], ["--save"], ["--limit", "0"], ["--task", ""]]) {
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
