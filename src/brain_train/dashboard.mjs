import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { resolveStateRoot } from "./worktree.mjs"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const DEFAULT_DASHBOARD_PORT = 3333
const DASHBOARD_HOST = "127.0.0.1"
const DASHBOARD_STATE_FILENAME = "dashboard.json"
const DASHBOARD_LOCK_FILENAME = "dashboard.lock"
const DASHBOARD_LOG_FILENAME = "dashboard.log"
const TRUE_VALUES = new Set(["1", "true", "yes"])
const FALSE_VALUES = new Set(["0", "false", "no"])
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

function dashboardHome(env = process.env) {
  return path.resolve(env.BRAIN_TRAIN_HOME || path.join(os.homedir(), ".btrain"))
}

function statePath(env) {
  return path.join(dashboardHome(env), DASHBOARD_STATE_FILENAME)
}

function lockPath(env) {
  return path.join(dashboardHome(env), DASHBOARD_LOCK_FILENAME)
}

function legacyStatePath(repoRoot) {
  return path.join(resolveStateRoot(repoRoot), ".btrain", DASHBOARD_STATE_FILENAME)
}

function dashboardUrl(port) {
  return `http://${DASHBOARD_HOST}:${port}`
}

async function normalizedPath(value) {
  try {
    return await fs.realpath(value)
  } catch {
    return path.resolve(value)
  }
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"))
  } catch {
    return null
  }
}

async function readDashboardState(env) {
  return readJson(statePath(env))
}

// A name no other call can be using, beside the file it belongs to.
function siblingName(file, suffix) {
  return `${file}.${process.pid}.${randomUUID()}.${suffix}`
}

async function writeDashboardState(state, env) {
  const home = dashboardHome(env)
  const target = statePath(env)
  // The process id alone named one temporary file for every call in a
  // process, so two writes raced over it and the slower rename failed with
  // ENOENT. A random part gives each write its own name.
  const temporary = siblingName(target, "tmp")
  await fs.mkdir(home, { recursive: true })
  try {
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, "utf8")
    await fs.rename(temporary, target)
  } catch (error) {
    await fs.rm(temporary, { force: true })
    throw error
  }
}

// With `pid`, the record is removed only while it still names that process:
// a failed start must not delete the record another process just wrote.
async function removeDashboardState(env, pid) {
  if (pid !== undefined) {
    const recorded = await readDashboardState(env)
    if (recorded && recorded.pid !== pid) {
      return
    }
  }
  await fs.rm(statePath(env), { force: true })
}

