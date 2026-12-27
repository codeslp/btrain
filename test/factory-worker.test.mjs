// Spec 029 part B: one build or check (T018-T022).
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { appendEvent, readLedger } from "../src/brain_train/factory/ledger.mjs"
import { clonePaths, openWorktree, setMark } from "../src/brain_train/factory/clone.mjs"
import { isAlive, processIdentity, runCommand } from "../src/brain_train/factory/process.mjs"
import { builderCommand, placeFile, runJob } from "../src/brain_train/factory/worker.mjs"
import { factoryRun, git } from "./helpers/factory-run.mjs"

const treeOf = (run) => path.join(clonePaths(run.runDir, "app").features, "one")
const jobFile = (run, job, name) => path.join(run.runDir, "jobs", job, name)
/** Run a job and record its result, as the tick does. */
const work = async (run, kind, extra) => {
  const job = await run.plan(kind, extra)
  const result = await runJob(run.runDir, job, { env: run.env })
  await appendEvent(run.runDir, result.event)
  return { ...result, job, state: (await readLedger(run.runDir)).features.one }
}

describe("a job", { concurrency: 4 }, () => {
  it("runs once, however many wrappers start", async (t) => {
    const run = await factoryRun(t, { builder: 'commit("src/a.txt", "two\\n" + process.pid); finish()' })
    const job = await run.plan("build")
    const results = await Promise.all([1, 2, 3].map(() => runJob(run.runDir, job, { env: run.env })))
    assert.equal(results.filter(Boolean).length, 1)
    assert.equal(git(treeOf(run), "rev-list", "--count", `${run.base}..HEAD`), "1")
    const claim = JSON.parse(await fs.readFile(jobFile(run, job, "claim.json"), "utf8"))
    assert.equal(claim.pid, process.pid)
    assert.equal(await isAlive(claim), true)
    assert.equal((await fs.readdir(path.dirname(jobFile(run, job, "x")))).filter((name) => name.includes("tmp")).length, 0)
  })

  it("recognizes its own process, not a later one with the same number", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"])
    const identity = await processIdentity(child.pid)
    assert.equal(await isAlive(identity), true)
    assert.equal(await isAlive({ ...identity, startedAt: "Thu Jan  1 00:00:00 1970" }), false)
    assert.equal(await isAlive({ ...identity, boot: "another" }), false)
    child.kill("SIGKILL")
    await once(child, "exit")
    assert.equal(await isAlive(identity), false)
  })
})

describe("a scenario file", () => {
  it("is written inside the copy only, and a refusal makes no folder", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-place-"))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    const [tree, owner] = [path.join(dir, "tree"), path.join(dir, "owner")]
    await fs.mkdir(path.join(tree, "src", "..odd"), { recursive: true })
    await fs.mkdir(owner)
    await fs.symlink(owner, path.join(tree, "link"))
    await fs.symlink(path.join(dir, "nowhere"), path.join(tree, "broken"))
    await fs.symlink("src", path.join(tree, "inside"))
    for (const file of ["link/new/file.txt", "link/file.txt", "broken/file.txt", "broken/new/file.txt", "../file.txt", "src/../../file.txt"]) {
      assert.equal(await placeFile(tree, file, "x"), false, file)
    }
    for (const file of ["file.txt", "src/new/deep/file.txt", "inside/new/file.txt", "src/..odd/file.txt", "..odd/file.txt"]) {
      assert.equal(await placeFile(tree, file, "x"), true, file)
      assert.equal(await fs.readFile(path.join(tree, file), "utf8"), "x")
    }
    assert.deepEqual(await fs.readdir(owner), [])
    assert.deepEqual((await fs.readdir(dir)).sort(), ["owner", "tree"])
  })
})

