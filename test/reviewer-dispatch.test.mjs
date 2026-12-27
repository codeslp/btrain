import { withoutLaneScope, laneScopeKeys } from "./helpers/runner-scope.mjs"
import { describe, it, before, after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { getTraceBundleDir, listTraceBundles } from "../src/brain_train/harness/trace-bundle.mjs"
import { withTrackedInit } from "./helpers/legacy-init.mjs"
import {
  buildReviewerDispatchPrompt,
  FALLBACK_WINDOW_DEFAULT_MS,
  LOCAL_REVIEW_FALLBACK_REVOKED_EVENT,
  localReviewFallbackState,
  readLaneEvents,
} from "../src/brain_train/local_review.mjs"

const exec = promisify(execFile)
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/brain_train/cli.mjs")
const CLOCK_JUMP_PRELOAD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers/clock-jump-after-event.mjs")
const FLIP_STATUS_PRELOAD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "helpers/flip-status-after-needs-review.mjs")

async function makeTmpDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "btrain-reviewer-dispatch-"))
}

async function rmDir(dirPath) {
  await fs.rm(dirPath, { recursive: true, force: true })
}

function dispatchEnv(cwd, extra = {}) {
  return {
    ...withoutLaneScope(),
    BRAIN_TRAIN_HOME: path.join(cwd, ".btrain-test-home"),
    BTRAIN_NO_REVIEW_DISPATCH: "0",
    BTRAIN_AGENT: "owner",
    BRAIN_TRAIN_AGENT: "owner",
    BTRAIN_CLI: CLI_PATH,
    ...extra,
  }
}

async function runBtrain(args, cwd, envOverrides = {}, { nodeArgs = [] } = {}) {
  try {
    const result = await exec("node", [...nodeArgs, CLI_PATH, ...withTrackedInit(args)], {
      cwd,
      env: dispatchEnv(cwd, envOverrides),
      maxBuffer: 5 * 1024 * 1024,
    })
    return { stdout: result.stdout.trim(), stderr: result.stderr.trim(), code: 0 }
  } catch (error) {
    return {
      stdout: error.stdout?.trim() || "",
      stderr: error.stderr?.trim() || "",
      code:
        typeof error.code === "number"
          ? error.code
          : typeof error.status === "number"
            ? error.status
            : 1,
    }
  }
}

async function writeExecutable(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, content, "utf8")
  await fs.chmod(filePath, 0x1ed)
}

async function setRunnerConfig(tmpDir, mappingLines) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  const updated = toml.replace(
    /\[agents\.runners\][\s\S]*?\n\[reviews\]/,
    `[agents.runners]\n${mappingLines.join("\n")}\n\n[reviews]`,
  )
  await fs.writeFile(tomlPath, updated, "utf8")
}

async function enablePrFlow(tmpDir) {
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  const toml = await fs.readFile(tomlPath, "utf8")
  await fs.writeFile(
    tomlPath,
    toml.replace(/^enabled = false$/m, "enabled = true"),
    "utf8",
  )
}

function fakeClaudeSource() {
  return `#!/usr/bin/env node
const fs = require("node:fs")
const { spawnSync } = require("node:child_process")
if (process.argv[2] === "--version") {
  if (fs.existsSync("slow-version")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000)
  const inherited = ["WRITER_SESSION", "BTRAIN_AGENT", "BTRAIN_LANE", "FIXTURE_API_TOKEN"].some(k => k in process.env)
  fs.appendFileSync("probe", inherited ? "unexpected environment" : "probe\\n")
  console.log("claude 1.0")
  process.exit(0)
}
const action = process.env.REVIEWER_ACTION || "resolve"
if (action === "checkpoint") {
  const root = process.env.PROOF_ROOT
  fs.writeFileSync(root + "/worker", String(process.pid))
  const pickup = spawnSync(process.execPath, [process.env.BTRAIN_CLI, "handoff", "--lane", "a"], { encoding: "utf8" })
  fs.writeFileSync(root + "/pickup", pickup.stdout + pickup.stderr)
  if (pickup.status !== 0) process.exit(1)
  for (const id of ["one", "two", "three"]) {
    const check = spawnSync(process.execPath, [process.env.BTRAIN_CLI, "review", "check",
      "--lane", "a", "--", "node", "--test", id + ".test.mjs"], { encoding: "utf8" })
    fs.appendFileSync(root + "/log", check.stdout + check.stderr)
    if (check.status !== 0) process.exit(1)
  }
}
if (process.env.REVIEWER_SPAWN_MARK) {
  fs.appendFileSync(process.env.REVIEWER_SPAWN_MARK, "spawned\\n")
}
if (process.env.REVIEWER_ENV_PATH) {
  // Readers treat file existence as the worker-ready signal.
  const target = process.env.REVIEWER_ENV_PATH
  const staged = target + "." + process.pid
  fs.writeFileSync(staged, JSON.stringify(process.env), { mode: 0o600 })
  fs.renameSync(staged, target)
}
if (process.env.REVIEWER_WAIT_FOR) {
  const wait = new Int32Array(new SharedArrayBuffer(4))
  while (!fs.existsSync(process.env.REVIEWER_WAIT_FOR)) Atomics.wait(wait, 0, 0, 25)
}
if (process.env.REVIEWER_ARGV_PATH) {
  fs.writeFileSync(process.env.REVIEWER_ARGV_PATH, JSON.stringify(process.argv), "utf8")
}
if (action === "fail") {
  process.exit(1)
}
if (action === "hang") {
  process.on("SIGTERM", () => {})
  setInterval(() => {}, 1000)
  return
}
if (action === "hang-tree") {
  // Parent ignores SIGTERM and spawns a descendant that inherits stdout/stderr.
  // Killing only the direct child leaves the descendant holding pipes open so
  // Node's close event never fires unless the whole process group is signaled.
  const { spawn } = require("node:child_process")
  process.on("SIGTERM", () => {})
  spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "inherit", "inherit"],
  })
  setInterval(() => {}, 1000)
  return
}
const cli = process.env.BTRAIN_CLI
const lane = process.env.BTRAIN_LANE || "a"
const pinned = process.argv.join(" ").match(/git diff [a-f0-9]{40}[.]{3}([a-f0-9]{40})/)?.[1]
const head = pinned ? ["--reviewed-head", pinned] : []
const args = action === "request-changes"
  ? ["handoff", "request-changes", "--lane", lane, ...head, "--summary", "Needs a test", "--reason-code", "spec-mismatch", "--actor", "claude"]
  : ["handoff", "resolve", "--lane", lane, ...head, "--summary", "Looks good", "--actor", "claude"]
// slow-verdict: the verdict command keeps working after it publishes the
// lane's new status (REVIEWER_SLOW_EXIT is a preload that holds its exit).
const verdictEnv = action === "slow-verdict"
  ? { ...process.env, NODE_OPTIONS: ((process.env.NODE_OPTIONS || "") + " --require " + process.env.REVIEWER_SLOW_EXIT).trim() }
  : process.env
const result = spawnSync(process.execPath, [cli, ...args], {
  cwd: process.cwd(),
  env: verdictEnv,
  encoding: "utf8",
})
if (result.status) {
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exit(result.status)
}
if (action === "linger-after-verdict") {
  setInterval(() => {}, 1000)
  return
}
if (process.env.REVIEWER_EXIT_AFTER) {
  process.exit(Number(process.env.REVIEWER_EXIT_AFTER) || 1)
}
`
}

async function setupRepo() {
  const tmpDir = await makeTmpDir()
  await exec("git", ["init", tmpDir])
  await exec("git", ["-C", tmpDir, "config", "user.email", "test@example.com"])
  await exec("git", ["-C", tmpDir, "config", "user.name", "Test Bot"])
  const init = await runBtrain(["init", tmpDir, "--agent", "owner", "--agent", "claude", "--core-only"], tmpDir)
  assert.equal(init.code, 0, init.stderr)
  await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })
  await fs.writeFile(path.join(tmpDir, "src", "feature.ts"), "export const feature = true\\n", "utf8")
  const claudeBin = path.join(tmpDir, "bin", "claude")
  await writeExecutable(claudeBin, fakeClaudeSource())
  await setRunnerConfig(tmpDir, [`"owner" = "notify"`, `"claude" = "${claudeBin} -p"`])
  const claim = await runBtrain(
    [
      "handoff", "claim", "--repo", tmpDir, "--lane", "a",
      "--task", "Review dispatch",
      "--owner", "owner",
      "--reviewer", "claude",
      "--files", "src/feature.ts",
    ],
    tmpDir,
    { BTRAIN_AGENT: "owner" },
  )
  assert.equal(claim.code, 0, claim.stderr)
  return { tmpDir, claudeBin }
}

// A lane with two configured reviewers whose runners are named after the real
// executables (`codex`, `agent`), because a quota signature is scoped by
// executable. Each prints a captured provider error, or a generic crash.
const SIGNAL_SAMPLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "runner-signals")

// Each fake writes on the channel the real CLI uses, because that is the only
// channel the fallback reads: Codex ends its `--json` event stream with the
// failure event, the Cursor CLI writes its limit line on stderr. Both also
// write a transcript on the other channel, so a dispatch that read the merged
// output would wrongly find proof in text an agent could have written.
function fakeFailingRunnerSource({ events = "", stderr = "", stdout = "" }) {
  return `#!/usr/bin/env node
if (process.argv[2] === "--version") require("node:fs").appendFileSync("quota-log", "probe\\n")
else if (process.env.QUOTA_LOG) require("node:fs").appendFileSync(process.env.QUOTA_LOG, "run\\n")
if (process.argv[2] === "--version") { console.log("codex 1.0"); process.exit(0) }
process.stdout.write(${JSON.stringify(stdout)})
process.stdout.write(${JSON.stringify(events)})
process.stderr.write(${JSON.stringify(stderr)})
process.exit(1)
`
}

// A reviewer whose provider answers: it reviews and submits the lane's
// verdict through the ordinary command, under the identity the loop handed it.
function fakeResolvingRunnerSource() {
  return `#!/usr/bin/env node
const { spawnSync } = require("node:child_process")
if (process.argv[2] === "--version") { console.log("codex 1.0"); process.exit(0) }
if (process.env.QUOTA_LOG) require("node:fs").appendFileSync(process.env.QUOTA_LOG, "backup\\n")
const lane = process.env.BTRAIN_LANE || "a"
const pinned = process.argv.join(" ").match(/git diff [a-f0-9]{40}[.]{3}([a-f0-9]{40})/)?.[1]
const head = pinned ? ["--reviewed-head", pinned] : []
const result = spawnSync(process.execPath, [
  process.env.BTRAIN_CLI, "handoff", "resolve", "--lane", lane, ...head, "--summary", "Backup reviewed the lane",
], { env: process.env, encoding: "utf8" })
if (result.stdout) process.stdout.write(result.stdout)
if (result.stderr) process.stderr.write(result.stderr)
process.exit(result.status || 0)
`
}

// A Cursor reviewer whose provider answers: it prints findings and exits 0.
// The lane's verdict stays with the assigned reviewer (`reviewReport`), so
// this never writes the handoff.
function fakeReportingRunnerSource() {
  return `#!/usr/bin/env node
process.stdout.write("findings: the change looks consistent\\n")
process.exit(0)
`
}

/**
 * Move every fallback clock in the lane log back by `minutes`. The log is the
 * only clock the policy reads, so this is the whole of "half an hour later":
 * each observation and each activation is that much older than it was.
 */
async function ageLaneEvents(tmpDir, minutes, { types = ["reviewer-unavailable", "local-review-fallback"] } = {}) {
  const logPath = path.join(tmpDir, ".btrain", "events", "lane-a.jsonl")
  const shift = (value) => new Date(Date.parse(value) - minutes * 60_000).toISOString()
  const aged = (await fs.readFile(logPath, "utf8")).split("\n").filter(Boolean).map((line) => {
    const event = JSON.parse(line)
    if (!types.includes(event.type)) return JSON.stringify(event)
    const details = event.details || {}
    if (event.type === "reviewer-unavailable" && details.observedAt) {
      details.observedAt = shift(details.observedAt)
    }
    if (event.type === "local-review-fallback" && details.activatedAt) {
      details.activatedAt = shift(details.activatedAt)
      if (details.expiresAt) details.expiresAt = shift(details.expiresAt)
    }
    return JSON.stringify(event)
  })
  await fs.writeFile(logPath, `${aged.join("\n")}\n`, "utf8")
}