async function fetchHealth(port, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${dashboardUrl(port)}/api/health`, {
      signal: AbortSignal.timeout(750),
    })
    if (!response.ok) {
      return null
    }
    return response.json()
  } catch {
    return null
  }
}

async function probeDashboard(port, fetchImpl = fetch) {
  const payload = await fetchHealth(port, fetchImpl)
  return payload?.ok === true && payload.scope === "global"
}

async function probeLegacyDashboard(repoRoot, port, fetchImpl = fetch) {
  const payload = await fetchHealth(port, fetchImpl)
  return payload?.ok === true
    && !payload.scope
    && payload.repo
    && await normalizedPath(payload.repo) === await normalizedPath(repoRoot)
}

function isProcessAlive(pid) {
  if (!pid) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === "EPERM"
  }
}

// One health probe can miss its 750 ms budget on a loaded machine. While the
// recorded process is still alive, keep asking; the cap only guards against a
// process that stays up without ever answering, which is then not ours to stop.
const DASHBOARD_PROBE_TIMEOUT_MS = 5_000

async function probeRecordedDashboard(state, fetchImpl) {
  const deadline = Date.now() + DASHBOARD_PROBE_TIMEOUT_MS
  while (true) {
    if (await probeDashboard(state.port, fetchImpl)) {
      return true
    }
    if (!isProcessAlive(state.pid) || Date.now() >= deadline) {
      return false
    }
    await delay(100)
  }
}

// Only one process may start the dashboard at a time, so several btrain
// commands at once -- or one slow health answer -- never leave two servers
// behind. The lock holds the holder's process id and a random value: the id
// tells a later caller whether the holder still exists, the random value is
// fresh for every lock and so proves who wrote this one.
async function readStartLock(file, io) {
  const raw = await io.readFile(file, "utf8").catch(() => null)
  if (raw === null) {
    return { raw: null, holder: null }
  }
  try {
    return { raw, holder: JSON.parse(raw) }
  } catch {
    return { raw, holder: null }
  }
}

// Removes a file while it still holds exactly the record that was judged,
// and never destroys another one: the file is moved aside in one step, read
// where no other caller can reach it, and put back when it turns out to hold
// something else. Every record carries a random value of its own, so a record
// that reads back unchanged is the very one that was judged.
async function discardRecord(file, record, io) {
  const aside = siblingName(file, "stale")
  try {
    await io.rename(file, aside)
  } catch (error) {
    if (error.code !== "ENOENT") {
      throw error
    }
    return false
  }
  try {
    if (await io.readFile(aside, "utf8").catch(() => null) === record) {
      return true
    }
    // Not the record we judged: put it back and leave it to its holder.
    await io.link(aside, file).catch((error) => {
      if (error.code !== "EEXIST") {
        throw error
      }
    })
    return false
  } finally {
    await io.rm(aside, { force: true })
  }
}

// The lock appears with its holder in it, in one step: the content is written
// to a unique file first and then hard-linked into place, which fails while
// anyone else holds the lock. Creating the file and filling it afterwards
// published an empty lock in between, and a second caller that read it then
// saw a lock with no holder, took it for one left behind, and replaced it
// while the first caller believed it held the lock.
async function publishStartLock(file, content, io) {
  const temporary = siblingName(file, "tmp")
  await io.writeFile(temporary, content, { mode: 0o600 })
  try {
    await io.link(temporary, file)
    return true
  } catch (error) {
    if (error.code === "EEXIST") {
      return false
    }
    throw error
  } finally {
    await io.rm(temporary, { force: true })
  }
}

const LOCK_TAKEN = "taken"
const LOCK_GONE = "gone"
const LOCK_HELD_BY_ANOTHER = "held"

// The one name under which a given lock may be taken over. It is derived from
// the lock's own content, which carries a random value, so every caller that
// judged the same lock dead competes for the same name and the atomic create
// picks exactly one of them.
function claimName(file, raw) {
  return `${file}.${createHash("sha256").update(raw).digest("hex").slice(0, 16)}.claim`
}

// A lock whose holder no longer exists is taken over under a claim of its
// own. Judging the lock dead and replacing it are two steps, and a caller can
// be held up for any length of time between them; the claim is what keeps a
// second caller from judging and replacing the same lock in that gap, which
// would leave both of them believing they hold it. Comparing the lock's
// content again under the claim covers the caller that was held up before it
// claimed. The lock is then replaced by one rename, so it never leaves its
// place for another caller to slip into.
async function takeOverStartLock(file, raw, content, io) {
  const claim = claimName(file, raw)
  const mine = `${JSON.stringify({ pid: process.pid, nonce: randomUUID() })}\n`
  if (!await publishStartLock(claim, mine, io)) {
    const { raw: claimed, holder } = await readStartLock(claim, io)
    // A claim of a caller that is gone -- killed in the middle of its
    // take-over -- is cleared, so it blocks no later start; a claim of a
    // caller that is still running is simply waited for.
    if (claimed !== null && !isProcessAlive(holder?.pid)) {
      await discardRecord(claim, claimed, io)
    }
    return LOCK_HELD_BY_ANOTHER
  }
  try {
    const current = await readStartLock(file, io)
    if (current.raw === null) {
      return LOCK_GONE
    }
    if (current.raw !== raw) {
      // Someone else took the lock over after we judged it: leave it alone.
      return LOCK_HELD_BY_ANOTHER
    }
    const temporary = siblingName(file, "tmp")
    await io.writeFile(temporary, content, { mode: 0o600 })
    try {
      await io.rename(temporary, file)
    } catch (error) {
      await io.rm(temporary, { force: true })
      throw error
    }
    return LOCK_TAKEN
  } finally {
    await discardRecord(claim, mine, io)
  }
}

async function acquireStartLock(file, { io = fs } = {}) {
  await io.mkdir(path.dirname(file), { recursive: true })
  const content = `${JSON.stringify({ pid: process.pid, nonce: randomUUID() })}\n`
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!await publishStartLock(file, content, io)) {
      const { raw, holder } = await readStartLock(file, io)
      if (raw === null) {
        // Released between our attempt and our read: try to take it.
        continue
      }
      if (isProcessAlive(holder?.pid)) {
        return null
      }
      const taken = await takeOverStartLock(file, raw, content, io)
      if (taken === LOCK_GONE) {
        continue
      }
      if (taken !== LOCK_TAKEN) {
        return null
      }
    }
    // The lock was either created where there was none, which only one caller
    // can do, or taken over under the claim, which only one caller holds. No
    // second caller is left believing it holds the lock.
    return {
      // Remove the lock only while it still holds this caller's record.
      async release() {
        await discardRecord(file, content, io)
      },
    }
  }
  return null
}

function terminateProcess(pid) {
  if (!pid) {
    return false
  }
  try {
    process.kill(pid, "SIGTERM")
    return true
  } catch (error) {
    if (error.code !== "ESRCH") {
      throw error
    }
    return false
  }
}

async function migrateLegacyDashboard(repoRoot, fetchImpl) {
  const legacyPath = legacyStatePath(repoRoot)
  const legacy = await readJson(legacyPath)
  if (!legacy) {
    return false
  }
  if (!legacy.port || !await probeLegacyDashboard(repoRoot, legacy.port, fetchImpl)) {
    await fs.rm(legacyPath, { force: true })
    return false
  }
  terminateProcess(legacy.pid)
  await fs.rm(legacyPath, { force: true })
  return true
}

async function canListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.once("error", () => resolve(false))
    server.listen(port, DASHBOARD_HOST, () => {
      server.close(() => resolve(true))
    })
  })
}

async function findAvailableDashboardPort(startPort = DEFAULT_DASHBOARD_PORT) {
  for (let port = startPort; port <= Math.min(startPort + 20, 65535); port += 1) {
    if (await canListen(port)) {
      return port
    }
  }
  throw new Error(`No dashboard port is available between ${startPort} and ${Math.min(startPort + 20, 65535)}.`)
}

// After a legacy dashboard is told to stop, its port frees when the process
// exits, which on a loaded machine can take well over a second. Wait for that
// rather than moving to another port; the cap only guards against a legacy
// process that never exits.
const LEGACY_PORT_RELEASE_TIMEOUT_MS = 10_000

async function waitForAvailablePort(startPort, timeoutMs = LEGACY_PORT_RELEASE_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await canListen(startPort)) {
      return startPort
    }
    await delay(50)
  }
  return findAvailableDashboardPort(startPort)
}

async function openDashboardUrl(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  let command = "xdg-open"
  let args = [url]
  if (platform === "darwin") {
    command = "open"
  } else if (platform === "win32") {
    command = "cmd"
    args = ["/c", "start", "", url]
  }

  await new Promise((resolve, reject) => {
    const child = spawnImpl(command, args, { detached: true, stdio: "ignore" })
    child.once("error", reject)
    child.once("spawn", () => {
      child.unref()
      resolve()
    })
  })
}

function normalizedSetting(value) {
  return String(value || "").toLowerCase()
}

function dashboardDisabled(env) {
  return TRUE_VALUES.has(normalizedSetting(env.BTRAIN_DASHBOARD_DISABLED))
}

function shouldAutoStartDashboard({ env = process.env, isTTY = process.stdout.isTTY } = {}) {
  if (dashboardDisabled(env) || TRUE_VALUES.has(normalizedSetting(env.CI))) {
    return false
  }
  const setting = normalizedSetting(env.BTRAIN_DASHBOARD_AUTO_OPEN)
  if (FALSE_VALUES.has(setting)) {
    return false
  }
  if (TRUE_VALUES.has(setting)) {
    return true
  }
  return Boolean(isTTY)
}

function configuredPort(value, env) {
  const parsed = Number(value ?? env.BTRAIN_DASHBOARD_PORT ?? DEFAULT_DASHBOARD_PORT)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid dashboard port: ${value ?? env.BTRAIN_DASHBOARD_PORT}`)
  }
  return parsed
}

