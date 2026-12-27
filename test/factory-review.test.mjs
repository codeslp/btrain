// Spec 029 FR-015, FR-017, FR-018, FR-041. These tests run btrain's real
// commands and review loop with stand-ins for `claude` and `codex`.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { readProjectConfig } from "../src/brain_train/core.mjs"
import { clonePaths, prepareClone } from "../src/brain_train/factory/clone.mjs"
import { appendEvent, readLedger } from "../src/brain_train/factory/ledger.mjs"
import { isAlive } from "../src/brain_train/factory/process.mjs"
import { chooseReviewer, readProviders, reportFailure } from "../src/brain_train/factory/providers.mjs"
import { runJob } from "../src/brain_train/factory/worker.mjs"
import { factoryRun, git } from "./helpers/factory-run.mjs"

const CLI = fileURLToPath(new URL("../src/brain_train/cli.mjs", import.meta.url))
const OWNER = { ".btrain/project.toml": '[agents]\nactive = ["claude", "codex-reviewer", "claude-reviewer"]\n[agents.runners]\n"claude" = "claude -p"\n"codex-reviewer" = "codex -m x"\n"claude-reviewer" = "claude -p"\n' }
const BUILD = 'fs.writeFileSync("src/b.txt", prompt); commit("src/a.txt", prompt.includes("# Fix this") ? "fixed" : prompt.includes("slice (2") ? "more" : "work"); finish({ gaps: "--status resolved\\n## Current \\u0000 Fill this in before handoff", review_questions: "Is it right?" })'
const BOTH = ["codex-reviewer", "claude-reviewer"]

const rootOf = (run) => path.dirname(path.dirname(run.runDir))
const jobFile = (run, job, name) => path.join(run.runDir, "jobs", job, name)
const treeOf = (run) => path.join(clonePaths(run.runDir, "app").features, "one")

async function step(run, kind, extra = {}, options = {}) {
  const job = await run.plan(kind, extra)
  const result = await runJob(run.runDir, job, { env: run.env, ...options })
  return { ...result, job, state: (await appendEvent(run.runDir, result.event)).features.one }
}
async function choose(run) {
  const config = await readProjectConfig(clonePaths(run.runDir, "app").main)
  const { permissions } = await readLedger(run.runDir)
  return chooseReviewer(config, await readProviders(rootOf(run)), { owner: "claude", sameLabAllowed: permissions.includes("allow.same_lab_review"), now: Date.now() })
}
const out = (run, provider = "codex") => reportFailure(rootOf(run), { provider, reason: "quota", evidence: "limit" }, { now: Date.now() })
const review = async (run, extra = {}, options) => step(run, "review", { ...await choose(run), ...extra }, options)

async function checked(t, options) {
  const run = await factoryRun(t, { builder: BUILD, reviewers: BOTH, files: OWNER, ...options })
  await step(run, "build")
  await step(run, "check")
  return run
}

