import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { fixture } from "./repo.mjs"

export const cli = fileURLToPath(new URL("../../src/context_scout/cli.mjs", import.meta.url))
export function setup(t) {
  const f = fixture(t, { "src/one.js": "function uniqueAlpha() {} // privateBody",
    "src/two.js": "function uniqueBeta() {}", "other.js": "uniqueBeta()" })
  f.run = (args, status = 0) => {
    const res = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: f.repo, env: f.env, encoding: "utf8" })
    assert.equal(res.status, status, res.stderr || res.stdout)
    assert.equal(status ? res.stdout : res.stderr, "")
    return JSON.parse(status ? res.stderr : res.stdout)
  }
  f.save = () => f.run(["scout", "--save", "--scope", "src", "--criterion", "implementation", "--task", "uniqueAlpha"])
  return f
}
