import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { collectDashboard, findBlockers, listProjects, nextAlerts, publishDashboard, readChecks, renderDashboard } from "../src/brain_train/factory/dashboard.mjs"

const NOW = Date.parse("2026-01-10T12:00:00Z")
const HOUR = 3_600_000
const timeZone = "UTC"
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim()
const project = (extra = {}) => ({ project: "/work/app", sessions: 0, lanes: [], old: 0, pulls: [], ...extra })
const facts = (extra = {}) => ({ now: NOW, projects: [project()], providers: {}, factory: null, notes: [], ...extra })
const out = (extra = {}) => ({ codex: { status: "out", reason: "quota", resetAt: NOW + 48 * HOUR, observedAt: NOW, ...extra } })
const render = (extra) => renderDashboard(facts(extra), { timeZone })

async function folder(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "dashboard-")))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}

/** A Slack that remembers calls. `answers` gives an error for a method, once for each entry. */
function fakeSlack(answers = {}) {
  const calls = []
  const fetchImpl = async (url, { body }) => {
    const method = String(url).split("/").pop()
    const args = JSON.parse(body)
    calls.push([method, args])
    const error = answers[method]?.shift()
    return new Response(JSON.stringify(error ? { ok: false, error } : { ok: true, ts: `${calls.length}.0` }), { status: 200, headers: { "content-type": "application/json" } })
  }
  return { calls, fetchImpl, methods: () => calls.map(([method]) => method) }
}