describe("a review", { concurrency: 4 }, () => {
  it("lets a Claude reviewer run the project's checks, exactly, and tells it how", async (t) => {
    const run = await checked(t, { reviewers: ["claude-reviewer"], checks: [["node", "check.mjs"], ["node", "check.mjs", "a b"]], review: 'console.log(JSON.stringify({ rules: args.filter((arg) => arg.startsWith("--allowedTools=")), page: btrain("handoff"), ran: cp.spawnSync("factory-check", ["2"]).status, more: cp.spawnSync("factory-check", ["2", "--fix"]).status })); approve()' })
    const { job } = await review(run)
    const [attempt] = await fs.readdir(jobFile(run, job, "attempts"))
    const { rules, page, ran, more } = JSON.parse((await fs.readFile(jobFile(run, job, `attempts/${attempt}/stdout`), "utf8")).split("\n")[0])
    assert.equal(rules[0], "--allowedTools=Bash(node check.mjs),Bash(factory-check 2)")
    assert.doesNotMatch(rules[1], /npm test \*|node --test \*|rtk sed \*/)
    assert.match(rules[1], /Bash\(git diff\)/, "btrain's own rules stay")
    assert.ok(!rules.join().includes("npm run lint"), "the builder's commands stay with the builder")
    assert.match(page, /You may run the project's checks[^\n]*node check\.mjs ; factory-check 2/)
    assert.deepEqual([ran, more], [0, 2])
  })

  it("keeps an approval, and holds the provider, when the review used paid extra usage", async (t) => {
    const run = await checked(t, { reviewers: ["claude-reviewer"], review: 'console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } })); approve()' })
    const { event, providers } = await review(run)
    assert.equal(event.decision, "approved")
    assert.deepEqual(providers.map(({ provider, reason }) => [provider, reason]), [["claude", "billing"]])
  })

  it("goes to another lab first, and its approval starts the next slice", async (t) => {
    const run = await checked(t, { review: "require('fs').writeFileSync(process.env.HOME + '/seen', btrain('handoff') + JSON.stringify(process.env)); approve()" })
    const home = path.join(run.root, "home")
    await fs.mkdir(home)
    run.env = { ...run.env, HOME: home, OPENAI_API_KEY: "sk-secret" }
    const before = git(run.project, "status", "--porcelain", "--ignored")
    const { event, state, providers } = await review(run)
    const { reviewer, tier, decision, head } = event
    assert.deepEqual({ reviewer, tier, decision, head }, { reviewer: "codex-reviewer", tier: "other-lab", decision: "approved", head: git(treeOf(run), "rev-parse", "HEAD") })
    assert.deepEqual([state.state, state.slice, providers], ["building", 2, []])
    const ledger = await readLedger(run.runDir)
    assert.deepEqual([ledger.debt, ledger.permissionsUsed], [[], []])
    const seen = await fs.readFile(path.join(home, "seen"), "utf8")
    assert.match(seen, new RegExp(`btrain ran: node check\\.mjs on ${head}\\. Exit 0`))
    assert.doesNotMatch(seen, /secret-scenario|sk-secret/)
    assert.equal(git(run.project, "status", "--porcelain", "--ignored"), before)
    assert.deepEqual(await fs.readdir(home), ["seen"], "nothing is written to the owner's btrain home")

    await step(run, "build")
    await step(run, "check")
    assert.equal((await review(run)).state.state, "finishing")
  })

  it("starts a same-lab review at once when every other lab is out, and records why", async (t) => {
    const run = await checked(t, { review: "approve()" })
    await out(run)
    const started = Date.now()
    const { event, reason } = await review(run)
    assert.deepEqual([event.reviewer, event.tier, event.decision, reason], ["claude-reviewer", "same-lab", "approved", "known-outage"])
    assert.ok(Date.now() - started < 60_000)
    const { debt, permissionsUsed } = await readLedger(run.runDir)
    assert.deepEqual(debt.map(({ reviewer, paidBy }) => [reviewer, paidBy]), [["claude-reviewer", null]])
    assert.deepEqual(permissionsUsed.map(({ action, charterKey }) => [action, charterKey]), [["same-lab-review", "allow.same_lab_review"]])
  })

  it("returns the requested changes to the builder and reviews the fix on the same lane", async (t) => {
    const run = await checked(t, { review: 'if (btrain("handoff").includes("on " + git("rev-parse", "HEAD")) && fs.readFileSync("src/a.txt", "utf8") === "fixed") approve(); else askChanges("Say hello first")' })
    const first = await review(run)
    assert.deepEqual([first.event.decision, first.state.state], ["changes-requested", "fixing"])
    assert.match(first.feedback, /Say hello first/)
    await step(run, "fix")
    await step(run, "check")
    const second = await review(run)
    assert.deepEqual([second.event.decision, second.event.lane], ["approved", first.event.lane])
  })

  it("asks for a decision by severity, and gives the reviewer the reason of a fix that changed nothing", async (t) => {
    const builder = 'if (prompt.includes("# Fix this")) finish({ summary: "The greeting is right already" }); else { commit("src/a.txt", "work"); finish() }'
    const run = await checked(t, { builder, review: 'const page = btrain("handoff"); if (page.includes("The greeting is right already") && page.includes("medium severity or above")) approve(); else askChanges("[medium] Say hello first")' })
    const first = await review(run)
    assert.equal(first.event.decision, "changes-requested")
    const fixed = await step(run, "fix")
    assert.deepEqual([fixed.event.unchanged, fixed.state.state, fixed.event.head], [true, "reviewing", first.event.head])
    const second = await review(run, { attempt: 2 })
    assert.deepEqual([second.event.decision, second.event.lane], ["approved", first.event.lane], JSON.stringify(second.event))
  })

  it("asks the owner after a same-lab reviewer refused twice", async (t) => {
    const run = await checked(t, { review: "askChanges()", builder: 'commit("src/a.txt", String(Math.random())); finish()' })
    await out(run)
    for (const _ of [1, 2]) {
      assert.equal((await review(run)).event.decision, "changes-requested")
      await step(run, "fix")
      await step(run, "check")
    }
    const { event, question, state } = await review(run)
    assert.deepEqual([event.failure, state.retries], ["question", 0])
    assert.ok(question.question && question.tried && question.suggestedDefault)
    // The owner continues, and another lab is back.
    const codex = path.join(run.bin, "codex")
    await fs.writeFile(codex, (await fs.readFile(codex, "utf8")).replace("askChanges()\n", "approve()\n"))
    const next = await step(run, "review", { reviewer: "codex-reviewer", tier: "other-lab", unavailable: ["claude-reviewer"], attempt: 2 })
    assert.equal(next.event.decision, "approved", JSON.stringify(next.event))
  })

  it("reports a limit that the reviewer hits, without using a retry", async (t) => {
    const run = await checked(t, { review: 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "You\\u2019ve hit your usage limit." } })); process.exit(1)' })
    const { event, providers, state } = await review(run)
    assert.deepEqual([event.failure, state.retries, state.state], ["quota", 0, "reviewing"])
    assert.deepEqual(providers.map(({ provider, reason }) => [provider, reason]), [["codex", "quota"]])
    await reportFailure(rootOf(run), providers[0], { now: Date.now() })
    assert.equal((await choose(run)).reviewer, "claude-reviewer")
  })

  const LIMIT = 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "You\u2019ve hit your usage limit." } })); process.exit(1)'

  it("moves to the same lab after a limit, and back to the first reviewer when it returns", async (t) => {
    const run = await checked(t, { review: `if (me === "codex-reviewer") { ${LIMIT} } else { console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "api_error", result: "API Error: Connection error." })); process.exit(1) }` })
    const plain = await choose(run)
    assert.equal((await review(run)).event.failure, "quota")
    await out(run)
    assert.equal((await review(run, { attempt: 2 })).event.failure, "connection")
    const codex = path.join(run.bin, "codex")
    await fs.writeFile(codex, (await fs.readFile(codex, "utf8")).replace("if (me ===", "approve(); if (false && me ==="))
    const { event } = await step(run, "review", { ...plain, attempt: 3 })
    assert.deepEqual([event.reviewer, event.decision], ["codex-reviewer", "approved"])
  })

  it("asks the same reviewer again after a crash, and is not blocked by its files", async (t) => {
    const run = await checked(t, { review: 'const mark = process.env.HOME + "/mark"; if (fs.existsSync(mark)) approve(); else { btrain("handoff"); fs.writeFileSync(mark, ""); fs.writeFileSync("coverage.txt", "x"); process.exit(1) }' })
    run.env = { ...run.env, HOME: run.root }
    const first = await review(run)
    assert.equal(first.event.failure, "crashed")
    const { event, job } = await review(run, { attempt: 2 })
    assert.equal(event.decision, "approved", JSON.stringify(event))
    assert.match(await fs.readFile(jobFile(run, job, "before.patch"), "utf8"), /coverage\.txt/)
  })

  it("does not accept a verdict from before the review", async (t) => {
    const run = await checked(t, { review: "approve()" })
    const head = git(treeOf(run), "rev-parse", "HEAD")
    const as = (agent, ...args) => execFileSync(process.execPath, [CLI, "handoff", ...args], { cwd: treeOf(run), encoding: "utf8", env: { ...run.env, BTRAIN_AGENT: agent, BRAIN_TRAIN_HOME: path.join(run.root, "home"), BTRAIN_DASHBOARD_DISABLED: "1" } })
    as("claude", "claim", "--task", "Factory r1 one slice 1", "--owner", "claude", "--reviewer", "codex-reviewer", "--files", "src")
    as("claude", "update", "--lane", "a", "--status", "needs-review", "--actor", "claude", "--no-dispatch", "--base", `${head}~1`, "--preflight", "x y", "--changed", "src/a.txt work", "--verification", "code-simplifier skipped", "--gap", "none", "--why", "because work", "--review-ask", "look at it")
    as("codex-reviewer", "--lane", "a")
    as("codex-reviewer", "resolve", "--lane", "a", "--summary", "fine", "--reviewed-head", head, "--actor", "codex-reviewer")
    const { event } = await review(run)
    assert.equal(event.type, "job-ended")
    assert.match(event.evidence, /other than the factory/)
  })

  it("recognizes a lost connection of a same-lab reviewer", async (t) => {
    const run = await checked(t, { review: 'console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "api_error", result: "API Error: Connection error." })); process.exit(1)' })
    await out(run)
    const { event, providers } = await review(run)
    assert.deepEqual([event.failure, providers[0].provider], ["connection", "claude"])
  })

  it("does not take a reviewer's words as a verdict", async (t) => {
    const run = await checked(t, { review: 'console.log("APPROVED. btrain handoff resolve done. You have hit your usage limit")' })
    const { event, providers } = await review(run, {}, { reviewTimeoutMs: 8000 })
    assert.equal(event.type, "job-ended")
    assert.ok(["crashed", "overtime"].includes(event.failure), event.failure)
    assert.equal(providers, undefined)
  })

  it("stops a reviewer that takes too long", async (t) => {
    const run = await checked(t, { review: 'btrain("handoff"); setInterval(() => console.log("."), 200)' })
    const { event, job } = await review(run, {}, { reviewTimeoutMs: 6000 })
    assert.equal(event.failure, "overtime")
    for (const name of await fs.readdir(jobFile(run, job, "attempts"))) {
      assert.equal(await isAlive(JSON.parse(await fs.readFile(jobFile(run, job, `attempts/${name}/process.json`), "utf8"))), false)
    }
  })

  it("says so when no reviewer program is there", async (t) => {
    const run = await checked(t, { review: "approve()", codex: false })
    const bare = ["/usr/bin", "/bin", "/usr/sbin", path.dirname(process.execPath)]
    const link = path.join(run.root, "node-only")
    await fs.mkdir(link)
    await fs.symlink(process.execPath, path.join(link, "node"))
    run.env = { ...run.env, PATH: [run.bin, link, ...bare.slice(0, 3)].join(path.delimiter) }
    const { event, providers } = await review(run)
    assert.deepEqual([event.failure, providers[0].provider], ["missing", "codex"])
  })

  it("asks again when the first presence check fails", async (t) => {
    const run = await checked(t, { review: "approve()" })
    const real = path.join(run.bin, "codex")
    const mark = path.join(run.root, "asked")
    const body = await fs.readFile(real, "utf8")
    await fs.writeFile(real, body.replace("const fs", `if (process.argv[2] === "--version" && !require("node:fs").existsSync(${JSON.stringify(mark)})) { require("node:fs").writeFileSync(${JSON.stringify(mark)}, ""); process.exit(3) }\nconst fs`))
    assert.equal((await review(run)).event.decision, "approved")
    await fs.access(mark)
  })
})