async function setupTwoReviewerRepo({ quota = true, healthyBackup = false, cursorLab = "", order = true } = {}) {
  const tmpDir = await makeTmpDir()
  await exec("git", ["init", tmpDir])
  await exec("git", ["-C", tmpDir, "config", "user.email", "test@example.com"])
  await exec("git", ["-C", tmpDir, "config", "user.name", "Test Bot"])
  await exec("git", ["-C", tmpDir, "config", "commit.gpgsign", "false"])
  const init = await runBtrain(
    ["init", tmpDir, "--agent", "owner", "--agent", "reviewer", "--agent", "cursor",
      ...(healthyBackup ? ["--agent", "backup"] : []), "--core-only"],
    tmpDir,
  )
  assert.equal(init.code, 0, init.stderr)
  await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })
  await fs.writeFile(path.join(tmpDir, "src", "feature.ts"), "export const feature = true\n", "utf8")
  // A real committed range, because the Cursor reviewer reviews an isolated
  // patch: without one it never reaches its CLI, and a dispatch that never
  // ran is no evidence about the provider.
  await exec("git", ["-C", tmpDir, "add", "-A"])
  await exec("git", ["-C", tmpDir, "commit", "-q", "-m", "base"])
  const { stdout: baseSha } = await exec("git", ["-C", tmpDir, "rev-parse", "HEAD"])
  await fs.writeFile(path.join(tmpDir, "src", "feature.ts"), "export const feature = 1\n", "utf8")
  await exec("git", ["-C", tmpDir, "add", "-A"])
  await exec("git", ["-C", tmpDir, "commit", "-q", "-m", "change"])

  const codexEnvelope = await fs.readFile(path.join(SIGNAL_SAMPLES, "codex-usage-limit.txt"), "utf8")
  const cursorLine = await fs.readFile(path.join(SIGNAL_SAMPLES, "cursor-weekly-usage-limit.txt"), "utf8")
  const codexBin = path.join(tmpDir, "bin", "codex")
  const cursorBin = path.join(tmpDir, "bin", "agent")
  await writeExecutable(codexBin, fakeFailingRunnerSource(quota
    ? { events: codexEnvelope, stderr: "reviewing src/feature.ts\n" }
    // A crash, with the envelope only where an agent could have written it.
    : { stderr: "Error: boom\n", stdout: `{"type":"item.completed","item":{"type":"agent_message","text":${JSON.stringify(codexEnvelope.trim())}}}\n` }))
  await writeExecutable(cursorBin, fakeFailingRunnerSource(quota
    ? { stderr: cursorLine, stdout: '{"type":"system","subtype":"init"}\n' }
    : { stderr: "Error: socket hang up\n", stdout: cursorLine }))
  // The healthy backup runs the same provider executable as the assigned
  // peer, so it carries a lab and the ordinary reassignment accepts it, but
  // its provider answers: it reviews and submits a verdict.
  const backupBin = path.join(tmpDir, "bin", "backup", "codex")
  if (healthyBackup) await writeExecutable(backupBin, fakeResolvingRunnerSource())
  await setRunnerConfig(tmpDir, [
    `"owner" = "notify"`,
    `"reviewer" = "${codexBin} exec"`,
    `"cursor" = "${cursorBin} -p"`,
    ...(healthyBackup ? [`"backup" = "${backupBin} exec"`] : []),
  ])
  const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
  // A lab makes the Cursor reviewer an other-lab candidate, so the ordinary
  // reassignment can name it — the shape the real rosters have.
  if (cursorLab) await fs.appendFile(tomlPath, `\n[agents.labs]\ncursor = "${cursorLab}"\n`)
  // `order = false` is the common deployment that never wrote one.
  if (order) {
    await fs.appendFile(tomlPath, `\n[review]\nreviewer_order = ["reviewer", "${healthyBackup ? "backup" : "cursor"}"]\n`)
  }

  const claim = await runBtrain(
    ["handoff", "claim", "--repo", tmpDir, "--lane", "a", "--task", "Fallback evidence",
      "--owner", "owner", "--reviewer", "reviewer", "--files", "src/feature.ts"],
    tmpDir,
    { BTRAIN_AGENT: "owner" },
  )
  assert.equal(claim.code, 0, claim.stderr)
  return { tmpDir, baseSha: baseSha.trim(), codexBin, cursorBin }
}

function needsReviewArgs(tmpDir, { base = "feat/review-dispatch" } = {}) {
  return [
    "handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "needs-review",
    "--actor", "owner",
    "--base", base,
    "--no-diff",
    "--preflight",
    "--changed", "src/feature.ts - implement the change",
    "--verification", "node --test test/reviewer-dispatch.test.mjs",
    "--gap", "Did not rerun a browser smoke test",
    "--why", "The lane is ready for peer review.",
    "--review-ask", "Check the targeted behavior.",
    "--timeout", "30",
    "--poll-interval", "0.05",
  ]
}

