// Spec 023 WS5 T023: real child argv/env, abort, and same-lab refusal (no live models).
import assert from "node:assert/strict"
import { mkdir, mkdtemp, writeFile, access, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { setTimeout as delay } from "node:timers/promises"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { loadRunner } from "./helpers/review-core.mjs"

import { acquireRequestLock, exited } from "../src/brain_train/review/request-lock.mjs"
import { findRejectedRunnerArgs } from "../src/brain_train/review/runner-table.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, "..")
const { buildLoopRunnerEnv, executeLoopCliRunner, normalizeLoopCliRunner } = await loadRunner()

const probeSource = join(here, "helpers", "claude-runner-probe.mjs")

async function installProbe(bin, name) {
  // Node 18 treats an extensionless executable as CommonJS by default.
  await writeFile(join(bin, "package.json"), JSON.stringify({ type: "module" }))
  const executable = join(bin, name)
  await writeFile(executable, await readFile(probeSource, "utf8"), { mode: 0o755 })
  return executable
}

async function installProbeClaude() {
  const bin = await mkdtemp(join(tmpdir(), "bt-claude-bin-"))
  const claude = await installProbe(bin, "claude")
  return { bin, claude }
}

async function installLeaderExitProbe() {
  const fs = await import("node:fs/promises")
  const bin = await mkdtemp(join(tmpdir(), "bt-leader-probe-"))
  const leader = join(bin, "streaming-runner-leader-exit-probe.mjs")
  const survivor = join(bin, "streaming-runner-survivor-probe.mjs")
  const helpers = join(here, "helpers")
  await writeFile(leader, await fs.readFile(join(helpers, "streaming-runner-leader-exit-probe.mjs"), "utf8"), { mode: 0o755 })
  await writeFile(survivor, await fs.readFile(join(helpers, "streaming-runner-survivor-probe.mjs"), "utf8"), { mode: 0o755 })
  return { leader }
}

function setEnv(t, name, value) {
  const before = process.env[name]
  t.after(() => {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  })
  process.env[name] = value
}

// Orphans may remain as zombies on Linux without a reaping init.
function pidAlive(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1)
  return !exited(pid)
}

// One look is not enough on Linux: `exited` answers "not proven" when init
// reaps the zombie between its signal probe and its read of /proc. The probe
// that ignores SIGTERM lives for 12 seconds, so a real leftover is still found.
async function assertGone(pid, message) {
  const deadline = Date.now() + 1_000
  while (pidAlive(pid) && Date.now() < deadline) await delay(20)
  assert.equal(pidAlive(pid), false, message)
}

async function waitForPath(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await access(path)
      return
    } catch {
      await delay(20)
    }
  }
  throw new Error(`timed out waiting for ${path}`)
}

test("normalizeLoopCliRunner adds fresh-session flags for same-lab peer review", () => {
  const runner = normalizeLoopCliRunner("claude -p", {
    repoRoot: "/repo",
    prompt: "review",
    agentName: "claude-reviewer",
    peerReview: true,
    sameLabReview: true,
  })
  assert.ok(runner.args.includes("--no-session-persistence"))
  assert.ok(runner.args.includes("-p"))
})

test("same-lab resume configuration is refused before spawn", () => {
  assert.throws(
    () => normalizeLoopCliRunner("claude --resume -p", {
      repoRoot: "/repo",
      prompt: "review",
      agentName: "claude-reviewer",
      peerReview: true,
      sameLabReview: true,
    }),
    (error) => error?.name === "BtrainError" && !String(error.message).includes("PRIVATE"),
  )
  assert.deepEqual(findRejectedRunnerArgs("claude", ["--resume"]), ["--resume"])
})

test("unsupported executables are refused for same-lab before spawn", () => {
  assert.throws(
    () => normalizeLoopCliRunner("agent -p", {
      repoRoot: "/repo",
      prompt: "review",
      agentName: "cursor-reviewer",
      peerReview: true,
      sameLabReview: true,
    }),
    /fresh-session entry/,
  )
})