describe("a review that was cut off", { concurrency: 4 }, () => {
  // Kill a real wrapper, then let the next job continue.
  async function killedAt(run, condition) {
    const job = await run.plan("review", await choose(run))
    const worker = new URL("../src/brain_train/factory/worker.mjs", import.meta.url).href
    const child = spawn(process.execPath, ["-e", `import(${JSON.stringify(worker)}).then((m) => m.runJob(${JSON.stringify(run.runDir)}, ${JSON.stringify(job)}))`], { env: run.env, stdio: "ignore", detached: true })
    for (let i = 0; i < 600 && !await condition(job); i += 1) await new Promise((resolve) => setTimeout(resolve, 50))
    process.kill(-child.pid, "SIGKILL")
    await appendEvent(run.runDir, { type: "job-ended", job, outcome: "failed", failure: "crashed" })
    return job
  }
  const exists = (file) => fs.access(file).then(() => true, () => false)

  it("continues after the wrapper died while the reviewer worked", async (t) => {
    const run = await checked(t, { review: `const mark = ${JSON.stringify("MARK")}.replace("MARK", process.env.HOME + "/first")
if (!fs.existsSync(mark)) { btrain("handoff"); fs.writeFileSync(mark, ""); setInterval(() => {}, 1000) } else approve()` })
    run.env = { ...run.env, HOME: run.root }
    const dead = await killedAt(run, () => exists(path.join(run.root, "first")))
    const { event } = await review(run, { attempt: 2 })
    assert.equal(event.decision, "approved", JSON.stringify(event))
    const [name] = await fs.readdir(jobFile(run, dead, "attempts"))
    assert.equal(await isAlive(JSON.parse(await fs.readFile(jobFile(run, dead, `attempts/${name}/process.json`), "utf8"))), false)
  })

  it("uses a verdict that was already recorded", async (t) => {
    const run = await checked(t, { review: "fs.appendFileSync(process.env.HOME + '/count', 'x'); approve()" })
    run.env = { ...run.env, HOME: run.root }
    const job = await run.plan("review", await choose(run))
    await runJob(run.runDir, job, { env: run.env })
    await appendEvent(run.runDir, { type: "job-ended", job, outcome: "failed", failure: "crashed" })
    // The next job was planned for someone else.
    await out(run)
    const { event } = await review(run, { attempt: 2 })
    assert.deepEqual([event.decision, event.reviewer, event.recoveredFrom], ["approved", "codex-reviewer", job])
    assert.equal(await fs.readFile(path.join(run.root, "count"), "utf8"), "x")
  })
})