async function readLane(tmpDir) {
  return fs.readFile(path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md"), "utf8")
}

describe("needs-review reviewer dispatch", () => {
  async function manualPickup(tmpDir) {
    const args = ["handoff", "--lane", "a"]
    const env = { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" }
    const pickups = async () => (await readLaneEvents(tmpDir, "a")).filter(e =>
      e.type === "review-attempt" && e.details.opened === "pickup")
    for (const stale of [{ BTRAIN_PEER_REVIEW: "1" }, { BTRAIN_PEER_REVIEW_ROUND: "old" }, { BTRAIN_AGENT: "owner" }]) {
      await runBtrain(args, tmpDir, { ...env, ...stale })
      assert.equal((await pickups()).length, 0)
    }
    for (let i = 0; i < 2; i++) {
      const pickup = await runBtrain(args, tmpDir, env)
      assert.equal(pickup.code, 0, pickup.stderr)
      assert.equal((await pickups()).length, 1, pickup.stderr)
    }
    const events = await readLaneEvents(tmpDir, "a")
    const id = (await pickups())[0].details.attemptId
    assert.equal(events.filter(e => e.type === "review-pickup" && e.details.attemptId === id).length, 1)
  }

  it("keeps an hour-old idle request unchanged during status, handoff and locks", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await exec("git", ["-C", tmpDir, "add", "src"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      const args = needsReviewArgs(tmpDir, { base: "HEAD" })
      const ready = await runBtrain([...args, "--no-dispatch"], tmpDir)
      assert.equal(ready.code, 0, ready.stderr)
      const before = await readLaneEvents(tmpDir, "a")
      const request = before.findLast(e => e.type === "review-request")
      const clock = path.join(tmpDir, "idle.cjs")
      await fs.writeFile(clock, `
        const RealDate = Date
        const offset = ${Date.parse(request.details.requestedAt) + 3_601_000} - RealDate.now()
        global.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])) }
          static now() { return RealDate.now() + offset }
        }
      `)
      const mark = path.join(tmpDir, "starts")
      for (const command of [["status"], ["handoff"], ["handoff", "--lane", "a"], ["locks"]]) {
        const result = await runBtrain(command, tmpDir, { REVIEWER_SPAWN_MARK: mark }, { nodeArgs: ["--require", clock] })
        assert.equal(result.code, 0, result.stderr)
        assert.deepEqual(await readLaneEvents(tmpDir, "a"), before)
      }
      const same = await runBtrain([...args, "--head", "HEAD"], tmpDir, { REVIEWER_SPAWN_MARK: mark })
      assert.equal(same.code, 0, same.stderr)
      await assert.rejects(fs.access(mark), { code: "ENOENT" })
      assert.deepEqual((await readLaneEvents(tmpDir, "a")).filter(e => e.type.startsWith("review-")), [request])
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("restarts once on an owner repin after the superseded worker stops",
    { skip: process.platform === "win32", timeout: 60000 }, async () => {
      const { tmpDir } = await setupRepo()
      const release = path.join(tmpDir, "release")
      const starts = path.join(tmpDir, "starts")
      const git = async (...args) => (await exec("git", ["-C", tmpDir, ...args])).stdout.trim()
      const waitForWorker = async file => {
        const deadline = Date.now() + 8000
        while (Date.now() < deadline) {
          const text = await fs.readFile(file, "utf8").catch(() => "")
          if (text) return JSON.parse(text)
          await new Promise(resolve => setTimeout(resolve, 40))
        }
        assert.fail("Expected a live review worker")
      }
      let first, second
      try {
        await git("add", "src")
        await git("commit", "-qm", "base")
        const base = await git("rev-parse", "HEAD")
        const args = needsReviewArgs(tmpDir, { base })
        const env = { REVIEWER_WAIT_FOR: release, REVIEWER_SPAWN_MARK: starts }
        const oldFile = path.join(tmpDir, "old-worker")
        first = runBtrain(args, tmpDir, { ...env, REVIEWER_ENV_PATH: oldFile })
        const stale = await waitForWorker(oldFile)
        await fs.appendFile(path.join(tmpDir, "src", "feature.ts"), "// owner change\n")
        await git("commit", "-qam", "advance\n\nBtrain-Agent: owner")
        const head = await git("rev-parse", "HEAD")
        const stopped = await first
        assert.notEqual(stopped.code, 0)
        const prior = await readLaneEvents(tmpDir, "a")
        const ended = prior.findLast(e => e.type === "review-attempt-ended")
        assert.equal(ended?.details.outcome, "superseded", stopped.stderr)
        assert.equal(ended.details.detail, "new-head")
        assert.equal(prior.filter(e => e.type === "review-request").length, 1)
        const newFile = path.join(tmpDir, "new-worker")
        second = runBtrain([...args, "--head", head], tmpDir, { ...env, REVIEWER_ENV_PATH: newFile })
        const fresh = await waitForWorker(newFile)
        const late = await runBtrain(["handoff", "resolve", "--lane", "a", "--summary", "obsolete verdict"], tmpDir, stale)
        assert.notEqual(late.code, 0)
        assert.match(late.stderr, /outside the scope of dispatched peer review/)
        assert.notEqual(JSON.parse(stale.BTRAIN_PEER_REVIEW_ROUND).id, JSON.parse(fresh.BTRAIN_PEER_REVIEW_ROUND).id)
        await fs.writeFile(release, "")
        const result = await second
        assert.equal(result.code, 0, result.stderr)
        const events = await readLaneEvents(tmpDir, "a")
        const requests = events.filter(e => e.type === "review-request")
        const attempts = events.filter(e => e.type === "review-attempt")
        assert.deepEqual(requests.map(e => e.details.head), [base, head])
        assert.notEqual(requests[0].details.requestId, requests[1].details.requestId)
        assert.deepEqual(attempts.map(e => e.details.requestId), requests.map(e => e.details.requestId))
        assert.deepEqual(events.filter(e => e.type === "resolve").map(e => e.details.attemptId),
          [JSON.parse(fresh.BTRAIN_PEER_REVIEW_ROUND).id])
        assert.equal(await fs.readFile(starts, "utf8"), "spawned\nspawned\n")
      } finally {
        await fs.writeFile(release, "")
        await Promise.allSettled([first, second])
        await rmDir(tmpDir)
      }
    })

  it("replaces an expired manual pickup once and accepts only the new worker verdict", async () => {
    const { tmpDir } = await setupRepo()
    const waiting = path.join(tmpDir, "worker.json")
    const release = path.join(tmpDir, "release")
    const clock = path.join(tmpDir, "after-deadline.cjs")
    const loop = ["loop", "--lane", "a", "--max-rounds", "1", "--timeout", "30"]
    const read = () => readLaneEvents(tmpDir, "a")
    let dispatch
    try {
      await exec("git", ["-C", tmpDir, "add", "src"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      const ready = await runBtrain([...needsReviewArgs(tmpDir, { base: "HEAD" }), "--no-dispatch"], tmpDir)
      assert.equal(ready.code, 0, ready.stderr)
      await manualPickup(tmpDir)
      const manual = (await read()).find(e => e.type === "review-attempt").details
      const watching = await runBtrain(loop, tmpDir)
      assert.match(watching.stdout, /review already in progress/i)
      assert.equal((await read()).filter(e => e.type === "review-attempt").length, 1)

      // Advance the loop process only. Neither the worker nor the repository
      // needs a clock override, and no persisted event is edited.
      await fs.writeFile(clock, `
        const RealDate = Date
        const offset = ${Date.parse(manual.deadline) + 1} - RealDate.now()
        global.Date = class extends RealDate {
          constructor(...args) { super(...(args.length ? args : [RealDate.now() + offset])) }
          static now() { return RealDate.now() + offset }
        }
      `)
      dispatch = runBtrain(loop, tmpDir, {
        REVIEWER_ENV_PATH: waiting, REVIEWER_WAIT_FOR: release,
      }, { nodeArgs: ["--require", clock] })
      const deadline = Date.now() + 12000
      while (Date.now() < deadline && !(await fs.stat(waiting).catch(() => null))) {
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      const env = JSON.parse(await fs.readFile(waiting, "utf8"))
      const round = JSON.parse(env.BTRAIN_PEER_REVIEW_ROUND)
      const events = await read()
      const ended = events.find(e => e.type === "review-attempt-ended" && e.details.attemptId === manual.attemptId)
      assert.equal(ended?.details.outcome, "stopped-at-max")
      const worker = events.findLast(e => e.type === "review-attempt")
      assert.ok(events.indexOf(ended) < events.indexOf(worker))
      assert.equal(worker.details.opened, "dispatch")
      assert.equal(worker.details.requestId, manual.requestId)
      assert.equal(worker.details.attemptId, round.id)
      assert.notEqual(round.id, manual.attemptId)
      const peer = { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" }
      for (const stale of [peer, { ...env, BTRAIN_PEER_REVIEW_ROUND: JSON.stringify({ ...round, id: manual.attemptId }) }]) {
        const rejected = await runBtrain(["handoff", "resolve", "--lane", "a", "--reviewed-head", worker.details.head, "--summary", "late"], tmpDir, stale)
        assert.notEqual(rejected.code, 0)
        assert.match(rejected.stderr, /attempt ended|unmatched review attempt/)
      }
      await fs.writeFile(release, "")
      const done = await dispatch
      assert.equal(done.code, 0, done.stderr + done.stdout)
      const final = await read()
      assert.equal(final.filter(e => e.type === "review-attempt").length, 2)
      assert.deepEqual(final.filter(e => e.type === "resolve").map(e => e.details.attemptId), [round.id])
    } finally {
      await fs.writeFile(release, "")
      await dispatch
      await rmDir(tmpDir)
    }
  })

  it("does not publish a manual request for a detached revision away from the checkout", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await exec("git", ["-C", tmpDir, "add", "src"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      await exec("git", ["-C", tmpDir, "commit", "--allow-empty", "-qm", "tip"])
      const result = await runBtrain([...needsReviewArgs(tmpDir, { base: "HEAD~1" }), "--no-dispatch", "--head", "HEAD~1"], tmpDir)
      assert.equal(result.code, 0, result.stderr)
      assert.equal((await readLaneEvents(tmpDir, "a")).some(e => e.type === "review-request"), false)
      const peer = { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" }
      for (const command of ["resolve", "request-changes"]) {
        const args = ["handoff", command, "--lane", "a", "--summary", "no request"]
        if (command === "request-changes") args.push("--reason-code", "spec-mismatch")
        const verdict = await runBtrain(args, tmpDir, peer)
        assert.notEqual(verdict.code, 0)
        assert.match(verdict.stderr, /unmatched review attempt/)
      }
    } finally {
      await rmDir(tmpDir)
    }
  })

  for (const mode of ["no-dispatch", "notify"]) {
    it("publishes one bound request per committed review round with " + mode, async () => {
      const { tmpDir } = await setupRepo()
      try {
        const { checkHandoff, readProjectConfig } = await import("../src/brain_train/core.mjs")
        const { bindingFor } = await import("../src/brain_train/review/continuity.mjs")
        const git = async (...args) => (await exec("git", ["-C", tmpDir, ...args])).stdout.trim()
        await git("add", "src")
        await git("commit", "-qm", "base")
        const args = needsReviewArgs(tmpDir, { base: "HEAD" })
        if (mode === "notify") await setRunnerConfig(tmpDir, ['"owner" = "notify"', '"claude" = "notify"'])
        else args.push("--no-dispatch")
        const ready = await runBtrain(args, tmpDir)
        assert.equal(ready.code, 0, ready.stderr)
        const events = await readLaneEvents(tmpDir, "a")
        const requests = events.filter(e => e.type === "review-request")
        assert.equal(requests.length, 1)
        const [request] = requests
        const config = await readProjectConfig(tmpDir)
        const { current } = await checkHandoff(tmpDir, { laneId: "a" })
        const binding = bindingFor(tmpDir, config, current, events, "a")
        assert.equal(request.actor, "owner")
        assert.equal(request.details.by, "btrain-system")
        assert.equal(request.details.key, binding.key)
        assert.equal(request.details.branch, await git("branch", "--show-current"))
        assert.equal(request.details.head, await git("rev-parse", "HEAD"))
        assert.equal(request.details.requestedAt, binding.round)
        assert.deepEqual([...request.details.otherLab, ...request.details.sameLab], mode === "notify" ? [] : ["claude"])
        assert.ok(request.details.requestId)
        assert.equal(events.some(e => e.type === "review-attempt"), false)
        const repeat = await runBtrain(args, tmpDir)
        assert.equal(repeat.code, 0, repeat.stderr)
        await manualPickup(tmpDir)
        const changes = await runBtrain(["handoff", "request-changes", "--lane", "a", "--summary", "Needs tests",
          "--reason-code", "spec-mismatch", "--actor", "claude"], tmpDir, { BTRAIN_AGENT: "claude" })
        assert.equal(changes.code, 0, changes.stderr)
        const again = await runBtrain(args, tmpDir)
        assert.equal(again.code, 0, again.stderr)
        const rounds = (await readLaneEvents(tmpDir, "a")).filter(e => e.type === "review-request")
        assert.equal(rounds.length, 2)
        assert.notEqual(rounds[1].details.requestId, request.details.requestId)
      } finally {
        await rmDir(tmpDir)
      }
    })
  }

  for (const command of ["resolve", "request-changes"]) {
    it("rejects dispatched " + command + " after a commit in the lane worktree", async () => {
      const { tmpDir } = await setupRepo()
      const waiting = path.join(tmpDir, "worker.json")
      const release = path.join(tmpDir, "release")
      const git = (...args) => exec("git", ["-C", tmpDir, ...args])
      let dispatch
      try {
        await git("add", "src")
        await git("commit", "-qm", "base")
        const branch = (await git("branch", "--show-current")).stdout.trim()
        dispatch = runBtrain(needsReviewArgs(tmpDir, { base: "HEAD" }), tmpDir, {
          REVIEWER_ACTION: "fail", REVIEWER_ENV_PATH: waiting, REVIEWER_WAIT_FOR: release,
        })
        const deadline = Date.now() + 12000
        while (Date.now() < deadline && !(await fs.stat(waiting).catch(() => null))) {
          await new Promise(resolve => setTimeout(resolve, 30))
        }
        const env = JSON.parse(await fs.readFile(waiting, "utf8"))
        await git("switch", "-qc", "peer-checkout")
        await git("worktree", "add", "-q", "lane-tree", branch)
        await git("-C", "lane-tree", "commit", "--allow-empty", "-qm", "new revision")
        const reviewed = (await git("rev-parse", branch + "~1")).stdout.trim()
        const verdict = ["handoff", command, "--lane", "a", "--reviewed-head", reviewed, "--summary", "review"]
        if (command === "request-changes") verdict.push("--reason-code", "spec-mismatch")
        const result = await runBtrain(verdict, tmpDir, env)
        assert.notEqual(result.code, 0)
        assert.match(result.stderr, /review head changed/)
      } finally {
        await fs.writeFile(release, "release")
        await dispatch
        await fs.rm(tmpDir, { recursive: true, force: true })
      }
    })

    it("binds " + command + " to the current manual pickup", async () => {
      const { tmpDir } = await setupRepo()
      try {
        await exec("git", ["-C", tmpDir, "add", "src"])
        await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
        const first = await runBtrain(needsReviewArgs(tmpDir, { base: "HEAD" }), tmpDir, { REVIEWER_ACTION: "fail" })
        assert.notEqual(first.code, 0)
        const readEvents = () => readLaneEvents(tmpDir, "a")
        assert.equal((await readEvents()).filter(e => e.type === "review-request").length, 1)
        const args = ["handoff", command, "--lane", "a", "--summary", "manual review"]
        if (command === "request-changes") args.push("--reason-code", "spec-mismatch")
        const env = { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" }
        const missing = await runBtrain(args, tmpDir, env)
        assert.notEqual(missing.code, 0)
        assert.match(missing.stderr, /btrain handoff --lane/)
        await manualPickup(tmpDir)
        const attempt = (await readEvents()).findLast(e => e.type === "review-attempt").details
        assert.equal(attempt.opened, "pickup")
        const stale = await runBtrain(args, tmpDir, { ...env, BTRAIN_PEER_REVIEW_ROUND: "old" })
        assert.notEqual(stale.code, 0)
        assert.match(stale.stderr, /attempt ended or its inputs changed/)
        const result = await runBtrain(args, tmpDir, env)
        assert.equal(result.code, 0, result.stderr)
        const verdict = (await readEvents()).findLast(e => e.type === command)
        assert.equal(verdict.details.attemptId, attempt.attemptId)
        assert.equal(verdict.details.tier, attempt.tier)
      } finally {
        await rmDir(tmpDir)
      }
    })
  }
  it("stops before dispatch if a system reviewer snapshot lacks its assignment event", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const { appendWorkflowEvent, checkHandoff, readProjectConfig } = await import("../src/brain_train/core.mjs")
      const ready = await runBtrain([...needsReviewArgs(tmpDir), "--no-dispatch"], tmpDir)
      assert.equal(ready.code, 0, ready.stderr)
      const config = await readProjectConfig(tmpDir)
      const { current } = await checkHandoff(tmpDir, { laneId: "a" })
      const lastUpdated = "btrain-system review=missing " + new Date(Date.now() + 30000).toISOString()
      await appendWorkflowEvent(tmpDir, config, {
        laneId: "a", type: "update", actor: "owner", before: current, after: { ...current, lastUpdated },
      })
      const result = await runBtrain(["loop", "--lane", "a", "--max-rounds", "1"], tmpDir)
      assert.notEqual(result.code, 0)
      assert.match(result.stderr, /publication is incomplete/)
      assert.equal((await readLaneEvents(tmpDir, "a")).some(e => e.type === "review-request"), false)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("lets only the owner reconcile an identified stopped attempt with a lost lock and never approves it", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const { appendWorkflowEvent, readProjectConfig } = await import("../src/brain_train/core.mjs")
      const ready = await runBtrain([...needsReviewArgs(tmpDir), "--no-dispatch"], tmpDir)
      assert.equal(ready.code, 0, ready.stderr)
      await appendWorkflowEvent(tmpDir, await readProjectConfig(tmpDir), {
        type: "review-attempt", laneId: "a", actor: "owner",
        details: { attemptId: "lost-worker", nonce: "lost", reviewer: "claude" },
      })
      const retry = ["loop", "--lane", "a", "--max-rounds", "1", "--timeout", "12"]
      assert.match((await runBtrain(retry, tmpDir)).stdout, /review reconcile --lane a --attempt lost-worker/)
      const command = ["review", "reconcile", "--lane", "a", "--attempt", "lost-worker", "--reason", "worker stopped"]
      assert.notEqual((await runBtrain(command, tmpDir)).code, 0)
      command.push("--confirmed-stopped")
      assert.notEqual((await runBtrain(command, tmpDir, { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" })).code, 0)
      assert.notEqual((await runBtrain([...command, "--attempt", "old"], tmpDir)).code, 0)
      const end = await runBtrain(command, tmpDir)
      assert.equal(end.code, 0, end.stderr)
      assert.notEqual((await runBtrain(command, tmpDir)).code, 0)
      assert.match((await runBtrain(["handoff", "--lane", "a"], tmpDir)).stdout, /status: needs-review/)
      assert.match((await runBtrain(retry, tmpDir)).stdout, /final handoff: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("rejects a previous attempt's verdict and invalidates an in-flight review after policy changes", async () => {
    const { tmpDir } = await setupRepo()
    const saved = path.join(tmpDir, "first.json")
    const waiting = path.join(tmpDir, "second.json")
    const release = path.join(tmpDir, "release")
    let second
    try {
      const first = await runBtrain(needsReviewArgs(tmpDir), tmpDir, { REVIEWER_ACTION: "fail", REVIEWER_ENV_PATH: saved })
      assert.notEqual(first.code, 0)
      const loop = ["loop", "--lane", "a", "--max-rounds", "1", "--timeout", "20"]
      second = runBtrain(loop, tmpDir, { REVIEWER_ENV_PATH: waiting, REVIEWER_WAIT_FOR: release })
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline && !(await fs.stat(waiting).catch(() => null))) {
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      const stale = JSON.parse(await fs.readFile(saved, "utf8"))
      const current = JSON.parse(await fs.readFile(waiting, "utf8"))
      const verdict = ["handoff", "resolve", "--lane", "a", "--summary", "review"]
      const round = JSON.parse(current.BTRAIN_PEER_REVIEW_ROUND)
      const event = (await readLaneEvents(tmpDir, "a")).findLast(e => e.type === "review-attempt")
      assert.equal(event.details.attemptId, round.id)
      assert.equal(event.details.opened, "dispatch")
      assert.equal(event.details.by, "btrain-system")
      assert.equal(event.actor, event.before.owner)
      assert.ok(event.details.nonce)
      for (const nonce of [undefined, "previous-generation"]) {
        const env = { ...current, BTRAIN_PEER_REVIEW_ROUND: JSON.stringify({ ...round, nonce }) }
        const result = await runBtrain(verdict, tmpDir, env)
        assert.notEqual(result.code, 0)
        assert.match(result.stderr, /attempt ended or its inputs changed/)
      }
      const replaced = { ...current, BTRAIN_PEER_REVIEW_ROUND: JSON.stringify({ ...round, id: "previous-round" }) }
      for (const args of [verdict, ["handoff", "request-changes", "--lane", "a", "--summary", "wrong round", "--reason-code", "spec-mismatch"]]) {
        const rejected = await runBtrain(args, tmpDir, replaced)
        assert.notEqual(rejected.code, 0)
        assert.match(rejected.stderr, /unmatched review attempt/)
      }
      assert.equal(round.nonce, event.details.nonce)
      assert.notEqual((await runBtrain(verdict, tmpDir, stale)).code, 0)
      assert.notEqual((await runBtrain(verdict, tmpDir, { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" })).code, 0)
      await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), '\n[review]\nattempt_max = "30m"\n')
      assert.notEqual((await runBtrain(verdict, tmpDir, current)).code, 0)
      await fs.writeFile(release, "")
      assert.notEqual((await second).code, 0)
      assert.match((await runBtrain(["handoff", "--lane", "a"], tmpDir)).stdout, /status: needs-review/)
      const third = await runBtrain(loop, tmpDir)
      assert.equal(third.code, 0, third.stderr + third.stdout)
      const events = await readLaneEvents(tmpDir, "a")
      assert.equal(events.filter(e => e.type === "review-request").length, 2)
      assert.equal(events.filter(e => e.type === "resolve").length, 1)
    } finally {
      await fs.writeFile(release, "")
      await second
      await rmDir(tmpDir)
    }
  })

  it("resumes after a killed dispatcher and reviewer, rerunning only the interrupted check", async () => {
    const { tmpDir } = await setupRepo()
    const proof = await makeTmpDir()
    const env = { REVIEWER_ACTION: "checkpoint", PROOF_ROOT: proof }
    let first
    try {
      for (const id of ["one", "two", "three"]) {
        await fs.writeFile(path.join(tmpDir, id + ".test.mjs"), [
          'import fs from "node:fs"',
          'const root = process.env.PROOF_ROOT',
          'fs.appendFileSync(root + "/starts", "' + id + '\\n")',
          id === "three" ? 'if (!fs.existsSync(root + "/retry")) setInterval(() => {}, 1000)' : "",
        ].join("\n"))
      }
      await exec("git", ["-C", tmpDir, "add", "src", "one.test.mjs", "two.test.mjs", "three.test.mjs"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      const args = needsReviewArgs(tmpDir, { base: "HEAD" })
      const { spawn } = await import("node:child_process")
      first = spawn(process.execPath, [CLI_PATH, ...args], {
        cwd: tmpDir, env: dispatchEnv(tmpDir, env),
        stdio: "ignore",
      })
      const read = name => fs.readFile(path.join(proof, name), "utf8").catch(() => "")
      const deadline = Date.now() + 20_000
      while (Date.now() < deadline && first.exitCode === null && !(await read("starts")).includes("three")) {
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.equal(await read("starts"), "one\ntwo\nthree\n", await read("log"))
      first.kill("SIGKILL")
      await new Promise(resolve => first.once("exit", resolve))
      const retry = ["loop", "--lane", "a", "--max-rounds", "1", "--timeout", "20"]
      const watched = await runBtrain(retry, tmpDir, env)
      assert.match(watched.stdout, /already in progress|ownership uncertain/i)
      const attempt = (await readLaneEvents(tmpDir, "a")).find(e => e.type === "review-attempt")
      const refuse = await runBtrain(["review", "reconcile", "--lane", "a", "--attempt", attempt.details.attemptId,
        "--confirmed-stopped", "--reason", "fixture"], tmpDir)
      assert.match(refuse.stderr, /still running/)
      const pid = Number(await read("worker"))
      assert.ok(pid > 1)
      process.kill(-pid, "SIGKILL")
      await fs.writeFile(path.join(proof, "retry"), "")
      let result
      for (let i = 0; i < 20; i++) {
        result = await runBtrain(retry, tmpDir, env)
        if (!/already in progress|ownership uncertain/i.test(result.stdout)) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      assert.equal(result.code, 0, result.stderr + await read("log"))
      assert.match(result.stdout, /final handoff: resolved/)
      assert.equal(await read("starts"), "one\ntwo\nthree\nthree\n")
      assert.equal((await read("log")).match(/reused verified check/gi)?.length, 2)
      assert.match(await read("pickup"), /Previous check \(incomplete\).*--lane a -- node --test three.test.mjs/)
      assert.match(await read("pickup"), /Previous check \(verify before reuse\).*one.test.mjs/)
      const events = await readLaneEvents(tmpDir, "a")
      assert.equal(events.filter(e => e.type === "review-request").length, 1)
      const attempts = events.filter(e => e.type === "review-attempt")
      assert.equal(attempts.length, 2)
      assert.equal(events.filter(e => e.type === "review-pickup").length, 2)
      assert.equal(events.find(e => e.type === "resolve").details.attemptId, attempts[1].details.attemptId)
    } finally {
      first?.kill("SIGKILL")
      await fs.writeFile(path.join(proof, "retry"), "")
      await rmDir(tmpDir)
      await rmDir(proof)
    }
  })

  it("observes automatic review from a linked worktree without starting a second reviewer", async () => {
    const { tmpDir } = await setupRepo()
    const linked = path.join(tmpDir, "linked")
    const mark = path.join(tmpDir, "starts")
    const release = path.join(tmpDir, "release")
    let automatic
    try {
      await exec("git", ["-C", tmpDir, "commit", "--allow-empty", "-qm", "base"])
      await exec("git", ["-C", tmpDir, "worktree", "add", "--detach", linked])
      automatic = runBtrain([...needsReviewArgs(tmpDir, { base: "HEAD" }), "--head", "HEAD"], tmpDir, {
        REVIEWER_SPAWN_MARK: mark, REVIEWER_WAIT_FOR: release,
      })
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline && !(await fs.stat(mark).catch(() => null))) {
        const ended = await Promise.race([automatic, new Promise(resolve => setTimeout(resolve, 25))])
        if (ended) assert.fail(ended.stderr + ended.stdout)
      }
      assert.equal(await fs.readFile(mark, "utf8"), "spawned\n")
      const loop = ["loop", "--lane", "a", "--max-rounds", "1"]
      const retry = await runBtrain(loop, linked, { REVIEWER_SPAWN_MARK: mark, REVIEWER_ACTION: "fail" })
      assert.equal(await fs.readFile(mark, "utf8"), "spawned\n", retry.stdout + retry.stderr)
      assert.equal(retry.code, 0, retry.stderr)
      assert.match(retry.stdout, /review already in progress.*btrain handoff wait --lane a/i)
      assert.match((await runBtrain(["handoff", "--lane", "a"], tmpDir)).stdout, /status: needs-review/)
      const preview = await runBtrain([...loop, "--dry-run"], tmpDir)
      assert.match(preview.stdout, /dry-run round 1/)
      await fs.writeFile(release, "")
      const verdict = await automatic
      assert.equal(verdict.code, 0, verdict.stderr)
      assert.match(verdict.stdout, /status: resolved/)
    } finally {
      await fs.writeFile(release, "")
      await automatic
      await rmDir(tmpDir)
    }
  })

  it("uses the review round budget for automatic dispatch while respecting explicit seconds", async () => {
    for (const explicit of [false, true]) {
      const { tmpDir } = await setupRepo()
      try {
        const args = needsReviewArgs(tmpDir)
        if (!explicit) args.splice(args.indexOf("--timeout"), 2)
        const result = await runBtrain(args, tmpDir, { REVIEWER_ACTION: "resolve" })
        assert.equal(result.code, 0, result.stderr)
        assert.match(result.stdout, explicit ? /timeout per round: 30s/ : /timeout per round: 2700s/)
      } finally {
        await rmDir(tmpDir)
      }
    }
  })

  it("applies the configured round budget to manual review without extending writer turns", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const file = path.join(tmpDir, ".btrain", "project.toml")
      const original = await fs.readFile(file, "utf8")
      const configure = value => fs.writeFile(file, original + '\n[review]\nattempt_max = "' + value + '"\n')
      await configure("1h15m")
      const loop = ["loop", "--repo", tmpDir, "--lane", "a", "--max-rounds", "1", "--dry-run"]
      const writer = await runBtrain(loop, tmpDir)
      assert.equal(writer.code, 0, writer.stderr)
      assert.match(writer.stdout, /timeout per round: 600s/)
      const requested = await runBtrain([...needsReviewArgs(tmpDir), "--no-dispatch"], tmpDir)
      assert.equal(requested.code, 0, requested.stderr)
      const reviewer = await runBtrain(loop, tmpDir)
      assert.equal(reviewer.code, 0, reviewer.stderr)
      assert.match(reviewer.stdout, /timeout per round: 4500s/)
      assert.match((await runBtrain([...loop, "--timeout", "8"], tmpDir)).stdout, /timeout per round: 8s/)
      await configure("bad")
      assert.match((await runBtrain(loop, tmpDir)).stdout, /timeout per round: 2700s/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("rejects invalid dispatch timeout before writing needs-review", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const args = needsReviewArgs(tmpDir)
      const timeoutIndex = args.indexOf("--timeout")
      args[timeoutIndex + 1] = "0"
      const result = await runBtrain(args, tmpDir)
      assert.notEqual(result.code, 0)
      assert.match(`${result.stdout}\n${result.stderr}`, /--timeout must be a positive number/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: in-progress/)
      assert.doesNotMatch(content, /Status: needs-review/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("spawns a claude -p reviewer and resolves the lane on approval", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const spawnMark = path.join(tmpDir, "spawned.txt")
      const argvPath = path.join(tmpDir, "argv.json")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_SPAWN_MARK: spawnMark,
        REVIEWER_ARGV_PATH: argvPath,
        REVIEWER_ACTION: "resolve",
      })
      assert.equal(result.code, 0, `${result.stdout}\\n${result.stderr}`)
      assert.match(result.stdout, /dispatch claude/)
      assert.match(result.stdout, /status: resolved/)
      const spawned = await fs.readFile(spawnMark, "utf8")
      assert.match(spawned, /spawned/)
      const argv = JSON.parse(await fs.readFile(argvPath, "utf8"))
      assert.ok(argv.includes("-p"), `expected -p in ${JSON.stringify(argv)}`)
      assert.ok(argv.some((token) => token === "bth" || token.startsWith("bth ")), `expected bth prompt in ${JSON.stringify(argv)}`)
      assert.ok(argv.some((token) => String(token).includes("--lane a") || token === "--lane"), `expected lane in prompt: ${JSON.stringify(argv)}`)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("applies request-changes onto the lane instead of approving", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const spawnMark = path.join(tmpDir, "spawned.txt")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_SPAWN_MARK: spawnMark,
        REVIEWER_ACTION: "request-changes",
      })
      assert.equal(result.code, 0, `${result.stdout}\\n${result.stderr}`)
      assert.match(result.stdout, /dispatch claude/)
      assert.match(result.stdout, /status: changes-requested/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: changes-requested/)
      assert.doesNotMatch(content, /Status: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("keeps local approval on PR-flow lanes at ready-for-pr", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await enablePrFlow(tmpDir)
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_ACTION: "resolve",
      })
      assert.equal(result.code, 0, `${result.stdout}\\n${result.stderr}`)
      assert.match(result.stdout, /status: ready-for-pr/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: ready-for-pr/)
      assert.doesNotMatch(content, /Status: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("keeps PR actions outside a dispatched reviewer session even after approval", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await enablePrFlow(tmpDir)
      const attemptsPath = path.join(tmpDir, "attempts.json")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, { REVIEWER_ENV_PATH: attemptsPath })
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.match(result.stdout, /owner: create the PR/)
      // The runner can be stopped a second after its verdict. Exercise the
      // same scoped environment without racing that shutdown timer.
      const reviewer = JSON.parse(await fs.readFile(attemptsPath, "utf8"))
      const attempts = [
        ["pr", "create", "--bots", "none", "--allow-pr"],
        ["pr", "request-review", "--allow-pr"],
        ["pr", "poll", "--apply", "--allow-merge"],
        ["handoff", "update", "--status", "pr-review", "--pr", "17", "--allow-pr"],
      ]
      for (const args of attempts) {
        const attempt = await runBtrain([...args, "--lane", "a"], tmpDir, reviewer)
        assert.notEqual(attempt.code, 0)
        assert.match(attempt.stderr, /dispatched peer review/i)
        assert.match(attempt.stderr, /lane owner.*owner/i)
      }
      assert.match(await readLane(tmpDir), /Status: ready-for-pr/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("ends a lingering reviewer process when it records its verdict", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await enablePrFlow(tmpDir)
      const args = needsReviewArgs(tmpDir)
      args[args.indexOf("--timeout") + 1] = "12"
      const result = await runBtrain(args, tmpDir, { REVIEWER_ACTION: "linger-after-verdict" })
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.match(result.stdout, /Stopped the reviewer after its verdict/)
      assert.doesNotMatch(result.stdout, /timed out/i)
      assert.match(await readLane(tmpDir), /Status: ready-for-pr/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("lets a verdict command finish its work after it publishes the new status", async () => {
    const { tmpDir } = await setupRepo()
    try {
      // The verdict process is still running when the lane changes: it
      // holds its exit for 2.5 seconds, then records that it finished.
      const preload = path.join(tmpDir, "slow-exit.cjs")
      await fs.writeFile(preload, [
        "process.on(\"exit\", () => {",
        "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500)",
        "  require(\"node:fs\").writeFileSync(__filename + \".finished\", \"done\")",
        "})",
      ].join("\n"))
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_ACTION: "slow-verdict", REVIEWER_SLOW_EXIT: preload,
      })
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.match(await readLane(tmpDir), /Status: resolved/)
      assert.equal(await fs.readFile(preload + ".finished", "utf8").catch(() => ""), "done",
        "the reviewer was stopped before its verdict command returned")
    } finally {
      await rmDir(tmpDir)
    }
  })

  for (const verdict of ["resolve", "request-changes"]) {
    it(`records a read-only Codex review's ${verdict} verdict after the runner exits`, async () => {
      const { tmpDir } = await setupRepo()
      try {
        await exec("git", ["-C", tmpDir, "add", "src"])
        await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
        await enablePrFlow(tmpDir)
        const codexBin = path.join(tmpDir, "bin", "codex")
        const message = JSON.stringify({ verdict, summary: "Review complete", reasonCode: "spec-mismatch" })
        const event = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } })
        await writeExecutable(codexBin, `#!/usr/bin/env node
if (process.argv[2] === "--version") { console.log("codex 1.0"); process.exit(0) }
const assert = require("node:assert/strict")
assert.ok(process.argv.includes("read-only"))
assert.ok(!process.argv.includes("--dangerously-bypass-approvals-and-sandbox"))
assert.equal(process.env.BTRAIN_PEER_REVIEW, "1")
console.log(${JSON.stringify(event)})
`)
        await setRunnerConfig(tmpDir, [`"owner" = "notify"`, `"claude" = "${codexBin} exec --dangerously-bypass-approvals-and-sandbox"`])
        const result = await runBtrain(needsReviewArgs(tmpDir, { base: "HEAD" }), tmpDir)
        assert.equal(result.code, 0, result.stdout + result.stderr)
        assert.match(await readLane(tmpDir), verdict === "resolve" ? /Status: ready-for-pr/ : /Status: changes-requested/)
      } finally {
        await rmDir(tmpDir)
      }
    })
  }

  it("shows the reviewed commit in the verdict command when lanes are off", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await exec("git", ["-C", tmpDir, "add", "src"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      const { stdout: head } = await exec("git", ["-C", tmpDir, "rev-parse", "HEAD"])
      const ready = await runBtrain([...needsReviewArgs(tmpDir, { base: "HEAD" }), "--no-dispatch"], tmpDir)
      assert.equal(ready.code, 0, ready.stderr)
      const tomlPath = path.join(tmpDir, ".btrain", "project.toml")
      const toml = await fs.readFile(tomlPath, "utf8")
      await fs.writeFile(tomlPath, toml.replace(/\n\[lanes\][\s\S]*$/, "\n"), "utf8")
      const shown = await runBtrain(["handoff"], tmpDir)
      assert.ok(shown.stdout.includes(`run \`btrain handoff resolve --reviewed-head ${head.trim()} --summary "..."\``), shown.stdout)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("does not spawn notify reviewers", async () => {
    const { tmpDir, claudeBin } = await setupRepo()
    try {
      await setRunnerConfig(tmpDir, [`"owner" = "notify"`, `"claude" = "notify"`])
      const spawnMark = path.join(tmpDir, "spawned.txt")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_SPAWN_MARK: spawnMark,
      })
      assert.equal(result.code, 0, `${result.stdout}\\n${result.stderr}`)
      assert.match(result.stdout, /reviewer dispatch skipped: notify runner for claude is not spawned/)
      assert.match(result.stdout, /status: needs-review/)
      assert.equal(await fs.access(spawnMark).then(() => true, () => false), false)
      assert.equal(await fs.access(claudeBin).then(() => true, () => false), true)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: needs-review/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("requires local peer approval before the owner links a PR", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await enablePrFlow(tmpDir)
      const request = await runBtrain([...needsReviewArgs(tmpDir), "--no-dispatch"], tmpDir)
      assert.equal(request.code, 0, request.stderr)

      const link = await runBtrain([
        "handoff", "update", "--repo", tmpDir, "--lane", "a",
        "--status", "pr-review", "--pr", "123", "--no-diff",
      ], tmpDir)
      assert.notEqual(link.code, 0)
      assert.match(link.stderr, /local peer review/i)
      const unchanged = await runBtrain(["handoff", "--repo", tmpDir, "--lane", "a"], tmpDir)
      assert.match(unchanged.stdout, /status: needs-review/)

      const approval = await runBtrain([
        "handoff", "resolve", "--repo", tmpDir, "--lane", "a", "--summary", "Reviewed independently",
      ], tmpDir, { BTRAIN_AGENT: "claude", BRAIN_TRAIN_AGENT: "claude" })
      assert.equal(approval.code, 0, approval.stderr)
      assert.match(approval.stdout, /status: ready-for-pr/)
      const approvedLink = await runBtrain([
        "handoff", "update", "--repo", tmpDir, "--lane", "a", "--status", "pr-review", "--pr", "123",
      ], tmpDir)
      assert.equal(approvedLink.code, 0, approvedLink.stderr)
      assert.match(approvedLink.stdout, /status: pr-review/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("reports a Cursor review of the committed patch without changing the lane", async () => {
    const tmpDir = await makeTmpDir()
    const worktree = path.join(tmpDir, "worktrees", "feature")
    try {
      await exec("git", ["init", tmpDir])
      await exec("git", ["-C", tmpDir, "config", "user.email", "test@example.com"])
      await exec("git", ["-C", tmpDir, "config", "user.name", "Test Bot"])
      const init = await runBtrain(
        ["init", tmpDir, "--agent", "owner", "--agent", "floord-app-dev", "--core-only"],
        tmpDir,
      )
      assert.equal(init.code, 0, init.stderr)
      const projectToml = await fs.readFile(path.join(tmpDir, ".btrain", "project.toml"), "utf8")
      assert.match(projectToml, /"floord-app-dev" = "agent -p"/)

      await fs.mkdir(path.join(tmpDir, "src"), { recursive: true })
      const feature = path.join(tmpDir, "src", "feature.ts")
      await fs.writeFile(feature, "export const feature = false\n", "utf8")
      await exec("git", ["-C", tmpDir, "add", "src/feature.ts"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      const { stdout: base } = await exec("git", ["-C", tmpDir, "rev-parse", "HEAD"])
      await exec("git", ["-C", tmpDir, "worktree", "add", "-b", "feature-lane", worktree])
      await fs.writeFile(path.join(worktree, "src/feature.ts"), "export const feature = true\n", "utf8")
      await fs.writeFile(path.join(worktree, "outside.ts"), "unrelated committed change\n", "utf8")
      await exec("git", ["-C", worktree, "add", "outside.ts"])
      await exec("git", ["-C", worktree, "commit", "-qam", "feature"])
      const { stdout: head } = await exec("git", ["-C", worktree, "rev-parse", "HEAD"])
      await fs.writeFile(path.join(worktree, "src/feature.ts"), "uncommitted change\n", "utf8")

      const agentBin = path.join(tmpDir, "bin", "agent")
      await writeExecutable(agentBin, `#!/usr/bin/env node
const fs = require("node:fs")
const { argv, env } = process
argv[7] = fs.realpathSync(argv[7])
fs.writeFileSync(env.REVIEWER_ARGV_PATH, JSON.stringify({ argv, cwd: process.cwd(), identity: env.BTRAIN_AGENT, lane: env.BTRAIN_LANE, repo: env.BTRAIN_REPO }))
console.log(fs.readFileSync("review.patch", "utf8"))
console.log("APPROVED")
`)
      await setRunnerConfig(tmpDir, [`"owner" = "notify"`, `"floord-app-dev" = "${agentBin} -p --force --plan --approve-mcps --workspace {repo} --model example-model"`])
      await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), `\n[agents.labs]\nfloord-app-dev = "xai"\n`)

      const claim = await runBtrain(
        [
          "handoff", "claim", "--repo", tmpDir, "--lane", "a",
          "--task", "Cursor reviewer dispatch",
          "--owner", "owner",
          "--reviewer", "floord-app-dev",
          "--files", "src/feature.ts",
        ],
        tmpDir,
        { BTRAIN_AGENT: "owner" },
      )
      assert.equal(claim.code, 0, claim.stderr)

      const argvPath = path.join(tmpDir, "argv.json")
      const args = needsReviewArgs(tmpDir)
      args[args.indexOf("--base") + 1] = base.trim()
      args.splice(args.indexOf("--no-diff"), 1)
      const emptyDiff = await runBtrain([...args, "--head", base.trim(), "--no-diff"], tmpDir)
      const diagnostic = "Cursor review needs a committed diff in the lane scope."
      assert.notEqual(emptyDiff.code, 0)
      assert.ok(emptyDiff.stderr.includes(diagnostic), emptyDiff.stderr)
      const { runs: [failedRun] } = await listTraceBundles({ repoRoot: tmpDir, limit: 1 })
      const resultPath = path.join(getTraceBundleDir(tmpDir, failedRun.runId), "artifacts", "loop-result.json")
      const failedResult = JSON.parse(await fs.readFile(resultPath, "utf8"))
      assert.ok(failedResult.stopReason.includes(diagnostic))

      const request = await runBtrain([...args, "--head", "feature-lane", "--no-dispatch"], tmpDir)
      assert.equal(request.code, 0, request.stderr)
      const repeatedRequest = await runBtrain([
        "handoff", "update", "--lane", "a", "--status", "needs-review", "--no-diff", "--no-dispatch",
      ], tmpDir, { BTRAIN_AGENT: "floord-app-dev", BRAIN_TRAIN_AGENT: "floord-app-dev" })
      assert.equal(repeatedRequest.code, 0, repeatedRequest.stderr)
      await exec("git", ["-C", worktree, "commit", "--allow-empty", "-qm", "later branch tip"])
      const result = await runBtrain(["loop", "--repo", tmpDir, "--lane", "a"], tmpDir, { REVIEWER_ARGV_PATH: argvPath })
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)
      assert.match(result.stdout, /dispatch floord-app-dev/)
      assert.ok(result.stdout.includes(head.trim()))
      assert.match(result.stdout, /APPROVED/)
      assert.match(result.stdout, /\+export const feature = true/)
      assert.doesNotMatch(result.stdout, /uncommitted change|unrelated committed change/)
      const { argv, cwd, identity, lane, repo } = JSON.parse(await fs.readFile(argvPath, "utf8"))
      assert.notEqual(cwd, await fs.realpath(tmpDir))
      assert.equal(identity, undefined)
      assert.equal(lane, undefined)
      assert.equal(repo, undefined)
      assert.deepEqual(argv.slice(2, -1), ["-p", "--mode", "ask", "--trust", "--workspace", cwd, "--model", "example-model"])
      assert.doesNotMatch(argv.at(-1), /\bbth\b|handoff resolve/)
      await assert.rejects(fs.access(cwd), { code: "ENOENT" })
      const content = await readLane(tmpDir)
      assert.match(content, /Status: needs-review/)

      const traces = await runBtrain(["harness", "trace", "list", "--limit", "1"], tmpDir)
      assert.equal(traces.code, 0, traces.stderr)
      assert.match(traces.stdout, /\[pass\]/)

      // Observation confers no approval, and the moved head cannot be picked up.
      const peer = { BTRAIN_AGENT: "floord-app-dev" }
      const pickup = await runBtrain(["handoff", "--lane", "a"], tmpDir, peer)
      assert.equal(pickup.code, 0, pickup.stderr)
      assert.match(pickup.stderr, /review head changed/)
      const resolve = await runBtrain(["handoff", "resolve", "--lane", "a", "--summary", "Reviewed independently"], tmpDir, peer)
      assert.notEqual(resolve.code, 0)
      assert.match(resolve.stderr, /unmatched review attempt/)

      const writerClaim = await runBtrain(
        [
          "handoff", "claim", "--repo", tmpDir, "--lane", "b",
          "--task", "Cursor writer dispatch",
          "--owner", "floord-app-dev",
          "--reviewer", "owner",
          "--files", "src/writer.ts",
        ],
        tmpDir,
        { BTRAIN_AGENT: "floord-app-dev" },
      )
      assert.equal(writerClaim.code, 0, writerClaim.stderr)
      await setRunnerConfig(tmpDir, [`"owner" = "notify"`, `"floord-app-dev" = "${agentBin} -p"`])
      const preview = await runBtrain(
        ["loop", "--repo", tmpDir, "--lane", "b", "--dry-run"],
        tmpDir,
        { BTRAIN_AGENT: "floord-app-dev" },
      )
      assert.equal(preview.code, 0, preview.stderr)
      assert.match(preview.stdout, /--auto-review/)
      assert.doesNotMatch(preview.stdout, /--force/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("accepts a completed review even if the reviewer CLI then exits nonzero", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_ACTION: "resolve",
        REVIEWER_EXIT_AFTER: "1",
      })
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)
      assert.match(result.stdout, /status: resolved/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("treats a failing reviewer runner as infrastructure failure, not approval", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const spawnMark = path.join(tmpDir, "spawned.txt")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_SPAWN_MARK: spawnMark,
        REVIEWER_ACTION: "fail",
      })
      assert.notEqual(result.code, 0)
      assert.match(`${result.stdout}\\n${result.stderr}`, /Reviewer dispatch failed/)
      assert.match(`${result.stdout}\\n${result.stderr}`, /not approved|needs-review/)
      const spawned = await fs.readFile(spawnMark, "utf8")
      assert.match(spawned, /spawned/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: needs-review/)
      assert.doesNotMatch(content, /Status: resolved/)
      assert.doesNotMatch(content, /Status: ready-for-pr/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("treats a timed-out reviewer as infrastructure failure, not approval", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const args = needsReviewArgs(tmpDir)
      const timeoutIndex = args.indexOf("--timeout")
      args[timeoutIndex + 1] = "0.4"
      const result = await runBtrain(args, tmpDir, {
        REVIEWER_ACTION: "hang",
      })
      assert.notEqual(result.code, 0)
      assert.match(`${result.stdout}\\n${result.stderr}`, /Reviewer dispatch timed-out|Timed out/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: needs-review/)
      assert.doesNotMatch(content, /Status: resolved/)
      const retry = await runBtrain(["loop", "--lane", "a", "--max-rounds", "1", "--timeout", "10"], tmpDir)
      assert.equal(retry.code, 0, retry.stderr)
      assert.match(retry.stdout, /final handoff: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("times out even when a reviewer descendant inherits stdout/stderr", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const args = needsReviewArgs(tmpDir)
      const timeoutIndex = args.indexOf("--timeout")
      args[timeoutIndex + 1] = "0.4"
      const started = Date.now()
      const result = await Promise.race([
        runBtrain(args, tmpDir, { REVIEWER_ACTION: "hang-tree" }),
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ code: -1, stdout: "", stderr: "TEST_WALL_TIMEOUT" }),
            8000,
          ),
        ),
      ])
      const elapsedMs = Date.now() - started
      assert.notEqual(result.stderr, "TEST_WALL_TIMEOUT", "dispatch hung past wall timeout; process tree was not reaped")
      assert.notEqual(result.code, 0)
      assert.match(`${result.stdout}\n${result.stderr}`, /Reviewer dispatch timed-out|Timed out/)
      assert.ok(elapsedMs < 7000, `expected timeout path to finish promptly, took ${elapsedMs}ms`)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: needs-review/)
      assert.doesNotMatch(content, /Status: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("returns the newer lane state when status leaves needs-review before dispatch", async () => {
    const { tmpDir } = await setupRepo()
    const handoffPath = path.join(tmpDir, ".claude", "collab", "HANDOFF_A.md")
    const spawnMark = path.join(tmpDir, "spawned.txt")
    const flipMark = path.join(tmpDir, "flipped.txt")
    try {
      // The preload moves the lane to ready-for-pr right after btrain
      // publishes needs-review, inside the same process, so the change always
      // lands before the dispatch re-read. A separately started poller raced
      // btrain's own startup and lost under load.
      // A short dispatch budget only bounds a regression: without the
      // re-read, btrain would wait on the owner's notify runner this long.
      const args = needsReviewArgs(tmpDir)
      args[args.indexOf("--timeout") + 1] = "2"
      const result = await runBtrain(
        args,
        tmpDir,
        {
          REVIEWER_SPAWN_MARK: spawnMark,
          REVIEWER_ACTION: "resolve",
          BTRAIN_TEST_FLIP_HANDOFF: handoffPath,
          BTRAIN_TEST_FLIP_STATUS: "ready-for-pr",
          BTRAIN_TEST_FLIP_MARK: flipMark,
        },
        { nodeArgs: ["--import", FLIP_STATUS_PRELOAD] },
      )
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)
      assert.match(await fs.readFile(flipMark, "utf8"), /flipped to ready-for-pr/)
      assert.match(result.stdout, /reviewer dispatch skipped: lane already ready-for-pr/)
      assert.match(result.stdout, /status: ready-for-pr/)
      assert.doesNotMatch(result.stdout, /status: needs-review/)
      // The re-read stops dispatch outright: no reviewer runs, and no loop
      // starts, so the owner's notify wait never begins.
      assert.equal(await fs.access(spawnMark).then(() => true, () => false), false)
      assert.doesNotMatch(result.stdout, /loop start/)
      const content = await readLane(tmpDir)
      assert.match(content, /Status: ready-for-pr/)
      assert.doesNotMatch(content, /Status: needs-review/)
      assert.doesNotMatch(content, /Status: resolved/)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("does not nested-dispatch when already inside btrain loop", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const spawnMark = path.join(tmpDir, "spawned.txt")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_SPAWN_MARK: spawnMark,
        BTRAIN_LOOP_ACTIVE: "1",
      })
      assert.equal(result.code, 0, `${result.stdout}\\n${result.stderr}`)
      assert.match(result.stdout, /status: needs-review/)
      assert.doesNotMatch(result.stdout, /dispatch claude/)
      assert.equal(await fs.access(spawnMark).then(() => true, () => false), false)
    } finally {
      await rmDir(tmpDir)
    }
  })
})

describe("lane-scope stripping keeps pace with the runner env", () => {
  // Lane d. test/reviewer-dispatch.test.mjs failed in six consecutive review
  // rounds and passed in every direct run, because buildLoopRunnerEnv injects
  // BTRAIN_LOOP_ACTIVE=1 into a spawned runner and withoutLaneScope did not
  // strip it, so dispatchNeedsReviewReviewer took its nested-dispatch guard and
  // returned "skipped" instead of spawning.
  //
  // Three earlier versions of this guard derived the variable list by regexing
  // core.mjs. Each was defeated by a spelling it did not anticipate -- a const
  // not suffixed `_ENV`, a missing prefix, a spread, a template-literal key, a
  // concatenated key, Object.assign, `env["X"] = v`, a parenthesized spread, a
  // key built by a call expression -- and each fix added false positives on
  // legitimate edits. Three rounds of that on a six-element list is the signal
  // that the derivation was the defect.
  //
  // So this observes behaviour instead of syntax: spawn a real reviewer through
  // the real dispatch path, have it write the environment it was handed, and
  // assert that nothing lane-scoped survived. No spelling can evade it, because
  // it never reads the source.

  it("hands a spawned reviewer no lane-scope variable at all", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const envPath = path.join(tmpDir, "reviewer-env.json")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_ENV_PATH: envPath,
        REVIEWER_ACTION: "resolve",
      })
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)

      const raw = await fs.readFile(envPath, "utf8").catch(() => "")
      assert.ok(raw, "the reviewer must have been spawned for this guard to mean anything")
      const reviewerEnv = JSON.parse(raw)

      // Only what buildLoopRunnerEnv actually injects or changes. The harness
      // sets BRAIN_TRAIN_HOME, BTRAIN_CLI and BTRAIN_NO_REVIEW_DISPATCH itself
      // and they are inherited, not injected -- BTRAIN_NO_REVIEW_DISPATCH is
      // set by withoutLaneScope, so stripping it would break the harness.
      const parentEnv = dispatchEnv(tmpDir, { REVIEWER_ENV_PATH: envPath, REVIEWER_ACTION: "resolve" })
      const injected = Object.keys(reviewerEnv)
        .filter((k) => /^(?:BTRAIN|BRAIN_TRAIN)_/.test(k))
        .filter((k) => reviewerEnv[k] !== parentEnv[k])

      assert.ok(
        injected.includes("BTRAIN_LOOP_ACTIVE"),
        `the runner env must inject the variable this branch exists for; got ${injected.sort().join(", ")}`,
      )

      const keys = laneScopeKeys()
      const uncovered = injected.filter((k) => !keys.includes(k))
      // The whole invariant: anything buildLoopRunnerEnv injects, by any
      // spelling, must be in the strip list. A new variable added to the runner
      // env and not to LANE_SCOPE_KEYS fails here, by name.
      assert.deepEqual(
        uncovered,
        [],
        `the runner env injects ${uncovered.join(", ")}, which withoutLaneScope does not strip. `
        + "Add them to LANE_SCOPE_KEYS in test/helpers/runner-scope.mjs and to the env -u lists in package.json.",
      )
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("strips BTRAIN_LOOP_ACTIVE so a dispatched run still exercises dispatch", () => {
    const clean = withoutLaneScope({ ...process.env, BTRAIN_LOOP_ACTIVE: "1" })
    assert.equal(clean.BTRAIN_LOOP_ACTIVE, undefined)
  })

  // The prompt is the only instruction a `-p` reviewer reads that btrain
  // controls. This asserts on the argv a real spawned reviewer received, not
  // on the constant: a policy that never reaches the runner is no policy.
  // Red until core.mjs appends buildReviewerDispatchPrompt's lines.
  it("hands the spawned reviewer the GitHub ban and the two commands that end the job", async () => {
    const { tmpDir } = await setupRepo()
    try {
      const argvPath = path.join(tmpDir, "argv.json")
      const result = await runBtrain(needsReviewArgs(tmpDir), tmpDir, {
        REVIEWER_ARGV_PATH: argvPath,
        REVIEWER_ACTION: "resolve",
      })
      assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`)
      const argv = JSON.parse(await fs.readFile(argvPath, "utf8"))
      // The prompt is the token the loop prompt starts, not every token that
      // mentions `bth`: the Claude allow-list names `Bash(bth)` too.
      const prompt = argv.find((token) => String(token).startsWith("bth"))
      assert.ok(prompt, `expected a prompt in ${JSON.stringify(argv)}`)

      const expected = buildReviewerDispatchPrompt("bth --lane a", { laneId: "a" })
      for (const line of expected.split("\n").slice(1)) {
        assert.ok(prompt.includes(line), `the dispatched prompt is missing: ${line}\ngot: ${prompt}`)
      }
      for (const banned of ["gh pr comment", "gh pr review", "@codex review"]) {
        assert.ok(prompt.includes(banned), `the prompt must name ${banned}: ${prompt}`)
      }
      assert.ok(prompt.includes("btrain handoff resolve --lane a"), prompt)
      assert.ok(prompt.includes("btrain handoff request-changes --lane a"), prompt)

      // The policy is in the permissions too, not only in the prose: the
      // reviewer's own turn denies the writing routes by name.
      const denied = argv.find((token) => String(token).startsWith("--disallowedTools="))
      assert.ok(denied, `expected a deny-list in ${JSON.stringify(argv)}`)
      for (const entry of ["Edit", "Write", "Bash(gh pr comment)", "Bash(gh pr review)", "Bash(btrain pr)"]) {
        assert.ok(denied.includes(entry), `the reviewer deny-list must name ${entry}: ${denied}`)
      }
      const allowed = argv.find((token) => String(token).startsWith("--allowedTools="))
      assert.ok(allowed.includes("Bash(gh pr view)"), allowed)
      assert.ok(!allowed.includes("Bash(gh pr comment)"), allowed)
    } finally {
      await rmDir(tmpDir)
    }
  })

  // Red until the request loop records the audit entries. The fallback must
  // need a real provider quota error from *both* configured reviewers, and a
  // generic crash from both must never authorize it.
  //
  // Both triggers run: the needs-review dispatch (`dispatchNeedsReviewReviewer`)
  // and `btrain loop` (`runLoop`). A fallback that only one path records would
  // leave the other able to take a PR step with no evidence at all.
  const FALLBACK_TRIGGERS = [
    ["the needs-review dispatch", (tmpDir, baseSha) => needsReviewArgs(tmpDir, { base: baseSha })],
    ["btrain loop", (tmpDir) => ["loop", "--repo", tmpDir, "--lane", "a", "--timeout", "30", "--poll-interval", "0.05"]],
  ]
  for (const [trigger, args] of FALLBACK_TRIGGERS) {
    for (const [name, quota] of [["quota errors", true], ["generic crashes", false]]) {
      it(`${quota ? "activates" : "refuses"} the local-review fallback after ${name} from both reviewers, through ${trigger}`, async () => {
        const { tmpDir, baseSha } = await setupTwoReviewerRepo({ quota })
        try {
          if (trigger === "btrain loop") {
            const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
            assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)
          }
          // Both runners fail, so the dispatch itself reports a failure. What is
          // under test is the audit trail it leaves, not its exit code.
          const result = await runBtrain(args(tmpDir, baseSha), tmpDir, { REVIEWER_ACTION: "noop" })
          const output = `${result.stdout}\n${result.stderr}`
          const events = await readLaneEvents(tmpDir, "a")
          const outages = events.filter((event) => event.type === "reviewer-unavailable")
          const activations = events.filter((event) => event.type === "local-review-fallback")
          if (!quota) {
            assert.deepEqual(outages, [], "a crash is not a provider outage")
            assert.deepEqual(activations, [], "a crash must not authorize the fallback")
            return
          }
          // The loop must try the configured backup after the assigned peer runs
          // out of usage, and audit both outages.
          assert.deepEqual(outages.map((event) => event.details.agent).sort(), ["cursor", "reviewer"],
            `both reviewers must be audited: ${JSON.stringify(outages)}\n${output}`)
          for (const outage of outages) {
            assert.equal(outage.details.source, "runner-exit")
            assert.equal(outage.details.kind, "quota")
            assert.ok(outage.details.excerpt && outage.details.excerpt.length <= 241)
            assert.ok(outage.details.signature?.source, "the audit must name the signature source")
          }
          assert.equal(activations.length, 1, `expected one activation: ${JSON.stringify(activations)}`)
          assert.equal(activations[0].details.windowMs, FALLBACK_WINDOW_DEFAULT_MS)
        } finally {
          await rmDir(tmpDir)
        }
      })
    }
  }

  // The fallback stands in for one review attempt. Half an hour later the
  // observations behind it are no longer current, so the next attempt must
  // observe every reviewer again instead of reading the expired round's
  // entries as "already covered".
  // Outage recovery fixtures exercise both the original peer and a backup.
  const laneLoop = (tmpDir, rounds = 2) => [
    "loop", "--repo", tmpDir, "--lane", "a", "--max-rounds", String(rounds), "--timeout", "30", "--poll-interval", "0.05",
  ]

  it("activates the fallback again from fresh observations once the window has closed", async () => {
    const { tmpDir, baseSha } = await setupTwoReviewerRepo({ quota: true })
    try {
      const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
      assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)
      const first = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      const afterFirst = (await readLaneEvents(tmpDir, "a")).filter((event) => event.type === "local-review-fallback")
      assert.equal(afterFirst.length, 1, `${JSON.stringify(afterFirst)}\n${first.stdout}\n${first.stderr}`)

      await ageLaneEvents(tmpDir, 31)
      const second = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      const events = await readLaneEvents(tmpDir, "a")
      const activations = events.filter((event) => event.type === "local-review-fallback")
      assert.equal(activations.length, 2,
        `the expired round must not block a second activation: ${JSON.stringify(activations)}\n${second.stdout}\n${second.stderr}`)

      const latest = activations.at(-1)
      const windowStart = Date.parse(latest.details.activatedAt) - FALLBACK_WINDOW_DEFAULT_MS
      assert.deepEqual([...latest.details.reviewers].sort(), ["cursor", "reviewer"])
      for (const item of latest.details.evidence) {
        assert.ok(Date.parse(item.observedAt) > windowStart,
          `the second activation rests on an expired observation: ${JSON.stringify(item)}`)
      }
      // Both reviewers were dispatched again, so both are observed again.
      const fresh = events.filter((event) => event.type === "reviewer-unavailable"
        && Date.parse(event.details.observedAt) > windowStart)
      assert.deepEqual([...new Set(fresh.map((event) => event.details.agent))].sort(), ["cursor", "reviewer"],
        `${JSON.stringify(fresh)}\n${second.stdout}\n${second.stderr}`)
    } finally {
      await rmDir(tmpDir)
    }
  })

  // A reviewer that ran ends the outage, so the fallback it stood in for is
  // retired in the log rather than left to expire. Both shapes of a reviewer
  // whose provider answered count: a dispatch that submitted the verdict, and
  // a Cursor review report that exits 0 and leaves the verdict to the peer.
  for (const [name, reviewer, source] of [
    ["submits the verdict", "reviewer", fakeResolvingRunnerSource()],
    ["returns a Cursor review report", "cursor", fakeReportingRunnerSource()],
  ]) {
    it(`retires the active fallback when a dispatched reviewer ${name}`, async () => {
      const { tmpDir, baseSha, codexBin, cursorBin } = await setupTwoReviewerRepo({ quota: true, cursorLab: "xai" })
      try {
        const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
        assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)
        await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
        assert.equal((await readLaneEvents(tmpDir, "a")).filter((event) => event.type === "local-review-fallback").length, 1)

        // The provider answers again, and the lane names that reviewer. The
        // Cursor runner carries no lab, so naming it is a same-lab
        // reassignment and needs the audited override — the same refusal the
        // automatic backup meets (spec 023 FR-3).
        await writeExecutable(reviewer === "cursor" ? cursorBin : codexBin, source)
        if (reviewer === "cursor") {
          const grant = await runBtrain([
            "override", "grant", "--repo", tmpDir, "--action", "same-lab-review", "--lane", "a",
            "--requested-by", "owner", "--confirmed-by", "human", "--reason", "fixture reassignment",
          ], tmpDir, { BTRAIN_AGENT: "owner" })
          assert.equal(grant.code, 0, `${grant.stdout}\n${grant.stderr}`)
        }
        const reassign = await runBtrain(
          ["handoff", "update", "--repo", tmpDir, "--lane", "a", "--reviewer", reviewer, "--actor", "owner"],
          tmpDir,
          { BTRAIN_AGENT: "owner" },
        )
        assert.equal(reassign.code, 0, `${reassign.stdout}\n${reassign.stderr}`)

        const result = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
        const events = await readLaneEvents(tmpDir, "a")
        const revoked = events.filter((event) => event.type === LOCAL_REVIEW_FALLBACK_REVOKED_EVENT)
        assert.equal(revoked.length, 1,
          `a reviewer that ran must retire the fallback: ${JSON.stringify(revoked)}\n${result.stdout}\n${result.stderr}`)
        assert.equal(revoked.at(-1).laneId, "a")
        assert.equal(revoked.at(-1).details.reason, "reviewer-ran")
        // Nothing authorizes a PR step without a peer any more.
        assert.equal(localReviewFallbackState(events, { laneId: "a" }), null,
          `the fallback outlived the reviewer that ran\n${result.stdout}\n${result.stderr}`)
      } finally {
        await rmDir(tmpDir)
      }
    })
  }

  // The automatic backup has to be worth having: a healthy reviewer the lane
  // can name finishes the review, and no fallback is granted at all.
  it("keeps assigned foreground review usable with a defaulted fix limit", async () => {
    const { tmpDir } = await setupRepo()
    try {
      await exec("git", ["-C", tmpDir, "add", "src"])
      await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
      await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), "\n[review.fixes]\nmax_files = 0\n")
      const result = await runBtrain(needsReviewArgs(tmpDir, { base: "HEAD" }), tmpDir)
      assert.equal(result.code, 0, result.stderr)
      const events = await readLaneEvents(tmpDir, "a")
      assert.equal(events.findLast(e => e.type === "resolve")?.actor, "claude")
    } finally {
      await rmDir(tmpDir)
    }
  })

  for (const action of ["resolve", "request-changes", "fail", "hang", "slow version"]) {
    it("supervises an available assigned foreground reviewer: " + action,
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir } = await setupRepo()
        try {
          await exec("git", ["-C", tmpDir, "add", "src"])
          await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
          const args = needsReviewArgs(tmpDir, { base: "HEAD" })
          if (action === "slow version") args[args.indexOf("--timeout") + 1] = "2"
          const mark = path.join(tmpDir, "probe")
          if (action === "slow version") await fs.writeFile(path.join(tmpDir, "slow-version"), "")
          const result = await runBtrain(args, tmpDir, {
            WRITER_SESSION: "fixture", FIXTURE_API_TOKEN: "fixture", REVIEWER_ACTION: action,
            // The 30 s caller deadline passes once the hung reviewer is running.
            ...(action === "hang" ? {
              REVIEWER_SPAWN_MARK: path.join(tmpDir, "hanging"),
              BTRAIN_TEST_JUMP_FILE: path.join(tmpDir, "hanging"),
              BTRAIN_TEST_JUMP_TEXT: "spawned",
              BTRAIN_TEST_JUMP_MS: "30000",
            } : {}),
          }, { nodeArgs: action === "hang" ? ["--import", CLOCK_JUMP_PRELOAD] : [] })
          if (action === "slow version") {
            await assert.rejects(fs.access(mark), { code: "ENOENT" })
            assert.match(result.stderr, /Reviewer dispatch timed-out/)
            assert.ok(!(await readLaneEvents(tmpDir, "a")).some(event => event.type === "review-attempt"))
            return
          }
          assert.equal(await fs.readFile(mark, "utf8"), "probe\n")
          const events = await readLaneEvents(tmpDir, "a")
          const attempts = events.filter(event => event.type === "review-attempt")
          assert.equal(attempts.length, 1, result.stderr)
          assert.equal(attempts[0].details.reviewer, "claude")
          assert.equal(attempts[0].details.changesReviewer, false)
          if (action === "fail" || action === "hang") {
            assert.notEqual(result.code, 0)
            assert.match(result.stderr, action === "hang" ? /Reviewer dispatch timed-out/ : /Reviewer dispatch failed/)
            assert.equal(events.some(event => event.type === "resolve"), false)
            assert.ok(events.some(event => event.type === "review-attempt-ended"))
          } else {
            assert.equal(result.code, 0, result.stderr)
            assert.equal(events.findLast(event => event.type === action)?.actor, "claude")
          }
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  for (const linked of [true, false]) {
    it(linked ? "accepts the linked foreground peer's verdict" : "escalates a foreground request without an available CLI",
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir, claudeBin } = await setupRepo()
        try {
          await exec("git", ["-C", tmpDir, "add", "src"])
          await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
          const args = needsReviewArgs(tmpDir, { base: "HEAD" })
          if (linked) {
            args.push("--pr", "42")
          } else {
            await fs.rm(claudeBin)
            await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), '\n[review]\nother_lab_window = "1ms"\n')
          }
          const result = await runBtrain(args, tmpDir)
          const events = await readLaneEvents(tmpDir, "a")
          if (linked) {
            assert.equal(result.code, 0, result.stderr)
            assert.equal(events.findLast(e => e.type === "resolve")?.actor, "claude")
          } else {
            assert.equal(result.code, 0, result.stderr)
            assert.match(result.stdout, /review escalation: no-reviewer/)
            assert.ok(!events.some(e => e.type === "resolve"))
            assert.equal(events.findLast(e => e.type === "review-escalation")?.details.reason, "no-reviewer", result.stderr)
            assert.ok(!events.some(e => e.type === "review-attempt"))
          }
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  for (const expired of [false, true]) {
    it("keeps linked foreground reviews assigned on " + (expired ? "window expiry" : "quota failure"),
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir, baseSha } = await setupTwoReviewerRepo({ healthyBackup: true })
        try {
          const log = path.join(tmpDir, "quota-log")
          if (expired) await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), 'other_lab_window = "1ms"\n')
          const args = [...needsReviewArgs(tmpDir, { base: baseSha }), "--pr", "42"]
          const result = await runBtrain(args, tmpDir, { QUOTA_LOG: log })
          const events = await readLaneEvents(tmpDir, "a")
          assert.ok(events.some(e => e.type === "review-request"), result.stderr)
          assert.deepEqual(events.filter(e => e.type === "review-attempt").map(e => e.details.reviewer),
            expired ? [] : ["reviewer"], result.stderr)
          if (expired) {
            assert.equal(result.code, 0, result.stderr)
            assert.match(result.stdout, /review escalation: pr-linked/)
            assert.ok(!events.some(e => e.type === "resolve"))
            assert.equal(events.findLast(e => e.type === "review-escalation")?.details.reason, "pr-linked")
            await assert.rejects(fs.access(log), { code: "ENOENT" })
          } else {
            assert.notEqual(result.code, 0)
            assert.equal(await fs.readFile(log, "utf8"), "run\n")
            assert.deepEqual(events.filter(e => e.type === "reviewer-unavailable").map(e => e.details.agent), ["reviewer"])
          }
          assert.ok(!events.some(e => ["resolve", "local-review-fallback"].includes(e.type)))
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  it("refuses stale quota output when the foreground worker actually times out",
    { skip: process.platform === "win32", timeout: 45000 }, async () => {
      const { tmpDir, baseSha, codexBin } = await setupTwoReviewerRepo({ healthyBackup: true })
      try {
        const events = await fs.readFile(path.join(SIGNAL_SAMPLES, "codex-usage-limit.txt"), "utf8")
        await writeExecutable(codexBin, fakeFailingRunnerSource({ events })
          .replace("process.exit(1)", 'require("node:fs").writeFileSync("quota-written", "yes"); setInterval(() => {}, 1000)'))
        const args = needsReviewArgs(tmpDir, { base: baseSha })
        args[args.indexOf("--timeout") + 1] = "3"
        const result = await runBtrain(args, tmpDir)
        assert.equal(await fs.readFile(path.join(tmpDir, "quota-written"), "utf8"), "yes")
        assert.match(result.stderr, /Reviewer dispatch timed-out/)
        const trail = await readLaneEvents(tmpDir, "a")
        assert.deepEqual(trail.filter(e => e.type === "review-attempt").map(e => e.details.reviewer), ["reviewer"])
        assert.ok(!trail.some(e => ["reviewer-unavailable", "local-review-fallback", "resolve"].includes(e.type)))
      } finally {
        await rmDir(tmpDir)
      }
    })

  it("keeps a real provider quota exit eligible for the healthy foreground backup",
    { skip: process.platform === "win32", timeout: 45000 }, async () => {
      const { tmpDir, baseSha } = await setupTwoReviewerRepo({ healthyBackup: true })
      try {
        const log = path.join(tmpDir, "quota-log")
        const result = await runBtrain(needsReviewArgs(tmpDir, { base: baseSha }), tmpDir, { QUOTA_LOG: log })
        assert.equal(await fs.readFile(log, "utf8"), "probe\nrun\nbackup\n")
        assert.equal(result.code, 0, result.stderr)
        const events = await readLaneEvents(tmpDir, "a")
        assert.equal(events.filter(e => e.type === "review-request").length, 1)
        assert.equal(events.filter(e => e.type === "review-attempt" && e.details.reviewer === "reviewer").length, 1)
        assert.deepEqual(events.filter(e => e.type === "reviewer-unavailable").map(e => e.details.agent), ["reviewer"])
        assert.equal(events.findLast(e => e.type === "resolve")?.actor, "backup")
        assert.equal(events.some(e => e.type === "local-review-fallback"), false)
      } finally {
        await rmDir(tmpDir)
      }
    })

  for (const action of ["resolve", "fail", "timeout", "slow probe"]) {
    it("coordinates a committed foreground review with a missing assigned CLI: " + action,
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir, baseSha, codexBin } = await setupTwoReviewerRepo({ healthyBackup: true })
        try {
          await fs.rm(codexBin)
          const backup = path.join(tmpDir, "bin", "backup", "codex")
          const source = fakeResolvingRunnerSource().replace('const { spawnSync }', `
if (process.argv[2] === "--version") {
  if ("${action}" === "slow probe") {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500)
    require("node:fs").writeFileSync("probe-overrun", "late")
  }
  console.log("codex 1.0")
  process.exit(0)
}
if (process.env.BTRAIN_AGENT !== "backup" || !process.env.BTRAIN_PEER_REVIEW_ROUND) process.exit(9)
if ("${action}" === "fail") process.exit(1)
if ("${action}" === "timeout") { setInterval(() => {}, 1000); return }
const { spawnSync }`)
          await writeExecutable(backup, source)
          const args = needsReviewArgs(tmpDir, { base: baseSha })
          if (action === "timeout") args[args.indexOf("--timeout") + 1] = "2"
          if (action === "slow probe") args[args.indexOf("--timeout") + 1] = "1"
          const result = await runBtrain(args, tmpDir)
          const events = await readLaneEvents(tmpDir, "a")
          const attempts = events.filter(event => event.type === "review-attempt")
          if (action === "slow probe") {
            await assert.rejects(fs.access(path.join(tmpDir, "probe-overrun")), { code: "ENOENT" })
            assert.deepEqual(attempts, [])
            assert.match(result.stderr, /Reviewer dispatch timed-out/)
            return
          }
          assert.deepEqual(attempts.map(event => event.details.reviewer), ["backup"], result.stderr)
          assert.equal(attempts[0].details.changesReviewer, true)
          assert.equal(attempts[0].details.tier, "other-lab")
          assert.equal(events.filter(event => event.type === "review-request").length, 1)
          if (action === "resolve") {
            assert.equal(result.code, 0, result.stderr)
            assert.equal(events.findLast(event => event.type === "resolve")?.actor, "backup")
          } else {
            assert.notEqual(result.code, 0)
            assert.match(result.stderr, action === "timeout" ? /Reviewer dispatch timed-out for backup/ : /Reviewer dispatch failed for backup/)
            assert.equal(events.some(event => event.type === "resolve"), false)
            assert.ok(events.some(event => event.type === "review-attempt-ended"))
          }
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  for (const expired of [true, false]) {
    it("ends a linked single round on " + (expired ? "window expiry" : "a changes request"),
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir } = await setupRepo()
        try {
          await exec("git", ["-C", tmpDir, "add", "src"])
          await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
          if (expired) {
            await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), '\n[review]\nother_lab_window = "1ms"\n')
          }
          const args = [...needsReviewArgs(tmpDir, { base: "HEAD" }), "--pr", "42", "--no-dispatch"]
          const ready = await runBtrain(args, tmpDir)
          assert.equal(ready.code, 0, ready.stderr)
          const result = await runBtrain(laneLoop(tmpDir, 1), tmpDir, { REVIEWER_ACTION: "request-changes" })
          const events = await readLaneEvents(tmpDir, "a")
          if (expired) {
            assert.equal(events.findLast(e => e.type === "review-escalation")?.details.reason, "pr-linked")
            assert.ok(!events.some(e => e.type === "review-attempt"))
          } else {
            assert.equal(events.findLast(e => e.type === "request-changes")?.actor, "claude")
            assert.match(result.stdout, /final handoff: changes-requested/)
            assert.match(result.stdout, /max-rounds-exceeded/)
          }
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  it("returns after a clean same-lab attempt without approving the lane",
    { skip: process.platform === "win32", timeout: 45000 }, async () => {
      const { tmpDir, claudeBin } = await setupRepo()
      try {
        await exec("git", ["-C", tmpDir, "add", "src"])
        await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
        await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"), '\n[agents.labs]\nowner = "anthropic"\n')
        await writeExecutable(claudeBin, `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("claude 1.0"); process.exit(0) }
require("node:fs").writeFileSync("session-check", JSON.stringify({
  fresh: process.argv.includes("--no-session-persistence"),
  inherited: "WRITER_SESSION_MARKER" in process.env,
  reviewer: process.env.BTRAIN_AGENT,
}))
`)
        const result = await runBtrain(needsReviewArgs(tmpDir, { base: "HEAD" }), tmpDir,
          { WRITER_SESSION_MARKER: "writer-only" })
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(tmpDir, "session-check"), "utf8")),
          { fresh: true, inherited: false, reviewer: "claude" })
        assert.equal(result.code, 0, result.stderr)
        assert.match(result.stdout, /same-lab review ended without a verdict/)
        const events = await readLaneEvents(tmpDir, "a")
        assert.equal(events.findLast(e => e.type === "review-attempt")?.details.tier, "same-lab")
        assert.ok(!events.some(e => e.type === "resolve"))
      } finally {
        await rmDir(tmpDir)
      }
    })

  for (const reason of ["same-lab-limit", "no-reviewer", "pr-linked"]) {
    it("explicit loop escalates without another worker on " + reason,
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir, claudeBin } = await setupRepo()
        try {
          await exec("git", ["-C", tmpDir, "add", "src"])
          await exec("git", ["-C", tmpDir, "commit", "-qm", "base"])
          const args = needsReviewArgs(tmpDir, { base: "HEAD" })
          const toml = path.join(tmpDir, ".btrain", "project.toml")
          if (reason === "same-lab-limit") {
            await fs.appendFile(toml, '\n[agents.labs]\nowner = "anthropic"\n')
            // Same-lab workers receive a minimal environment without the test CLI variable.
            await writeExecutable(claudeBin, fakeClaudeSource()
              .replaceAll("process.env.BTRAIN_CLI", JSON.stringify(CLI_PATH))
              .replace("process.env.REVIEWER_ACTION", JSON.stringify("request-changes")))
            for (let n = 0; n < 2; n++) {
              const change = await runBtrain(args, tmpDir, { REVIEWER_ACTION: "request-changes" })
              assert.equal(change.code, 0, change.stdout + change.stderr)
            }
          } else {
            await fs.appendFile(toml, '\n[review]\nother_lab_window = "1ms"\n')
            if (reason === "pr-linked") args.push("--pr", "42")
            else await fs.rm(claudeBin)
          }
          const ready = await runBtrain([...args, "--no-dispatch"], tmpDir)
          assert.equal(ready.code, 0, ready.stderr)
          const result = await runBtrain(laneLoop(tmpDir, 3), tmpDir)
          const events = await readLaneEvents(tmpDir, "a")
          assert.equal(events.findLast(e => e.type === "review-escalation")?.details.reason, reason, result.stdout)
          assert.equal(events.filter(e => e.type === "review-attempt").length, reason === "same-lab-limit" ? 2 : 0)
          assert.ok(!events.some(e => e.type === "resolve"))
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  for (const budget of [2, 3]) {
    it("counts every worker in a provider chain with a budget of " + budget,
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir, baseSha } = await setupTwoReviewerRepo({ healthyBackup: true, cursorLab: "xai", order: false })
        try {
          await fs.appendFile(path.join(tmpDir, ".btrain", "project.toml"),
            '\n[review]\nreviewer_order = ["reviewer", "cursor", "backup"]\n')
          const ready = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
          assert.equal(ready.code, 0, ready.stderr)
          const core = new URL("../src/brain_train/core.mjs", import.meta.url)
          const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", `
            import { runLoop } from ${JSON.stringify(core.href)}
            const result = await runLoop({ repoRoot: process.cwd(), lane: "a", maxRounds: ${budget}, timeout: 30, pollInterval: 0.05 })
            console.log(JSON.stringify(result.history.map(h => [h.round, h.agentName, h.status])))
          `], { cwd: tmpDir, env: dispatchEnv(tmpDir) })
          const events = await readLaneEvents(tmpDir, "a")
          assert.deepEqual(events.filter(e => e.type === "reviewer-unavailable").map(e => e.details.agent), ["reviewer", "cursor"])
          assert.equal(events.findLast(e => e.type === "resolve")?.actor, budget === 3 ? "backup" : undefined)
          assert.deepEqual(JSON.parse(stdout), [[1, "reviewer", "failed"], [2, "cursor", "failed"],
            [3, "backup", "completed"]].slice(0, budget))
          assert.ok(!events.some(e => e.type === "local-review-fallback"))
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  it("selects an available replacement in an explicit multi-round loop",
    { skip: process.platform === "win32", timeout: 45000 }, async () => {
      const { tmpDir, baseSha, codexBin } = await setupTwoReviewerRepo({ healthyBackup: true })
      try {
        const ready = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
        assert.equal(ready.code, 0, ready.stderr)
        await fs.rm(codexBin)
        const result = await runBtrain(laneLoop(tmpDir, 3), tmpDir)
        assert.equal(result.code, 0, result.stderr)
        assert.match(result.stdout, /rounds: 1\/3/)
        const events = await readLaneEvents(tmpDir, "a")
        assert.equal(events.findLast(e => e.type === "resolve")?.actor, "backup")
      } finally {
        await rmDir(tmpDir)
      }
    })

  for (const missing of [true, false]) {
    it("limits an explicit single round to one worker on " + (missing ? "replacement" : "quota failure"),
      { skip: process.platform === "win32", timeout: 45000 }, async () => {
        const { tmpDir, baseSha, codexBin } = await setupTwoReviewerRepo({ healthyBackup: true })
        try {
          const ready = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
          assert.equal(ready.code, 0, ready.stderr)
          if (missing) await fs.rm(codexBin)
          const log = path.join(tmpDir, "quota-log")
          const result = await runBtrain(laneLoop(tmpDir, 1), tmpDir, { QUOTA_LOG: log })
          const events = await readLaneEvents(tmpDir, "a")
          const attempts = events.filter(e => e.type === "review-attempt")
          assert.deepEqual(attempts.map(e => e.details.reviewer), [missing ? "backup" : "reviewer"], result.stderr)
          assert.equal(await fs.readFile(log, "utf8"), missing ? "backup\n" : "probe\nrun\n")
          assert.ok(!events.some(e => e.type === "local-review-fallback"))
          if (missing) {
            assert.equal(result.code, 0, result.stderr)
            assert.equal(events.findLast(e => e.type === "resolve")?.actor, "backup")
          } else {
            assert.notEqual(result.code, 0)
            assert.deepEqual(events.filter(e => e.type === "reviewer-unavailable").map(e => e.details.agent), ["reviewer"])
            assert.ok(!events.some(e => e.type === "resolve" || e.type === "reviewer-reassignment-needed"))
            const retry = await runBtrain(laneLoop(tmpDir, 1), tmpDir, { QUOTA_LOG: log })
            assert.equal(retry.code, 0, retry.stderr)
            const after = await readLaneEvents(tmpDir, "a")
            assert.deepEqual(after.filter(e => e.type === "review-attempt").map(e => e.details.reviewer), ["reviewer", "backup"])
            assert.equal(after.findLast(e => e.type === "resolve")?.actor, "backup")
            assert.equal(await fs.readFile(log, "utf8"), "probe\nrun\nbackup\n")
          }
        } finally {
          await rmDir(tmpDir)
        }
      })
  }

  it("lets a healthy backup finish the review after the assigned peer runs out of usage", async () => {
    const { tmpDir, baseSha } = await setupTwoReviewerRepo({ quota: true, healthyBackup: true })
    try {
      const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
      assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)
      const result = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      const output = `${result.stdout}\n${result.stderr}`

      const events = await readLaneEvents(tmpDir, "a")
      assert.deepEqual(events.filter((event) => event.type === "local-review-fallback"), [],
        `a backup that reviewed needs no fallback: ${output}`)
      assert.deepEqual(events.filter((event) => event.type === "reviewer-unavailable")
        .map((event) => event.details.agent), ["reviewer"], output)
      const [request] = events.filter(event => event.type === "review-request")
      assert.deepEqual(request.details.otherLab, ["reviewer", "backup"])
      assert.deepEqual(request.details.sameLab, ["cursor"])
      const workers = events.filter(event => event.type === "review-attempt").map(event => event.details)
      assert.deepEqual(workers.map(worker => worker.reviewer), ["reviewer", "backup"])
      assert.equal(workers[1].requestId, request.details.requestId)
      assert.equal(workers[1].runner, path.join(tmpDir, "bin", "backup", "codex"))
      const lane = await readLane(tmpDir)
      assert.match(lane, /Status: resolved/, output)
      // The lane names the backup, so its verdict is the assigned peer's.
      assert.match(lane, /Peer Reviewer: backup/, lane)
      const resolve = events.filter((event) => event.type === "resolve")
      assert.equal(resolve.at(-1).actor, "backup", JSON.stringify(resolve))
    } finally {
      await rmDir(tmpDir)
    }
  })

  // A Cursor reviewer reviews by returning findings; the lane's verdict stays
  // with the assigned peer. That is the behavior of a Cursor the loop starts
  // directly, and a Cursor reached as a backup is the same reviewer, so it
  // takes the same route: the findings are printed, the round ends as a
  // review report, the lane stays `needs-review`, and the dispatch is not a
  // provider outage.
  it("routes a healthy Cursor backup's review report like an assigned Cursor reviewer", async () => {
    const { tmpDir, baseSha, cursorBin } = await setupTwoReviewerRepo({ quota: true, cursorLab: "xai" })
    try {
      await writeExecutable(cursorBin, fakeReportingRunnerSource())
      const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
      assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)

      const result = await runBtrain(
        ["loop", "--repo", tmpDir, "--lane", "a", "--timeout", "20", "--max-rounds", "2"],
        tmpDir,
        { REVIEWER_ACTION: "noop" },
      )
      const output = `${result.stdout}\n${result.stderr}`
      assert.equal(result.code, 0, output)
      assert.match(output, /findings: the change looks consistent/, `the backup's findings must be surfaced\n${output}`)
      assert.match(output, /returned findings/, output)
      assert.doesNotMatch(output, /no-quota-signature/, output)
      assert.doesNotMatch(output, /failed without a provider outage/, output)

      const events = await readLaneEvents(tmpDir, "a")
      assert.deepEqual(events.filter((event) => event.type === "local-review-fallback"), [],
        `a reviewer that ran is no outage: ${output}`)
      assert.deepEqual(events.filter((event) => event.type === "reviewer-unavailable")
        .map((event) => event.details.agent), ["reviewer"], output)
      const lane = await readLane(tmpDir)
      assert.match(lane, /Status: needs-review/, lane)
      // The lane names the reviewer that reviewed, so its verdict is the
      // assigned peer's when it submits one.
      assert.match(lane, /Peer Reviewer: cursor/, lane)
    } finally {
      await rmDir(tmpDir)
    }
  })

  // The fallback stands, the assigned peer is still out, and the backup — a
  // backup it stays, because this roster gives Cursor no lab and the
  // reassignment refuses it — answers with findings and no verdict. A
  // reviewer ran, so the fallback is over.
  it("retires a standing fallback when a backup exits 0 without a verdict", async () => {
    const { tmpDir, baseSha, cursorBin } = await setupTwoReviewerRepo({ quota: true })
    try {
      const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
      assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)
      // Round one: both providers are out, so a fallback stands.
      await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      assert.equal((await readLaneEvents(tmpDir, "a")).filter((event) => event.type === "local-review-fallback").length, 1)

      // The observations expire while the activation is still inside its
      // window, so round two dispatches the backup again with the fallback
      // standing.
      await ageLaneEvents(tmpDir, 31, { types: ["reviewer-unavailable"] })
      await writeExecutable(cursorBin, fakeReportingRunnerSource())
      const result = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      const output = `${result.stdout}\n${result.stderr}`
      const events = await readLaneEvents(tmpDir, "a")
      assert.match(output, /findings: the change looks consistent/, output)
      const revoked = events.filter((event) => event.type === LOCAL_REVIEW_FALLBACK_REVOKED_EVENT)
      assert.equal(revoked.length, 1,
        `a backup that ran must retire the fallback: ${JSON.stringify(revoked)}\n${output}`)
      assert.equal(localReviewFallbackState(events, { laneId: "a" }), null)
      assert.equal(events.filter((event) => event.type === "local-review-fallback").length, 1,
        `a reviewer that ran must not be followed by a new activation: ${output}`)
    } finally {
      await rmDir(tmpDir)
    }
  })

  // The deployment that never wrote `[review].reviewer_order`: the assigned
  // Codex peer is out of usage and a Cursor reviewer from another lab is
  // configured and able to run. That is not an outage, and must not authorize
  // a PR step.
  it("does not activate the fallback on the assigned peer alone when a backup is configured", async () => {
    const { tmpDir, baseSha } = await setupTwoReviewerRepo({ quota: true, cursorLab: "xai", order: false })
    try {
      const handoff = await runBtrain([...needsReviewArgs(tmpDir, { base: baseSha }), "--no-dispatch"], tmpDir)
      assert.equal(handoff.code, 0, `${handoff.stdout}\n${handoff.stderr}`)
      const result = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      const output = `${result.stdout}\n${result.stderr}`

      const events = await readLaneEvents(tmpDir, "a")
      // Both reviewers were tried and both are out, so the fallback is
      // authorized by proof from both — never by the assigned peer alone.
      assert.deepEqual(events.filter((event) => event.type === "reviewer-unavailable")
        .map((event) => event.details.agent).sort(), ["cursor", "reviewer"], output)
      const activations = events.filter((event) => event.type === "local-review-fallback")
      assert.equal(activations.length, 1, output)
      assert.deepEqual([...activations[0].details.reviewers].sort(), ["cursor", "reviewer"], output)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("refuses the fallback in a repository that configures no backup reviewer", async () => {
    const { tmpDir } = await setupRepo()
    try {
      // `claude` is the only configured reviewer, and its provider is out.
      const codexEnvelope = await fs.readFile(path.join(SIGNAL_SAMPLES, "codex-usage-limit.txt"), "utf8")
      const codexBin = path.join(tmpDir, "bin", "codex")
      await writeExecutable(codexBin, fakeFailingRunnerSource({
        events: codexEnvelope, stderr: "reviewing src/feature.ts\n",
      }))
      await setRunnerConfig(tmpDir, [`"owner" = "notify"`, `"claude" = "${codexBin} exec"`])
      const result = await runBtrain([...needsReviewArgs(tmpDir), "--no-dispatch"], tmpDir)
      assert.equal(result.code, 0, result.stderr)
      const loop = await runBtrain(laneLoop(tmpDir), tmpDir, { REVIEWER_ACTION: "noop" })
      const output = `${loop.stdout}\n${loop.stderr}`

      const events = await readLaneEvents(tmpDir, "a")
      assert.deepEqual(events.filter((event) => event.type === "local-review-fallback"), [],
        `one provider out is not an outage without a backup: ${output}`)
      assert.match(output, /no-configured-backup/, output)
      assert.match(output, /reviewer_order/, output)
    } finally {
      await rmDir(tmpDir)
    }
  })

  it("keeps the npm scripts in step with the helper", async () => {
    // npm test unsets these with `env -u`; a var missing there fails the same
    // way for anyone running the full suite under a dispatch.
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json")
    const pkg = JSON.parse(await fs.readFile(pkgPath, "utf8"))
    for (const name of ["test", "test:e2e", "test:formal"]) {
      const script = pkg.scripts[name]
      assert.ok(script, `${name} script must exist`)
      // Derived from the helper, not pinned to one variable: adding a seventh
      // to both buildLoopRunnerEnv and LANE_SCOPE_KEYS while forgetting
      // package.json used to pass every guard while npm test broke under a
      // dispatch exactly as before.
      for (const key of laneScopeKeys()) {
        assert.match(
          script,
          new RegExp(`-u ${key}\\b`),
          `${name} must unset ${key} or the full suite fails under a dispatch`,
        )
      }
    }
  })
})
