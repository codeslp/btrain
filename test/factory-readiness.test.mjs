// Spec 029 FR-030, FR-032, FR-034, FR-035, SC-009. Each broken condition is named.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { exitCodeOf, labelFor, launchEnv, pinRuntime, plistText, runtimeProblem, tickEntry } from "../src/brain_train/factory/launchd.mjs"
import { charterDigest, powerFindings, renderReadiness, runReadiness, startProblem, storageFindings, triggerFindings } from "../src/brain_train/factory/readiness.mjs"
import { appendEvent } from "../src/brain_train/factory/ledger.mjs"
import { checkProvider } from "../src/brain_train/factory/probe.mjs"
import { claimChecks, readProviders, reportFailure } from "../src/brain_train/factory/providers.mjs"
import { permissionTest } from "./helpers/factory-permissions.mjs"
import { factoryRun, git } from "./helpers/factory-run.mjs"

const OWNER = { ".btrain/project.toml": '[agents.runners]\n"claude" = "claude -p"\n"codex-reviewer" = "codex -m x"\n' }
const INIT = { type: "system", subtype: "init", apiKeySource: "none" }
const LIMITS = { type: "rate_limit_event", rate_limit_info: { isUsingOverage: false, overageStatus: "rejected" } }
const DONE = { type: "result", subtype: "success", is_error: false, terminal_reason: "completed", result: "OK" }
const answer = (...events) => `for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e))`
const CODEX = 'if (args[0] === "login") console.log("Logged in using ChatGPT"); else console.log(JSON.stringify({ type: "turn.completed" }))'
const failures = (result) => result.findings.filter(({ status }) => status === "fail").map(({ area, detail }) => `${area}: ${detail}`)

async function ready(t, { change = (text) => text, builder = answer(INIT, LIMITS, DONE), quirk = "", ...options } = {}) {
  const run = await factoryRun(t, { reviewers: ["codex-reviewer", "claude-reviewer"], files: OWNER, hidden: false, builder: `${permissionTest(quirk)}\n${builder}`, review: CODEX, ...options })
  const root = path.dirname(path.dirname(run.runDir))
  const text = change(await fs.readFile(path.join(run.runDir, "charter.toml"), "utf8"))
  const check = async () => {
    const result = await runReadiness(root, { text, charterFolder: run.root, runtime: { dir: run.root, commit: "0".repeat(40) }, env: run.env })
    // These depend on the computer that runs the tests.
    result.findings = result.findings.filter(({ area }) => !["Runtime", "Power", "Sleep", "Updates", "Storage"].includes(area))
    return result
  }
  return { ...run, root, text, check }
}

