// Spec 029 FR-021, FR-026, FR-037, FR-038. Ticks and workers are real. Only the
// start of a detached worker is replaced where a test needs to control it.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { clonePaths } from "../src/brain_train/factory/clone.mjs"
import { appendEvent, readLedger } from "../src/brain_train/factory/ledger.mjs"
import { isAlive } from "../src/brain_train/factory/process.mjs"
import { readProviders, reportFailure } from "../src/brain_train/factory/providers.mjs"
import { decideFeature, pauseRun, resumeRun, stopRun } from "../src/brain_train/factory/run.mjs"
import { runTick } from "../src/brain_train/factory/tick.mjs"
import { runJob } from "../src/brain_train/factory/worker.mjs"
import { factoryRun, git } from "./helpers/factory-run.mjs"

const CLI = fileURLToPath(new URL("../src/brain_train/cli.mjs", import.meta.url))
const OWNER = { ".btrain/project.toml": '[agents.runners]\n"claude" = "claude -p"\n"codex-reviewer" = "codex -m x"\n' }
const BOTH = ["codex-reviewer", "claude-reviewer"]
const BUILD = 'commit("src/" + Date.now() + ".txt", prompt); finish()'
const SLOW = 'fs.writeFileSync("src/draft.txt", "half"); fs.appendFileSync(process.env.HOME + "/started", "x"); setInterval(() => {}, 1000)'

async function active(t, options = {}) {
  const run = await factoryRun(t, { builder: BUILD, reviewers: BOTH, files: OWNER, review: "approve()", hidden: false, ...options })
  const root = path.dirname(path.dirname(run.runDir))
  await fs.writeFile(path.join(root, "active.json"), JSON.stringify({ run: "r1" }))
  run.env = { ...run.env, HOME: root }
  const asked = []
  const launch = (_, args) => { asked.push(args) }
  const tick = (extra = {}) => runTick(root, { env: run.env, launch, free: async () => Infinity, ...extra })
  const work = async () => {
    for (const args of asked.splice(0)) if (args[0] === "work") await runJob(run.runDir, args[4], { env: run.env })
  }
  t.after(async () => { for (const pid of run.pids ?? []) try { process.kill(-pid, "SIGKILL") } catch { /* It ended. */ } })
  return { ...run, root, asked, launch, tick, work, ledger: () => readLedger(run.runDir) }
}
const until = async (test, what) => {
  for (let i = 0; i < 600; i += 1) { if (await test()) return; await new Promise((resolve) => setTimeout(resolve, 50)) }
  throw new Error(`Waited too long for ${what}.`)
}
const exists = (file) => fs.access(file).then(() => true, () => false)
/** Start a real detached worker, as launchd's tick does. */
function realWorker(run, job) {
  const worker = new URL("../src/brain_train/factory/worker.mjs", import.meta.url).href
  const child = spawn(process.execPath, ["-e", `import(${JSON.stringify(worker)}).then((m) => m.runJob(${JSON.stringify(run.runDir)}, ${JSON.stringify(job)}))`], { env: run.env, stdio: "ignore", detached: true })
  ;(run.pids ??= []).push(child.pid)
  return child
}

