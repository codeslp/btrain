import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, it } from "node:test"
import { collectDashboard, findBlockers, listProjects, nextAlerts, publishDashboard, readChecks, renderDashboard, runDashboard } from "../src/brain_train/factory/dashboard.mjs"

const NOW = Date.parse("2026-01-10T12:00:00Z")
const HOUR = 3_600_000
const timeZone = "UTC"
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim()
const project = (extra = {}) => ({ project: "/work/app", sessions: 0, lanes: [], old: 0, pulls: [], ...extra })
const facts = (extra = {}) => ({ now: NOW, projects: [project()], providers: {}, factory: null, unread: [], ...extra })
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
      unread: [{ source: "/work/site", label: "site" }],
    })
    assert.equal(text, [
      "*btrain dashboard* · updated Jan 10, 12:00 PM", "",
      ":red_circle: *Blocked (2)*",
      "• *Codex is out*: usage limit reached, back by Jan 12, 12:00 PM. Waiting for it: app lane a.",
      "• *app* pull request 8: 2 checks failed (unit, lint)",
      ":warning: Could not read all of: site", "",
      ":large_green_circle: *Running*",
      "• *app*: 2 active sessions, checks on pull request 7", "",
      ":white_circle: *Waiting*",
      "• *app*: b (review); c (finished, can be closed)", "",
      "_Lanes with no change in 14 days: dusty 3_", "_Quiet: still_",
    ].join("\n"))
    assert.match(render({ unread: [{ source: "providers", label: "the model providers" }] }), /^:warning: \*Blocked:\* nothing found, but the check is not complete$/m)
    assert.match(render(), /:white_check_mark: \*Blocked:\* nothing[\s\S]*Running:\* nothing/)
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
    const [full, fuller, other] = ["9 GB is free.", "8 GB is free.", "No power."].map((blocked) => keys({ blocked })[0])
    assert.match(full, /^factory:blocked:/)
    assert.equal(full, fuller)
    assert.notEqual(full, other)
    const asks = (question) => keys({ features: [{ id: "z", repo: "app", state: "parked", parked: { question } }] })[0]
    assert.notEqual(asks("Use port 1?"), asks("Use port 2?"))
    assert.match(render({ factory: factory({ status: "ended" }) }), /Blocked:\* nothing[\s\S]*ended with 1 open question/)
    const hostile = render({ factory: factory({ blocked: "<!channel>", features: [] }), projects: [project({ project: "/work/<!here>", sessions: 1, pulls: [{ number: 1, failed: ["<@U9>"], pending: [] }] })] })
    assert.doesNotMatch(hostile, /<[!@]/)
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
    assert.deepEqual(readChecks([{ ...run("test", "FAILURE", "1"), workflowName: "CI" }, { ...run("test", "SUCCESS", "2"), workflowName: "Nightly" }]).failed, ["test"])
    for (const result of ["CANCELLED", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED"]) assert.deepEqual(readChecks([run("a", result, "1")]).failed, ["a"])
    assert.deepEqual(readChecks([run("unit", "FAILURE", "2026-01-01"), run("unit", "", "0001-01-01T00:00:00Z", "QUEUED")]), { failed: [], pending: ["unit"] })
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
    const blocker = { source: "s", key: "k", text: "Stuck" }
    /** Each step is [minute, is it there, was its source unread]. Returns the minutes with an alert. */
    const alerts = (...steps) => {
      let seen = {}
      return steps.filter(([minute, there, unread]) => {
        const next = nextAlerts(seen, there ? [blocker] : [], NOW + minute * 60_000, unread ? [{ source: "s" }] : [])
        seen = next.seen
        for (const { key } of next.alerts) seen[key].told = true
        return next.alerts.length
      }).map(([minute]) => minute)
    }
    assert.deepEqual(alerts([0, true], [5, false], [10, true], [15, true], [20, true]), [15])
    assert.deepEqual(alerts([0, true], [5, true], [500, true], [505, true], [1000, true]), [5], "the computer slept")
    assert.deepEqual(alerts([0, true], [480, true], [485, true]), [485], "one sighting before a long sleep")
    assert.deepEqual(alerts([0, true], [5, true], [10, false], [50, true], [55, true]), [5], "back within the hour")
    assert.deepEqual(alerts([0, true], [5, true], [10, false], [80, false], [85, true], [90, true]), [5, 90], "a new blocker")
    assert.deepEqual(alerts([0, true], [5, true], [10, false, true], [200, false, true], [205, true], [210, true]), [5], "unread is not gone")
  })

  it("tells a source that it could not read from one without blockers", async (t) => {
    const root = await folder(t)
    await fs.writeFile(path.join(root, "providers.json"), "{")
    await fs.mkdir(path.join(root, "runs/run-1"), { recursive: true })
    await fs.writeFile(path.join(root, "active.json"), JSON.stringify({ run: "run-1" }))
    await fs.writeFile(path.join(root, "runs/run-1/events.jsonl"), "damaged\n{}\n")
    const app = path.join(root, "app")
    await fs.mkdir(app)
    const run = async (program) => (program === "gh" ? { ok: false, out: "", err: "offline" } : { ok: true, out: "https://github.com/example/app.git", err: "" })
    const { unread } = await collectDashboard({ home: root, root, projects: [app], now: NOW, run, btrain: async () => ({ lanes: [], base: "" }), config: async () => null })
    assert.deepEqual(unread.map(({ source }) => source).sort(), [app, "factory", "providers"].sort())
  })

  it("posts and pins one message, then edits it", async (t) => {
    const file = path.join(await folder(t), "state", "C1.json")
    const slack = fakeSlack({ "pins.add": ["too_many_pins"] })
    const publish = (extra, minutes, use = slack) => publishDashboard(facts({ ...extra, now: NOW + minutes * 60_000 }), { file, channel: "C1", token: "t", operator: "U1", timeZone, fetchImpl: use.fetchImpl })
    assert.deepEqual(await publish({ providers: out() }, 0), { ts: "1.0", pinned: false, pinError: "too_many_pins", alerts: 0 })
    const parked = { factory: { run: "r", status: "running", running: [], features: [{ id: "z", repo: "app", state: "parked", parked: { question: "Which?" } }] } }
    assert.deepEqual(await publish({ providers: out(), ...parked }, 5), { ts: "1.0", pinned: true, pinError: "", alerts: 0 })
    assert.equal((await publish({ providers: out(), ...parked }, 10)).alerts, 1)
    assert.equal((await publish({ providers: out(), ...parked }, 15)).alerts, 0)
    assert.deepEqual(slack.methods(), ["chat.postMessage", "pins.add", "chat.update", "pins.add", "chat.update", "chat.postMessage", "chat.update"])
    const reply = slack.calls[5][1]
    assert.equal(reply.thread_ts, "1.0")
    assert.match(reply.text, /^<@U1> Now blocked: \*Question\*/)
    assert.ok(slack.calls.filter(([method]) => method === "chat.update").every(([, { ts }]) => ts === "1.0"))

    const unread = [{ source: "providers", label: "the model providers" }]
    for (const minutes of [100, 200]) await publish({ unread }, minutes)
    for (const minutes of [205, 210]) assert.equal((await publish({ providers: out() }, minutes)).alerts, 0, "unread is not gone")

    const busy = fakeSlack({ "chat.update": ["service_unavailable"] })
    await assert.rejects(publish({}, 20, busy), /service_unavailable/)
    assert.deepEqual(busy.methods(), ["chat.update"], "a short failure makes no second message")
    for (const error of ["message_not_found", "cant_update_message"]) {
      const deleted = fakeSlack({ "chat.update": [error], "pins.add": ["already_pinned"] })
      assert.equal((await publish({}, 25, deleted)).pinned, true)
      assert.deepEqual(deleted.methods(), ["chat.update", "chat.postMessage", "pins.add"])
    }
  })

  it("makes one message when a pass stops early or two run at once", async (t) => {
    const file = path.join(await folder(t), "C1.json")
    const publish = (slack) => publishDashboard(facts(), { file, channel: "C1", token: "t", operator: "U1", timeZone, fetchImpl: slack.fetchImpl })
    const slack = fakeSlack()
    const stops = { fetchImpl: (url, init) => { if (/pins/.test(url)) throw Object.assign(new Error("stop"), { name: "Stop" }); return slack.fetchImpl(url, init) } }
    await publish(stops).catch(() => {})
    await Promise.all([publish(slack), publish(slack)])
    assert.equal(slack.methods().filter((method) => method === "chat.postMessage").length, 1)
    await fs.rm(file)
    const both = fakeSlack()
    await Promise.all([publish(both), publish(both)])
    assert.equal(both.methods().filter((method) => method === "chat.postMessage").length, 1)
  })

  it("starts the job only after a first update works", async (t) => {
    const root = await folder(t)
    const home = path.join(root, "bt")
    await fs.mkdir(home)
    const env = { HOME: root, PATH: process.env.PATH, BRAIN_TRAIN_HOME: home }
    const jobs = []
    const act = (options, publish = async () => ({ alerts: 0, pinned: false, pinError: "too_many_pins" })) => runDashboard(root, options, { env, publish, install: async (entry) => jobs.push(entry), pin: async () => "/copy/cli.mjs" })
    const slackFile = path.join(home, "slack.json")
    await assert.rejects(act({ install: true, channel: "C1" }), /no Slack token/)
    await fs.writeFile(slackFile, JSON.stringify({ botToken: "xoxb-test" }), { mode: 0o600 })
    await assert.rejects(act({ install: true, channel: "C1" }), /whom to mention/)
    await fs.writeFile(slackFile, JSON.stringify({ botToken: "xoxb-test", operator: "U12345678" }), { mode: 0o600 })
    env.BTRAIN_SLACK_BOT_TOKEN = "xoxb-other"
    await assert.rejects(act({ install: true, channel: "C1" }), /only a Slack token that is saved/)
    delete env.BTRAIN_SLACK_BOT_TOKEN
    await assert.rejects(act({ install: true, channel: "general" }), /--channel/)
    await assert.rejects(act({ install: true, channel: "C1", also: root }), /does not use btrain/)
    await assert.rejects(act({ install: true, channel: "C1" }, async () => { throw new Error("not_in_channel") }), /not_in_channel/)
    assert.equal(jobs.length, 0)
    assert.match(await act({ install: true, channel: "C1", also: "," }), /did not pin it: too_many_pins\. It is refreshed every 5 minutes/)
    assert.deepEqual(jobs[0].args.slice(1), ["/copy/cli.mjs", "factory", "dashboard", "--post", "--channel", "C1"])
    assert.equal(jobs[0].env.BRAIN_TRAIN_HOME, home)
    assert.match(await act({}), /^\*btrain dashboard\*/)
  })
})
