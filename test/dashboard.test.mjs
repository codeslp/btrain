import { withoutLaneScope } from "./helpers/runner-scope.mjs"
import assert from "node:assert/strict"
import { execFile, spawn } from "node:child_process"
import fs from "node:fs/promises"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import {
  acquireStartLock,
  ensureDashboard,
  findAvailableDashboardPort,
  getDashboardStatus,
  shouldAutoStartDashboard,
  stopDashboard,
} from "../src/brain_train/dashboard.mjs"

const execFileAsync = promisify(execFile)
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const cleanupRepos = []

function dashboardStateFile(env) {
  return path.join(env.BRAIN_TRAIN_HOME, "dashboard.json")
}

function dashboardLockFile(env) {
  return path.join(env.BRAIN_TRAIN_HOME, "dashboard.lock")
}

async function stateFileExists(env) {
  return fs.access(dashboardStateFile(env)).then(() => true, () => false)
}

async function lockFileExists(env) {
  return fs.access(dashboardLockFile(env)).then(() => true, () => false)
}

async function writeStartLock(env, holder) {
  await fs.mkdir(env.BRAIN_TRAIN_HOME, { recursive: true })
  await fs.writeFile(dashboardLockFile(env), JSON.stringify(holder), "utf8")
}

// The file steps of the start lock, so a test can slip another process's
// move in between two of them. Every call does the real work on the real
// temporary home; only the moment is the test's.
const LOCK_IO_METHODS = ["mkdir", "writeFile", "link", "readFile", "rename", "rm", "stat"]

function realLockIo() {
  return Object.fromEntries(LOCK_IO_METHODS.map((name) => [name, (...args) => fs[name](...args)]))
}

// Records what another process would read from the lock file around every
// step of the take. A moment with no lock file at all is recorded as null.
function watchingLockIo(file, seen) {
  const look = async () => {
    seen.push(await fs.readFile(file, "utf8").catch(() => null))
  }
  const io = realLockIo()
  for (const name of LOCK_IO_METHODS) {
    const step = io[name]
    io[name] = async (...args) => {
      await look()
      try {
        return await step(...args)
      } finally {
        await look()
      }
    }
  }
  return io
}

function parseHolder(raw) {
  try {
    const holder = JSON.parse(raw)
    return holder && typeof holder === "object" ? holder : null
  } catch {
    return null
  }
}

async function writeRecordedDashboard(env, state) {
  await fs.mkdir(env.BRAIN_TRAIN_HOME, { recursive: true })
  await fs.writeFile(dashboardStateFile(env), JSON.stringify(state), "utf8")
}

// A process that stays up for the whole test and answers nothing, to stand in
// for a recorded PID or a lock holder that is still alive.
async function liveChild() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
  await new Promise((resolve) => child.once("spawn", resolve))
  return child
}

async function healthServer(port) {
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ ok: true, scope: "global", port }))
  })
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve))
  return server
}

// Attach the handlers now: a rejection that is only awaited later would
// otherwise be reported as unhandled and take the test runner down.
function settled(promise) {
  return promise.then((value) => ({ value }), (error) => ({ error }))
}

async function collectRun(child) {
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk) => { stdout += chunk })
  child.stderr.on("data", (chunk) => { stderr += chunk })
  const code = await new Promise((resolve) => child.once("close", resolve))
  return { code, stdout, stderr }
}

async function exitedChild(signal) {
  const child = spawn(process.execPath, ["-e", signal ? "setInterval(() => {}, 1000)" : "process.exit(3)"], { stdio: "ignore" })
  if (signal) {
    await new Promise((resolve) => child.once("spawn", resolve))
    child.kill(signal)
  }
  await new Promise((resolve) => child.once("exit", resolve))
  return child
}

const unhealthyFetch = () => Promise.reject(new Error("connection refused"))
const healthyResponse = { ok: true, json: async () => ({ ok: true, scope: "global" }) }

// Resolve with the elapsed ms, or reject once the guard passes, so a stop
// that never returns fails the test instead of hanging it.
async function timed(promise, guardMs) {
  const started = Date.now()
  let timer
  const guard = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`did not return within ${guardMs}ms`)), guardMs)
  })
  try {
    const value = await Promise.race([promise, guard])
    return { value, elapsedMs: Date.now() - started }
  } finally {
    clearTimeout(timer)
  }
}