// A new dashboard is waited for until it answers or its process exits. The
// cap only guards against a process that stays up without ever answering; a
// slow start on a loaded machine is not a failure.
const DASHBOARD_START_TIMEOUT_MS = 15_000

// A caller that finds the start lock held waits for the dashboard the holder
// is starting. The holder may first wait for a legacy port to free, and only
// then spend its own start budget, so allow for both.
const DASHBOARD_START_WAIT_TIMEOUT_MS = DASHBOARD_START_TIMEOUT_MS + LEGACY_PORT_RELEASE_TIMEOUT_MS

async function waitForDashboard(port, fetchImpl, child) {
  // The child can exit while ensureDashboard is still writing its state, and
  // then its exit event has already been emitted. Read the recorded exit
  // first, and listen only for an exit that is still to come.
  let exit = null
  if (typeof child?.exitCode === "number" || typeof child?.signalCode === "string") {
    exit = { code: child.exitCode, signal: child.signalCode }
  } else {
    child?.once?.("exit", (code, signal) => {
      exit = { code, signal }
    })
  }
  const deadline = Date.now() + DASHBOARD_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const answered = await probeDashboard(port, fetchImpl)
    // An exit, including one during the probe, outranks a health answer:
    // once this child is gone, whatever answers on the port is not it.
    if (exit) {
      return { healthy: false, exit }
    }
    if (answered) {
      return { healthy: true }
    }
    await delay(100)
  }
  return { healthy: false, exit }
}