describe("readiness", { concurrency: 4 }, () => {
  it("passes a project whose setup, checks and runners work, and changes nothing in it", async (t) => {
    const run = await ready(t, { setup: [["node", "check.mjs"]] })
    const before = git(run.project, "status", "--porcelain", "--ignored")
    const result = await run.check()
    assert.deepEqual(failures(result), [])
    for (const pattern of [/PASS +app: Setup and checks pass/, /PASS +app: claude: It answered on your subscription/, /PASS +app: builder: .*may do all it needs/, /PASS +app: reviewer: As reviewer, claude-reviewer/, /WARNING +app: reviewer: .*codex-reviewer was not tested/, /UNKNOWN +app: triggers/, /WARNING +Backup/]) assert.match(renderReadiness(result), pattern)
    assert.equal(git(run.project, "status", "--porcelain", "--ignored"), before)
  })

  for (const [name, options, pattern] of [
    ["checks that fail before any change", { files: { ...OWNER, "src/a.txt": "bad", "check.mjs": "process.exit(1)" } }, /app: Checks fail before any change/],
    ["an API key", { builder: answer({ ...INIT, apiKeySource: "ANTHROPIC_API_KEY" }, LIMITS, DONE) }, /claude: Claude would use an API key/],
    ["paid extra usage", { builder: answer(INIT, { ...LIMITS, rate_limit_info: { isUsingOverage: false, overageStatus: "allowed" } }, DONE) }, /Paid extra usage is on/],
    ["an unknown billing state", { builder: answer(INIT, DONE) }, /did not say whether paid extra usage/],
    ["Codex with an API key", { review: 'if (args[0] === "login") console.log("Logged in using an API key"); else console.log("{}")' }, /not signed in with a ChatGPT plan/],
    ["a builder that is signed out", { builder: answer({ type: "result", is_error: true, terminal_reason: "api_error", api_error_status: 401, result: "API Error: 401" }) + "; process.exit(1)" }, /claude: It did not work, because it is signed out/],
    ["a builder that this version cannot use", { files: { ".btrain/project.toml": OWNER[".btrain/project.toml"].replace("claude -p", "claude -p --verbose") } }, /The builder's runner must be/],
    ["no permitted reviewer", { reviewers: ["claude-reviewer"], sameLab: false }, /No reviewer works that the charter permits/],
    ["a scenario file inside the project", { files: { ...OWNER, "h.json": '{"scenarios":[{"behavior":"b","command":["node","x.mjs"]}]}' }, change: (text) => text.replace("[[features]]", '[[features]]\nhidden = "project/h.json"') }, /inside a project/],
    ["a push that this version cannot do", { change: (text) => text.replace("setup =", "push = true\nsetup =") }, /cannot push/],
    ["a project that does not exist", { change: (text) => text.replace(/^path = .*$/m, 'path = "/nowhere/at/all"') }, /cannot be opened/],
    ["a higher slice limit without a good run before", { change: (text) => text.replace("[repos.app]", "[limits]\nslices_per_feature = 5\n[repos.app]") }, /above 3 only after a run/],
    ["a hidden scenario file that is missing", { change: (text) => text.replace("[[features]]", "[[features]]\nhidden = \"none.json\"") }, /Hidden scenarios/],
    ["a reviewer that may not run the checks", { quirk: 'if (tools.includes("Edit") === false) rules.splice(rules.indexOf("Bash(node check.mjs)"), 1)' }, /app: reviewer: .*may not run `node check\.mjs`/],
    ["a role that may push", { quirk: 'denied.length = 0; rules.push("Bash(git push *)")' }, /app: builder: .*git push origin HEAD.*never/],
    ["a role that nothing could test", { quirk: "commands = []" }, /app: reviewer: No reviewer could be tested/],
    ["a charter mistake", { change: (text) => text.replace("version = 1", "version = 2") }, /version must be 1/],
  ]) {
    it(`names ${name}`, async (t) => {
      const result = await (await ready(t, options)).check()
      assert.equal(result.ready, false)
      assert.match(failures(result).join("\n"), pattern)
    })
  }

  it("allows one reviewer that is out, but not all of them", async (t) => {
    const out = 'if (args[0] !== "login") { console.log(JSON.stringify({ type: "turn.failed", error: { message: "You\\u2019ve hit your usage limit." } })); process.exit(1) }'
    const result = await (await ready(t, { review: out })).check()
    assert.deepEqual(failures(result), [])
    assert.match(renderReadiness(result), /WARNING +app: codex-reviewer/)
    const alone = await (await ready(t, { review: out, reviewers: ["codex-reviewer"] })).check()
    assert.match(failures(alone).join(), /No reviewer works/)
  })

  it("keeps a provider out while it would use paid usage", async (t) => {
    const run = await ready(t, { builder: answer(INIT, { ...LIMITS, rate_limit_info: { isUsingOverage: false, overageStatus: "allowed" } }, DONE) })
    await reportFailure(run.root, { provider: "claude", reason: "quota" }, { now: Date.now() - 2 * 3_600_000 })
    const [{ check }] = await claimChecks(run.root, { now: Date.now() })
    await checkProvider(run.root, { provider: "claude", check, runner: "claude -p", env: run.env })
    assert.equal((await readProviders(run.root)).providers.claude.reason, "billing")
  })

  it("raises the slice limit only when half of all features of the last run were accepted", async (t) => {
    const feature = (id) => `[[features]]\nid = "${id}"\nrepo = "app"\ngoal = "G"\nfiles = ["${id}"]\nexclude = []\nacceptance = ["A"]\nslices = ["S"]\n`
    const run = await ready(t, { features: ["one", "two", "three", "four"].map(feature).join(""), change: (text) => text.replace("[repos.app]", "[limits]\nslices_per_feature = 5\n[repos.app]") })
    await fs.writeFile(path.join(run.root, "active.json"), JSON.stringify({ run: path.basename(run.runDir) }))
    const accept = async (id) => {
      await appendEvent(run.runDir, { type: "feature-parked", feature: id, reason: "question", question: "Q", tried: "T", suggestedDefault: "S" })
      await appendEvent(run.runDir, { type: "owner-decision", feature: id, decision: "accepted" })
    }
    await accept("one")
    assert.match(failures(await run.check()).join("\n"), /above 3 only after a run/, "one of four")
    await accept("two")
    assert.doesNotMatch(failures(await run.check()).join("\n"), /above 3/)
  })

  it("finds a factory folder inside a project, also through a link", async (t) => {
    const run = await ready(t)
    const link = path.join(run.root, "link")
    await fs.symlink(run.project, link)
    await fs.mkdir(path.join(run.project, "factory"))
    const result = await runReadiness(path.join(link, "factory"), { text: run.text, charterFolder: run.root, runtime: { dir: "", commit: "" }, env: run.env })
    assert.match(failures(result).join("\n"), /shares a folder with the factory folder/)
  })
})

describe("the computer", () => {
  const good = { battery: "Now drawing from 'AC Power'", settings: " SleepDisabled\t\t1\n sleep                1 (sleep prevented by caffeinate)", updates: { automatic: false, waiting: false } }
  const bad = (change) => powerFindings({ ...good, ...change }).filter(({ status }) => status !== "pass").map(({ area, status }) => `${area} ${status}`)
  it("must have power, stay awake and not restart for an update", () => {
    assert.deepEqual(bad({}), [])
    assert.deepEqual(bad({ battery: "Now drawing from 'Battery Power'" }), ["Power fail"])
    assert.deepEqual(bad({ settings: " sleep                1 (sleep prevented by caffeinate)" }), ["Sleep fail"])
    assert.deepEqual(bad({ settings: " sleep                0" }), [])
    assert.deepEqual(bad({ updates: { automatic: true, waiting: true } }), ["Updates fail"])
    assert.deepEqual(bad({ updates: null }), ["Updates unknown"])
    assert.deepEqual(bad({ updates: { automatic: null, waiting: false } }), ["Updates unknown"])
    assert.deepEqual(storageFindings([{ name: "A", free: 20 * 1024 ** 3 }, { name: "B", free: 1024 ** 3 }]).map(({ status }) => status), ["pass", "fail"])
  })

  it("never reports that a push starts nothing", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-triggers-"))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    assert.equal((await triggerFindings("app", dir)).status, "unknown")
    await fs.mkdir(path.join(dir, ".github", "workflows"), { recursive: true })
    await fs.writeFile(path.join(dir, ".github", "workflows", "ci.yml"), "name: CI\non:\n  pull_request:\n")
    await fs.writeFile(path.join(dir, ".github", "workflows", "manual.yml"), "on: workflow_dispatch\njobs: {}\n")
    await fs.writeFile(path.join(dir, "vercel.json"), "{}")
    const { status, detail } = await triggerFindings("app", dir)
    assert.equal(status, "unknown")
    assert.match(detail, /ci\.yml, Vercel/)
    assert.doesNotMatch(detail, /manual/)
  })
})