async function createDashboardRepo(sharedHome) {
  const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-dashboard-"))
  const env = {
    ...withoutLaneScope(),
    BRAIN_TRAIN_HOME: sharedHome || path.join(repoRoot, "global-home"),
  }
  cleanupRepos.push({ repoRoot, env })
  await fs.mkdir(path.join(repoRoot, ".btrain"), { recursive: true })
  await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true })
  await fs.copyFile(
    path.join(REPO_ROOT, "scripts", "serve-dashboard.js"),
    path.join(repoRoot, "scripts", "serve-dashboard.js"),
  )
  return { repoRoot, env }
}

afterEach(async () => {
  for (const { repoRoot, env } of cleanupRepos.splice(0)) {
    await stopDashboard(repoRoot, { env }).catch(() => {})
    await fs.rm(repoRoot, { recursive: true, force: true })
  }
})

describe("dashboard lifecycle", () => {
  it("auto-starts for interactive handoffs with environment overrides", () => {
    assert.equal(shouldAutoStartDashboard({ env: {}, isTTY: true }), true)
    assert.equal(shouldAutoStartDashboard({ env: {}, isTTY: false }), false)
    assert.equal(shouldAutoStartDashboard({ env: { BTRAIN_DASHBOARD_AUTO_OPEN: "true" }, isTTY: false }), true)
    assert.equal(shouldAutoStartDashboard({ env: { BTRAIN_DASHBOARD_AUTO_OPEN: "false" }, isTTY: true }), false)
    assert.equal(shouldAutoStartDashboard({ env: { CI: "true" }, isTTY: true }), false)
    assert.equal(shouldAutoStartDashboard({ env: { CI: "false" }, isTTY: true }), true)
  })

  it("starts and opens once, then reuses the global dashboard across repos", async () => {
    const firstRepo = await createDashboardRepo()
    const secondRepo = await createDashboardRepo(firstRepo.env.BRAIN_TRAIN_HOME)
    const port = await findAvailableDashboardPort(3400)
    const openedUrls = []

    const first = await ensureDashboard(firstRepo.repoRoot, {
      env: firstRepo.env,
      port,
      openUrlImpl: async (url) => openedUrls.push(url),
    })
    assert.equal(first.running, true)
    assert.equal(first.started, true)
    assert.equal(first.browserOpened, true)
    assert.deepEqual(openedUrls, [first.url])

    const second = await ensureDashboard(secondRepo.repoRoot, {
      env: secondRepo.env,
      port,
      openUrlImpl: async (url) => openedUrls.push(url),
    })
    assert.equal(second.running, true)
    assert.equal(second.started, false)
    assert.equal(second.browserOpened, false)
    assert.equal(second.pid, first.pid)
    assert.deepEqual(openedUrls, [first.url])

    const status = await getDashboardStatus(secondRepo.repoRoot, { env: secondRepo.env })
    assert.equal(status.running, true)
    assert.equal(status.url, first.url)
    assert.equal(status.state.scope, "global")
  })

  it("supports an explicit environment opt-out", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const disabledEnv = { ...env, BTRAIN_DASHBOARD_DISABLED: "true" }
    const result = await ensureDashboard(repoRoot, {
      env: disabledEnv,
    })
    assert.deepEqual(result, { running: false, disabled: true })
    assert.equal((await getDashboardStatus(repoRoot, { env: disabledEnv })).running, false)
  })

  it("migrates a repo-owned dashboard into the shared process", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3450)
    const legacySource = [
      "const http = require('node:http')",
      "const port = Number(process.env.PORT)",
      "http.createServer((req, res) => {",
      "  res.writeHead(200, { 'Content-Type': 'application/json' })",
      "  res.end(JSON.stringify({ ok: true, repo: process.cwd(), port }))",
      "}).listen(port, '127.0.0.1')",
    ].join("\n")
    const legacy = spawn(process.execPath, ["-e", legacySource], {
      cwd: repoRoot,
      env: { ...env, PORT: String(port) },
      stdio: "ignore",
    })

    try {
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
          if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) {
            break
          }
        } catch {}
        await delay(50)
      }
      const legacyStatePath = path.join(repoRoot, ".btrain", "dashboard.json")
      await fs.writeFile(legacyStatePath, JSON.stringify({ pid: legacy.pid, port, repo: repoRoot }), "utf8")

      const started = await ensureDashboard(repoRoot, { env, port, openBrowser: false })
      assert.equal(started.running, true)
      assert.equal(started.port, port)
      assert.notEqual(started.pid, legacy.pid)
      await assert.rejects(fs.access(legacyStatePath), { code: "ENOENT" })
    } finally {
      legacy.kill("SIGKILL")
    }
  })

  it("keeps the legacy port when the legacy dashboard is slow to exit", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3475)
    // Exits 1.5 s after SIGTERM: longer than the old 1 s wait for the port,
    // after which ensureDashboard silently moved to the next port.
    const legacySource = [
      "const http = require('node:http')",
      "const port = Number(process.env.PORT)",
      "const server = http.createServer((req, res) => {",
      "  res.writeHead(200, { 'Content-Type': 'application/json' })",
      "  res.end(JSON.stringify({ ok: true, repo: process.cwd(), port }))",
      "}).listen(port, '127.0.0.1', () => process.stdout.write('listening\\n'))",
      "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500))",
    ].join("\n")
    const legacy = spawn(process.execPath, ["-e", legacySource], {
      cwd: repoRoot,
      env: { ...env, PORT: String(port) },
      stdio: ["ignore", "pipe", "ignore"],
    })
    try {
      await new Promise((resolve, reject) => {
        legacy.stdout.once("data", resolve)
        legacy.once("exit", () => reject(new Error("legacy dashboard exited before listening")))
      })
      await fs.writeFile(path.join(repoRoot, ".btrain", "dashboard.json"), JSON.stringify({ pid: legacy.pid, port, repo: repoRoot }), "utf8")

      const started = await ensureDashboard(repoRoot, { env, port, openBrowser: false })
      assert.equal(started.running, true)
      assert.equal(started.port, port)
    } finally {
      legacy.kill("SIGKILL")
    }
  })

  it("fails fast when the dashboard process exits during startup", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3500)
    const started = Date.now()
    await assert.rejects(
      ensureDashboard(repoRoot, {
        env,
        port,
        openBrowser: false,
        spawnImpl: (command, args, options) => spawn(process.execPath, ["-e", "process.exit(3)"], options),
      }),
      /Dashboard exited with code 3 before it became healthy/,
    )
    assert.ok(Date.now() - started < 4000, "a dead dashboard must not use the whole startup budget")
    assert.equal((await getDashboardStatus(repoRoot, { env })).running, false)
    assert.equal(await stateFileExists(env), false, "a failed startup must remove its dashboard state")
  })

  it("rejects a dead child even when another server answers health on its port", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3650)
    const child = await exitedChild()
    // A competing server binds the selected port after the dead child was
    // spawned; its health answer must not count as this child's startup.
    const other = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json")
      res.end(JSON.stringify({ ok: true, scope: "global" }))
    })
    try {
      await assert.rejects(
        ensureDashboard(repoRoot, {
          env,
          port,
          openBrowser: false,
          spawnImpl: () => {
            other.listen(port, "127.0.0.1")
            return child
          },
        }),
        /Dashboard exited with code 3 before it became healthy/,
      )
      assert.equal(await stateFileExists(env), false, "a failed startup must remove its dashboard state")
    } finally {
      await new Promise((resolve) => other.close(resolve))
    }
  })

  it("names the signal when the dashboard was killed before startup is watched", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3675)
    const child = await exitedChild("SIGTERM")
    const started = Date.now()
    await assert.rejects(
      ensureDashboard(repoRoot, { env, port, openBrowser: false, spawnImpl: () => child }),
      /Dashboard exited with signal SIGTERM before it became healthy/,
    )
    assert.ok(Date.now() - started < 4000, "a killed dashboard must not use the whole startup budget")
    assert.equal(await stateFileExists(env), false, "a failed startup must remove its dashboard state")
  })

  it("fails fast when the dashboard process exited before startup is watched", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3550)
    // The child has exited, and its exit event has already been emitted,
    // before ensureDashboard starts waiting: a missed event must not cost the
    // whole startup budget.
    const exited = spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: "ignore" })
    await new Promise((resolve) => exited.once("exit", resolve))
    const started = Date.now()
    await assert.rejects(
      ensureDashboard(repoRoot, {
        env,
        port,
        openBrowser: false,
        spawnImpl: () => exited,
      }),
      /Dashboard exited with code 3 before it became healthy/,
    )
    assert.ok(Date.now() - started < 4000, "an already-exited dashboard must not use the whole startup budget")
    assert.equal((await getDashboardStatus(repoRoot, { env })).running, false)
  })

  it("stops a dashboard child that never becomes healthy once startup gives up", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3725)
    let child
    try {
      // Alive for the whole startup budget, but never listening.
      const { elapsedMs } = await timed(assert.rejects(
        ensureDashboard(repoRoot, {
          env,
          port,
          openBrowser: false,
          spawnImpl: (command, args, options) => {
            child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options)
            return child
          },
        }),
        /Dashboard did not become healthy/,
      ), 25_000)
      assert.ok(elapsedMs >= 14_000, `startup gave up after ${elapsedMs}ms, before its cap`)
      assert.equal(await stateFileExists(env), false, "a failed startup must remove its dashboard state")
      const exited = child.exitCode !== null || child.signalCode !== null
        || await timed(new Promise((resolve) => child.once("exit", resolve)), 5000).then(() => true, () => false)
      assert.ok(exited, "a dashboard child that never became healthy must be stopped")
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
    }
  })

  it("waits for a dashboard that is slow to start but still running", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3525)
    // Answers health checks only after 6 s, past the old 5 s budget.
    const result = await ensureDashboard(repoRoot, {
      env,
      port,
      openBrowser: false,
      spawnImpl: (command, args, options) => spawn(
        process.execPath,
        ["-e", `setTimeout(() => require(${JSON.stringify(args[0])}), 6000)`],
        options,
      ),
    })
    assert.equal(result.running, true)
    assert.equal(result.port, port)
  })

  it("stops the shared dashboard from any repo", async () => {
    const firstRepo = await createDashboardRepo()
    const secondRepo = await createDashboardRepo(firstRepo.env.BRAIN_TRAIN_HOME)
    const port = await findAvailableDashboardPort(3425)
    const started = await ensureDashboard(firstRepo.repoRoot, {
      env: firstRepo.env,
      port,
      openBrowser: false,
    })

    const stopped = await stopDashboard(secondRepo.repoRoot, { env: secondRepo.env })
    assert.equal(stopped.stopped, true)
    assert.equal(stopped.pid, started.pid)
    assert.equal((await getDashboardStatus(firstRepo.repoRoot, { env: firstRepo.env })).running, false)
  })

  it("stops a running dashboard whose first health probe times out", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3575)
    const started = await ensureDashboard(repoRoot, { env, port, openBrowser: false })
    // On a loaded machine one health probe can miss its 750 ms budget. That
    // alone must not make stop forget a dashboard that is still running.
    let probes = 0
    const slowOnce = (url, options) => {
      probes += 1
      if (probes === 1) {
        return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
      }
      return fetch(url, options)
    }
    try {
      const stopped = await stopDashboard(repoRoot, { env, fetchImpl: slowOnce })
      assert.equal(stopped.stopped, true)
      assert.equal(stopped.pid, started.pid)
      const deadline = Date.now() + 10_000
      while (Date.now() < deadline) {
        try { process.kill(started.pid, 0) } catch (error) { if (error.code === "ESRCH") break; throw error }
        await delay(50)
      }
      assert.throws(() => process.kill(started.pid, 0), { code: "ESRCH" }, "the dashboard process must be stopped")
    } finally {
      // A stop that forgot the dashboard leaves it running; stop it here, but
      // only while that PID is still this test's dashboard server.
      const { stdout } = await execFileAsync("/bin/ps", ["-o", "args=", "-p", String(started.pid)]).catch(() => ({ stdout: "" }))
      if (stdout.includes("serve-dashboard.js")) {
        try { process.kill(started.pid, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
      }
    }
  })

  it("stops promptly when the recorded dashboard has no PID", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    await writeRecordedDashboard(env, { pid: 0, port: 3700 })
    const { value, elapsedMs } = await timed(stopDashboard(repoRoot, { env, fetchImpl: unhealthyFetch }), 8000)
    assert.equal(value.stopped, false)
    assert.ok(elapsedMs < 2000, `stop waited ${elapsedMs}ms for a dashboard with no PID`)
  })

  it("stops promptly when the recorded dashboard process has exited", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const child = await exitedChild()
    await writeRecordedDashboard(env, { pid: child.pid, port: 3700 })
    const { value, elapsedMs } = await timed(stopDashboard(repoRoot, { env, fetchImpl: unhealthyFetch }), 8000)
    assert.equal(value.stopped, false)
    assert.ok(elapsedMs < 2000, `stop waited ${elapsedMs}ms for a dashboard that had exited`)
  })

  it("gives up at the probe cap on a live process that never answers", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    // A live process that is never signalled, because no probe succeeds.
    // Killing it afterwards also ends a stop loop that ignored the cap.
    const live = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    await new Promise((resolve) => live.once("spawn", resolve))
    try {
      await writeRecordedDashboard(env, { pid: live.pid, port: 3700 })
      const { value, elapsedMs } = await timed(stopDashboard(repoRoot, { env, fetchImpl: unhealthyFetch }), 8000)
      assert.equal(value.stopped, false)
      assert.ok(elapsedMs >= 4500, `stop gave up after ${elapsedMs}ms, before the probe cap`)
      assert.equal(await stateFileExists(env), false)
    } finally {
      live.kill("SIGKILL")
    }
  })

  it("treats a process it may not signal (EPERM) as alive and keeps probing", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    await writeRecordedDashboard(env, { pid: 999_999, port: 3700 })
    const originalKill = process.kill
    const sent = []
    process.kill = (pid, signal) => {
      if (pid !== 999_999) return originalKill.call(process, pid, signal)
      sent.push(signal)
      if (signal === 0) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
      return true
    }
    let probes = 0
    const answersSecond = async () => {
      probes += 1
      if (probes === 1) throw new Error("timed out")
      return healthyResponse
    }
    try {
      const { value } = await timed(stopDashboard(repoRoot, { env, fetchImpl: answersSecond }), 8000)
      assert.equal(value.stopped, true)
      assert.equal(probes, 2)
      assert.deepEqual(sent, [0, "SIGTERM"])
    } finally {
      process.kill = originalKill
    }
  })
})