test("buildLoopRunnerEnv honors a filtered parent allowlist", () => {
  const parent = Object.freeze({
    PATH: "/bin",
    HOME: "/home/tester",
    WRITER_SESSION: "must-not-leak",
    OPENAI_API_KEY: "must-not-leak",
  })
  const env = buildLoopRunnerEnv("reviewer", "lane-1", repoRoot, { attemptId: "a1", lastUpdated: "t" }, {
    parentEnv: { PATH: parent.PATH, HOME: parent.HOME, OPENAI_API_KEY: parent.OPENAI_API_KEY },
  })
  assert.equal(env.BTRAIN_AGENT, "reviewer")
  assert.equal(env.BTRAIN_LANE, "lane-1")
  assert.equal(env.WRITER_SESSION, undefined)
})

test("executeLoopCliRunner passes fresh-session argv and filtered env to a real child", async t => {
  const { bin, claude } = await installProbeClaude()
  t.after(() => rm(bin, { recursive: true, force: true }))
  const out = join(bin, "probe.json")
  setEnv(t, "BTRAIN_RUNNER_PROBE_OUT", out)
  setEnv(t, "WRITER_SESSION", "secret-session-value")
  const runner = normalizeLoopCliRunner(claude + " -p", {
    repoRoot: bin,
    prompt: "review",
    agentName: "claude-reviewer",
    peerReview: true,
    sameLabReview: true,
  })
  const result = await executeLoopCliRunner("claude-reviewer", runner, {
    repoRoot: bin,
    laneId: "",
    timeoutMs: 2_000,
    onEvent: () => {},
    reviewState: { reviewer: "claude-reviewer", status: "needs-review", attemptId: "probe-1", lastUpdated: "t", reviewHead: "" },
    sameLabReview: true,
    config: { solo: { env_allow: ["BTRAIN_RUNNER_PROBE_OUT"] }, agents: { runners: { "claude-reviewer": claude + " -p" } } },
  })
  const payload = JSON.parse(await import("node:fs/promises").then(m => m.readFile(out, "utf8")))
  assert.ok(payload.argv.includes("--no-session-persistence"))
  assert.ok(payload.envKeys.includes("BTRAIN_AGENT"))
  assert.ok(!payload.envKeys.includes("WRITER_SESSION"))
  assert.equal(result.status, "timed-out")
  assert.equal(result.timedOut, true)
  assert.doesNotMatch(JSON.stringify(result), /secret-session-value/)
  await import("node:fs/promises").then(m => m.rm(out, { force: true }))
})

test("AbortSignal stops the streaming runner process group without marking a timeout", async () => {
  const startedAt = Date.now()
  const controller = new AbortController()
  const runner = {
    type: "cli",
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    displayCommand: "sleeping node",
    peerReview: false,
    streamMode: "claude-stream-json",
  }
  const exit = executeLoopCliRunner("probe", runner, {
    repoRoot,
    laneId: "",
    timeoutMs: 60_000,
    onEvent: () => {},
    reviewState: undefined,
    abortSignal: controller.signal,
  })
  setTimeout(() => controller.abort(), 200)
  const result = await exit
  assert.equal(result.aborted, true)
  assert.notEqual(result.timedOut, true)
  assert.ok(Date.now() - startedAt < 10_000)
})

test("pre-aborted streaming runner never spawns a child", async t => {
  const { bin, claude } = await installProbeClaude()
  t.after(() => rm(bin, { recursive: true, force: true }))
  const out = join(bin, "pre-abort.json")
  const controller = new AbortController()
  controller.abort()
  setEnv(t, "BTRAIN_RUNNER_PROBE_OUT", out)
  const runner = {
    type: "cli",
    command: claude,
    args: ["-p"],
    displayCommand: "claude -p",
    peerReview: false,
    streamMode: "claude-stream-json",
  }
  const result = await executeLoopCliRunner("probe", runner, {
    repoRoot,
    laneId: "",
    timeoutMs: 5_000,
    onEvent: () => {},
    reviewLock: { setWorker: () => assert.fail("pre-aborted runner started") },
    reviewState: { attemptId: "cancelled" },
    abortSignal: controller.signal,
  })
  assert.equal(result.aborted, true)
  assert.notEqual(result.timedOut, true)
  await assert.rejects(access(out), (error) => error?.code === "ENOENT")
})

