// A machine can change its hostname after a review check starts. A check that
// crashed must not keep its attempt reserved.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { runCheck } from "../src/brain_train/review/checkpoint.mjs"

const exec = promisify(execFile)
const checkModule = new URL("../src/brain_train/review/checkpoint.mjs", import.meta.url).href
const attempt = { attemptId: "one", requestId: "first" }

test("a crashed check can be retried in the same attempt after a hostname change", { skip: process.platform === "win32" }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "btrain-check-rename-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cwd = path.join(root, "work")
  const home = path.join(root, "home")
  await fs.mkdir(cwd)
  const git = async (...args) => (await exec("git", args, { cwd })).stdout.trim()
  await git("init", "-q")
  await fs.writeFile(path.join(cwd, "test.mjs"), "export {}\n")
  await git("add", ".")
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
  const head = await git("rev-parse", "HEAD")
  const deadline = new Date(Date.now() + 60_000).toISOString()

  // A real check process that saw a different hostname and crashed right
  // after its start event was recorded.
  const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
    import os from "node:os"
    import { syncBuiltinESMExports } from "node:module"
    os.hostname = () => "name-before-rename.example"
    syncBuiltinESMExports()
    const { runCheck } = await import(${JSON.stringify(checkModule)})
    const [cwd, home, head, deadline] = process.argv.slice(1)
    const attempt = { ...${JSON.stringify(attempt)}, deadline }
    await runCheck({ repoRoot: cwd, home, actor: "peer", argv: ["node", "--test", "test.mjs"], transaction: fn => fn({
      events: [], attempt, lane: { reviewHead: head },
      append: (type, details) => {
        process.stdout.write(JSON.stringify({ type, details: { ...attempt, ...details } }), () => process.exit(0))
        return new Promise(() => {})
      },
    }) })
  `, cwd, home, head, deadline])
  const events = [JSON.parse(stdout)]
  assert.equal(events[0].type, "review-check-started")

  const code = await runCheck({ repoRoot: cwd, home, actor: "peer", argv: ["node", "--test", "test.mjs"], transaction: fn => fn({
    events, attempt: { ...attempt, deadline }, lane: { reviewHead: head },
    append: (type, details) => events.push({ type, details: { ...attempt, ...details } }),
  }) })
  assert.equal(code, 0)
  assert.deepEqual(events.map(event => event.type), ["review-check-started", "review-check-started", "review-check-finished"])
})
