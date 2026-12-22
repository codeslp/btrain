import "./helpers/session-env.mjs"
import { it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

it("says why formal planning is unavailable without failing the code review", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "formal-planning-error-"))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, "repo")
  await fs.mkdir(root)
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim()
  const cli = path.resolve("src/brain_train/cli.mjs")
  const env = { ...process.env, BTRAIN_AGENT: "writer", BRAIN_TRAIN_HOME: path.join(tmp, "home"), BTRAIN_NO_REVIEW_DISPATCH: "1" }
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: "utf8", env })
  const setup = (...args) => {
    const result = run(...args)
    assert.equal(result.status, 0, result.stderr)
  }
  git("init", "-q")
  git("config", "user.name", "Test")
  git("config", "user.email", "test@example.org")
  await fs.writeFile(path.join(root, "service.js"), "export const ready = true\n")
  git("add", ".")
  git("commit", "-qm", "base")
  const base = git("rev-parse", "HEAD")
  setup("init", root, "--tracked", "--core-only", "--yes", "--no-hooks", "--agents", "writer,claude")
  setup("formal", "init", "--mode", "advisory", "--apply")
  setup("handoff", "claim", "--task", "adjust formatting", "--files", "service.js", "--owner", "writer", "--reviewer", "claude")
  const review = ["review", "code", "--lane", "a", "--base", base, "--head", "HEAD"]
  assert.doesNotMatch(run(...review).stderr, /Formal planning unavailable/)

  const policy = path.join(root, ".git", "btrain-native-formal", "policy.json")
  await fs.writeFile(policy, JSON.stringify({ schemaVersion: 9, mode: "advisory" }))
  const result = run(...review)
  assert.equal(result.status, 0)
  assert.match(result.stdout, /0 hard/)
  assert.match(result.stderr, /Formal planning unavailable \(Unsupported formal policy\)\. Check the written rules before review\./)
})
