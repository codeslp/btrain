// Spec 029, the rehearsal checks in the plan that need no real provider.
// Checks 2, 3 and 7 are in factory-tick.test.mjs. Checks 1 and 12 use real
// runners and are recorded in docs/factory-mode.md.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { clonePaths } from "../src/brain_train/factory/clone.mjs"
import { isCombining, readCombined, runCombined } from "../src/brain_train/factory/combined.mjs"
import { hiddenPath } from "../src/brain_train/factory/hidden.mjs"
import { isLoaded, labelFor, removeEntry, removeRunEntries } from "../src/brain_train/factory/launchd.mjs"
import { isAlive, processIdentity } from "../src/brain_train/factory/process.mjs"
import { readProviders, reportSuccess } from "../src/brain_train/factory/providers.mjs"
import { recoverRun, scheduleRun } from "../src/brain_train/factory/run.mjs"
import { active, BUILD } from "./helpers/factory-active.mjs"
import { git } from "./helpers/factory-run.mjs"

const HOUR = 3_600_000
const later = (ms) => () => Date.now() + ms
const feature = (id, extra = "") => `[[features]]
id = "${id}"
repo = "app"
goal = "Goal ${id}"
files = ["src/${id}"]
exclude = []
acceptance = ["It works"]
slices = ["Only slice"]
${extra}`
const OWN = 'const mine = "src/" + /src\\/(\\w+)/.exec(prompt)[1];'
const apiError = (result, status) => `console.log(JSON.stringify({ type: "result", is_error: true, terminal_reason: "api_error", api_error_status: ${status}, result: ${JSON.stringify(result)} })); process.exit(1)`
async function finish(run, rounds = 14) {
  for (let i = 0; i < rounds; i += 1) { await run.tick(); await run.work() }
  return run.ledger()
}
const chicago = (ms, options) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", ...options }).format(ms)