describe("factory dashboard", () => {
  it("shows what is blocked, runs and waits, and collapses the rest", () => {
    const text = render({
      providers: out(),
      projects: [
        project({ sessions: 2, lanes: [{ id: "a", step: "review", provider: "codex" }, { id: "b", step: "review", provider: "claude" }, { id: "c", landed: true, step: "review", provider: "codex" }], pulls: [{ number: 7, failed: [], pending: ["unit"] }, { number: 8, failed: ["unit", "lint"], pending: ["e2e"] }] }),
        project({ project: "/work/still" }), project({ project: "/work/dusty", old: 3 }),
      ],
      notes: ["site"],
    })
    assert.equal(text, [
      "*btrain dashboard* · updated Jan 10, 12:00 PM", "",
      ":red_circle: *Blocked (2)*",
      "• *Codex is out*: usage limit reached, back by Jan 12, 12:00 PM. Waiting for it: app lane a.",
      "• *app* pull request 8: 2 checks failed (unit, lint)", "",
      ":large_green_circle: *Running*",
      "• *app*: 2 active sessions, checks on pull request 7", "",
      ":white_circle: *Waiting*",
      "• *app*: b (review); c (finished, can be closed)", "",
      "_Lanes with no change in 14 days: dusty 3_", "_Quiet: still_", "_Could not read all of: site_",
    ].join("\n"))
    assert.match(render(), /Blocked:\* nothing[\s\S]*Running:\* nothing/)
  })

  it("shows the factory run, its questions and when it stops", () => {
    const factory = (extra) => ({
      run: "run-1", status: "running", silent: false, blocked: "", reason: "", expires: "2026-01-12T00:00:00Z", running: [{ job: "x-build", kind: "build", feature: "x" }],
      features: [{ id: "x", repo: "app", state: "building" }, { id: "y", repo: "app", state: "queued" }, { id: "z", repo: "app", state: "parked", parked: { question: "Blue or <!channel>?" } }, { id: "w", repo: "app", state: "ready" }], ...extra,
    })
    const text = render({ factory: factory() })
    assert.match(text, /Question\* on app z: Blue or &lt;!channel&gt;\?/)
    assert.match(text, /Factory run\*, ends Jan 12, 12:00 AM: app x \(build\)/)
    assert.match(text, /1 feature in line/)
    assert.match(text, /1 finished feature for you to look at/)
    const keys = (extra) => findBlockers(facts({ factory: factory({ features: [], ...extra }) })).map(({ key }) => key)
    assert.deepEqual(keys({ silent: true }), ["factory:silent"])
    assert.doesNotMatch(render({ factory: factory({ silent: true }) }), /ends Jan 12/)
    assert.deepEqual(keys({ blocked: "The disk is full." }), ["factory:blocked"])
    assert.deepEqual(keys({ status: "paused" }), ["factory:paused"])
    assert.deepEqual(keys({ status: "ended", blocked: "old" }), [])
  })

  it("says when the news about a model is old, and keeps a long list short", () => {
    assert.match(render({ providers: out({ observedAt: NOW - 5 * HOUR, resetAt: NOW - HOUR }) }), /was due back Jan 10, 11:00 AM \(last checked Jan 10, 7:00 AM\)/)
    assert.doesNotMatch(render({ providers: { codex: { status: "available" } } }), /Codex/)
    const text = render({ projects: Array.from({ length: 12 }, (_, at) => project({ project: `/work/p${at}`, sessions: 1 })) })
    assert.match(text, /• \*p7\*: 1 active session\n• and 4 more/)
  })

  it("reads only the newest result of each check", () => {
    const run = (name, conclusion, startedAt, status = "COMPLETED") => ({ name, conclusion, startedAt, status })
    assert.deepEqual(readChecks([run("unit", "SUCCESS", "2026-01-02"), run("unit", "FAILURE", "2026-01-01"), run("lint", "FAILURE", "2026-01-01"), run("lint", "", "2026-01-02", "IN_PROGRESS"), run("skip", "SKIPPED", "1"), { context: "bot", state: "PENDING" }, { context: "deploy", state: "ERROR" }]),
      { failed: ["deploy"], pending: ["lint", "bot"] })
    assert.deepEqual(readChecks(null), { failed: [], pending: [] })
  })

  it("finds who must act next on each lane", async (t) => {
    const root = await folder(t)
    const app = path.join(root, "app")
    await fs.mkdir(app)
    git(app, "init", "-qb", "main")
    const commit = () => { git(app, "commit", "-q", "--allow-empty", "-m", "x"); return git(app, "rev-parse", "HEAD") }
    commit()
    git(app, "remote", "add", "origin", "https://github.com/example/app.git")
    git(app, "checkout", "-qb", "work")
    const reviewed = commit()
    git(app, "branch", "same")
    commit()
    const lane = (id, status, extra) => ({ _laneId: id, status, owner: "codex", reviewer: "claude", lastUpdated: "codex 2026-01-10T01:00:00Z", reviewHead: reviewed, ...extra })
    const lanes = [
      lane("a", "needs-review", { headBranch: "same" }), lane("b", "needs-review", { headBranch: "work" }), lane("c", "needs-review", { reviewer: "codex-reviewer" }),
      lane("d", "in-progress"), lane("e", "pr-review"), lane("f", "in-progress", { owner: "helper" }), lane("g", "in-progress", { lastUpdated: "codex 2025-12-01T01:00:00Z" }),
    ]
    const pull = (number, extra) => ({ number, title: "secret title", updatedAt: "2026-01-09T00:00:00Z", isDraft: false, statusCheckRollup: [{ name: "unit", status: "COMPLETED", conclusion: "FAILURE" }], ...extra })
    const run = async (program, args, cwd) => {
      if (program === "gh") return { ok: true, err: "", out: JSON.stringify(args[0] === "pr" ? [pull(1), pull(2, { isDraft: true }), pull(3, { updatedAt: "2025-12-01T00:00:00Z" })] : []) }
      assert.notEqual(args[0], "status")
      try { return { ok: true, err: "", out: execFileSync(program, args, { cwd, encoding: "utf8", stdio: "pipe" }).trim() } } catch (error) { return { ok: false, out: "", err: String(error.stderr) } }
    }
    const home = path.join(root, "home")
    const session = path.join(home, ".claude/projects/p/s.jsonl")
    await fs.mkdir(path.dirname(session), { recursive: true })
    await fs.writeFile(session, JSON.stringify({ type: "user", cwd: app, entrypoint: "cli", message: { content: "Private words" } }))
    await fs.utimes(session, new Date(NOW - 60_000), new Date(NOW - 60_000))
    const factoryRoot = path.join(root, "factory")
    await fs.mkdir(factoryRoot)
    await fs.writeFile(path.join(factoryRoot, "providers.json"), JSON.stringify({ version: 1, providers: out(), changes: [] }))
    const found = await collectDashboard({ home, root: factoryRoot, projects: [app], now: NOW, run, btrain: async () => ({ lanes, base: "main" }), config: async () => ({ agents: { runners: { helper: "codex -m x" } } }) })
    const [{ lanes: read, ...rest }] = found.projects
    assert.deepEqual(rest, { project: app, sessions: 1, old: 1, pulls: [{ number: 1, failed: ["unit"], pending: [] }] })
    assert.deepEqual(read.map(({ id, step, provider }) => [id, step, provider]), [
      ["a", "review", "claude"], ["b", "new review request", "codex"], ["c", "review", "codex"], ["d", "in-progress", "codex"], ["e", "pull request open", ""], ["f", "in-progress", "codex"],
    ])
    const text = renderDashboard(found, { timeZone })
    assert.match(text, /Waiting for it: app lanes b, c, d, f\./)
    assert.doesNotMatch(text, /Private|secret/)
  })

  it("lists each enabled project that uses btrain once", async (t) => {
    const root = await folder(t)
    const make = async (id) => { const dir = path.join(root, id); await fs.mkdir(path.join(dir, ".btrain"), { recursive: true }); await fs.writeFile(path.join(dir, ".btrain/project.toml"), ""); return dir }
    const [a, b, c, off] = await Promise.all(["a", "b", "c", "off"].map(make))
    await fs.mkdir(path.join(root, "plain"))
    await fs.symlink(a, path.join(root, "link"))
    const home = path.join(root, "btrain-home")
    await fs.mkdir(home)
    await fs.writeFile(path.join(home, "repos.json"), JSON.stringify({ repos: [{ path: a }, { path: off, enabled: false }, { path: path.join(root, "gone") }] }))
    const found = await listProjects({ env: { BRAIN_TRAIN_HOME: home }, settings: { channels: { [path.join(root, "link")]: "C1", [b]: "C1", [path.join(root, "plain")]: "C1" } }, also: [c] })
    assert.deepEqual(found, [a, b, c])
  })

  it("announces a blocker once, and only when it stays", () => {
    const blocker = { key: "k", text: "Stuck" }
    let seen = {}
    const pass = (blockers, minutes) => { const next = nextAlerts(seen, blockers, NOW + minutes * 60_000); seen = next.seen; for (const { key } of next.alerts) seen[key].told = true; return next.alerts.length }
    assert.deepEqual([pass([blocker], 0), pass([], 5), pass([blocker], 10), pass([blocker], 15), pass([blocker], 20)], [0, 0, 0, 1, 0])
    assert.deepEqual([pass([], 25), pass([blocker], 60), pass([blocker], 65)], [0, 0, 0], "back within the hour")
    assert.deepEqual([pass([], 200), pass([blocker], 205), pass([blocker], 210)], [0, 0, 1], "a new blocker much later")
  })

  it("posts and pins one message, then edits it", async (t) => {
    const file = path.join(await folder(t), "state", "C1.json")
    const slack = fakeSlack({ "pins.add": ["too_many_pins"] })
    const publish = (extra, minutes, use = slack) => publishDashboard(facts({ ...extra, now: NOW + minutes * 60_000 }), { file, channel: "C1", token: "t", operator: "U1", timeZone, fetchImpl: use.fetchImpl })
    assert.deepEqual(await publish({ providers: out() }, 0), { ts: "1.0", pinned: false, alerts: 0 })
    const parked = { factory: { run: "r", status: "running", running: [], features: [{ id: "z", repo: "app", state: "parked", parked: { question: "Which?" } }] } }
    assert.deepEqual(await publish({ providers: out(), ...parked }, 5), { ts: "1.0", pinned: true, alerts: 0 })
    assert.equal((await publish({ providers: out(), ...parked }, 10)).alerts, 1)
    assert.equal((await publish({ providers: out(), ...parked }, 15)).alerts, 0)
    assert.deepEqual(slack.methods(), ["chat.postMessage", "pins.add", "chat.update", "pins.add", "chat.update", "chat.postMessage", "chat.update"])
    const reply = slack.calls[5][1]
    assert.equal(reply.thread_ts, "1.0")
    assert.match(reply.text, /^<@U1> Now blocked: \*Question\*/)
    assert.ok(slack.calls.filter(([method]) => method === "chat.update").every(([, { ts }]) => ts === "1.0"))

    const busy = fakeSlack({ "chat.update": ["service_unavailable"] })
    await assert.rejects(publish({}, 20, busy), /service_unavailable/)
    assert.deepEqual(busy.methods(), ["chat.update"], "a short failure makes no second message")
    const deleted = fakeSlack({ "chat.update": ["message_not_found"] })
    await publish({}, 25, deleted)
    assert.deepEqual(deleted.methods(), ["chat.update", "chat.postMessage", "pins.add"])
  })
})
