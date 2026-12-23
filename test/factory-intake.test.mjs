import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { collectIntake, collectSessions, renderIntake } from "../src/brain_train/factory/intake.mjs"

const NOW = Date.parse("2026-01-10T12:00:00Z")
const HOUR = 3_600_000
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim()

async function setup(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "intake-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const home = path.join(root, "home")
  const project = path.join(root, "app")
  await fs.mkdir(project, { recursive: true })
  git(project, "init", "-qb", "main")
  git(project, "commit", "-q", "--allow-empty", "-m", "base")
  git(project, "remote", "add", "origin", "https://github.com/example/app.git")
  const write = async (file, rows, hoursAgo) => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, rows.map((row) => typeof row === "string" ? row : JSON.stringify(row)).join("\n"))
    const time = new Date(NOW - hoursAgo * HOUR)
    await fs.utimes(file, time, time)
  }
  return {
    home, project,
    claude: (id, rows, hoursAgo) => write(path.join(home, ".claude", "projects", "p", `${id}.jsonl`), rows, hoursAgo),
    codex: (id, rows, hoursAgo) => write(path.join(home, ".codex", "sessions", "2026", "01", `rollout-${id}.jsonl`), rows, hoursAgo),
  }
}

const said = (cwd, content, extra = {}) => ({ type: "user", cwd, entrypoint: "cli", message: { content }, ...extra })
const lane = (id, status, extra = {}) => ({ _laneId: id, task: `Task ${id}`, status, owner: "claude", reviewer: "codex", lockedFiles: [], lastUpdated: "claude 2026-01-10T01:00:00Z", ...extra })
/** Real git, and a code host that answers from a map. */
const runner = (host) => async (program, args, cwd) => {
  if (program === "gh") return host(args) ?? { ok: true, out: "[]", err: "" }
  try { return { ok: true, out: execFileSync(program, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim(), err: "" } } catch (error) { return { ok: false, out: "", err: String(error.stderr) } }
}
const intake = (run, lanes, options = {}) => collectIntake({ home: run.home, now: NOW, run: runner(options.host ?? (() => null)), btrain: async () => ({ lanes, base: "" }), ...options })

describe("factory intake", () => {
  it("lists the owner's sessions and leaves out automated, old, own and empty ones", async (t) => {
    const run = await setup(t)
    await run.claude("mine", [{ type: "ai-title", aiTitle: "Fix login" }, "not json", said(run.project, "<note>app text</note>"), said(run.project, "Fix the\nlogin"), said(run.project, "x", { isMeta: true }), said(run.project, [{ type: "text", text: "Now test it" }])], 5)
    await run.claude("robot", [said(run.project, "Review this", { entrypoint: "sdk-cli" })], 1)
    await run.claude("old", [said(run.project, "Old work")], 200)
    await run.claude("self", [said(run.project, "Take stock")], 0)
    await run.claude("empty", [{ type: "assistant", cwd: run.project }], 1)
    await run.codex("11111111-1111-1111-1111-111111111111", [{ type: "session_meta", payload: { cwd: run.project, source: "cli" } }, { type: "event_msg", payload: { type: "user_message", message: "Plan it" } }], 3)
    await run.codex("22222222-2222-2222-2222-222222222222", [{ type: "session_meta", payload: { cwd: run.project, source: "exec" } }, { type: "event_msg", payload: { type: "user_message", message: "Review" } }], 3)
    const sessions = await collectSessions({ home: run.home, since: NOW - 96 * HOUR, self: "self" })
    assert.deepEqual(sessions.map(({ id }) => id), ["11111111-1111-1111-1111-111111111111", "mine"])
    const { cwd, title, messages, first, latest } = sessions[1]
    assert.deepEqual({ cwd, title, messages, first, latest }, { cwd: run.project, title: "Fix login", messages: 2, first: "Fix the login", latest: "Now test it" })
  })

  it("puts each lane in one group and gives the reason", async (t) => {
    const run = await setup(t)
    const base = git(run.project, "rev-parse", "HEAD")
    const commit = (name) => { git(run.project, "commit", "-q", "--allow-empty", "-m", name); return git(run.project, "rev-parse", "HEAD") }
    const inBase = commit("in base")
    git(run.project, "update-ref", "refs/remotes/origin/main", inBase)
    git(run.project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    const [squashed, local, broken] = [commit("squashed"), commit("local"), commit("broken")]
    await run.claude("s", [said(run.project, "Work")], 10)
    const host = (args) => {
      if (args[1]?.includes(squashed)) return { ok: true, out: '[{"number":7,"merged_at":"2026-01-09T00:00:00Z"}]', err: "" }
      if (args[1]?.includes(local)) return { ok: false, out: "", err: "gh: No commit found for SHA (HTTP 422)" }
      if (args[1]?.includes(broken)) return { ok: false, out: "", err: "gh: Not Found (HTTP 404)" }
    }
    const lanes = [
      lane("a", "ready-for-pr", { reviewHead: inBase, reviewBase: base }),
      lane("b", "pr-review", { reviewHead: squashed, reviewBase: base }),
      lane("c", "needs-review", { reviewHead: local, reviewBase: base }),
      lane("d", "needs-review", { reviewHead: base, reviewBase: base }),
      lane("e", "in-progress", { reviewHead: broken, reviewBase: base }),
      lane("f", "in-progress", { lastUpdated: "claude 2025-12-01T00:00:00Z" }),
    ]
    const report = await intake(run, lanes, { host })
    assert.deepEqual(report.projects[0].lanes.map(({ id, group, old }) => [id, group, Boolean(old)]), [
      ["a", "landed", false], ["b", "landed", false], ["c", "finish", false], ["d", "finish", false], ["e", "continue", false], ["f", "continue", true],
    ])
    const text = renderIntake(report)
    assert.match(text, /Lane b: Task b\. Its last commit is in merged pull request 7, but btrain still shows pr-review\./)
    assert.match(text, /Lane e: .*could not be read/)
    assert.doesNotMatch(text, /Lane c: .*could not be read/)

    const offline = await intake(run, lanes, { host: () => assert.fail("The host was asked"), offline: true })
    assert.deepEqual(offline.projects[0].lanes.map(({ landed }) => landed), ["yes", "unknown", "unknown", "no", "unknown", "no"])
  })

  it("leaves lanes alone while a session is live, but still reports waiting reviews", async (t) => {
    const run = await setup(t)
    await run.claude("s", [said(run.project, "Work")], 1)
    const { projects: [project] } = await intake(run, [lane("a", "in-progress"), lane("b", "needs-review")])
    assert.deepEqual(project.lanes.map(({ group }) => group), ["leave", "finish"])
    assert.match(project.lanes[0].reason, /60 minutes ago/)
  })

  it("joins worktrees to their project, also after they are deleted, and lists the rest", async (t) => {
    const run = await setup(t)
    const beside = path.join(path.dirname(run.project), "beside")
    git(run.project, "worktree", "add", "-q", beside)
    await run.claude("beside", [said(beside, "One")], 3)
    await run.claude("deleted", [said(path.join(run.project, ".claude/worktrees/gone"), "Two")], 4)
    await run.claude("nowhere", [said("/nowhere/at/all", "Three")], 5)
    const report = await intake(run, [])
    assert.deepEqual(report.projects.map(({ project, sessions }) => [project, sessions.map(({ id }) => id)]), [[run.project, ["beside", "deleted"]]])
    assert.deepEqual(report.homeless.map(({ id }) => id), ["nowhere"])
    assert.match(renderIntake(report), /Sessions without a project[\s\S]*\/nowhere\/at\/all/)
  })

  it("names planned features that need a reserved file, also without a session", async (t) => {
    const run = await setup(t)
    const charter = { repos: { app: { path: run.project } }, features: [{ id: "one", repo: "app", files: ["src/api"] }, { id: "two", repo: "app", files: ["docs/a.md"] }] }
    const report = await intake(run, [lane("a", "in-progress", { lockedFiles: ["src/api/login.mjs", "test/x.mjs"] })], { charter })
    assert.deepEqual(report.overlaps, [{ feature: "one", project: run.project, lane: "a", files: ["src/api/login.mjs"] }])
    assert.match(renderIntake(report), /one: lane a of app holds src\/api\/login\.mjs/)
  })

  it("keeps going when lanes or pull requests cannot be read, and changes nothing", async (t) => {
    const run = await setup(t)
    await run.claude("s", [said(run.project, "Work")], 3)
    await fs.writeFile(path.join(run.project, "new.txt"), "x")
    const snapshot = () => [git(run.project, "status", "--porcelain", "--ignored"), git(run.project, "for-each-ref"), execFileSync("find", [run.project, run.home, "-type", "f", "-newermt", "2026-01-11"], { encoding: "utf8" }).split("\n").length]
    const before = snapshot()
    const report = await intake(run, [], { btrain: async () => { throw new Error("broken file") }, host: () => ({ ok: false, out: "", err: "offline" }) })
    assert.deepEqual(report.projects[0].notes.sort(), ["Open pull requests could not be read", "The lanes could not be read: broken file"])
    assert.equal(report.projects[0].pulls, null)
    assert.equal(report.projects[0].unsaved, 1)
    assert.deepEqual(snapshot(), before)
  })

  it("runs as a command in a btrain project without touching its lanes", async (t) => {
    const run = await setup(t)
    const cli = path.resolve("src/brain_train/cli.mjs")
    const env = { ...process.env, HOME: run.home, BRAIN_TRAIN_HOME: path.join(run.home, "btrain"), BTRAIN_AGENT: "claude", CLAUDE_CODE_SESSION_ID: "self" }
    const btrain = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: run.project, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    btrain("init", run.project, "--yes", "--core-only", "--no-hooks", "--agents", "claude,codex", "--lanes-per-agent", "1")
    btrain("handoff", "claim", "--lane", "a", "--task", "Add a page", "--owner", "claude", "--reviewer", "codex", "--files", "page.txt")
    const now = new Date()
    await run.claude("mine", [said(run.project, "Add a page")], 0)
    await fs.utimes(path.join(run.home, ".claude/projects/p/mine.jsonl"), now, now)
    const state = () => execFileSync("sh", ["-c", "find . -path ./.git -prune -o -type f -print0 | sort -z | xargs -0 cat | cksum"], { cwd: run.project, encoding: "utf8" })
    const before = state()
    const report = JSON.parse(btrain("factory", "intake", "--json", "--offline"))
    assert.deepEqual(report.projects[0].lanes.map(({ id, task, group }) => [id, task, group]), [["a", "Add a page", "leave"]])
    assert.equal(state(), before)
    assert.throws(() => btrain("factory", "intake", "--days", "0"), /--days with a number/)
  })
})
