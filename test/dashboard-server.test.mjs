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
// prepared JSON for `repos --json` and `status --json`.
async function writeFakeBtrain(bin, { reposPath, statusPath, argsLog }) {
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(path.join(bin, "btrain"), [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}`,
    'case "$1 $2" in',
    `  "repos --json") cat ${JSON.stringify(reposPath)} ;;`,
    `  "status --json") cat ${JSON.stringify(statusPath)} ;;`,
    "esac",
    "exit 0",
    "",
  ].join("\n"), { mode: 0o755 })
}

// `prepare` can lay out files under the temporary root — a repo with its own
// `.btrain/project.toml`, say — and return the status and repos JSON that name
// them, for the values the server reads from disk rather than from `btrain`.
async function startDashboard(t, { status = STATUS, repos = REPOS, prepare } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-dashboard-server-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const prepared = prepare ? await prepare(root) : {}
  const argsLog = path.join(root, "btrain-args.log")
  const reposPath = path.join(root, "repos.json")
  const statusPath = path.join(root, "status.json")
  await fs.writeFile(reposPath, JSON.stringify(prepared.repos || repos), "utf8")
  await fs.writeFile(statusPath, JSON.stringify(prepared.status || status), "utf8")
  const bin = path.join(root, "bin")
  await writeFakeBtrain(bin, { reposPath, statusPath, argsLog })

  const port = await freePort()
  const child = spawn(process.execPath, [DASHBOARD_PATH], {
    cwd: root,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PORT: String(port) },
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
        // the `btrain` output, so it reaches the page by another path.
        await fs.writeFile(
          path.join(repoPath, ".btrain", "project.toml"),
          `[agents]\nactive = ["claude ${INJECTION}"]\n`,
          "utf8",
        )
        return {
          status: [{ name: "alpha", path: repoPath, current: { status: "idle" }, lanes: [] }],
          repos: [{ name: "alpha", path: repoPath, enabled: true }],
        }
      },
    })
    assert.doesNotMatch(agents, /<img/, "an agent name may not open a tag")
    assert.ok(agents.includes("claude &gt;&lt;img src=x onerror=alert(1)&gt;"), "an agent name must appear as text")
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
