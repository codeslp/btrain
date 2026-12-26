// Spec 030 FR-007-FR-009, FR-014: every refused command is on record.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { namedNeeds } from "../src/brain_train/factory/checks.mjs"
import { findBlockers, jobRefusals, notRunBy, readRefusals } from "../src/brain_train/factory/refusals.mjs"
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
    assert.deepEqual([found.commands, found.unread], [[{ tool: "Bash", action: "uv run pytest -q" }, { tool: "Bash", action: "npx tsc" }], ""])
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

describe("blockers", { concurrency: 3 }, () => {
  const CHECKS = [["uv", "run", "pytest", "-q"], ["npx", "tsc"]]
  const answer = (id) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } })
  const job = async (t, events) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "blockers-"))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    await fs.mkdir(path.join(dir, "jobs", "j"), { recursive: true })
    await fs.writeFile(path.join(dir, "jobs", "j", "output.jsonl"), text([INIT, ...events]))
    return (await jobRefusals(dir, "j", namedNeeds("reviewer", { checks: CHECKS }))).refusals
  }
  it("are checks that the job tried and never ran, in any form", async (t) => {
    const tried = [use("a", "uv run pytest"), refusal("a"), answer("a"), use("b", ".venv/bin/pytest -q"), refusal("b"), use("c", "node -p 1"), refusal("c")]
    const { total, blocked } = await job(t, tried)
    assert.deepEqual([total, blocked], [3, [{ need: "pytest", tries: 2, example: "uv run pytest" }]])
    assert.deepEqual((await job(t, [...tried, use("d", "uv run pytest -q"), answer("d")])).blocked, [], "it ran in the end")
    assert.equal((await job(t, [...tried, use("d", "uv run pytest -q")])).blocked.length, 1, "a call without an answer did not run")
  })

  it("name the need, not the words, when a refused check was the reason", async (t) => {
    const refusals = await job(t, [use("a", "uv run pytest"), refusal("a"), use("b", "npx vercel deploy"), refusal("b")])
    const { groups } = findBlockers({ features: { one: { repo: "app" } }, jobs: { j: { failure: "denied", evidence: "Bash: uv run pytest" } }, refusals: [{ job: "j", kind: "build", feature: "one", ...refusals }] })
    assert.deepEqual(groups.map(({ need: name, effect }) => [name, effect]), [["pytest", "stopped"]])
  })

  const entry = (name, blocked, extra = {}) => ({ job: name, kind: "review", feature: "one", total: 3, commands: [{ tool: "Bash", action: "x" }], blocked, unread: "", ...extra })
  const need = (name) => ({ need: name, tries: 2, example: `${name} -q` })
  const state = {
    features: { one: { repo: "app" }, two: { repo: "web" } },
    jobs: Object.fromEntries(["r1", "r2", "b1", "w1"].map((name) => [name, { job: name, kind: name === "b1" ? "build" : "review", feature: name === "w1" ? "two" : "one", head: name, outcome: name === "b1" ? "failed" : "completed", failure: name === "b1" ? "denied" : null, evidence: name === "b1" ? "Bash: x" : null }])),
    refusals: [entry("r1", [need("pytest")]), entry("r2", []), entry("b1", [], { kind: "build", total: 1 }), entry("w1", [need("pytest")], { feature: "two", unread: "it is damaged" })],
  }
  it("are grouped by project and role, with those that stopped work first", () => {
    const { groups, minor, unread } = findBlockers(state)
    assert.deepEqual(groups.map(({ repo, role, need: what, effect, jobs, of }) => [repo, role, what, effect, jobs, of]), [["app", "builder", "x", "stopped", 1, 1], ["app", "reviewer", "pytest", "weakened", 1, 2], ["web", "reviewer", "pytest", "weakened", 1, 1]])
    assert.deepEqual([minor, unread], [5, [{ reason: "it is damaged", jobs: 1 }]])
  })
  it("know a git read or a verdict that never went through", async (t) => {
    const { blocked } = await job(t, [use("a", "btrain handoff"), answer("a"), use("b", "btrain handoff resolve --lane a"), refusal("b"), use("c", "git -C /x diff"), refusal("c"), use("d", "git diff"), answer("d")])
    assert.deepEqual(blocked.map(({ need: name }) => name), ["btrain handoff resolve"])
  })
  it("say what stopped a job only when that is known", () => {
    const one = (failure, evidence, commands, blocked = []) => {
      const { groups, minor, unclear } = findBlockers({ features: state.features, jobs: { j: { job: "j", kind: "build", failure, evidence } }, refusals: [{ job: "j", kind: "build", feature: "one", total: commands.length, commands: commands.map((action) => ({ tool: "Bash", action })), blocked, unread: "" }] })
      return [groups.map(({ need: name, effect }) => `${effect} ${name}`), minor, unclear]
    }
    assert.deepEqual(one("question", "May I run the tests?", ["uv run pytest", "uv run pytest"], [need("pytest")]), [["stopped pytest"], 0, 0])
    assert.deepEqual(one("question", "May I run `uv add x`?", ["node -p 1", "uv add x"]), [["stopped uv add x"], 0, 1])
    assert.deepEqual(one("question", "Which colour?", ["node -p 1"]), [[], 0, 1])
    assert.deepEqual(one("denied", "The commits change files outside this slice.", ["node -p 1"]), [[], 1, 0])
    assert.deepEqual(one("denied", "Bash: npx vercel deploy", ["node -p 1", "npx vercel deploy"]), [["stopped npx vercel deploy"], 0, 1])
    assert.deepEqual(one("crashed", "", ["btrain handoff resolve"], [{ ...need("btrain handoff resolve"), tries: 1 }]), [["stopped btrain handoff resolve"], 0, 0])
    assert.deepEqual(one("denied", "Bash: npx vercel deploy", ["uv run pytest", "npx vercel deploy"], [{ ...need("pytest"), tries: 1 }]), [["stopped npx vercel deploy", "weakened pytest"], 0, 0])
    assert.deepEqual(one("overtime", "", ["btrain handoff resolve"], [{ ...need("btrain handoff resolve"), tries: 1 }])[0], ["stopped btrain handoff resolve"])
    assert.deepEqual(one("network", "", ["node -p 1"]), [[], 1, 0])
  })
  it("mark the approval that they weakened", () => {
    assert.deepEqual([notRunBy(state, { feature: "one", head: "r1" }), notRunBy(state, { feature: "one", head: "r2" }), notRunBy(state, { feature: "one", head: "none" })], [["pytest"], [], []])
    const later = { ...state, jobs: { ...state.jobs, r3: { job: "r3", kind: "review", feature: "one", head: "r1", outcome: "completed", recoveredFrom: "r1" } } }
    assert.deepEqual(notRunBy(later, { feature: "one", head: "r1" }), ["pytest"], "the verdict was recovered from r1")
  })
})
