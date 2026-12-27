// The local dashboard server: it accepts changes only from its own page, and
// its page shows every lane value as text. The script is started as the real
// child process (`node scripts/serve-dashboard.js`) with a fake `btrain` first
// on PATH, so a refused request can be checked against the commands it ran.
import "./helpers/session-env.mjs"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import vm from "node:vm"
import { describe, it } from "node:test"
import { setTimeout as delay } from "node:timers/promises"

const DASHBOARD_PATH = path.resolve("scripts/serve-dashboard.js")

const REPOS = [{ name: "alpha", path: "/tmp/alpha", enabled: true }]
const STATUS = [{
  name: "alpha",
  path: "/tmp/alpha",
  current: { status: "idle" },
  lanes: [{ _laneId: "a", status: "needs-review", task: "a task", owner: "claude", reviewer: "cursor-reviewer", lockPaths: ["src/core.mjs"] }],
}]

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
}

// A fake `btrain` that appends every invocation to one log and prints the
// prepared JSON for `repos --json` and `status --json`. `readDelaySeconds`
// makes both reads slow, so a test can see what the server does while one is
// still running; `failStatus` makes `status --json` fail. A change to a repo
// logs a second line when it ends, takes half a second, and fails for a path
// that ends in `broken`.
async function writeFakeBtrain(bin, { reposPath, statusPath, argsLog, readDelaySeconds = 0, failStatus = false, slowChanges = false }) {
  await fs.mkdir(bin, { recursive: true })
  const wait = readDelaySeconds > 0 ? `sleep ${readDelaySeconds}; ` : ""
  const status = failStatus
    ? 'echo "btrain status failed" >&2; exit 1'
    : `cat ${JSON.stringify(statusPath)}`
  await fs.writeFile(path.join(bin, "btrain"), [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
    'case "$1 $2" in',
    `  "repos --json") ${wait}cat ${JSON.stringify(reposPath)} ;;`,
    `  "status --json") ${wait}${status} ;;`,
    ...(slowChanges ? [
      `  repos*) sleep 0.5; printf 'end %s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
      '    case "$*" in *broken) exit 1 ;; esac ;;',
    ] : []),
    "esac",
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 })
}

// `prepare` can lay out files under the temporary root — a repo with its own
// `.btrain/project.toml`, say — and return the status and repos JSON that name
// them, for the values the server reads from disk rather than from `btrain`.
async function startDashboard(t, { status = STATUS, repos = REPOS, prepare, readDelaySeconds = 0, failStatus = false, slowChanges = false, namedPort } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-dashboard-server-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const prepared = prepare ? await prepare(root) : {}
  const argsLog = path.join(root, "btrain-args.log")
  const reposPath = path.join(root, "repos.json")
  const statusPath = path.join(root, "status.json")
  await fs.writeFile(reposPath, JSON.stringify(prepared.repos || repos), "utf8")
  await fs.writeFile(statusPath, JSON.stringify(prepared.status || status), "utf8")
  const bin = path.join(root, "bin")
  await writeFakeBtrain(bin, { reposPath, statusPath, argsLog, readDelaySeconds, failStatus, slowChanges })

  const port = await freePort()
  // `namedPort` starts the server for a port a test may not open, such as 80,
  // while it really listens on the free one.
  const preload = path.join(root, "listen.cjs")
  await fs.writeFile(preload, [
    'const { Server } = require("node:net")',
    "const { listen } = Server.prototype",
    `Server.prototype.listen = function (port, ...rest) { return listen.call(this, port === ${Number(namedPort)} ? ${port} : port, ...rest) }`,
    "",
  ].join("\n"), "utf8")
  const child = spawn(process.execPath, [...(namedPort ? ["--require", preload] : []), DASHBOARD_PATH], {
    cwd: root,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PORT: String(namedPort || port) },
    stdio: ["ignore", "pipe", "pipe"],
  })
  // Stop the child in every test, including a failing one.
  t.after(() => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once("exit", resolve)
    child.kill("SIGKILL")
  }))
  let stderr = ""
  child.stderr.setEncoding("utf8")
  child.stderr.on("data", (chunk) => { stderr += chunk })
  await new Promise((resolve, reject) => {
    const failed = setTimeout(() => reject(new Error(`dashboard did not start: ${stderr}`)), 15_000)
    child.stdout.on("data", (chunk) => { if (String(chunk).includes("running")) { clearTimeout(failed); resolve() } })
    child.once("exit", (code) => { clearTimeout(failed); reject(new Error(`dashboard exited ${code}: ${stderr}`)) })
  })

  const request = (route, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let data = ""
      res.setEncoding("utf8")
      res.on("data", (chunk) => { data += chunk })
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }))
    })
    req.on("error", reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
  const ranCommands = async () => (await fs.readFile(argsLog, "utf8").catch(() => "")).split("\n").filter(Boolean)
  return { port, request, ranCommands }
}

const jsonPost = (overrides = {}) => ({
  method: "POST",
  body: JSON.stringify({ action: "disable", path: "/tmp/alpha" }),
  ...overrides,
  headers: { "Content-Type": "application/json", ...overrides.headers },
})

describe("dashboard server request handling", () => {
  it("answers only on its own host and port", async (t) => {
    const { port, request } = await startDashboard(t)
    const own = await request("/api/health")
    assert.equal(own.status, 200)
    assert.deepEqual(JSON.parse(own.body), { ok: true, scope: "global", port })
    assert.equal((await request("/api/health", { headers: { host: `localhost:${port}` } })).status, 200)
    assert.equal((await request("/", { headers: { host: `localhost:${port}` } })).status, 200)

    for (const host of ["btrain.example", `btrain.example:${port}`, "127.0.0.1", "localhost", `127.0.0.1:${port + 1}`, `127.0.0.1:${port}.btrain.example`]) {
      for (const route of ["/", "/api/status", "/api/health"]) {
        const refused = await request(route, { headers: { host } })
        assert.equal(refused.status, 403, `Host "${host}" must be refused on ${route}`)
      }
    }
    // A client that sends no Host header at all names no host either.
    const withoutHost = await new Promise((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => socket.write("GET /api/status HTTP/1.0\r\n\r\n"))
      let data = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk) => { data += chunk })
      socket.on("end", () => resolve(data))
      socket.on("error", reject)
    })
    assert.match(withoutHost, /^HTTP\/1\.1 403 /)
  })

  it("answers on port 80 with and without the port, which browsers leave out", async (t) => {
    const { request, ranCommands } = await startDashboard(t, { namedPort: 80 })
    for (const host of ["127.0.0.1", "localhost", "127.0.0.1:80", "localhost:80"]) {
      assert.equal((await request("/api/health", { headers: { host } })).status, 200, `Host "${host}" must be accepted`)
      const changed = await request("/api/repositories", jsonPost({ headers: { host, Origin: `http://${host}` } }))
      assert.equal(changed.status, 200, `Origin "http://${host}" must be accepted`)
    }
    const accepted = (await ranCommands()).length
    for (const host of ["btrain.example", "127.0.0.1:3333"]) {
      assert.equal((await request("/api/health", { headers: { host } })).status, 403, `Host "${host}" must be refused`)
    }
    for (const Origin of ["https://localhost", "http://btrain.example"]) {
      assert.equal((await request("/api/repositories", jsonPost({ headers: { host: "localhost", Origin } }))).status, 403)
    }
    assert.equal((await ranCommands()).length, accepted, "a refused request must start no btrain command")
  })

  it("refuses a repository change from a foreign host and runs no command", async (t) => {
    const { port, request, ranCommands } = await startDashboard(t)
    const refused = await request("/api/repositories", jsonPost({ headers: { host: "btrain.example", Origin: "http://btrain.example" } }))
    assert.equal(refused.status, 403)
    assert.deepEqual(await ranCommands(), [], "a refused request must start no btrain command")
    assert.equal(refused.headers["access-control-allow-origin"], undefined)
    assert.equal((await request("/api/repositories", jsonPost({ headers: { host: `127.0.0.1:${port + 1}` } }))).status, 403)
    assert.deepEqual(await ranCommands(), [])
  })

  it("refuses a repository change from a foreign origin and runs no command", async (t) => {
    const { request, ranCommands } = await startDashboard(t)
    for (const foreign of ["http://btrain.example", "https://127.0.0.1", "null", "http://127.0.0.1.btrain.example"]) {
      const refused = await request("/api/repositories", jsonPost({ headers: { Origin: foreign } }))
      assert.equal(refused.status, 403, `Origin "${foreign}" must be refused`)
      assert.equal(refused.headers["access-control-allow-origin"], undefined, "the dashboard adds no CORS headers")
    }
    assert.deepEqual(await ranCommands(), [], "a refused request must start no btrain command")
  })

  it("refuses a repository change that is not application/json and runs no command", async (t) => {
    const { request, ranCommands } = await startDashboard(t)
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/jsonp", ""]) {
      const refused = await request("/api/repositories", jsonPost({ headers: { "Content-Type": type } }))
      assert.equal(refused.status, 415, `Content-Type "${type}" must be refused`)
    }
    const missing = await request("/api/repositories", { method: "POST", body: JSON.stringify({ action: "disable", path: "/tmp/alpha" }) })
    assert.equal(missing.status, 415, "a POST with no content type must be refused")
    assert.deepEqual(await ranCommands(), [], "a refused request must start no btrain command")
  })

  it("enables, disables and removes a repository from its own page at both hosts", async (t) => {
    const { port, request, ranCommands } = await startDashboard(t)
    for (const host of ["127.0.0.1", "localhost"]) {
      for (const action of ["enable", "disable", "remove"]) {
        const answer = await request("/api/repositories", {
          method: "POST",
          headers: { host: `${host}:${port}`, Origin: `http://${host}:${port}`, "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ action, path: "/tmp/alpha" }),
        })
        assert.equal(answer.status, 200, `${action} at ${host} must be accepted`)
        assert.deepEqual(JSON.parse(answer.body), { ok: true })
        assert.equal(answer.headers["access-control-allow-origin"], undefined)
      }
    }
    assert.deepEqual(await ranCommands(), [
      "repos enable /tmp/alpha", "repos disable /tmp/alpha", "repos remove /tmp/alpha",
      "repos enable /tmp/alpha", "repos disable /tmp/alpha", "repos remove /tmp/alpha",
    ])
  })

  it("accepts a repository change with no Origin header", async (t) => {
    const { request, ranCommands } = await startDashboard(t)
    const answer = await request("/api/repositories", jsonPost())
    assert.equal(answer.status, 200)
    assert.deepEqual(await ranCommands(), ["repos disable /tmp/alpha"])
  })

  it("runs repository changes one at a time, also after one fails", async (t) => {
    const { request, ranCommands } = await startDashboard(t, { slowChanges: true })
    const paths = ["/tmp/alpha", "/tmp/broken", "/tmp/gamma"]
    const answers = await Promise.all(paths.map((target) => request("/api/repositories", jsonPost({ body: JSON.stringify({ action: "disable", path: target }) }))))
    assert.deepEqual(answers.map((answer) => answer.status), [200, 400, 200])
    // Every change ends before the next one starts, whatever order they came in.
    const log = await ranCommands()
    assert.equal(log.length, 6)
    for (let i = 0; i < log.length; i += 2) assert.equal(log[i + 1], `end ${log[i]}`)
  })

  it("still rejects an unsupported action from its own page", async (t) => {
    const { request, ranCommands } = await startDashboard(t)
    const answer = await request("/api/repositories", jsonPost({ body: JSON.stringify({ action: "rm -rf", path: "/tmp/alpha" }) }))
    assert.equal(answer.status, 400)
    assert.match(JSON.parse(answer.body).error, /Unsupported repo action/)
    assert.deepEqual(await ranCommands(), [])
  })
})