describe("the tick", { concurrency: 4 }, () => {
  it("takes a feature from the queue to the owner, and writes the page and the pull request text", async (t) => {
    const run = await active(t)
    const before = git(run.project, "status", "--porcelain", "--ignored")
    for (let i = 0; i < 12 && (await run.ledger()).features.one?.state !== "ready"; i += 1) { await run.tick(); await run.work() }
    const { features: { one } } = await run.ledger()
    assert.equal(one.state, "ready")
    const text = await fs.readFile(path.join(run.runDir, "features", "one", "pull-request.md"), "utf8")
    for (const part of [/^# Add the greeting/, /Write it/, /Polish it/, /node check\.mjs`: passed/, /Approved by codex-reviewer/, new RegExp(one.head)]) assert.match(text, part)
    const page = await fs.readFile(path.join(run.root, "report.md"), "utf8")
    assert.match(page, /## Ready for you\n- \*\*one\*\*/)
    assert.equal(git(run.project, "status", "--porcelain", "--ignored"), before)
    await decideFeature(run.root, { feature: "one", decision: "accepted" })
    await run.tick()
    assert.match(await fs.readFile(path.join(run.root, "report.md"), "utf8"), /1 accepted/)
  })

  it("continues by itself through detached workers", async (t) => {
    const run = await active(t)
    const env = { ...run.env, BTRAIN_FACTORY_ROOT: run.root, BTRAIN_DASHBOARD_DISABLED: "1" }
    execFileSync(process.execPath, [CLI, "factory", "tick"], { env, cwd: run.root })
    await until(async () => (await run.ledger()).features.one.state === "ready", "the feature")
    assert.equal((await fs.readFile(path.join(run.root, "workers.log"), "utf8")).trim(), "")
  })

  for (const place of ["after-job-planned", "after-start", "job-record", "after-feature-ready", "after-heartbeat"]) {
    it(`loses nothing and repeats nothing when it dies at ${place}`, async (t) => {
      const run = await active(t, { builder: `fs.appendFileSync(process.env.HOME + "/builds", "x"); ${BUILD}` })
      let died = 0
      const step = async (name) => {
        if (name === place && died < 4) { died += 1; throw Object.assign(new Error("died"), { dies: true }) }
      }
      for (let i = 0; i < 25 && (await run.ledger()).features.one.state !== "ready"; i += 1) { await run.tick({ step }).catch((error) => assert.equal(error.message, "died")); await run.work() }
      const { features, jobs } = await run.ledger()
      assert.equal(features.one.state, "ready")
      assert.ok(died > 0)
      assert.ok(Object.values(jobs).every((job) => job.outcome === "completed"), JSON.stringify(jobs))
      assert.equal(await fs.readFile(path.join(run.root, "builds"), "utf8"), "xx")
    })
  }

  it("starts one builder when several workers get the same job", async (t) => {
    const run = await active(t, { builder: SLOW })
    await run.tick()
    const job = run.asked[0][4]
    for (let i = 0; i < 4; i += 1) realWorker(run, job)
    await until(() => exists(path.join(run.root, "started")), "the builder")
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(await fs.readFile(path.join(run.root, "started"), "utf8"), "x")
    await stopRun(run.root, { waitMs: 10_000 })
  })

  it("resumes after its worker was killed, and keeps the unsaved files", async (t) => {
    const run = await active(t, { builder: `if (fs.existsSync(process.env.HOME + "/started")) { ${BUILD} } else { commit("src/first.txt", "1"); ${SLOW} }` })
    await run.tick()
    const job = run.asked.splice(0)[0][4]
    const child = realWorker(run, job)
    await until(() => exists(path.join(run.root, "started")), "the builder")
    const builder = JSON.parse(await fs.readFile(path.join(run.runDir, "jobs", job, "process.json"), "utf8"))
    process.kill(-child.pid, "SIGKILL")
    await until(async () => !await isAlive(JSON.parse(await fs.readFile(path.join(run.runDir, "jobs", job, "claim.json"), "utf8"))), "the end of the worker")
    await run.tick()
    assert.equal(await isAlive(builder), false)
    assert.equal((await run.ledger()).jobs[job].failure, "crashed")
    await run.work()
    await run.tick()
    const { features: { one } } = await run.ledger()
    assert.equal(one.state, "checking")
    const files = git(path.join(clonePaths(run.runDir, "app").features, "one"), "ls-tree", "-r", "--name-only", "HEAD")
    assert.match(files, /src\/first\.txt/)
    assert.match(files, /src\/draft\.txt/)
  })

  it("stops a builder without progress, and leaves one with progress alone", async (t) => {
    const run = await active(t, { builder: SLOW })
    await run.tick()
    const job = run.asked.splice(0)[0][4]
    realWorker(run, job)
    await until(() => exists(path.join(run.root, "started")), "the builder")
    const later = (minutes) => () => Date.now() + minutes * 60_000
    await run.tick({ now: later(1) })
    await fs.writeFile(path.join(clonePaths(run.runDir, "app").features, "one", "src", "more.txt"), "x")
    await run.tick({ now: later(19) })
    await run.tick({ now: later(30) })
    assert.equal(await exists(path.join(run.runDir, "jobs", job, "stop")), false)
    await run.tick({ now: later(41) })
    await until(() => exists(path.join(run.runDir, "jobs", job, "result.json")), "the result")
    await run.tick()
    assert.equal((await run.ledger()).jobs[job].failure, "stalled")
  })

  it("starts nothing when the charter was changed, ended or storage is low", async (t) => {
    const run = await active(t)
    assert.match((await run.tick({ free: async () => 1 })).blocked, /storage/)
    const file = path.join(run.runDir, "charter.toml")
    const text = await fs.readFile(file, "utf8")
    await fs.chmod(file, 0o600)
    await fs.writeFile(file, text.replace("workers", "Workers") + "\n")
    const beat = await run.tick()
    assert.match(beat.blocked, /charter/)
    assert.match(beat.errors[0], /was changed/)
    await fs.writeFile(file, text)
    await run.tick({ now: () => Date.now() + 6 * 86_400_000 })
    assert.equal((await run.ledger()).status, "ended")
    assert.deepEqual(run.asked, [])
  })

  it("survives a damaged result and records provider news", async (t) => {
    const run = await active(t, { builder: 'console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "api_error", api_error_status: 429, result: "Claude usage limit reached" })); process.exit(1)' })
    await run.tick()
    await run.work()
    const beat = await run.tick()
    assert.match(beat.waits.one, /claude is out/)
    assert.equal((await run.ledger()).features.one.retries, 0)
    assert.equal((await readProviders(run.root)).providers.claude.reason, "quota")
    // Its check is due after an hour. One is started, and only one.
    const later = () => Date.now() + 61 * 60_000
    await run.tick({ now: later })
    await run.tick({ now: later })
    assert.deepEqual(run.asked.map((args) => args[0]), ["probe"])

    const other = await active(t)
    await other.tick()
    const job = other.asked.splice(0)[0][4]
    await fs.mkdir(path.join(other.runDir, "jobs", job), { recursive: true })
    await fs.writeFile(path.join(other.runDir, "jobs", job, "result.json"), JSON.stringify({ event: { type: "nonsense", job } }))
    await other.tick()
    assert.match((await other.ledger()).jobs[job].evidence, /refused/)
  })

  it("checks a provider with the real command and reopens it", async (t) => {
    const run = await active(t, { builder: 'console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, terminal_reason: "completed", result: "OK" }))' })
    await reportFailure(run.root, { provider: "claude", reason: "quota" }, { now: Date.now() - 2 * 3_600_000 })
    await run.tick()
    await pauseRun(run.root, "Only the check matters here")
    execFileSync(process.execPath, [CLI, "factory", ...run.asked.find((args) => args[0] === "probe")], { env: { ...run.env, BTRAIN_FACTORY_ROOT: run.root }, cwd: run.root })
    assert.equal((await readProviders(run.root)).providers.claude, undefined)
  })
})

describe("the owner's controls", { concurrency: 3 }, () => {
  it("pauses, resumes and stops, and keeps unsaved work", async (t) => {
    const run = await active(t, { builder: SLOW })
    await pauseRun(run.root, "Paused")
    await run.tick()
    assert.deepEqual(run.asked, [])
    await resumeRun(run.root)
    await run.tick()
    const job = run.asked.splice(0)[0][4]
    realWorker(run, job)
    await until(() => exists(path.join(run.root, "started")), "the builder")
    const builder = JSON.parse(await fs.readFile(path.join(run.runDir, "jobs", job, "process.json"), "utf8"))
    const other = spawn("sleep", ["30"])
    const { saved } = await stopRun(run.root)
    assert.equal(await isAlive(builder), false)
    assert.equal(other.exitCode, null, "it stops only its own programs")
    other.kill()
    assert.match(await fs.readFile(saved[0], "utf8"), /draft\.txt/)
    const state = await run.ledger()
    assert.deepEqual([state.status, Object.values(state.jobs).every((entry) => entry.endedAt)], ["ended", true])
    await run.tick()
    assert.deepEqual(run.asked, [])
  })

  it("stops a run whose worker never started", async (t) => {
    const run = await active(t)
    await run.tick()
    await stopRun(run.root, { waitMs: 1000 })
    await assert.rejects(run.work(), /not waiting to run/)
    assert.equal(await exists(path.join(run.runDir, "jobs", Object.keys((await run.ledger()).jobs)[0], "result.json")), false)
  })

  it("lets no agent start a run or decide", async (t) => {
    const run = await active(t)
    for (const args of [["start", "--charter", "x"], ["decide", "one", "--accept"], ["resume"]]) {
      assert.throws(() => execFileSync(process.execPath, [CLI, "factory", ...args], { env: { ...run.env, BTRAIN_FACTORY_ROOT: run.root }, stdio: "pipe" }), /Only the owner/)
    }
  })
})