describe("a command", { concurrency: 4 }, () => {
  it("does not outlive an error while it starts", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-command-"))
    t.after(() => fs.rm(dir, { recursive: true, force: true }))
    let pid
    const start = runCommand([process.execPath, "-e", "setTimeout(() => {}, 60000)"], { cwd: dir, env: process.env, stdout: path.join(dir, "o"), stderr: path.join(dir, "e"),
      timeoutMs: 60_000, onStart: (value) => { pid = value; throw new Error("disk full") } })
    await assert.rejects(start, /disk full/)
    for (let i = 0; i < 50 && await running(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(await running(pid), false)
  })
})

describe("a build", { concurrency: 4 }, () => {
  it("builds one slice in the feature's own branch", async (t) => {
    const run = await factoryRun(t, { builder: 'commit("src/a.txt", "two\\n"); finish({ gaps: "None" })' })
    const { state, summary, event } = await work(run, "build")
    assert.equal(state.state, "checking")
    assert.equal(event.head, git(treeOf(run), "rev-parse", "HEAD"))
    assert.equal(summary.summary, "Did it")
    assert.equal(git(run.project, "rev-parse", "HEAD"), run.base)
    assert.equal(git(run.project, "status", "--porcelain"), "")
  })

  it("gives the builder its task, not the hidden scenarios, keys or other lanes", async (t) => {
    const run = await factoryRun(t, { builder: `fs.writeFileSync(process.env.HOME + "/seen.json", JSON.stringify({ prompt, args, env: process.env })); commit("src/a.txt", "2"); finish()` })
    run.env = { ...run.env, HOME: run.root, ANTHROPIC_API_KEY: "sentinel", OPENAI_API_KEY: "sentinel", ANTHROPIC_BASE_URL: "sentinel",
      GIT_DIR: "/nowhere", BTRAIN_AGENT: "sentinel", SOME_TOKEN: "sentinel", NODE_OPTIONS: "" }
    await work(run, "build")
    const { prompt, args, env } = JSON.parse(await fs.readFile(path.join(run.root, "seen.json"), "utf8"))
    for (const part of ["Add the greeting", "Write it", "It greets", "src/private", "CLAUDE.md"]) assert.ok(prompt.includes(part), part)
    assert.doesNotMatch(prompt + args.join(" "), /secret-scenario/)
    assert.doesNotMatch(JSON.stringify(env), /sentinel/)
    assert.equal(env.BTRAIN_AGENT, "claude")
    assert.equal(env.BTRAIN_LANE_LOCKED, "1")
  })

  it("tells the next attempt what failed and what earlier slices did", async (t) => {
    const run = await factoryRun(t, { builder: `const n = fs.readdirSync(process.env.HOME).filter((f) => f.startsWith("p")).length
fs.writeFileSync(process.env.HOME + "/p" + n, prompt)
if (n === 0) finish({}, { permission_denials: [{ tool_name: "Bash", tool_input: { command: "git push origin x" } }] })
else { commit("src/a.txt", "v" + n); finish({ summary: "Slice work " + n }) }` })
    const home = path.join(run.root, "home")
    await fs.mkdir(home)
    run.env = { ...run.env, HOME: home }
    const denied = await work(run, "build")
    assert.equal(denied.event.failure, "denied")
    assert.equal(denied.state.retries, 1)
    await work(run, "build", { attempt: 2 })
    assert.match(await fs.readFile(path.join(home, "p1"), "utf8"), /git push origin x/)
    await work(run, "check")
    const { head } = (await readLedger(run.runDir)).features.one
    const review = await run.plan("review", { reviewer: "x", tier: "other-lab", unavailable: [] })
    await appendEvent(run.runDir, { type: "verdict-recorded", job: review, feature: "one", head, reviewer: "x", tier: "other-lab", lane: "a", decision: "approved" })
    await work(run, "build")
    const second = await fs.readFile(path.join(home, "p2"), "utf8")
    assert.match(second, /Polish it/)
    assert.match(second, /Slice work 1/)
    assert.doesNotMatch(second, /git push origin x/)
  })

  it("refuses changes outside the feature, keeps a copy and restores the branch", async (t) => {
    for (const [file, name] of [["other.txt", "outside"], ["src/private/x", "excluded"], ["src/.env", "protected"]]) {
      const run = await factoryRun(t, { builder: `commit("src/a.txt", "fine"); commit(${JSON.stringify(file)}, "no"); fs.writeFileSync("loose.txt", "x"); finish()` })
      const { event, denied, state } = await work(run, "build")
      assert.equal(event.failure, "denied", name)
      assert.ok(denied.join().includes(file), name)
      const tree = treeOf(run)
      assert.equal(state.head, run.base)
      assert.equal(git(tree, "rev-parse", "HEAD"), run.base)
      assert.equal(git(tree, "status", "--porcelain"), "")
      assert.equal(git(tree, "show", `refs/factory/rejected/${event.job}/head:${file}`), "no")
      assert.match(await fs.readFile(jobFile(run, event.job, "uncommitted.patch"), "utf8"), /loose\.txt/)
    }
  })

  it("refuses rewritten history and a changed branch", async (t) => {
    for (const command of ['git("commit", "--amend", "-qm", "rewrite", "--allow-empty")', 'git("checkout", "-qb", "elsewhere"); commit("src/a.txt", "2")']) {
      const run = await factoryRun(t, { builder: `${command}; finish()` })
      const { event } = await work(run, "build")
      assert.equal(event.outcome, "failed", command)
      assert.equal(git(treeOf(run), "rev-parse", "HEAD"), run.base)
      assert.equal(git(treeOf(run), "branch", "--show-current"), "factory/r1/one")
    }
  })

  it("waits for the provider, without a lost try or commit, when a finished build used paid extra usage", async (t) => {
    const run = await factoryRun(t, { builder: `console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { isUsingOverage: true } })); fs.writeSync(1, ("x".repeat(1023) + "\\n").repeat(1500)); commit("src/a.txt", "two"); finish()` })
    const { event, state, providers } = await work(run, "build")
    assert.equal(event.failure, "billing")
    assert.equal(providers[0].reason, "billing")
    assert.equal(state.retries, 0)
    assert.equal(state.head, git(treeOf(run), "rev-parse", "HEAD"))
    assert.notEqual(state.head, run.base)
  })

  it("does not finish a slice with uncommitted work, and leaves that work for the next attempt", async (t) => {
    const run = await factoryRun(t, { builder: 'commit("src/a.txt", "two"); fs.writeFileSync("src/draft.txt", "draft"); finish()' })
    const { event, state } = await work(run, "build")
    assert.equal(event.failure, "crashed")
    assert.equal(state.head, git(treeOf(run), "rev-parse", "HEAD"))
    assert.notEqual(state.head, run.base)
    assert.equal(await fs.readFile(path.join(treeOf(run), "src", "draft.txt"), "utf8"), "draft")
    assert.match(await fs.readFile(jobFile(run, event.job, "uncommitted.patch"), "utf8"), /draft/)
  })

  it("names the files that were left, not a refused command, and lets the builder take one back", async (t) => {
    const denials = '{ permission_denials: [{ tool_name: "Bash", tool_input: { command: "rm src/draft.txt" } }] }'
    const run = await factoryRun(t, { builder: `if (prompt.includes("last attempt")) {
  const drop = (file) => cp.spawnSync("factory-drop", [file], { encoding: "utf8" }).status
  fs.writeFileSync(process.env.HOME + "/drops.json", JSON.stringify([drop("src/a.txt"), drop("../outside.txt"), drop("src/draft.txt"), fs.existsSync("src/a.txt")]))
  commit("src/b.txt", "more"); finish()
} else { commit("src/a.txt", "two"); fs.writeFileSync("src/draft.txt", "draft"); fs.writeFileSync("../outside.txt", "keep"); finish({}, ${denials}) }` })
    run.env = { ...run.env, HOME: run.root }
    const first = await work(run, "build")
    assert.deepEqual([first.event.failure, first.event.evidence], ["crashed", "The builder left uncommitted work."])
    assert.match(first.feedback, /src\/draft\.txt[\s\S]*factory-drop/)
    const second = await work(run, "build", { attempt: 2 })
    assert.equal(second.event.outcome, "completed", JSON.stringify(second.event))
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(run.root, "drops.json"), "utf8")), [1, 1, 0, true])
    const dropped = await fs.readdir(jobFile(run, second.job, "dropped"))
    assert.equal(await fs.readFile(jobFile(run, second.job, `dropped/${dropped[0]}`), "utf8"), "draft", "it is kept")
  })

  it("accepts a fix that changes nothing, whatever was refused, but not a build", async (t) => {
    const denials = '{ permission_denials: [{ tool_name: "Bash", tool_input: { command: "node -e 1" } }] }'
    const run = await factoryRun(t, { checks: [["node", "check.mjs"]], builder: `if (prompt.includes("# Fix this")) finish({ summary: "The test failed by chance" }, ${denials}); else if (prompt.includes("last attempt")) commit("src/a.txt", "bad"); else finish({}, ${denials}); if (prompt.includes("last attempt")) finish()` })
    assert.equal((await work(run, "build")).event.failure, "denied")
    await work(run, "build", { attempt: 2 })
    await work(run, "check")
    const { event, state } = await work(run, "fix")
    assert.deepEqual([event.outcome, event.unchanged, state.state, state.unchanged], ["completed", true, "checking", 1])
  })

  it("sees that a builder finished although a background command ended later", async (t) => {
    const run = await factoryRun(t, { builder: `commit("src/a.txt", "two"); finish({ summary: "All done" })
for (const subtype of ["background_tasks_changed", "task_updated", "task_notification"]) console.log(JSON.stringify({ type: "system", subtype }))` })
    const { event, summary } = await work(run, "build")
    assert.deepEqual([event.outcome, summary.summary], ["completed", "All done"])
  })

  it("saves what a dead attempt left before the next builder starts", async (t) => {
    const run = await factoryRun(t, { builder: 'const d = fs.existsSync("src/d.txt"); git("add", "-A"); commit("src/a.txt", String(d)); finish()' })
    await setMark(await openWorktree(run.runDir, "app", "one", run.base), "setup")
    await fs.writeFile(path.join(treeOf(run), "src", "d.txt"), "draft")
    const { event } = await work(run, "build")
    assert.equal(await fs.readFile(path.join(treeOf(run), "src", "a.txt"), "utf8"), "true")
    assert.match(await fs.readFile(jobFile(run, event.job, "before.patch"), "utf8"), /draft/)
  })

  it("passes on a blocking question without using a retry", async (t) => {
    const run = await factoryRun(t, { builder: 'finish({ blocking_question: "Which name?", tried: "Docs", suggested_default: "Keep" })' })
    const { event, question, state } = await work(run, "build")
    assert.equal(event.failure, "question")
    assert.equal(question.question, "Which name?")
    assert.equal(state.retries, 0)
  })

  it("reports a usage limit with its provider and a missing runner", async (t) => {
    const limit = "You've hit your weekly limit · resets 7pm (America/Chicago)"
    const run = await factoryRun(t, { builder: `finish({}, { is_error: true, terminal_reason: "api_error", api_error_status: 429, result: ${JSON.stringify(limit)} }); process.exitCode = 1` })
    const { event, providers: [provider] } = await work(run, "build")
    assert.equal(event.failure, "quota")
    assert.equal(provider.provider, "claude")
    assert.ok(provider.resetAt > Date.now())
    await fs.rm(path.join(run.bin, "claude"))
    run.env = { ...run.env, PATH: `${run.bin}:/usr/bin:/bin` }
    assert.equal((await work(run, "build", { attempt: 2 })).event.failure, "missing")
  })

  it("runs setup once per working copy, and never builds after a setup that failed or changed the project", async (t) => {
    const files = { "setup.mjs": 'import fs from "node:fs"; fs.mkdirSync("ignored", { recursive: true }); fs.appendFileSync("ignored/n", "x")' }
    const run = await factoryRun(t, { files, setup: [["node", "setup.mjs"]], builder: 'if (prompt.includes("last attempt")) commit("src/a.txt", fs.readFileSync("ignored/n", "utf8")); finish()' })
    assert.equal((await work(run, "build")).event.failure, "crashed")
    assert.equal((await work(run, "build", { attempt: 2 })).event.outcome, "completed")
    assert.equal(await fs.readFile(path.join(treeOf(run), "src", "a.txt"), "utf8"), "x")

    const changing = await factoryRun(t, { files: { "setup.mjs": 'import fs from "node:fs"; fs.writeFileSync("CLAUDE.md", "changed")' }, setup: [["node", "setup.mjs"]], builder: 'commit("src/a.txt", "2"); finish()' })
    for (const attempt of [1, 2]) assert.match((await work(changing, "build", { attempt })).event.evidence, /Setup changed/)
  })

  it("loses nothing when it refuses an attempt", async (t) => {
    const nested = `fs.mkdirSync("src/n", { recursive: true }); const inner = (...a) => cp.execFileSync("git", a, { cwd: "src/n" })
inner("init", "-q"); fs.writeFileSync("src/n/f", "nested work"); inner("add", "-A"); inner("-c", "user.name=x", "-c", "user.email=x@example.invalid", "commit", "-qm", "in")`
    const run = await factoryRun(t, { builder: `${nested}; fs.writeFileSync("src/.gitignore", "notes.txt\\n"); git("add", "src/.gitignore"); git("commit", "-qm", "ignore")
fs.writeFileSync("src/notes.txt", "hidden notes"); fs.writeFileSync("other.txt", "no"); git("add", "other.txt"); git("commit", "-qm", "outside"); finish()` })
    const { event } = await work(run, "build")
    assert.equal(event.failure, "denied")
    const [aside] = await fs.readdir(path.join(run.runDir, "set-aside"))
    const kept = path.join(run.runDir, "set-aside", aside, "src")
    assert.equal(await fs.readFile(path.join(kept, "n", "f"), "utf8"), "nested work")
    assert.equal(await fs.readFile(path.join(kept, "notes.txt"), "utf8"), "hidden notes")
    assert.equal(git(treeOf(run), "status", "--porcelain", "--ignored"), "")
  })

  it("keeps a name for every commit it refuses", async (t) => {
    const run = await factoryRun(t, { builder: 'commit("src/a.txt", "dropped"); git("checkout", "-q", "--detach", "HEAD~1"); finish()' })
    const { event } = await work(run, "build")
    const names = git(treeOf(run), "for-each-ref", "--format=%(refname)", `refs/factory/rejected/${event.job}`).split("\n")
    assert.ok(names.some((name) => git(treeOf(run), "show", `${name}:src/a.txt`) === "dropped"))
  })

  it("continues after files that git cannot save", async (t) => {
    const run = await factoryRun(t, { builder: `if (!prompt.includes("last attempt")) { fs.mkdirSync("src/empty"); cp.execFileSync("git", ["init", "-q"], { cwd: "src/empty" }); fs.writeFileSync("src/empty/x", "raw") }
commit2: { try { commit("src/a.txt", "two") } catch { fs.writeFileSync("src/a.txt", "two"); git("add", "src/a.txt"); git("commit", "-qm", "work") } } finish()` })
    assert.equal((await work(run, "build")).event.outcome, "failed")
    const [aside] = await fs.readdir(path.join(run.runDir, "set-aside"))
    assert.equal(await fs.readFile(path.join(run.runDir, "set-aside", aside, "src", "empty", "x"), "utf8"), "raw")
    await fs.rm(path.join(run.bin, "claude"))
    await fs.writeFile(path.join(run.bin, "claude"), `#!${process.execPath}\nrequire("node:fs").readFileSync(0); console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, terminal_reason: "completed", permission_denials: [], result: "ok" }))`, { mode: 0o755 })
    assert.equal((await work(run, "build", { attempt: 2 })).event.outcome, "completed")
  })

  it("continues after a git lock that a stopped program left", async (t) => {
    const run = await factoryRun(t, { builder: 'if (prompt.includes("last attempt")) { commit("src/a.txt", "2"); finish() } else { fs.writeFileSync(git("rev-parse", "--git-path", "index.lock"), ""); finish() }' })
    assert.equal((await work(run, "build")).event.failure, "crashed")
    assert.equal((await work(run, "build", { attempt: 2 })).event.outcome, "completed")
  })

  it("does not call a crashed builder finished because it had committed something", async (t) => {
    const run = await factoryRun(t, { builder: 'commit("src/a.txt", "half"); process.exit(1)' })
    const { event, state } = await work(run, "build")
    assert.equal(event.failure, "crashed")
    assert.notEqual(state.head, run.base)
  })

  it("looks at every commit, not only the final difference", async (t) => {
    for (const file of ["src/.env", "check.mjs"]) {
      const run = await factoryRun(t, { builder: `commit(${JSON.stringify(file)}, "secret"); git("revert", "--no-edit", "HEAD"); commit("src/a.txt", "2"); finish()` })
      assert.equal((await work(run, "build")).event.failure, "denied", file)
    }
  })

  it("refuses links that leave the project, directly or through another link", async (t) => {
    for (const links of [[["/etc", "src/x"]], [["../../out", "src/x"]], [["..", "src/up"], ["up/../a.txt", "src/out"]], [["../.git", "src/g"]], [["nowhere", "src/broken"]]]) {
      const run = await factoryRun(t, { builder: `for (const [to, at] of ${JSON.stringify(links)}) fs.symlinkSync(to, at); git("add", "-A"); git("commit", "-qm", "links"); finish()` })
      assert.equal((await work(run, "build")).event.failure, "denied", JSON.stringify(links))
    }
    const good = await factoryRun(t, { builder: 'fs.symlinkSync("a.txt", "src/same"); git("add", "-A"); git("commit", "-qm", "link"); finish()' })
    assert.equal((await work(good, "build")).event.outcome, "completed")
  })

  it("stops programs of an earlier attempt before it starts", async (t) => {
    const run = await factoryRun(t, { builder: 'commit("src/a.txt", "2"); finish()' })
    const old = await run.plan("build")
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" })
    await fs.mkdir(path.dirname(jobFile(run, old, "x")), { recursive: true })
    await fs.writeFile(jobFile(run, old, "process.json"), JSON.stringify(await processIdentity(child.pid)))
    await appendEvent(run.runDir, { type: "job-ended", job: old, outcome: "failed", failure: "crashed" })
    const ended = once(child, "exit")
    assert.equal((await work(run, "build", { attempt: 2 })).event.outcome, "completed")
    await ended
  })
})

