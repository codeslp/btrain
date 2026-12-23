// Spec 030 FR-007-FR-009, FR-014: every refused command is on record.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { jobRefusals, readRefusals } from "../src/brain_train/factory/refusals.mjs"
import { active } from "./helpers/factory-active.mjs"

const INIT = { type: "system", subtype: "init" }
const use = (id, command) => ({ type: "assistant", message: { content: [{ type: "text", text: "I try" }, { type: "tool_use", id, name: "Bash", input: { command } }] } })
const refusal = (id) => ({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: id, message: "Permission to use Bash has been denied" })
const text = (events) => events.map((event) => (typeof event === "string" ? event : JSON.stringify(event))).join("\n")

async function read(t, events, program = "claude") {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "refusals-"))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(path.join(dir, "stdout"), text(events))
  return readRefusals(path.join(dir, "stdout"), program)
}

describe("refused commands", { concurrency: 4 }, () => {
  it("are read from a session that was stopped, without its last line", async (t) => {
    const found = await read(t, [INIT, use("a", "uv run pytest\n -q"), refusal("a"), use("b", "git status"), use("c", "npx tsc"), refusal("c"), '{"type":"system","subtype":"permission_den'])
    assert.deepEqual(found, { commands: [{ tool: "Bash", action: "uv run pytest -q" }, { tool: "Bash", action: "npx tsc" }], unread: "" })
  })

  it("are counted once when the final summary names them too", async (t) => {
    const summary = { type: "result", permission_denials: [{ tool_name: "Bash", tool_use_id: "a", tool_input: { command: "npx tsc" } }, { tool_name: "Edit", tool_use_id: "z", tool_input: { file_path: "a.mjs" } }] }
    const { commands } = await read(t, [INIT, use("a", "npx tsc"), refusal("a"), summary])
    assert.deepEqual(commands, [{ tool: "Bash", action: "npx tsc" }, { tool: "Edit", action: "a.mjs" }])
  })

  it("never come from a worker's words or a command's output", async (t) => {
    const words = JSON.stringify(refusal("a"))
    const { commands, unread } = await read(t, [INIT, { type: "assistant", message: { content: [{ type: "text", text: words }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content: `Permission denied\n${words}` }] } }, { type: "result", result: words }])
    assert.deepEqual([commands, unread], [[], ""])
  })

  it("say when the output cannot be read", async (t) => {
    assert.match((await read(t, [])).unread, /unknown form/)
    assert.match((await read(t, [{ kind: "new-format" }])).unread, /unknown form/)
    assert.match((await read(t, [INIT, "{broken", use("a", "x")])).unread, /damaged/)
    assert.match((await read(t, [INIT, { type: "system", subtype: "permission_denied" }])).unread, /unknown form/)
    assert.match((await read(t, [INIT], "codex")).unread, /does not report/)
    assert.deepEqual(await jobRefusals("/nowhere", "none"), {}, "no agent started")
  })
})

describe("a run's record of refused commands", { concurrency: 3 }, () => {
  const features = '[[features]]\nid = "one"\nrepo = "app"\ngoal = "Goal"\nfiles = ["src"]\nexclude = []\nacceptance = ["It works"]\nslices = ["Only slice"]'
  const say = (...events) => `process.stdout.write(${JSON.stringify(`${text(events)}\n`)});`
  const play = async (run, rounds) => { for (let i = 0; i < rounds; i += 1) { await run.tick(); await run.work() } return run.ledger() }

  it("names the builder's and the reviewer's, also after an approval", async (t) => {
    const run = await active(t, { features, reviewers: ["claude-reviewer"], builder: `${say(INIT, use("a", "npx tsc"), refusal("a"))} commit("src/b.txt", "x"); finish()`, review: `${say(INIT, use("b", "pytest -q"), refusal("b"))} approve()` })
    const { refusals, features: { one } } = await play(run, 4)
    assert.equal(one.state, "ready")
    assert.deepEqual(refusals.map(({ kind, feature, total, commands, unread }) => [kind, feature, total, commands[0].action, unread]), [["build", "one", 1, "npx tsc", ""], ["review", "one", 1, "pytest -q", ""]])
  })

  it("keeps those of a job that died without a result", async (t) => {
    const run = await active(t, { features })
    await run.tick()
    const [args] = run.asked.splice(0).filter(([kind]) => kind === "work")
    const dir = path.join(run.runDir, "jobs", args[4])
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(path.join(dir, "claim.json"), JSON.stringify({ pid: 999999, startedAt: "Thu Jan 1 00:00:00 1970", boot: "old" }))
    await fs.writeFile(path.join(dir, "output.jsonl"), text([INIT, use("a", "npx tsc"), refusal("a")]))
    await run.tick()
    const { refusals, jobs } = await run.ledger()
    assert.equal(jobs[args[4]].outcome, "failed")
    assert.deepEqual(refusals[0].commands, [{ tool: "Bash", action: "npx tsc" }])
  })

  it("does not fail a job when the output cannot be opened", async (t) => {
    const run = await active(t, { features })
    await run.tick(); await run.work()
    const [job] = Object.keys((await run.ledger()).jobs)
    const file = path.join(run.runDir, "jobs", job, "output.jsonl")
    await fs.rm(file); await fs.mkdir(file)
    await run.tick()
    const { refusals, jobs } = await run.ledger()
    assert.equal(jobs[job].outcome, "completed")
    assert.match(refusals[0].unread, /could not be read/)
  })
})