async function getDashboardStatus(repoRoot, { env = process.env, fetchImpl = fetch } = {}) {
  const state = await readDashboardState(env)
  if (!state?.port || !await probeDashboard(state.port, fetchImpl)) {
    return { running: false, state }
  }
  return {
    running: true,
    pid: state.pid,
    port: state.port,
    url: dashboardUrl(state.port),
    state,
  }
}

async function resolveDashboardScript(repoRoot) {
  const bundled = path.join(PACKAGE_ROOT, "scripts", "serve-dashboard.js")
  try {
    await fs.access(bundled)
    return bundled
  } catch {
    const local = path.join(repoRoot, "scripts", "serve-dashboard.js")
    await fs.access(local)
    return local
  }
}

function reusedDashboard(state) {
  return {
    running: true,
    started: false,
    browserOpened: false,
    pid: state.pid,
    port: state.port,
    url: dashboardUrl(state.port),
    state,
  }
}

async function ensureDashboard(repoRoot, options = {}) {
  const { env = process.env, fetchImpl = fetch } = options
  if (dashboardDisabled(env)) {
    return { running: false, disabled: true }
  }

  // The quick check comes first and takes no lock: a dashboard that answers
  // is used at once, which is what almost every btrain command does.
  const existing = await getDashboardStatus(repoRoot, { env, fetchImpl })
  if (existing.running) {
    return { ...existing, started: false, browserOpened: false }
  }

  const file = lockPath(env)
  const deadline = Date.now() + DASHBOARD_START_WAIT_TIMEOUT_MS
  while (true) {
    const lock = await acquireStartLock(file)
    if (lock) {
      try {
        // Another process may have finished its start between the check above
        // and the lock. Ask again, and patiently: a recorded dashboard whose
        // process is alive gets the whole probe budget to answer. A recorded
        // process that is gone costs nothing, and one that is alive but never
        // answers may belong to another program, so it is left running.
        const recorded = await readDashboardState(env)
        if (recorded?.port && await probeRecordedDashboard(recorded, fetchImpl)) {
          return reusedDashboard(recorded)
        }
        return await startDashboard(repoRoot, options)
      } finally {
        await lock.release()
      }
    }
    // Another process is starting: use its dashboard as soon as it answers.
    const starting = await getDashboardStatus(repoRoot, { env, fetchImpl })
    if (starting.running) {
      return { ...starting, started: false, browserOpened: false }
    }
    if (Date.now() >= deadline) {
      const seconds = Math.round(DASHBOARD_START_WAIT_TIMEOUT_MS / 1000)
      throw new Error(`Another process has been starting the dashboard for more than ${seconds}s. See ${file}.`)
    }
    await delay(100)
  }
}