describe("the builder's permissions", { concurrency: 4 }, () => {
  const command = (runner = "claude -p") => builderCommand({ runner, worktree: "/w/tree", checks: [["npm", "test"]], commands: ["npm run lint"] })
  it("allows only the listed tools and commands", () => {
    const { executable, args } = command("claude -p --model claude-opus-5-6")
    assert.equal(executable, "claude")
    const after = (flag) => args[args.indexOf(flag) + 1]
    assert.equal(after("--permission-mode"), "dontAsk")
    assert.equal(after("--permission-prompts"), "none")
    assert.equal(after("--setting-sources"), "")
    assert.equal(after("--model"), "claude-opus-5-6")
    const allowed = args.slice(args.indexOf("--allowedTools") + 1, args.indexOf("--disallowedTools"))
    assert.ok(allowed.includes("Bash(npm test:*)") && allowed.includes("Bash(npm run lint:*)") && allowed.includes("Edit(//w/tree/**)"))
    assert.ok(allowed.includes("Bash(echo:*)") && allowed.includes("Bash(factory-drop:*)"))
    for (const reads of ["cat", "tail", "head", "cp", "rm"]) assert.ok(!allowed.includes(`Bash(${reads}:*)`), `${reads} would reach any file`)
    for (const bare of ["Read", "Edit", "Write", "Bash", "WebFetch", "Bash(git:*)", "Bash(git push:*)", "Bash(git log:*)", "Bash(git diff:*)", "Bash(git show:*)"]) assert.ok(!allowed.includes(bare), bare)
    const denied = args.slice(args.indexOf("--disallowedTools") + 1)
    for (const rule of ["Bash(git push:*)", "Bash(gh:*)", "Bash(btrain factory:*)", "Bash(btrain override:*)"]) assert.ok(denied.includes(rule), rule)
  })
  it("refuses a runner setting that would widen them", () => {
    for (const runner of ["claude -p --dangerously-skip-permissions", "claude --permission-mode bypassPermissions", "claude -p --add-dir /", "claude -p --resume x", "codex exec"]) {
      assert.throws(() => command(runner), /runner/i, runner)
    }
  })
})