test("AbortSignal SIGKILLs a SIGTERM-proof descendant after the leader exits", { skip: process.platform === "win32" }, async t => {
  const startedAt = Date.now()
  const { leader } = await installLeaderExitProbe()
  t.after(() => rm(dirname(leader), { recursive: true, force: true }))
  const dir = await mkdtemp(join(tmpdir(), "bt-leader-probe-run-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const readyFile = join(dir, "ready")
  const pidFile = join(dir, "survivor.pid")
  setEnv(t, "BTRAIN_RUNNER_PROBE_READY_FILE", readyFile)
  setEnv(t, "BTRAIN_RUNNER_PROBE_PID_FILE", pidFile)
  const controller = new AbortController()
  const runner = {
    type: "cli",
    command: process.execPath,
    args: [leader],
    displayCommand: "leader-exit probe",
    peerReview: false,
    streamMode: "claude-stream-json",
  }
  const exit = executeLoopCliRunner("probe", runner, {
    repoRoot,
    laneId: "",
    timeoutMs: 60_000,
    onEvent: () => {},
    reviewState: undefined,
    abortSignal: controller.signal,
  })
  await waitForPath(readyFile)
  await waitForPath(pidFile)
  const survivorPid = Number.parseInt(await readFile(pidFile, "utf8"), 10)
  assert.ok(pidAlive(survivorPid))
  controller.abort()
  const result = await exit
  assert.equal(result.aborted, true)
  assert.notEqual(result.timedOut, true)
  const survivorDeadline = Date.now() + 5_000
  while (Date.now() < survivorDeadline && pidAlive(survivorPid)) {
    await delay(20)
  }
  assert.equal(pidAlive(survivorPid), false)
  assert.ok(Date.now() - startedAt < 10_000)
})

// A provider can leave a helper (Cursor's worker-server) in the reviewer's
// group after a normal exit. The review lock tracks that group, so the
// helper would keep the lease retired and block every later pickup.
test("a tracked review run stops its leftover group after a normal exit and frees the lock", { skip: process.platform === "win32" }, async t => {
  const { leader } = await installLeaderExitProbe()
  t.after(() => rm(dirname(leader), { recursive: true, force: true }))
  const dir = await mkdtemp(join(tmpdir(), "bt-leader-probe-run-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const readyFile = join(dir, "ready")
  const pidFile = join(dir, "survivor.pid")
  setEnv(t, "BTRAIN_RUNNER_PROBE_READY_FILE", readyFile)
  setEnv(t, "BTRAIN_RUNNER_PROBE_PID_FILE", pidFile)
  setEnv(t, "BTRAIN_RUNNER_PROBE_SURVIVOR_STDIO", "ignore")
  const lockPath = join(dir, "reviews", "lane-a.lock")
  const reviewLock = await acquireRequestLock(lockPath, { guardReviewGroup: true, heartbeatMs: 0 })
  assert.equal(reviewLock.acquired, true)
  let survivorPid
  t.after(() => {
    try { if (survivorPid) process.kill(survivorPid, "SIGKILL") } catch {}
  })
  const runner = {
    type: "cli",
    command: process.execPath,
    args: [leader],
    displayCommand: "leader-exit probe",
    peerReview: false,
    streamMode: "claude-stream-json",
  }
  const result = await executeLoopCliRunner("probe", runner, {
    repoRoot,
    laneId: "a",
    timeoutMs: 60_000,
    onEvent: () => {},
    reviewState: { attemptId: "probe-attempt", reviewer: "probe" },
    reviewLock,
    abortSignal: new AbortController().signal,
  })
  assert.equal(result.exitCode, 0)
  assert.notEqual(result.aborted, true)
  await waitForPath(pidFile)
  survivorPid = Number.parseInt(await readFile(pidFile, "utf8"), 10)
  await assertGone(survivorPid, "the leftover group member was still running")
  await reviewLock.release()
  await assert.rejects(access(lockPath), { code: "ENOENT" }, "the lock was retired instead of released")
})

for (const [name, flag] of [["codex", "--ephemeral"], ["gemini", "--session-id"], ["ordinary", null]]) {
  test(`the ${name} child uses the configured session and environment policy`, async t => {
    const bin = await mkdtemp(join(tmpdir(), "bt-provider-"))
    t.after(() => rm(bin, { recursive: true, force: true }))
    const command = await installProbe(bin, name)
    const argv = command + (name === "codex" ? " exec" : " -p")
    const out = join(bin, "result.json")
    setEnv(t, "BTRAIN_RUNNER_PROBE_OUT", out)
    setEnv(t, "WRITER_SESSION", "writer")
    setEnv(t, "SESSION_API_KEY", "fixture")
    await mkdir(join(bin, ".btrain"))
    await writeFile(join(bin, ".btrain", "project.toml"), `[agents]
active = ["owner", "peer"]
[agents.runners]
peer = ${JSON.stringify(argv)}
[solo]
env_allow = ["BTRAIN_RUNNER_PROBE_OUT"]
env_deny = ["SESSION_API_KEY"]
`)
    const sameLabReview = Boolean(flag)
    const runner = normalizeLoopCliRunner(argv, { agentName: "peer", repoRoot: bin, prompt: "review",
      peerReview: true, sameLabReview })
    const result = await executeLoopCliRunner("peer", runner, {
      repoRoot: bin, timeoutMs: 3000, onEvent: () => {}, reviewState: { attemptId: "probe" }, sameLabReview,
    })
    assert.equal(result.status, "completed", result.error || result.stderr)
    const child = JSON.parse(await readFile(out, "utf8"))
    assert.equal(child.envKeys.includes("WRITER_SESSION"), !sameLabReview)
    assert.equal(child.envKeys.includes("SESSION_API_KEY"), !sameLabReview)
    if (flag) assert.equal(child.argv.filter(arg => arg === flag).length, 1)
  })
}

test("non-streaming cancellation is distinct from timeout", async () => {
  const controller = new AbortController()
  const exit = executeLoopCliRunner("probe", {
    command: process.execPath, args: ["-e", "setTimeout(() => {}, 3000)"], streamMode: null,
  }, { repoRoot, timeoutMs: 5000, onEvent: () => {}, abortSignal: controller.signal })
  setTimeout(() => controller.abort(), 150)
  const result = await exit
  assert.equal(result.aborted, true)
  assert.notEqual(result.timedOut, true)
})

for (const descendant of [false, true]) {
  test(`buffered abort waits for the TERM-resistant ${descendant ? "descendant" : "runner"}`,
    { skip: process.platform === "win32" }, async t => {
      const dir = await mkdtemp(join(tmpdir(), "bt-buffered-"))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const pidFile = join(dir, "pid")
      const probe = `process.on("SIGTERM", () => {})
        require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
        setTimeout(() => process.exit(1), 6000)`
      const leader = `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(probe)}],
        { stdio: "ignore" })
        setTimeout(() => process.exit(1), 6000)`
      const controller = new AbortController()
      const exit = executeLoopCliRunner("probe", {
        command: process.execPath, args: ["-e", descendant ? leader : probe], streamMode: null,
      }, { repoRoot: dir, timeoutMs: 8000, onEvent: () => {}, abortSignal: controller.signal })
      await waitForPath(pidFile)
      const pid = Number(await readFile(pidFile, "utf8"))
      assert.ok(pidAlive(pid))
      controller.abort()
      const result = await exit
      assert.equal(result.aborted, true)
      assert.equal(pidAlive(pid), false, "exit must confirm shutdown")
    })
}