describe("the start", () => {
  it("needs a recent pass for the same charter and the same btrain", () => {
    const now = Date.parse("2026-01-10T12:00:00Z")
    const last = { digest: charterDigest("x"), runtime: "c", at: "2026-01-10T11:00:00Z", ready: true }
    const want = { digest: last.digest, commit: "c", now }
    assert.equal(startProblem(last, want), "")
    for (const [change, pattern] of [[null, /No readiness/], [{ digest: "y" }, /charter changed/], [{ runtime: "d" }, /btrain changed/], [{ at: "2026-01-09T11:00:00Z" }, /12 hours/], [{ ready: false }, /found a problem/]]) {
      assert.match(startProblem(change && { ...last, ...change }, want), pattern)
    }
  })

  it("runs a fixed copy of btrain that later commits do not change", async (t) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "factory-pin-")))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const source = path.join(root, "source")
    await fs.mkdir(path.join(source, "src", "brain_train"), { recursive: true })
    await fs.mkdir(path.join(source, "node_modules", "dep"), { recursive: true })
    await fs.writeFile(path.join(source, "node_modules", "dep", "package.json"), '{"name":"dep","version":"1.0.0"}')
    await fs.writeFile(path.join(source, ".gitignore"), "node_modules\n")
    await fs.writeFile(path.join(source, "package.json"), '{"dependencies":{"dep":"1.0.0"}}')
    await fs.writeFile(path.join(source, "src", "brain_train", "cli.mjs"), "// one\n")
    git(source, "init", "-q")
    for (const [key, value] of [["user.name", "T"], ["user.email", "t@example.invalid"]]) git(source, "config", key, value)
    git(source, "add", "-A"); git(source, "commit", "-qm", "one")
    const cli = await pinRuntime(root, { source })
    const dir = path.resolve(path.dirname(cli), "..", "..")
    await fs.access(path.join(dir, "node_modules", "dep", "package.json"))
    await fs.writeFile(path.join(source, "src", "brain_train", "cli.mjs"), "// two\n")
    await assert.rejects(pinRuntime(root, { source }), /uncommitted/)
    git(source, "commit", "-qam", "two")
    assert.equal(await fs.readFile(cli, "utf8"), "// one\n")
    assert.notEqual(await pinRuntime(root, { source }), cli)
    assert.equal(await runtimeProblem(dir, path.basename(dir)), "")
    await fs.writeFile(cli, "// changed\n")
    assert.match(await runtimeProblem(dir, path.basename(dir)), /was changed/)
    assert.match(await runtimeProblem(path.join(root, "none"), "none"), /missing/)
  })

  it("keeps the launchd log out of the factory folder and sees a job that ended", () => {
    const { log } = tickEntry("/Volumes/other/factory", "/cli.mjs", { HOME: "/h" })
    assert.equal(log, path.join(os.homedir(), "Library", "Logs", "btrain", `${labelFor("/Volumes/other/factory")}.log`))
    assert.equal(exitCodeOf("x = {\n\tstate = not running\n\tlast exit code = 78: EX_CONFIG\n}"), "78")
    assert.equal(exitCodeOf("x = {\n\tstate = not running\n\tlast exit code = 0\n}"), "0")
    assert.equal(exitCodeOf("x = {\n\tstate = running\n\tlast exit code = (never exited)\n}"), "")
    assert.equal(exitCodeOf("x = {\n\tstate = not running\n\tlast exit code = (never exited)\n}"), "")
  })

  it("gives launchd no key, and lets workers outlive a tick", () => {
    const env = launchEnv("/f & g", { PATH: "/bin", HOME: "/h", OPENAI_API_KEY: "secret", BTRAIN_AGENT: "claude" })
    assert.deepEqual(env, { PATH: "/bin", HOME: "/h", BTRAIN_FACTORY_ROOT: "/f & g" })
    const text = plistText({ label: labelFor("/f & g"), args: ["node", "a<b"], env, log: "/l", interval: 300 })
    assert.match(text, /AbandonProcessGroup<\/key><true\/>/)
    assert.match(text, /\/f &amp; g/)
    assert.match(text, /a&lt;b/)
    assert.notEqual(labelFor("/a"), labelFor("/b"))
  })
})