describe("rehearsal", { concurrency: 4 }, () => {
  const reset = Math.ceil((Date.now() + 3 * 24 * HOUR) / HOUR) * HOUR
  const soon = Math.ceil((Date.now() + 2 * HOUR) / HOUR) * HOUR
  const at = (ms) => chicago(ms, { hour: "numeric" }).replace(" ", "").toLowerCase()
  for (const [name, message, expected] of [
    ["weekly limit with a date", `You've hit your weekly limit · resets ${chicago(reset, { month: "short", day: "numeric" })} at ${at(reset)} (America/Chicago)`, reset],
    ["weekly limit with a time", `You've hit your weekly limit · resets ${at(soon)} (America/Chicago)`, soon],
    ["session limit", `You've hit your session limit · resets ${at(soon)} (America/Chicago)`, soon],
  ]) {
    it(`4: starts nothing before a ${name} ends, then continues`, async (t) => {
      const run = await active(t, { builder: `if (!fs.existsSync(process.env.HOME + "/hit")) { fs.writeFileSync(process.env.HOME + "/hit", ""); ${apiError(message, 429)} } else { ${BUILD} }` })
      await run.tick()
      await run.work()
      await run.tick()
      const { providers: { claude } } = await readProviders(run.root)
      assert.equal(claude.resetAt, expected)
      assert.ok(claude.nextCheckAt <= Date.now() + HOUR)
      for (const ms of [5 * 60_000, HOUR / 2]) await run.tick({ now: later(ms) })
      assert.deepEqual(run.asked, [])
      await reportSuccess(run.root, "claude", { now: Date.now(), startedAt: Date.now() })
      const { features: { one }, jobs } = await finish(run)
      assert.equal(one.state, "ready")
      assert.equal(Object.values(jobs).filter((job) => job.outcome === "failed").length, 1)
    })
  }

  it("5: tests a lost connection with one request, not with every job", async (t) => {
    const run = await active(t, { features: ["one", "two", "three"].map((id) => feature(id)).join("\n"), builder: apiError("API Error: Unable to connect to API: certificate has expired", null) })
    await run.tick()
    assert.equal(run.asked.length, 2)
    await run.work()
    await run.tick()
    assert.equal((await readProviders(run.root)).providers.claude.reason, "connection")
    assert.deepEqual(run.asked, [])
    await run.tick({ now: later(2 * 60_000) })
    await run.tick({ now: later(3 * 60_000) })
    assert.deepEqual(run.asked.map((args) => args[0]), ["probe"])
    assert.ok(Object.values((await run.ledger()).features).every((entry) => entry.retries === 0))
  })

  it("6: reviews with the same lab in the same pass when the others are out, and lists the debt", async (t) => {
    const limit = 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "You\\u2019ve hit your usage limit." } })); process.exit(1)'
    const run = await active(t, { features: feature("one"), builder: `${OWN} commit(mine + "/a.txt", "x"); finish()`, review: `if (me === "codex-reviewer") { ${limit} } else approve()` })
    const { features: { one }, debt } = await finish(run, 6)
    assert.equal(one.state, "ready")
    assert.equal(debt.length, 1)
    assert.match(await fs.readFile(path.join(run.root, "report.md"), "utf8"), /Not yet checked by another lab[\s\S]*Approved only by the builder's own lab\n- one/)
    const text = await fs.readFile(path.join(run.runDir, "features", "one", "pull-request.md"), "utf8")
    assert.match(text, /Same lab as the builder/)
    // Codex returns and approves the exact commit.
    const codex = path.join(run.bin, "codex")
    await fs.writeFile(codex, (await fs.readFile(codex, "utf8")).replace('if (me === "codex-reviewer")', "if (false)"))
    await reportSuccess(run.root, "codex", { now: Date.now(), startedAt: Date.now() })
    const after = await finish(run, 3)
    assert.equal(after.debt[0].paidBy, "codex-reviewer", JSON.stringify(after.jobs))
    assert.deepEqual((await fs.readdir(path.join(run.runDir, "clones"))), ["app"])
  })

  it("repairs work in which another lab later finds a problem", async (t) => {
    const limit = 'console.log(JSON.stringify({ type: "turn.failed", error: { message: "You\\u2019ve hit your usage limit." } })); process.exit(1)'
    const run = await active(t, { features: feature("one"), builder: `fs.appendFileSync(process.env.HOME + "/prompts", prompt); ${OWN} commit(mine + "/a.txt", prompt.includes("It leaks") ? "sealed" : "x"); finish()`,
      review: `const home = process.env.HOME; if (me === "codex-reviewer" && !fs.existsSync(home + "/back")) { ${limit} } else if (me === "codex-reviewer" && git("show", "HEAD:src/one/a.txt") !== "sealed") askChanges("It leaks. FOUND[minor] Old docs | README is stale | update it | README.md"); else approve()` })
    await finish(run, 6)
    await fs.writeFile(path.join(run.root, "back"), "")
    await reportSuccess(run.root, "codex", { now: Date.now(), startedAt: Date.now() })
    const { features: { one }, debt, problems } = await finish(run, 8)
    assert.deepEqual(problems.map(({ title }) => title), ["Old docs"])
    assert.deepEqual([one.state, debt[0].finding.split(".")[0], one.verdict.reviewer], ["ready", "It leaks", "codex-reviewer"])
  })

  it("8: parks a feature that needs a refused command while another one finishes", async (t) => {
    const run = await active(t, { features: feature("one") + feature("two"), builder: `${OWN} if (mine === "src/one") { finish({}, { permission_denials: [{ tool_name: "Bash", tool_input: { command: "npx vercel deploy" } }] }); process.exit(0) } commit(mine + "/a.txt", "x"); finish()` })
    const { features, refused } = await finish(run, 8)
    assert.deepEqual([features.one.state, features.one.parked.reason, features.two.state], ["parked", "denied", "ready"])
    assert.ok(refused.length)
    assert.match(await fs.readFile(path.join(run.root, "report.md"), "utf8"), /What blocked the agents\n- \*\*app builder\*\* was not able to run `npx vercel deploy` in \d of \d jobs?\. The work stopped there/)
  })

  it("10: keeps a feature's files when its btrain lane is long released", async (t) => {
    const run = await active(t, { features: feature("one") })
    run.env.X = "1"
    const { reservations } = await import("../src/brain_train/factory/ledger.mjs")
    const { listLocks } = await import("../src/brain_train/core.mjs")
    await fs.writeFile(path.join(run.bin, "claude"), (await fs.readFile(path.join(run.bin, "claude"), "utf8")).replace(BUILD, 'commit("src/one/a.txt", "x"); finish()'))
    const state = await finish(run, 6)
    assert.equal(state.features.one.state, "ready")
    assert.deepEqual(await listLocks(clonePaths(run.runDir, "app").main), [])
    assert.deepEqual(reservations(state).map((entry) => entry.files), [["src/one"]])
  })

  it("11: restores an unloaded tick, and does nothing else", { skip: process.platform !== "darwin" || !process.env.BTRAIN_TEST_LAUNCHD }, async (t) => {
    const run = await active(t)
    const label = labelFor(run.root)
    t.after(() => removeRunEntries(run.root))
    // Its pass only writes a file, so no factory work can start. Its check is the real one.
    const cli = path.join(run.root, "stand-in.mjs")
    const real = new URL("../src/brain_train/factory/run.mjs", import.meta.url).href
    await fs.writeFile(cli, `import fs from "node:fs"
if (process.argv[3] === "recover") await (await import(${JSON.stringify(real)})).recoverRun(${JSON.stringify(run.root)})
else fs.appendFileSync(${JSON.stringify(path.join(run.root, "beats"))}, process.argv.slice(2).join(" ") + "\\n")`)
    const beats = () => fs.readFile(path.join(run.root, "beats"), "utf8").catch(() => "")
    const until = async (ready) => {
      for (let i = 0; i < 150 && !await ready(); i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
    }
    await scheduleRun(run.root, { cli, env: { PATH: process.env.PATH, HOME: process.env.HOME } })
    await until(beats)
    assert.equal(await beats(), "factory tick\n")
    assert.match(await recoverRun(run.root), /is working/, "a new schedule is not silent")
    assert.ok(await isLoaded(`${label}.recover`))

    // Nothing but the separate check runs now.
    await removeEntry(label)
    assert.equal(await isLoaded(label), false)
    execFileSync("launchctl", ["kickstart", `gui/${process.getuid()}/${label}.recover`])
    await until(async () => (await beats()).split("\n").length > 2)
    assert.equal(await beats(), "factory tick\nfactory tick\n")
    assert.ok(await isLoaded(label))

    await removeRunEntries(run.root)
    assert.deepEqual([await isLoaded(label), await isLoaded(`${label}.recover`)], [false, false])
  })

  it("runs hidden scenarios without showing them, and tells the builder only the behavior", async (t) => {
    const run = await active(t, { hidden: true, features: feature("one", 'hidden = "h.json"'), review: "fs.appendFileSync(process.env.HOME + '/prompts', prompt + btrain('handoff')); approve()",
      builder: `fs.appendFileSync(process.env.HOME + "/prompts", prompt); ${OWN} commit(mine + "/a.txt", prompt.includes("Says hello") ? "hello" : "x"); finish()` })
    const file = hiddenPath(run.runDir, "one")
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, JSON.stringify({ scenarios: [{ behavior: "Says hello", command: ["node", "secret-test.mjs"], files: { "secret-test.mjs": 'import fs from "node:fs"; console.log("TOP-SECRET"); process.exit(fs.readFileSync("src/one/a.txt", "utf8") === "hello" ? 0 : 1)' } }] }))
    const { features: { one }, jobs } = await finish(run, 12)
    assert.equal(one.state, "ready", JSON.stringify(jobs))
    assert.equal(Object.values(jobs).filter((job) => job.kind === "hidden").length, 2)
    const prompts = await fs.readFile(path.join(run.root, "prompts"), "utf8")
    assert.match(prompts, /Says hello/)
    assert.doesNotMatch(prompts, /secret-test|TOP-SECRET|h\.json/)
    assert.match(await fs.readFile(path.join(run.runDir, "features", "one", "pull-request.md"), "utf8"), /Hidden scenarios\n- All passed/)
    assert.doesNotMatch(git(path.join(clonePaths(run.runDir, "app").features, "one"), "log", "--name-only"), /secret-test/)
  })

  it("holds the check place for a combined check that has not started yet, but not for ever", async (t) => {
    const run = await active(t, { features: ["one", "two", "three"].map((id) => feature(id)).join(""), builder: `${OWN} commit(mine + "/a.txt", "x"); finish()` })
    const launched = [], jobs = (name) => launched.filter(([command]) => command === name)
    // The third feature waits for its check while the combined one is on its way.
    let state = await run.ledger()
    for (let i = 0; i < 20 && !jobs("combine").length; i += 1) {
      await run.tick()
      launched.push(...run.asked)
      state = await run.ledger()
      const open = Object.values(state.jobs).filter((job) => !job.endedAt)
      if (!jobs("combine").length) await run.work(open.filter((job) => job.feature !== "three" || job.kind === "build"))
    }
    assert.equal(jobs("combine").length, 1, JSON.stringify(launched))
    assert.equal(await isCombining(run.runDir), true)
    run.asked.length = 0
    await run.tick()
    assert.ok(!run.asked.some(([name]) => name === "combine"))
    assert.equal(Object.values((await run.ledger()).jobs).filter((job) => !job.endedAt && job.kind === "check").length, 0)
    const [old] = jobs("combine")
    assert.equal(await isCombining(run.runDir, Date.now() + HOUR), false)
    assert.equal(await runCombined(run.runDir, { state, charter: run.charter, repo: "app", job: old.at(-1), env: run.env }), null, "it lost its place")
  })

  it("stops the programs of a combined check whose wrapper died before it frees the place", async (t) => {
    const runDir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-orphan-"))
    t.after(() => fs.rm(runDir, { recursive: true, force: true }))
    const dir = path.join(runDir, "jobs", "combined.app.1")
    await fs.mkdir(dir, { recursive: true })
    const check = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" })
    const ended = once(check, "exit")
    const identity = await processIdentity(check.pid)
    await fs.writeFile(path.join(dir, "claim.json"), JSON.stringify({ ...identity, startedAt: "Thu Jan  1 00:00:00 1970" }))
    await fs.writeFile(path.join(dir, "process.json"), JSON.stringify(identity))
    assert.equal(await isCombining(runDir), false)
    await ended
    assert.equal(await isAlive(identity), false)
  })

  it("reports which finished features conflict, and changes no branch", async (t) => {
    const run = await active(t, { features: feature("one") + feature("two"), builder: `${OWN} commit(mine + "/a.txt", "x"); finish()` })
    let args
    for (let i = 0; i < 12 && !args; i += 1) {
      await run.tick()
      args = run.asked.find(([name]) => name === "combine")
      await run.work()
    }
    const state = await run.ledger()
    assert.ok(Object.values(state.features).every((entry) => entry.state === "ready"))
    assert.ok(args, "a combined check was started")
    const main = clonePaths(run.runDir, "app").main
    const branches = git(main, "for-each-ref", "refs/heads")
    const found = await runCombined(run.runDir, { state, charter: run.charter, repo: "app", job: args.at(-1), env: run.env })
    assert.deepEqual([found.conflicts, found.passed], [[], true])
    run.asked.length = 0
    await run.tick()
    assert.deepEqual([run.asked, await isCombining(run.runDir)], [[], false])
    // The same file in both branches conflicts.
    const other = git(main, "commit-tree", `${state.features.one.head}^{tree}`, "-p", run.base, "-m", "x")
    const tree = path.join(run.root, "scratch")
    git(main, "worktree", "add", "-q", "--detach", tree, other)
    await fs.writeFile(path.join(tree, "src", "one", "a.txt"), "different")
    git(tree, "commit", "-qam", "different")
    state.features.two.head = git(tree, "rev-parse", "HEAD")
    const conflict = await runCombined(run.runDir, { state, charter: run.charter, repo: "app", job: "combined-app-2", env: run.env })
    assert.deepEqual(conflict.conflicts, [{ feature: "two", files: ["src/one/a.txt"] }])
    assert.equal(git(main, "for-each-ref", "refs/heads"), branches)
    assert.deepEqual((await readCombined(run.runDir, "app")).conflicts.length, 1)
    await run.tick()
    assert.match(await fs.readFile(path.join(run.root, "report.md"), "utf8"), /two conflicts in src\/one\/a\.txt/)
  })
})
