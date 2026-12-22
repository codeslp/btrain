import "./helpers/session-env.mjs"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import { it } from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { SESSION_VARIABLES } from "./helpers/session-env.mjs"

const root = fileURLToPath(new URL("..", import.meta.url))

it("clears the same variables as npm test", async () => {
  const { scripts } = JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf8"))
  const cleared = [...scripts.test.matchAll(/-u (\S+)/g)].map((match) => match[1])
  assert.deepEqual([...SESSION_VARIABLES].sort(), cleared.sort())
})

it("lets a dispatched reviewer run a test file directly", async () => {
  const env = { ...process.env, ...Object.fromEntries(SESSION_VARIABLES.map((name) => [name, "1"])),
    BTRAIN_AGENT: "claude-reviewer", BTRAIN_LANE: "f", BTRAIN_REPO: root,
    BTRAIN_PEER_REVIEW_ROUND: '{"updated":"u","id":"i","nonce":"n"}' }
  delete env.NODE_TEST_CONTEXT
  const { stdout } = await promisify(execFile)(process.execPath, ["--test", "--test-reporter=tap", "test/review-activity.test.mjs"], { cwd: root, env })
  assert.match(stdout, /^# pass [1-9]/m)
  assert.match(stdout, /^# fail 0$/m)
})