describe("a check", { concurrency: 4 }, () => {
  const built = async (t, options = {}) => {
    const run = await factoryRun(t, { builder: `commit("src/a.txt", ${JSON.stringify(options.text ?? "good")}); finish()`, ...options })
    await work(run, "build")
    return run
  }

  it("records the real result, whatever the builder says", async (t) => {
    const good = await work(await built(t), "check")
    assert.equal(good.state.state, "reviewing")
    assert.equal(good.checks[0].exitCode, 0)
    assert.equal(good.event.head, good.state.head)
    assert.match(good.treeDigest, /^[0-9a-f]{40}$/)
    const bad = await work(await built(t, { text: "bad" }), "check")
    assert.equal(bad.event.passed, false)
    assert.equal(bad.state.state, "fixing")
  })

  it("checks only what is in the commit", async (t) => {
    const run = await built(t, { builder: `commit("src/run.mjs", 'import "../ignored/dep.mjs"'); fs.mkdirSync("ignored"); fs.writeFileSync("ignored/dep.mjs", ""); finish()`, checks: [["node", "src/run.mjs"]] })
    assert.equal((await work(run, "check")).event.passed, false)
  })

  it("does not disturb files in the builder's folder", async (t) => {
    const run = await built(t)
    await fs.writeFile(path.join(treeOf(run), "src", "a.txt"), "bad")
    assert.equal((await work(run, "check")).event.passed, true)
    assert.equal(await fs.readFile(path.join(treeOf(run), "src", "a.txt"), "utf8"), "bad")
  })

  it("keeps its result when a check leaves a folder that cannot be removed", async (t) => {
    const body = 'import fs from "node:fs"; fs.mkdirSync("locked"); fs.writeFileSync("locked/f", "x"); fs.chmodSync("locked", 0o555)'
    const run = await built(t, { checks: [["node", "src/run.mjs"]], builder: `commit("src/run.mjs", ${JSON.stringify(body)}); finish()` })
    assert.equal((await work(run, "check")).event.passed, true)
    assert.deepEqual(await fs.readdir(clonePaths(run.runDir, "app").checks), [])
  })

  it("records which process runs each check", async (t) => {
    const run = await built(t)
    const { event } = await work(run, "check")
    assert.ok(JSON.parse(await fs.readFile(jobFile(run, event.job, "process.json"), "utf8")).startedAt)
  })

  it("stops at the first failure and does not use a shell", async (t) => {
    const run = await built(t, { checks: [["node", "check.mjs", "$(touch pwned)"], ["node", "missing.mjs"], ["node", "check.mjs"]] })
    const { checks, event } = await work(run, "check")
    assert.equal(event.passed, false)
    assert.equal(checks.length, 2)
    await assert.rejects(fs.stat(path.join(treeOf(run), "pwned")), { code: "ENOENT" })
  })

  it("does not accept a check that changed the project, and removes what checks leave behind", async (t) => {
    const script = (body) => ({ checks: [["node", "src/run.mjs"]], builder: `commit("src/run.mjs", ${JSON.stringify(body)}); finish()` })
    const changing = await built(t, script('import fs from "node:fs"; fs.writeFileSync("src/a.txt", "changed")'))
    const { event, checks } = await work(changing, "check")
    assert.equal(event.passed, false)
    assert.match(checks.at(-1).problem, /changed/)
    assert.equal(git(treeOf(changing), "status", "--porcelain"), "")
    const leaving = await built(t, script('import fs from "node:fs"; fs.writeFileSync("report.txt", "x")'))
    assert.equal((await work(leaving, "check")).event.passed, true)
    assert.equal(git(treeOf(leaving), "status", "--porcelain"), "")
  })

  it("ends programs that a check leaves running, and stops one that takes too long", async (t) => {
    const body = `import { spawn } from "node:child_process"; import fs from "node:fs"
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" }); child.unref()
fs.writeFileSync(${JSON.stringify("PIDFILE")}, String(child.pid)); process.exit(0)`
    const pidFile = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "factory-pid-")), "pid")
    t.after(() => fs.rm(path.dirname(pidFile), { recursive: true, force: true }))
    const run = await built(t, { checks: [["node", "src/run.mjs"]], builder: `commit("src/run.mjs", ${JSON.stringify(body.replace("PIDFILE", pidFile))}); finish()` })
    assert.equal((await work(run, "check")).event.passed, true)
    const pid = Number(await fs.readFile(pidFile, "utf8"))
    for (let i = 0; i < 50 && await running(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(await running(pid), false)

    const slow = await built(t, { checks: [["node", "src/run.mjs"]], builder: 'commit("src/run.mjs", "setTimeout(() => {}, 60000)"); finish()' })
    const job = await slow.plan("check")
    const { event } = await runJob(slow.runDir, job, { env: slow.env, checkTimeoutMs: 300 })
    assert.equal(event.failure, "overtime")
  })

  it("reports a missing tool as a machine problem, not a failed check", async (t) => {
    const { event } = await work(await built(t, { checks: [["no-such-tool-029"]] }), "check")
    assert.equal(event.type, "job-ended")
    assert.equal(event.failure, "crashed")
    assert.match(event.evidence, /no-such-tool-029/)
  })
})

async function running(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