const FAKE_DASHBOARD_SOURCE = [
  "const http = require('node:http')",
  "const port = Number(process.env.PORT)",
  "http.createServer((req, res) => {",
  "  res.writeHead(200, { 'Content-Type': 'application/json' })",
  "  res.end(JSON.stringify({ ok: true, scope: 'global', port }))",
  "}).listen(port, '127.0.0.1')",
].join("\n")

// One `btrain` command: the first health check, then ensureDashboard. The
// fake server stands in for scripts/serve-dashboard.js so eight of these stay
// cheap; everything else -- the lock, the port choice, the state file -- is
// the real code path.
function ensureDashboardRunnerSource() {
  const moduleUrl = pathToFileURL(path.join(REPO_ROOT, "src", "brain_train", "dashboard.mjs")).href
  return [
    "import { spawn } from 'node:child_process'",
    `import { ensureDashboard } from ${JSON.stringify(moduleUrl)}`,
    "const [repoRoot, script, port] = process.argv.slice(2)",
    "const result = await ensureDashboard(repoRoot, {",
    "  port: Number(port),",
    "  openBrowser: false,",
    "  spawnImpl: (command, args, options) => spawn(command, [script], options),",
    "})",
    "process.stdout.write(JSON.stringify({ started: result.started, running: result.running, pid: result.pid, port: result.port, url: result.url }))",
  ].join("\n")
}