async function startDashboard(repoRoot, {
  env = process.env,
  fetchImpl = fetch,
  openBrowser = true,
  openUrlImpl = openDashboardUrl,
  port,
  spawnImpl = spawn,
} = {}) {
  const preferredPort = configuredPort(port, env)
  const migratedLegacy = await migrateLegacyDashboard(repoRoot, fetchImpl)
  const selectedPort = migratedLegacy
    ? await waitForAvailablePort(preferredPort)
    : await findAvailableDashboardPort(preferredPort)
  const script = await resolveDashboardScript(repoRoot)
  const logPath = path.join(dashboardHome(env), DASHBOARD_LOG_FILENAME)
  await fs.mkdir(path.dirname(logPath), { recursive: true })
  const logHandle = await fs.open(logPath, "a")
  let child
  try {
    child = spawnImpl(process.execPath, [script], {
      cwd: repoRoot,
      detached: true,
      env: { ...env, PORT: String(selectedPort) },
      stdio: ["ignore", logHandle.fd, logHandle.fd],
    })
    child.unref()
  } finally {
    await logHandle.close()
  }

  const state = {
    scope: "global",
    pid: child.pid,
    port: selectedPort,
    startedAt: new Date().toISOString(),
    startedByRepo: await normalizedPath(repoRoot),
  }
  await writeDashboardState(state, env)

  const startup = await waitForDashboard(selectedPort, fetchImpl, child)
  if (!startup.healthy) {
    if (!startup.exit) terminateProcess(child.pid)
    await removeDashboardState(env, child.pid)
    let reason = "did not become healthy"
    if (startup.exit) {
      const how = startup.exit.signal ? `signal ${startup.exit.signal}` : `code ${startup.exit.code}`
      reason = `exited with ${how} before it became healthy`
    }
    throw new Error(`Dashboard ${reason}. See ${logPath}.`)
  }

  let browserOpened = false
  let browserError = ""
  if (openBrowser) {
    try {
      await openUrlImpl(dashboardUrl(selectedPort))
      browserOpened = true
    } catch (error) {
      browserError = error.message
    }
  }

  return {
    running: true,
    started: true,
    browserOpened,
    browserError,
    pid: child.pid,
    port: selectedPort,
    url: dashboardUrl(selectedPort),
    state,
  }
}

async function stopDashboard(repoRoot, { env = process.env, fetchImpl = fetch } = {}) {
  const state = await readDashboardState(env)
  if (!state) {
    const stoppedLegacy = await migrateLegacyDashboard(repoRoot, fetchImpl)
    return { stopped: stoppedLegacy, reason: stoppedLegacy ? "legacy" : "not-running" }
  }

  const ownsProcess = Boolean(state.port) && await probeRecordedDashboard(state, fetchImpl)
  if (ownsProcess) {
    terminateProcess(state.pid)
  }
  await removeDashboardState(env)
  return { stopped: ownsProcess, pid: state.pid, port: state.port }
}

export {
  DEFAULT_DASHBOARD_PORT,
  acquireStartLock,
  dashboardUrl,
  ensureDashboard,
  findAvailableDashboardPort,
  getDashboardStatus,
  openDashboardUrl,
  shouldAutoStartDashboard,
  stopDashboard,
}