// The page's own script, run with a small fake document, so the rendered HTML
// is checked the way a browser would build it.
async function renderPage(t, options = {}) {
  const { request } = await startDashboard(t, options)
  const page = await request("/")
  assert.equal(page.status, 200)
  const apiStatus = JSON.parse((await request("/api/status")).body)
  const script = /<script>([\s\S]*)<\/script>/.exec(page.body)[1]
  const elements = new Map()
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, { id, innerHTML: "", textContent: "", addEventListener() {}, classList: { add() {}, remove() {}, contains: () => false } })
    }
    return elements.get(id)
  }
  const context = {
    document: { getElementById: element, createElement: () => ({ innerHTML: "" }), querySelectorAll: () => [], addEventListener() {} },
    window: {},
    fetch: async () => ({ ok: true, json: async () => apiStatus }),
    setInterval: () => 0,
    setTimeout: (fn) => { fn(); return 0 },
    console,
    Set, Map, JSON, Date, Math, String, Number, Array, Object, Promise, encodeURIComponent,
  }
  context.window = context
  vm.createContext(context)
  vm.runInContext(script, context)
  // fetchStatus runs at load; let its awaits settle.
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve))
  return {
    cards: element("lanes-container").innerHTML,
    indicators: element("lane-indicators-container").innerHTML,
    repoControls: element("repo-controls").innerHTML,
    agents: element("agents-container").innerHTML,
    unavailable: element("unavailable-repos").innerHTML,
    summary: element("network-summary").innerHTML,
    page: page.body,
  }
}