describe("dashboard single start", () => {
  it("reuses a recorded dashboard whose first health probe times out", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3750)
    const server = await healthServer(port)
    const recorded = await liveChild()
    try {
      await writeRecordedDashboard(env, { scope: "global", pid: recorded.pid, port })
      // The first probe misses its budget, as it can on a loaded machine. The
      // check under the lock is patient, so the recorded server is reused.
      let probes = 0
      const slowOnce = (url, options) => {
        probes += 1
        if (probes === 1) {
          return Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
        }
        return fetch(url, options)
      }
      const result = await ensureDashboard(repoRoot, {
        env,
        port,
        openBrowser: false,
        fetchImpl: slowOnce,
        spawnImpl: () => { throw new Error("a recorded dashboard that answers must not be started again") },
      })
      assert.equal(result.running, true)
      assert.equal(result.started, false)
      assert.equal(result.port, port)
      assert.equal(result.pid, recorded.pid)
      assert.equal(result.url, `http://127.0.0.1:${port}`)
      assert.equal(await lockFileExists(env), false, "a finished start must release its lock")
    } finally {
      await fs.rm(dashboardStateFile(env), { force: true })
      await new Promise((resolve) => server.close(resolve))
      recorded.kill("SIGKILL")
    }
  })

  it("starts a new dashboard when the recorded process runs but never answers, and leaves it alone", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const stalePort = await findAvailableDashboardPort(3775)
    const freshPort = await findAvailableDashboardPort(stalePort + 1)
    // A live PID that answers nothing may belong to another program.
    const foreign = await liveChild()
    try {
      await writeRecordedDashboard(env, { scope: "global", pid: foreign.pid, port: stalePort })
      const { value, elapsedMs } = await timed(
        ensureDashboard(repoRoot, { env, port: freshPort, openBrowser: false }),
        30_000,
      )
      assert.equal(value.running, true)
      assert.equal(value.started, true)
      assert.equal(value.port, freshPort)
      assert.ok(elapsedMs >= 4500, `the check under the lock gave up after ${elapsedMs}ms, before the probe cap`)
      assert.equal(foreign.exitCode, null, "a foreign process must not be stopped")
      assert.doesNotThrow(() => process.kill(foreign.pid, 0), "a foreign process must not be stopped")
    } finally {
      foreign.kill("SIGKILL")
    }
  })

  it("does not wait for a recorded dashboard whose process has exited", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const stalePort = await findAvailableDashboardPort(3800)
    const freshPort = await findAvailableDashboardPort(stalePort + 1)
    const dead = await exitedChild()
    await writeRecordedDashboard(env, { scope: "global", pid: dead.pid, port: stalePort })
    const { value, elapsedMs } = await timed(
      ensureDashboard(repoRoot, { env, port: freshPort, openBrowser: false }),
      20_000,
    )
    assert.equal(value.started, true)
    assert.equal(value.port, freshPort)
    assert.ok(elapsedMs < 4000, `a recorded PID that is gone cost ${elapsedMs}ms`)
  })

  it("takes over a start lock left by a process that no longer exists", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3825)
    const dead = await exitedChild()
    await writeStartLock(env, { pid: dead.pid, nonce: "left-behind" })
    const { value, elapsedMs } = await timed(
      ensureDashboard(repoRoot, { env, port, openBrowser: false }),
      20_000,
    )
    assert.equal(value.running, true)
    assert.equal(value.started, true)
    assert.ok(elapsedMs < 5000, `a lock left by a killed process delayed the start by ${elapsedMs}ms`)
    assert.equal(await lockFileExists(env), false, "a finished start must release its lock")
  })

  it("never leaves a start lock that names no holder", async () => {
    const { env } = await createDashboardRepo()
    const file = dashboardLockFile(env)
    // Another btrain command may read the lock at any step of the take. A
    // lock file that exists without its holder looks left behind, so that
    // reader would take it over while this caller still holds it.
    const seen = []
    const lock = await acquireStartLock(file, { io: watchingLockIo(file, seen) })
    try {
      assert.ok(lock, "the lock must be taken when nobody holds it")
      const records = seen.filter((raw) => raw !== null)
      assert.ok(records.length > 0, "the lock file was never visible to another caller")
      for (const raw of records) {
        const holder = parseHolder(raw)
        assert.ok(holder, `a start lock was visible without its holder: ${JSON.stringify(raw)}`)
        assert.equal(holder.pid, process.pid)
        assert.equal(typeof holder.nonce, "string")
      }
    } finally {
      await lock?.release()
    }
    assert.equal(await lockFileExists(env), false, "a released lock must be removed")
  })

  it("leaves alone a lock another process took over first", async () => {
    const { env } = await createDashboardRepo()
    const file = dashboardLockFile(env)
    const dead = await exitedChild()
    const live = await liveChild()
    try {
      await writeStartLock(env, { pid: dead.pid, nonce: "left-behind" })
      const replacement = `${JSON.stringify({ pid: live.pid, nonce: "took-it-first" })}\n`
      const newcomer = `${JSON.stringify({ pid: process.pid, nonce: "third-caller" })}\n`
      // Another process takes the lock of the dead holder over and now holds
      // it, in the instant after this caller read the dead holder and before
      // it may replace it. A third caller publishes its own lock the moment
      // the slot is free.
      let interfered = false
      let newcomerPublished = false
      const io = realLockIo()
      const link = io.link
      io.link = async (from, to) => {
        if (interfered || !String(to).endsWith(".claim")) {
          return link(from, to)
        }
        interfered = true
        const handover = `${file}.handover`
        await fs.writeFile(handover, replacement, "utf8")
        await fs.rename(handover, file)
        try {
          return await link(from, to)
        } finally {
          newcomerPublished = await fs.writeFile(file, newcomer, { flag: "wx" }).then(() => true, () => false)
        }
      }

      const lock = await acquireStartLock(file, { io })
      assert.equal(interfered, true, "the take-over never claimed the dead holder's record")
      assert.equal(lock, null, "a lock that another live process holds must not be taken")
      assert.equal(newcomerPublished, false, "the lock must never leave its place during a take-over")
      assert.equal(await fs.readFile(file, "utf8"), replacement, "a live holder's lock must survive a take-over")
    } finally {
      live.kill("SIGKILL")
      await fs.rm(file, { force: true })
    }
  })

  it("keeps a holder in the lock file through a take-over", async () => {
    const { env } = await createDashboardRepo()
    const file = dashboardLockFile(env)
    const dead = await exitedChild()
    await writeStartLock(env, { pid: dead.pid, nonce: "left-behind" })
    // A take-over that empties the place, even for an instant, lets another
    // caller publish its own lock there while this one believes it holds it.
    const seen = []
    const lock = await acquireStartLock(file, { io: watchingLockIo(file, seen) })
    const observed = seen.slice()
    try {
      assert.ok(lock, "a lock left by a process that is gone must be taken over")
      assert.ok(observed.length > 0, "the lock file was never visible to another caller")
      assert.equal(observed.includes(null), false, "the lock left its place during the take-over")
      for (const raw of observed) {
        const holder = parseHolder(raw)
        assert.ok(holder, `a start lock was visible without its holder: ${JSON.stringify(raw)}`)
        assert.ok(
          holder.pid === dead.pid || holder.pid === process.pid,
          `the lock named a holder nobody wrote: ${JSON.stringify(raw)}`,
        )
      }
    } finally {
      await lock?.release()
    }
  })

  it("hands the lock to one caller only, whatever moment another takes over in", async () => {
    const { env } = await createDashboardRepo()
    const file = dashboardLockFile(env)
    const dead = await exitedChild()
    const deadHolder = { pid: dead.pid, nonce: "left-behind" }
    // A caller can be held up between any two of its file steps -- the
    // machine is busy, the disk is slow. At every one of those moments,
    // another caller runs a whole take-over of the same dead holder and
    // returns. Both may not come away holding the lock.
    for (let step = 0; step < 60; step += 1) {
      await fs.rm(env.BRAIN_TRAIN_HOME, { recursive: true, force: true })
      await writeStartLock(env, deadHolder)
      let calls = 0
      let paused = false
      let other = null
      // Only the take itself is held up. A caller that takes the lock while
      // this one gives it back is in the right, and has nothing to wait for.
      let taking = true
      const io = realLockIo()
      for (const name of LOCK_IO_METHODS) {
        const inner = io[name]
        io[name] = async (...args) => {
          if (taking && calls === step) {
            paused = true
            other = await acquireStartLock(file)
          }
          calls += 1
          return inner(...args)
        }
      }

      const mine = await acquireStartLock(file, { io })
      taking = false
      const holders = [mine, other].filter(Boolean)
      const held = await fs.readFile(file, "utf8").catch(() => null)
      try {
        assert.equal(holders.length, 1, `${holders.length} callers held the start lock at once at step ${step}`)
        assert.equal(parseHolder(held)?.pid, process.pid, `the lock file did not name its holder at step ${step}`)
      } finally {
        for (const holder of holders) {
          await holder.release()
        }
      }
      assert.equal(await lockFileExists(env), false, `a released lock stayed behind at step ${step}`)
      if (!paused) {
        assert.ok(step > 0, "the take-over made no file steps to pause between")
        return
      }
    }
    assert.fail("the take-over never ran out of steps to pause between")
  })

  it("waits for another process's start and uses the dashboard it records", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3850)
    const holder = await liveChild()
    const server = await healthServer(port)
    try {
      await writeStartLock(env, { pid: holder.pid, nonce: "another-process" })
      let spawns = 0
      const waiting = settled(ensureDashboard(repoRoot, {
        env,
        port,
        openBrowser: false,
        spawnImpl: () => {
          spawns += 1
          throw new Error("a waiting caller must not start a second dashboard")
        },
      }))
      await delay(500)
      assert.equal(spawns, 0, "the second caller must wait while the lock is held")
      // The holder finishes and records the server it started.
      await writeRecordedDashboard(env, { scope: "global", pid: holder.pid, port })
      const { value: outcome, elapsedMs } = await timed(waiting, 10_000)
      assert.equal(outcome.error, undefined, outcome.error?.message)
      assert.equal(outcome.value.running, true)
      assert.equal(outcome.value.started, false)
      assert.equal(outcome.value.port, port)
      assert.equal(outcome.value.url, `http://127.0.0.1:${port}`)
      assert.ok(elapsedMs < 2000, `the waiting caller took ${elapsedMs}ms to notice the dashboard`)
    } finally {
      await fs.rm(dashboardLockFile(env), { force: true })
      await fs.rm(dashboardStateFile(env), { force: true })
      await new Promise((resolve) => server.close(resolve))
      holder.kill("SIGKILL")
    }
  })

  it("does not write its state through a name shared by every call in one process", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3875)
    // The old temporary name was `dashboard.json.<pid>.tmp`: one name for
    // every call in a process, so two calls raced over the same file.
    await fs.mkdir(path.join(env.BRAIN_TRAIN_HOME, `dashboard.json.${process.pid}.tmp`), { recursive: true })
    const result = await ensureDashboard(repoRoot, { env, port, openBrowser: false })
    assert.equal(result.running, true)
    assert.equal(result.started, true)
  })

  it("removes its temporary state file and releases the lock when the write fails", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3900)
    // A directory where the state file belongs: the rename cannot succeed.
    await fs.mkdir(dashboardStateFile(env), { recursive: true })
    let child
    try {
      await assert.rejects(ensureDashboard(repoRoot, {
        env,
        port,
        openBrowser: false,
        spawnImpl: (command, args, options) => {
          child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], options)
          return child
        },
      }))
      const leftovers = (await fs.readdir(env.BRAIN_TRAIN_HOME)).filter((name) => name.endsWith(".tmp"))
      assert.deepEqual(leftovers, [], "a failed state write must remove its temporary file")
      assert.equal(await lockFileExists(env), false, "a failed start must release its lock")
    } finally {
      if (child) child.kill("SIGKILL")
      await fs.rm(dashboardStateFile(env), { recursive: true, force: true })
    }
  })

  it("keeps a state record that names another process when its own start fails", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3950)
    const other = await liveChild()
    const otherRecord = { scope: "global", pid: other.pid, port: port + 1 }
    try {
      await assert.rejects(ensureDashboard(repoRoot, {
        env,
        port,
        openBrowser: false,
        spawnImpl: (command, args, options) => {
          const child = spawn(process.execPath, ["-e", "process.exit(3)"], options)
          // Another process records its own dashboard while this start fails.
          child.once("exit", () => { writeRecordedDashboard(env, otherRecord) })
          return child
        },
      }), /Dashboard exited with code 3 before it became healthy/)
      const recorded = JSON.parse(await fs.readFile(dashboardStateFile(env), "utf8"))
      assert.deepEqual(recorded, otherRecord, "a failed start must not remove another process's record")
    } finally {
      await fs.rm(dashboardStateFile(env), { force: true })
      other.kill("SIGKILL")
    }
  })

  it("starts one dashboard for eight commands run at the same time", async () => {
    const { repoRoot, env } = await createDashboardRepo()
    const port = await findAvailableDashboardPort(3975)
    const fakeServer = path.join(repoRoot, "fake-dashboard.js")
    await fs.writeFile(fakeServer, FAKE_DASHBOARD_SOURCE, "utf8")
    const runner = path.join(repoRoot, "ensure-dashboard.mjs")
    await fs.writeFile(runner, ensureDashboardRunnerSource(), "utf8")

    const children = []
    try {
      const runs = await Promise.all(Array.from({ length: 8 }, () => {
        const child = spawn(process.execPath, [runner, repoRoot, fakeServer, String(port)], {
          cwd: repoRoot,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        })
        children.push(child)
        return collectRun(child)
      }))

      for (const run of runs) {
        assert.equal(run.code, 0, `a concurrent ensureDashboard failed: ${run.stderr}`)
      }
      const results = runs.map((run) => JSON.parse(run.stdout))
      assert.equal(results.filter((result) => result.started).length, 1, "exactly one call may start a dashboard")
      for (const result of results) {
        assert.equal(result.running, true)
        assert.equal(result.port, port)
        assert.equal(result.url, `http://127.0.0.1:${port}`)
        assert.equal(result.pid, results[0].pid, "every call must report the one dashboard")
      }
      const recorded = JSON.parse(await fs.readFile(dashboardStateFile(env), "utf8"))
      assert.equal(recorded.pid, results[0].pid)
      assert.equal(recorded.port, port)
      assert.equal(await lockFileExists(env), false, "the last holder must release the lock")
      assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()).ok, true)
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }
    }
  })
})