describe("the rules around a review", { concurrency: 4 }, () => {
  it("refuses a reviewer that cannot record a verdict", async (t) => {
    const run = await factoryRun(t)
    const repo = { ...run.charter.repos.app, reviewers: ["cursor-reviewer"] }
    await fs.mkdir(path.join(run.project, ".btrain"))
    await fs.writeFile(path.join(run.project, ".btrain", "project.toml"), '[agents.runners]\n"cursor-reviewer" = "agent -p"\n')
    await assert.rejects(prepareClone(path.join(path.dirname(run.runDir), "r2"), "app", repo), /cannot record a verdict/)
  })

  it("starts without lanes and locks that the project keeps in git", async (t) => {
    const state = { "locks.json": "{}", "events/a.jsonl": "x" }
    const run = await factoryRun(t, { files: { ...OWNER, ".claude/collab/HANDOFF_A.md": "old", ".claude/collab/NOTES.md": "kept", ...Object.fromEntries(Object.entries(state).map(([name, body]) => [`.btrain/${name}`, body])) } })
    const { main } = clonePaths(run.runDir, "app")
    assert.deepEqual(await fs.readdir(path.join(main, ".btrain")), ["project.toml"])
    assert.deepEqual(await fs.readdir(path.join(main, ".claude", "collab")), ["NOTES.md"])
  })

  it("does not call an empty commit finished work", async (t) => {
    const run = await factoryRun(t, { builder: 'git("commit", "-q", "--allow-empty", "-m", "nothing"); finish()' })
    const { event } = await step(run, "build")
    assert.equal(event.outcome, "failed")
    assert.match(event.evidence, /change no files/)
  })

  it("tells builders and other agents who is out", async (t) => {
    const run = await factoryRun(t, { reviewers: BOTH, files: OWNER, builder: "fs.writeFileSync(process.env.HOME + '/prompt', prompt); finish()" })
    run.env = { ...run.env, HOME: run.root }
    await out(run)
    await step(run, "build")
    assert.match(await fs.readFile(path.join(run.root, "prompt"), "utf8"), /codex \(codex-reviewer\) is out: usage limit reached/)

    const handoff = () => execFileSync(process.execPath, [CLI, "handoff"], {
      cwd: clonePaths(run.runDir, "app").main, encoding: "utf8", env: { ...run.env, BRAIN_TRAIN_HOME: path.join(run.root, "home"), BTRAIN_FACTORY_ROOT: rootOf(run), BTRAIN_DASHBOARD_DISABLED: "1" },
    })
    assert.match(handoff(), /model providers:\n {2}codex \(codex-reviewer\) is out/)
    await fs.writeFile(path.join(rootOf(run), "providers.json"), "{")
    assert.doesNotMatch(handoff(), /model providers/)
  })
})