const INJECTION = '"><img src=x onerror=alert(1)>'

describe("dashboard page rendering", () => {
  it("shows an owner, reviewer, repair owner and lock path as text", async (t) => {
    const { cards } = await renderPage(t, { status: [{
      name: "alpha",
      path: "/tmp/alpha",
      current: { status: "idle" },
      lanes: [{
        _laneId: "a",
        status: "repair-needed",
        task: `task ${INJECTION}`,
        owner: `writer ${INJECTION}`,
        reviewer: '<script>alert("reviewer")</script>',
        repairOwner: `fixer ${INJECTION}`,
        lockPaths: [`src/${INJECTION}.mjs`],
      }],
    }] })
    assert.doesNotMatch(cards, /<img/, "no lane value may open a tag")
    assert.doesNotMatch(cards, /<script/, "no lane value may open a script")
    for (const shown of ['writer "&gt;&lt;img', "&lt;script&gt;alert(", 'fixer "&gt;&lt;img', 'task "&gt;&lt;img']) {
      assert.ok(cards.includes(shown), `${shown} must appear as text`)
    }
    assert.ok(cards.includes('src/"&gt;&lt;img src=x onerror=alert(1)&gt;.mjs'), "a lock path must appear as text")
  })

  // The rest of what a lane card and its indicator insert: the delegation
  // packet summary, the review display that replaces the status, and the full
  // detail text.
  it("shows a lane's packet summary, display status and detail text as text", async (t) => {
    const { cards, indicators } = await renderPage(t, { status: [{
      name: "alpha",
      path: "/tmp/alpha",
      current: { status: "idle" },
      lanes: [{
        _laneId: "a",
        status: "needs-review",
        task: "a task",
        owner: "claude",
        reviewer: "cursor-reviewer",
        review: { display: `review ${INJECTION}`, reviewer: `tier ${INJECTION}` },
        delegationPacket: { objective: `objective ${INJECTION}`, doneWhen: `done ${INJECTION}` },
        lockPaths: [],
      }],
    }] })
    for (const rendered of [cards, indicators]) {
      assert.doesNotMatch(rendered, /<img/, "no lane value may open a tag")
    }
    for (const shown of ['objective "&gt;&lt;img', 'done "&gt;&lt;img', '[review "&gt;&lt;img']) {
      assert.ok(cards.includes(shown), `${shown} must appear as text`)
    }
    assert.ok(cards.includes('reviewer tier "&gt;&lt;img'), "the review line in the detail text must appear as text")
    assert.match(indicators, /title="alpha \/\/ REVIEW &quot;&gt;&lt;IMG/, "the display status in an attribute keeps its quotes escaped")
  })

  it("shows an active agent name as text", async (t) => {
    const { agents } = await renderPage(t, {
      prepare: async (root) => {
        const repoPath = path.join(root, "repo")
        await fs.mkdir(path.join(repoPath, ".btrain"), { recursive: true })
        // The agent name is read from the repo's own project.toml, not from
        // the `btrain` output, so it reaches the page by another path. The
        // quote inside the name is escaped the way TOML escapes it, so the
        // name is a string the file really holds.
        await fs.writeFile(
          path.join(repoPath, ".btrain", "project.toml"),
          `[agents]\nactive = [\n  ${JSON.stringify(`claude ${INJECTION}`)},\n]\n`,
          "utf8",
        )
        return {
          status: [{ name: "alpha", path: repoPath, current: { status: "idle" }, lanes: [] }],
          repos: [{ name: "alpha", path: repoPath, enabled: true }],
        }
      },
    })
    assert.doesNotMatch(agents, /<img/, "an agent name may not open a tag")
    assert.ok(agents.includes('claude "&gt;&lt;img src=x onerror=alert(1)&gt;'), "an agent name must appear as text")
  })

  it("keeps a lane id and status out of class names, ids and onclick text", async (t) => {
    const { cards, indicators } = await renderPage(t, { status: [{
      name: `repo ${INJECTION}`,
      path: `/tmp/${INJECTION}`,
      current: { status: "idle" },
      lanes: [{ _laneId: `a${INJECTION}`, status: `needs-review" onmouseover="alert(1)`, task: "a task", owner: "claude", reviewer: "cursor-reviewer", lockPaths: [] }],
    }] })
    for (const rendered of [cards, indicators]) {
      assert.doesNotMatch(rendered, /<img/, "no lane value may open a tag")
    }
    // The status reaches class names and a workflow attribute, the id an
    // element id and the argument of an onclick handler: both keep only the
    // characters a status and a lane id are made of.
    assert.ok(cards.includes('data-status="needs-reviewonmouseoveralert1"'), "the status keeps only its safe characters")
    assert.match(indicators, /class="indicator-pill status-needs-reviewonmouseoveralert1 /)
    assert.match(indicators, /class="lane-box needs-reviewonmouseoveralert1"/)
    const [, cardId] = /id="card-([A-Za-z0-9_-]*)"/.exec(cards)
    assert.match(cardId, /-aimgsrcxonerroralert1$/, "the lane id keeps only its safe characters")
    assert.ok(cards.includes(`onclick="toggleCard('${cardId}')"`), "the handler names the card's own id")
    assert.ok(indicators.includes(`onclick="scrollToCard('${cardId}', event)"`), "the indicator names the card's own id")
    assert.ok(cards.includes('LANE a"&gt;&lt;img'), "the lane id is still shown as text")
  })

  it("shows a repository name, path and agent name as text", async (t) => {
    const { repoControls, unavailable } = await renderPage(t, {
      status: [{ name: `repo ${INJECTION}`, path: "/tmp/alpha", current: { status: "missing" }, lanes: [] }],
      repos: [{ name: `repo ${INJECTION}`, path: `/tmp/${INJECTION}`, enabled: true }],
    })
    assert.doesNotMatch(repoControls, /<img/)
    assert.doesNotMatch(unavailable, /<img/)
    assert.ok(repoControls.includes('repo "&gt;&lt;img'), "a repo name must appear as text")
    assert.ok(unavailable.includes('repo "&gt;&lt;img'), "an unavailable repo name must appear as text")
    assert.match(repoControls, /data-repo-path="[^"]*&quot;&gt;&lt;img/, "a repo path in an attribute keeps its quotes escaped")
    assert.match(repoControls, /aria-label="Toggle [^"]*&quot;&gt;&lt;img/, "a repo name in an attribute keeps its quotes escaped")
  })

  it("renders an ordinary lane unchanged", async (t) => {
    const { cards, indicators } = await renderPage(t)
    assert.match(cards, /data-status="needs-review"/)
    assert.match(cards, /LANE a</)
    assert.match(cards, /\[needs-review\]/)
    assert.match(cards, /<strong style="color:#ff00ff">claude<\/strong>/)
    assert.match(cards, /src\/core\.mjs/)
    assert.match(indicators, /class="indicator-pill status-needs-review/)
    assert.match(indicators, /onclick="scrollToCard\('[A-Za-z0-9_-]+-a', event\)"/)
  })
})

// The agents the header shows come from each repo's own `.btrain/project.toml`,
// which the script reads itself.
describe("dashboard active agents", () => {
  const withProjectToml = (toml) => ({
    prepare: async (root) => {
      const repoPath = path.join(root, "repo")
      await fs.mkdir(path.join(repoPath, ".btrain"), { recursive: true })
      await fs.writeFile(path.join(repoPath, ".btrain", "project.toml"), toml, "utf8")
      return {
        status: [{ name: "alpha", path: repoPath, current: { status: "idle" }, lanes: [] }],
        repos: [{ name: "alpha", path: repoPath, enabled: true }],
      }
    },
  })

  const activeAgentsOf = async (t, toml) => {
    const { request } = await startDashboard(t, withProjectToml(toml))
    return JSON.parse((await request("/api/status")).body).activeAgents
  }

  it("reads a multi-line active list with comments, quotes and a trailing comma", async (t) => {
    const agents = await activeAgentsOf(t, [
      "# the project's own comment",
      "[lanes]",
      "per_agent = 3",
      "",
      "[agents]",
      "active = [",
      '  "codex",        # the writer',
      "  'claude-reviewer',",
      '  "cursor # reviewer",',
      "]",
      "",
    ].join("\n"))
    assert.deepEqual(agents, ["claude-reviewer", "codex", "cursor # reviewer"])
  })

  it("reads the active list of the agents table only", async (t) => {
    const agents = await activeAgentsOf(t, [
      "[tools]",
      'active = ["ghost"]',
      "",
      "[agents]",
      'active = ["codex", "claude"]',
      "",
      "[agents.runners]",
      'active = ["runner-only"]',
      "",
    ].join("\n"))
    assert.deepEqual(agents, ["claude", "codex"], "only the [agents] table names an active agent")
  })

  it("treats an array-of-tables header as the end of the agents table", async (t) => {
    assert.deepEqual(await activeAgentsOf(t, '[agents]\n[[tools]]\nactive = ["ghost"]\n'), [],
      "[[tools]] ends the [agents] table")
    assert.deepEqual(await activeAgentsOf(t, '[agents]\n[[agents]]\nactive = ["ghost"]\n'), [],
      "[[agents]] is an array of tables, not the [agents] table")
    assert.deepEqual(await activeAgentsOf(t, [
      "[[tools]]",
      'active = ["ghost"]',
      "",
      "[agents]",
      'active = ["codex"]',
      "",
    ].join("\n")), ["codex"], "the [agents] table after an array of tables is still read")
  })

  it("reads the agents of this repository's own project.toml", async (t) => {
    const own = await fs.readFile(path.resolve(".btrain/project.toml"), "utf8")
    const agents = await activeAgentsOf(t, own)
    assert.ok(agents.includes("claude"), `the real file names claude, read: ${JSON.stringify(agents)}`)
    assert.ok(agents.includes("cursor-reviewer"), "the real file names cursor-reviewer")
    // `[agents.runners]` below the list maps an agent to a command line; none
    // of those commands is an active agent.
    for (const agent of agents) {
      assert.doesNotMatch(agent, /\s-m\s|codex -m/, `${agent} is a runner command, not an agent`)
    }
  })

  it("returns no empty agent name and no agents without an agents table", async (t) => {
    assert.deepEqual(await activeAgentsOf(t, '[agents]\nactive = ["codex", "", \'  \',]\n'), ["codex"])
    assert.deepEqual(await activeAgentsOf(t, '[lanes]\nper_agent = 3\nactive = ["ghost"]\n'), [])
  })
})

// `ACTIVE_STATUSES` at the top of src/brain_train/transitions.mjs is the
// workflow's own list of statuses in which some agent owes the lane an action.
// It is not exported, so this reads it from the source text; the dashboard must
// name every one of them, so that a new status cannot be forgotten here.
function activeStatusesFromSource(source) {
  const list = /const ACTIVE_STATUSES = \[([\s\S]*?)\]/.exec(source)
  assert.ok(list, "ACTIVE_STATUSES must still be declared in src/brain_train/transitions.mjs")
  const statuses = [...list[1].matchAll(/"([^"]+)"/g)].map((match) => match[1])
  assert.ok(statuses.includes("needs-review"), "ACTIVE_STATUSES must still be a list of status names")
  return statuses
}

describe("dashboard lane statuses", () => {
  it("names every active status in its hot seat and its status classes", async (t) => {
    const transitions = await fs.readFile(path.resolve("src/brain_train/transitions.mjs"), "utf8")
    // `fix-confirmation` (spec 023 FR-10) is an active status the workflow's
    // own list has not caught up with; the dashboard must cover it too.
    const statuses = [...new Set([...activeStatusesFromSource(transitions), "fix-confirmation"])]
    const lanes = statuses.map((status, index) => ({
      _laneId: `l${index}`,
      status,
      task: `a ${status} task`,
      owner: "claude",
      reviewer: "cursor-reviewer",
      repairOwner: "codex",
      lockPaths: [],
    }))

    const { request } = await startDashboard(t, {
      status: [{ name: "alpha", path: "/tmp/alpha", current: { status: "idle" }, lanes }],
    })
    const payload = JSON.parse((await request("/api/status")).body)
    for (const status of statuses) {
      const lane = payload.lanes.find((candidate) => candidate.status === status)
      assert.ok(lane, `a ${status} lane must be reported`)
      assert.notEqual(lane.hotSeat, "Unassigned", `a ${status} lane must name the agent whose turn it is`)
    }

    const page = (await request("/")).body
    const classNames = JSON.parse(/const statusClassNames = (\{[\s\S]*?\});/.exec(page)[1])
    for (const status of statuses) {
      assert.equal(classNames[status], `status-${status}`, `${status} must have a status class`)
      assert.ok(page.includes(`.status-${status} {`), `${status} must have a style of its own`)
    }
  })

  it("puts the owner of a fix-confirmation lane in the hot seat", async (t) => {
    const { cards, indicators, page } = await renderPage(t, {
      status: [{
        name: "alpha",
        path: "/tmp/alpha",
        current: { status: "idle" },
        lanes: [{
          _laneId: "a",
          status: "fix-confirmation",
          task: "confirm the reviewer's fix",
          owner: "claude",
          reviewer: "cursor-reviewer",
          lockPaths: [],
        }],
      }],
    })
    assert.match(cards, /data-status="fix-confirmation"/)
    assert.match(cards, /class="lane-status status-fix-confirmation"/)
    assert.match(cards, /HOTSEAT \/\/ claude/, "the owner acts next in fix-confirmation")
    assert.match(indicators, /class="indicator-pill status-fix-confirmation active"/)
    assert.match(page, /--fix-confirmation:/, "the status needs a colour of its own")
    assert.match(page, /\.lane-box\.fix-confirmation \{/)
    assert.match(page, /\.lane-card\[data-status="fix-confirmation"\]/)
  })
})

// `btrain status` can take seconds. The status route must not hold the server
// while it runs, and two requests that arrive together must share one call.
describe("dashboard status route", () => {
  it("answers health while a status call runs and shares one status command", async (t) => {
    const { request, ranCommands } = await startDashboard(t, { readDelaySeconds: 2 })
    const first = request("/api/status")
    const second = request("/api/status")
    await delay(250)

    const startedAt = Date.now()
    const health = await request("/api/health")
    const healthMs = Date.now() - startedAt
    assert.equal(health.status, 200)
    assert.ok(healthMs < 1000, `health answered in ${healthMs}ms while a status call was running`)

    const answers = await Promise.all([first, second])
    for (const answer of answers) {
      assert.equal(answer.status, 200)
      assert.equal(JSON.parse(answer.body).repositories.length, 1)
    }
    assert.deepEqual(JSON.parse(answers[0].body), JSON.parse(answers[1].body))
    const commands = await ranCommands()
    assert.equal(commands.filter((command) => command === "status --json").length, 1,
      `two status requests must start one status command, ran: ${JSON.stringify(commands)}`)
    assert.equal(commands.filter((command) => command === "repos --json").length, 1)
  })

  it("reports a failed status read as a fixed message with no path", async (t) => {
    const { request } = await startDashboard(t, { failStatus: true })
    const answer = await request("/api/status")
    assert.equal(answer.status, 200)
    const payload = JSON.parse(answer.body)
    assert.deepEqual(
      { ...payload, error: undefined },
      { scope: "global", repositories: [], lanes: [], activeAgents: [], unavailableRepos: [], repoControls: [], error: undefined },
      "a failed read keeps the empty answer",
    )
    assert.ok(payload.error, "a failed read is reported")
    assert.doesNotMatch(payload.error, /\//, "the message names no path")
    assert.doesNotMatch(payload.error, /tmp|node|Error:/, "the message is fixed text, not the command's own")
  })

  it("shows the failure on the page instead of an empty network", async (t) => {
    const { summary } = await renderPage(t, { failStatus: true })
    assert.doesNotMatch(summary, /0 healthy repos/, "a failed read is not an empty network")
    assert.match(summary, /btrain/i)
  })
})
