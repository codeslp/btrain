import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { fixture } from "./repo.mjs"
import { example } from "./examples.mjs"
import { guard } from "./guards.mjs"

test("packed command finds tracked implementation in an unmanaged checkout without writes", t => {
  const f = fixture(t, { ...example, "src/order.js": "function trackOrder(input) {\n  if (input.limit) return false\n}" })
  const root = fileURLToPath(new URL("../../", import.meta.url))
  const npm = (...args) => execFileSync("npm", [...args, "--ignore-scripts", "--offline", "--no-audit", "--no-fund"], {
    cwd: f.base, env: { ...f.env, npm_config_update_notifier: "false" }, encoding: "utf8", timeout: 30000,
  })
  const [{ filename }] = JSON.parse(npm("pack", root, "--json"))
  npm("install", "--prefix", f.base, join(f.base, filename))
  const cli = join(f.base, "node_modules", ".bin", "context-scout")
  const trip = guard(f)
  const run = (...args) => execFileSync(cli, ["scout", "--task", "Where is a missed delivery retried?", ...args], {
    cwd: f.repo, env: trip.env, encoding: "utf8", timeout: 5000,
  })
  const result = JSON.parse(run("--json"))
  const [preview, final] = run("--json", "--progressive").trim().split("\n").map(line => JSON.parse(line))
  assert.equal(preview.phase, "preview")
  assert.deepEqual(final, { ...result, phase: "final" })
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.persisted, false)
  assert.equal(result.sources[0].path, "src/delivery.js")
  assert.equal(result.sources[0].line, 2)
  assert.match(run(), /src\/delivery\.js:2/)
  const scoped = JSON.parse(run("--scope", "test", "--json"))
  assert.deepEqual(scoped.sources.map(hit => hit.path), ["test/delivery.test.js"])
  const explain = execFileSync(cli, ["scout", "--repo", f.repo, "--task", "retryDelivery", "--explain"], {
    cwd: f.base, env: trip.env, encoding: "utf8", timeout: 5000,
  })
  assert.match(explain, /definition · literal · retryDelivery/)
  assert.match(explain, /behavior unverified/)
  assert.match(explain, /candidate-test/)
  const parsed = JSON.parse(execFileSync(cli, ["scout", "--repo", f.repo, "--task", "trackOrder limit", "--json"], {
    cwd: f.base, env: trip.env, encoding: "utf8", timeout: 5000,
  }))
  assert.equal(parsed.sources[0].definitionLine, 1)
  assert.equal(parsed.sources[0].line, 2)
  trip.verify()
  // A controlled Git stand-in must not keep the packaged CLI alive indefinitely.
  writeFileSync(join(f.base, "git"), '#!/bin/sh\ntrap "" TERM; sleep 5\n', { mode: 0o700 })
  const partial = JSON.parse(execFileSync(cli, ["scout", "--task", "retryDelivery", "--timeout-ms", "100", "--json"], {
    cwd: f.repo, env: { ...f.env, PATH: f.base + ":" + f.env.PATH }, timeout: 3000, encoding: "utf8",
  }))
  assert.equal(partial.partial, true)
  assert.ok(partial.incomplete.includes("deadline"))
  assert.equal(partial.sources.length, 0)
})
