// scripts/handoff-history-watcher.mjs is copied standalone into other repos, so
// it is exercised the way those repos run it: a child process started with
// --once (or watch mode) against synthetic handoff text in a temp folder. The
// child never inherits this process's environment, so a real HANDOFF_PATH or
// HANDOFF_WATCH_CONFIG_PATH on the machine cannot pull a real handoff file into
// the suite.
import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"

const WATCHER = fileURLToPath(new URL("../scripts/handoff-history-watcher.mjs", import.meta.url))

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "btrain-history-watcher-"))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return {
    root,
    historyPath: path.join(root, "history", "HANDOFF_HISTORY.md"),
    statePath: path.join(root, "state", "handoff-history-state.json"),
  }
}

// A lane in the format src/brain_train/core.mjs writes today: `Active Agent`
// and `Peer Reviewer`, with an older resolved handoff repeated further down so
// the parser has to take the first match of every field.
function currentFormat({ task, owner, reviewer, status = "needs-review", base = "main" }) {
  return [
    "## Current",
    "",
    `Task: ${task}`,
    `Active Agent: ${owner}`,
    `Peer Reviewer: ${reviewer}`,
    `Status: ${status}`,
    "Review Mode: manual",
    "Locked Files: src/brain_train/core.mjs",
    "Next Action: Review the lane.",
    `Base: ${base}`,
    "Last Updated: btrain 2026-12-23T00:00:00.000Z",
    "",
    "## History",
    "",
    "Task: an older task",
    "Active Agent: stale-owner",
    "Peer Reviewer: stale-reviewer",
    "Status: resolved",
    "Next Action: Nothing.",
    "Base: older-base",
    "",
  ].join("\n")
}

// The format older copies of the handoff file used.
function oldFormat({ task, owner, reviewer, status = "needs-review", base = "main" }) {
  return [
    "## Current",
    "",
    `Task: ${task}`,
    `Owner: ${owner}`,
    `Reviewer: ${reviewer}`,
    `Status: ${status}`,
    "Locked Files: src/brain_train/core.mjs",
    "Next Action: Review the lane.",
    `Base: ${base}`,
    "",
  ].join("\n")
}

async function writeLane(repoRoot, filename, content) {
  const collab = path.join(repoRoot, ".claude", "collab")
  await fs.mkdir(collab, { recursive: true })
  const lanePath = path.join(collab, filename)
  await fs.writeFile(lanePath, content, "utf8")
  return lanePath
}

function childEnv(space, watchPaths) {
  return {
    ...space.env,
    PATH: process.env.PATH ?? "",
    HANDOFF_HISTORY_PATH: space.historyPath,
    HANDOFF_HISTORY_STATE_PATH: space.statePath,
    HANDOFF_WATCH_PATHS: watchPaths.join(path.delimiter),
  }
}

function start(space, watchPaths, args = [], nodeArgs = []) {
  const child = spawn(process.execPath, [...nodeArgs, WATCHER, ...args], {
    cwd: space.root,
    env: childEnv(space, watchPaths),
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", chunk => {
    stdout += chunk
  })
  child.stderr.on("data", chunk => {
    stderr += chunk
  })
  let exited = false
  const exit = new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("close", code => {
      exited = true
      resolve(code)
    })
  })
  return {
    child,
    exit,
    get exited() {
      return exited
    },
    get output() {
      return stdout + stderr
    },
  }
}

async function runOnce(space, watchPaths) {
  const run = start(space, watchPaths, ["--once"])
  const code = await run.exit
  return { code, output: run.output }
}

const entryField = (block, label) => block.match(new RegExp(`^- ${label}: (.*)$`, "m"))?.[1] ?? ""

// Entries start with `## <timestamp>`; the snapshot each one embeds also holds
// `## Current`, so the split has to key on the timestamp.
async function historyEntries(space) {
  let text = ""
  try {
    text = await fs.readFile(space.historyPath, "utf8")
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error
    }
  }
  return text
    .split(/^## (?=\d{4}-\d{2}-\d{2}T)/m)
    .slice(1)
    .map(block => ({
      repo: entryField(block, "Repo"),
      repoRoot: entryField(block, "Repo Root"),
      handoff: entryField(block, "Handoff"),
      task: entryField(block, "Task"),
      owner: entryField(block, "Owner"),
      reviewer: entryField(block, "Reviewer"),
      status: entryField(block, "Status"),
      base: entryField(block, "Base"),
      block,
    }))
}

// Watch mode has no completion to await, so every watch assertion polls to a
// deadline instead of sleeping a guessed interval: the test passes as soon as
// the watcher reacts, and reports what it waited for when it never does.
async function waitFor(check, { label, timeoutMs = 15_000 }) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) {
      return value
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`)
    }
    await delay(50)
  }
}

// The watcher logs `Watching ...` only after every startup capture has run, so
// a test that waits for it knows the startup pass is finished and anything the
// history file still lacks came from a later event.
async function startWatching(space, watchPaths, nodeArgs) {
  const run = start(space, watchPaths, [], nodeArgs)
  try {
    await waitFor(
      () => {
        if (run.exited) {
          throw new Error(`Watcher exited before it started watching: ${run.output}`)
        }
        return run.output.includes("Watching") || null
      },
      { label: "the watcher to start watching" },
    )
  } catch (error) {
    run.child.kill("SIGKILL")
    throw error
  }
  return run
}

async function waitForLane(space, filename) {
  const entries = await waitFor(
    async () => {
      const found = await historyEntries(space)
      return found.some(entry => path.basename(entry.handoff) === filename) ? found : null
    },
    { label: `${filename} to be recorded` },
  )
  return entries.find(entry => path.basename(entry.handoff) === filename)
}

describe("handoff history watcher, --once", () => {
  it("records every review-ready lane in a repo folder", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-one")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    await writeLane(repoRoot, "HANDOFF_C.md", currentFormat({
      task: "Lane C work",
      owner: "codex",
      reviewer: "claude-reviewer",
      base: "feature/c",
    }))

    const { code, output } = await runOnce(space, [repoRoot])
    assert.equal(code, 0, output)

    const entries = await historyEntries(space)
    assert.equal(entries.length, 2, output)
    const byLane = new Map(entries.map(entry => [path.basename(entry.handoff), entry]))

    const laneA = byLane.get("HANDOFF_A.md")
    assert.ok(laneA, `no entry for lane A in ${[...byLane.keys()].join(", ")}`)
    assert.equal(laneA.task, "Lane A work")
    assert.equal(laneA.owner, "claude")
    assert.equal(laneA.reviewer, "codex-reviewer")
    assert.equal(laneA.status, "needs-review")
    assert.equal(laneA.base, "main")
    assert.equal(laneA.repo, "repo-one")
    assert.equal(laneA.repoRoot, repoRoot)

    const laneC = byLane.get("HANDOFF_C.md")
    assert.ok(laneC, `no entry for lane C in ${[...byLane.keys()].join(", ")}`)
    assert.equal(laneC.task, "Lane C work")
    assert.equal(laneC.owner, "codex")
    assert.equal(laneC.reviewer, "claude-reviewer")
    assert.equal(laneC.base, "feature/c")
    assert.equal(laneC.repoRoot, repoRoot)
  })

  // `handoff claim` with no free lane creates an overflow lane, whose file is
  // HANDOFF_OVERFLOW_<id>.md in the same .claude/collab folder (spec
  // 002-multi-lane-handoffs.md, src/brain_train/core.mjs). It is a lane like any
  // other until it is archived, so a review-ready one has to be recorded.
  it("records an overflow lane beside the configured lanes of a repo folder", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-overflow")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    await writeLane(repoRoot, "HANDOFF_OVERFLOW_B.md", currentFormat({
      task: "Overflow lane work",
      owner: "codex",
      reviewer: "claude-reviewer",
      base: "feature/overflow",
    }))

    const { code, output } = await runOnce(space, [repoRoot])
    assert.equal(code, 0, output)

    const entries = await historyEntries(space)
    assert.equal(entries.length, 2, output)

    const overflow = entries.find(
      entry => path.basename(entry.handoff) === "HANDOFF_OVERFLOW_B.md",
    )
    assert.ok(overflow, `no overflow entry in ${entries.map(entry => entry.handoff).join(", ")}`)
    assert.equal(overflow.task, "Overflow lane work")
    assert.equal(overflow.owner, "codex")
    assert.equal(overflow.reviewer, "claude-reviewer")
    assert.equal(overflow.base, "feature/overflow")
    assert.equal(overflow.repoRoot, repoRoot)
  })

  it("accepts an explicit path to an overflow lane handoff file", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-overflow-explicit")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    const overflowLane = await writeLane(repoRoot, "HANDOFF_OVERFLOW_C.md", currentFormat({
      task: "Overflow lane work",
      owner: "codex",
      reviewer: "claude-reviewer",
    }))

    const { code, output } = await runOnce(space, [overflowLane])
    assert.equal(code, 0, output)

    const entries = await historyEntries(space)
    assert.equal(entries.length, 1, output)
    assert.equal(entries[0].handoff, overflowLane)
    assert.equal(entries[0].task, "Overflow lane work")
    assert.equal(entries[0].repo, "repo-overflow-explicit")
    assert.equal(entries[0].repoRoot, repoRoot)
  })

  // The history file's own name looks like a lane. Recording it would add a copy
  // of the history to the history, again and again in watch mode.
  it("never records its own history file kept beside the lanes", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-history-inside")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    space.historyPath = path.join(repoRoot, ".claude", "collab", "HANDOFF_HISTORY.md")

    for (let pass = 0; pass < 3; pass += 1) {
      const { code, output } = await runOnce(space, [repoRoot])
      assert.equal(code, 0, output)
    }

    const recorded = (await historyEntries(space)).map(entry => path.basename(entry.handoff))
    assert.deepEqual(recorded, ["HANDOFF_A.md"])
  })

  it("never records its own history file when it is named directly", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-history-named")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    space.historyPath = path.join(repoRoot, ".claude", "collab", "HANDOFF_HISTORY.md")

    for (let pass = 0; pass < 3; pass += 1) {
      const { code, output } = await runOnce(space, [repoRoot, space.historyPath])
      assert.equal(code, 0, output)
    }

    const recorded = (await historyEntries(space)).map(entry => path.basename(entry.handoff))
    assert.deepEqual(recorded, ["HANDOFF_A.md"])
  })

  it("records a handoff that still uses the old Owner and Reviewer fields", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "legacy-repo")
    await writeLane(repoRoot, "HANDOFF.md", oldFormat({
      task: "Legacy lane",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))

    const { code, output } = await runOnce(space, [repoRoot])
    assert.equal(code, 0, output)

    const entries = await historyEntries(space)
    assert.equal(entries.length, 1, output)
    assert.equal(entries[0].task, "Legacy lane")
    assert.equal(entries[0].owner, "claude")
    assert.equal(entries[0].reviewer, "codex-reviewer")
  })

  // An empty current label means "nobody", not the next line and not the owner
  // of an older handoff further down the file, under either label name.
  for (const oldLabel of ["Active Agent", "Owner"]) {
    it(`leaves the owner unknown when the current one is empty and history has "${oldLabel}"`, async t => {
      const space = await workspace(t)
      const repoRoot = path.join(space.root, "repo-empty-owner")
      const content = currentFormat({ task: "Unowned work", owner: "", reviewer: "codex-reviewer", base: "" })
        .replace("Active Agent: stale-owner", `${oldLabel}: stale-owner`)
      await writeLane(repoRoot, "HANDOFF_A.md", content)

      const { code, output } = await runOnce(space, [repoRoot])
      assert.equal(code, 0, output)

      const entries = await historyEntries(space)
      assert.equal(entries.length, 1, output)
      assert.equal(entries[0].owner, "Unknown owner")
      assert.equal(entries[0].reviewer, "codex-reviewer")
      assert.equal(entries[0].base, "unknown")
    })
  }

  it("adds nothing on a second run when the files have not changed", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-two")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    await writeLane(repoRoot, "HANDOFF_B.md", currentFormat({
      task: "Lane B work",
      owner: "codex",
      reviewer: "claude-reviewer",
    }))

    const first = await runOnce(space, [repoRoot])
    assert.equal(first.code, 0, first.output)
    assert.equal((await historyEntries(space)).length, 2, first.output)

    const second = await runOnce(space, [repoRoot])
    assert.equal(second.code, 0, second.output)
    assert.equal((await historyEntries(space)).length, 2, second.output)
  })

  it("skips a lane that is not in needs-review", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-three")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Still working",
      owner: "claude",
      reviewer: "codex-reviewer",
      status: "in-progress",
    }))

    const { code, output } = await runOnce(space, [repoRoot])
    assert.equal(code, 0, output)
    assert.deepEqual(await historyEntries(space), [])
  })

  it("skips a lane whose reviewer is its owner", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-four")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Self review",
      owner: "claude",
      reviewer: "claude",
    }))

    const { code, output } = await runOnce(space, [repoRoot])
    assert.equal(code, 0, output)
    assert.deepEqual(await historyEntries(space), [])
  })

  it("accepts an explicit path to a lane C handoff file", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-five")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    const laneC = await writeLane(repoRoot, "HANDOFF_C.md", currentFormat({
      task: "Lane C work",
      owner: "codex",
      reviewer: "claude-reviewer",
    }))

    const { code, output } = await runOnce(space, [laneC])
    assert.equal(code, 0, output)

    const entries = await historyEntries(space)
    assert.equal(entries.length, 1, output)
    assert.equal(entries[0].handoff, laneC)
    assert.equal(entries[0].task, "Lane C work")
    assert.equal(entries[0].repo, "repo-five")
    assert.equal(entries[0].repoRoot, repoRoot)
  })

  it("warns past a missing target and still records the good one", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-six")
    const laneA = await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    const missingRepo = path.join(space.root, "not-a-repo")
    const missingLane = path.join(repoRoot, ".claude", "collab", "HANDOFF_Z.md")
    // A plain file handed in as a repo entry: joining .claude/collab onto it
    // fails with ENOTDIR rather than ENOENT.
    const notAFolder = path.join(space.root, "notes.txt")
    await fs.writeFile(notAFolder, "not a repo\n", "utf8")

    const { code, output } = await runOnce(space, [missingRepo, notAFolder, missingLane, repoRoot])
    assert.equal(code, 0, output)
    assert.match(output, /Skipping/)

    const entries = await historyEntries(space)
    assert.equal(entries.length, 1, output)
    assert.equal(entries[0].handoff, laneA)
  })

  // Lane text is data. A fence in it must not end the entry's own block, or the
  // rest of the text reads as history that nobody recorded.
  for (const [name, text, fence] of [
    ["text without a fence", "Notes: use `x` and ``y``.", "```"],
    ["a fence of three", "```\n## 2026-01-01T00:00:00.000Z\n- Task: forged\n```", "````"],
    ["a run of five", "`````\n## 2026-01-01T00:00:00.000Z\n`````", "``````"],
  ]) {
    it(`keeps ${name} inside its own entry`, async t => {
      const space = await workspace(t)
      const content = `${currentFormat({ task: "Lane A work", owner: "claude", reviewer: "codex-reviewer" })}\n${text}\n`
      await writeLane(path.join(space.root, "repo-fence"), "HANDOFF_A.md", content)

      const { code, output } = await runOnce(space, [path.join(space.root, "repo-fence")])
      assert.equal(code, 0, output)

      const history = await fs.readFile(space.historyPath, "utf8")
      const [head, ...rest] = history.split(`\n${fence}md\n`)
      assert.equal(rest.length, 1, history)
      assert.match(head, /- Base: main\n$/)
      assert.equal(rest[0], `${content.trimEnd()}\n${fence}\n`)
      assert.ok(!content.split("\n").some(line => line.startsWith(fence)), "no line of the text can close the block")
    })
  }

  it("leaves no temporary file when the state cannot be written", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-state")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({ task: "Lane A work", owner: "claude", reviewer: "codex-reviewer" }))
    // The state reads as absent, and the rename then finds a folder there.
    const preload = path.join(space.root, "preload.cjs")
    await fs.writeFile(preload, `
      const fs = require("node:fs/promises")
      const rename = fs.rename
      fs.rename = async (from, to) => {
        if (to === ${JSON.stringify(space.statePath)}) require("node:fs").mkdirSync(to)
        return rename(from, to)
      }
      require("node:module").syncBuiltinESMExports()
    `, "utf8")

    const run = start(space, [repoRoot], ["--once"], ["--require", preload])
    assert.equal(await run.exit, 0, run.output)
    assert.match(run.output, /Failed to capture handoff snapshot/)
    assert.deepEqual(await fs.readdir(path.dirname(space.statePath)), [path.basename(space.statePath)])
  })

  it("exits 1 when no target resolves to a handoff file", async t => {
    const space = await workspace(t)
    const { code, output } = await runOnce(space, [path.join(space.root, "nowhere")])
    assert.equal(code, 1, output)
    assert.match(output, /No handoff files found to watch\./)
  })

  it("exits 1 without HANDOFF_HISTORY_PATH", async t => {
    const space = await workspace(t)
    const child = spawn(process.execPath, [WATCHER, "--once"], {
      cwd: space.root,
      env: { PATH: process.env.PATH ?? "" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", chunk => {
      output += chunk
    })
    child.stderr.on("data", chunk => {
      output += chunk
    })
    const code = await new Promise(resolve => child.on("close", resolve))
    assert.equal(code, 1, output)
    assert.match(output, /HANDOFF_HISTORY_PATH is required\./)
  })
})

describe("handoff history watcher, watch mode", () => {
  it("records a lane file created after startup and exits 0 on SIGTERM", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-watch")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))

    const run = await startWatching(space, [repoRoot])
    try {
      await writeLane(repoRoot, "HANDOFF_D.md", currentFormat({
        task: "Lane D work",
        owner: "codex",
        reviewer: "claude-reviewer",
      }))

      const laneD = await waitForLane(space, "HANDOFF_D.md")
      assert.equal(laneD.task, "Lane D work")
      assert.equal(laneD.owner, "codex")
      assert.equal(laneD.reviewer, "claude-reviewer")
      assert.equal(laneD.repoRoot, repoRoot)

      run.child.kill("SIGTERM")
      assert.equal(await run.exit, 0, run.output)
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  // The saturated-pool case: the overflow lane does not exist when the watcher
  // starts, so it is only ever seen through a folder event.
  it("records an overflow lane file created after startup", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-watch-overflow")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))

    const run = await startWatching(space, [repoRoot])
    try {
      await writeLane(repoRoot, "HANDOFF_OVERFLOW_B.md", currentFormat({
        task: "Overflow lane work",
        owner: "codex",
        reviewer: "claude-reviewer",
      }))

      const overflow = await waitForLane(space, "HANDOFF_OVERFLOW_B.md")
      assert.equal(overflow.task, "Overflow lane work")
      assert.equal(overflow.owner, "codex")
      assert.equal(overflow.reviewer, "claude-reviewer")
      assert.equal(overflow.repoRoot, repoRoot)
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  it("records a lane that turns to needs-review while it watches", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-flip")
    const lane = { task: "Lane B work", owner: "claude", reviewer: "codex-reviewer" }
    await writeLane(repoRoot, "HANDOFF_B.md", currentFormat({ ...lane, status: "in-progress" }))

    const run = await startWatching(space, [repoRoot])
    try {
      assert.deepEqual(await historyEntries(space), [], run.output)

      await writeLane(repoRoot, "HANDOFF_B.md", currentFormat(lane))

      const laneB = await waitForLane(space, "HANDOFF_B.md")
      assert.equal(laneB.task, "Lane B work")
      assert.equal(laneB.owner, "claude")
      assert.equal(laneB.reviewer, "codex-reviewer")
      assert.equal(laneB.status, "needs-review")
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  // The write happens inside the watcher's own log call, so it always lands at
  // the moment the watcher says that it watches.
  it("records a lane that changes as the watcher starts", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-start-gap")
    const lane = { task: "Lane B work", owner: "claude", reviewer: "codex-reviewer" }
    const lanePath = await writeLane(repoRoot, "HANDOFF_B.md", currentFormat({ ...lane, status: "in-progress" }))
    const preload = path.join(space.root, "preload.cjs")
    await fs.writeFile(preload, `
      const { writeFileSync } = require("node:fs")
      const log = console.log
      console.log = line => {
        if (line.startsWith("Watching")) writeFileSync(${JSON.stringify(lanePath)}, ${JSON.stringify(currentFormat(lane))})
        log(line)
      }
    `, "utf8")

    const run = await startWatching(space, [repoRoot], ["--require", preload])
    try {
      assert.equal((await waitForLane(space, "HANDOFF_B.md")).status, "needs-review")
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  it("keeps watching after a capture fails", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-broken")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))

    const run = await startWatching(space, [repoRoot])
    try {
      // A lane path that cannot be read as a file at all: the capture throws
      // where a file being replaced would, and the watcher has to survive it.
      await fs.mkdir(path.join(repoRoot, ".claude", "collab", "HANDOFF_E.md"), { recursive: true })
      await waitFor(() => run.output.includes("Failed to capture handoff snapshot") || null, {
        label: "the failed capture to be logged",
      })

      await writeLane(repoRoot, "HANDOFF_F.md", currentFormat({
        task: "Lane F work",
        owner: "codex",
        reviewer: "claude-reviewer",
      }))

      const laneF = await waitForLane(space, "HANDOFF_F.md")
      assert.equal(laneF.task, "Lane F work")
      assert.ok(!run.exited, `watcher exited after a failed capture: ${run.output}`)
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  it("warns about a corrupt state file, records anyway and rewrites it", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-corrupt")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))
    await fs.mkdir(path.dirname(space.statePath), { recursive: true })
    await fs.writeFile(space.statePath, '{"entries": {"half', "utf8")

    const run = await startWatching(space, [repoRoot])
    try {
      const laneA = await waitForLane(space, "HANDOFF_A.md")
      assert.equal(laneA.task, "Lane A work")
      assert.match(run.output, /Ignoring unreadable handoff history state/)

      const state = JSON.parse(await fs.readFile(space.statePath, "utf8"))
      const keys = Object.keys(state.entries ?? {})
      assert.equal(keys.length, 1, JSON.stringify(state))
      assert.ok(keys[0].endsWith("HANDOFF_A.md"), keys[0])

      // No temp file is left behind by the rename the state write goes through.
      const stateDir = await fs.readdir(path.dirname(space.statePath))
      assert.deepEqual(stateDir, [path.basename(space.statePath)])
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  // The signal lands inside the debounce window, or before the folder event is
  // even delivered. Either way the handoff was on disk before the stop.
  it("records a lane written just before it is told to stop", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-stop")
    const lane = { task: "Lane B work", owner: "claude", reviewer: "codex-reviewer" }
    await writeLane(repoRoot, "HANDOFF_B.md", currentFormat({ ...lane, status: "in-progress" }))

    const run = await startWatching(space, [repoRoot])
    try {
      await writeLane(repoRoot, "HANDOFF_B.md", currentFormat(lane))
      await delay(50)
      run.child.kill("SIGTERM")
      assert.equal(await run.exit, 0, run.output)

      const entries = await historyEntries(space)
      assert.deepEqual(entries.map(entry => entry.task), ["Lane B work"], run.output)
    } finally {
      run.child.kill("SIGKILL")
    }
  })

  it("records the readable folders when another cannot be read at the stop", async t => {
    const space = await workspace(t)
    const [good, bad] = ["repo-good", "repo-bad"].map(name => path.join(space.root, name))
    const lane = { task: "Good work", owner: "claude", reviewer: "codex-reviewer" }
    await writeLane(good, "HANDOFF_A.md", currentFormat({ ...lane, status: "in-progress" }))
    const folder = path.dirname(await writeLane(bad, "HANDOFF_B.md", currentFormat({ ...lane, status: "in-progress" })))

    const run = await startWatching(space, [bad, good])
    try {
      // The first capture shows that both folders are watched now.
      await writeLane(bad, "HANDOFF_B.md", currentFormat({ ...lane, task: "Bad work" }))
      await waitForLane(space, "HANDOFF_B.md")
      await fs.chmod(folder, 0o000)
      await writeLane(good, "HANDOFF_A.md", currentFormat(lane))
      await delay(50)
      run.child.kill("SIGTERM")
      assert.equal(await run.exit, 0, run.output)
      assert.deepEqual((await historyEntries(space)).map(entry => entry.task), ["Bad work", "Good work"], run.output)
    } finally {
      await fs.chmod(folder, 0o755)
      run.child.kill("SIGKILL")
    }
  })

  // Rescans make up for what no folder event reports: a folder or a watch list
  // entry that appears later, and an event that was never delivered.
  describe("rescan", () => {
    const work = (name, extra = {}) => currentFormat({ task: `${name} work`, owner: "claude", reviewer: "codex-reviewer", ...extra })
    const tasks = async space => (await historyEntries(space)).map(entry => entry.task).sort()
    const recorded = (space, task, run) => waitFor(
      async () => (await tasks(space)).includes(task) || null,
      { label: `${task} to be recorded; output: ${run.output}` },
    )

    async function rescanSpace(t, ms = "100") {
      const space = await workspace(t)
      space.env = { HANDOFF_HISTORY_RESCAN_MS: ms }
      const good = path.join(space.root, "repo-good")
      await writeLane(good, "HANDOFF_A.md", work("A"))
      return { space, good }
    }

    async function watching(space, watchPaths, nodeArgs, body) {
      const run = await startWatching(space, watchPaths, nodeArgs)
      try {
        await body(run)
      } finally {
        run.child.kill("SIGKILL")
        await run.exit
      }
    }

    // Folder watches that never report an event.
    async function deafArgs(space) {
      const preload = path.join(space.root, "deaf.cjs")
      await fs.writeFile(preload, `
        require("node:fs/promises").watch = async function* () { await new Promise(() => {}) }
        require("node:module").syncBuiltinESMExports()
      `, "utf8")
      return ["--require", preload]
    }

    it("records a folder that appears after the start, and then watches it", async t => {
      const { space, good } = await rescanSpace(t)
      const late = path.join(space.root, "repo-late")
      await watching(space, [good, late], [], async run => {
        await writeLane(late, "HANDOFF_B.md", work("B"))
        await recorded(space, "B work", run)
        await writeLane(late, "HANDOFF_B.md", work("B again"))
        await recorded(space, "B again work", run)
        assert.ok(!run.exited)
        run.child.kill("SIGTERM")
        assert.equal(await run.exit, 0, run.output)
        assert.deepEqual(await tasks(space), ["A work", "B again work", "B work"])
      })
    })

    it("records a repo added to the watch list later, and drops one removed from it", async t => {
      const { space, good } = await rescanSpace(t)
      const [added, removed] = ["repo-added", "repo-removed"].map(name => path.join(space.root, name))
      await writeLane(added, "HANDOFF_B.md", work("B"))
      await writeLane(removed, "HANDOFF_C.md", work("C"))
      const list = path.join(space.root, "watch-paths.txt")
      space.env.HANDOFF_WATCH_CONFIG_PATH = list
      await fs.writeFile(list, `${removed}\n`)
      await watching(space, [good], [], async run => {
        await fs.writeFile(list, `# repos\n${added}\n`)
        await recorded(space, "B work", run)
        await writeLane(removed, "HANDOFF_C.md", work("C after the removal"))
        await writeLane(added, "HANDOFF_B.md", work("B last"))
        await recorded(space, "B last work", run)
        run.child.kill("SIGTERM")
        assert.equal(await run.exit, 0, run.output)
        assert.deepEqual(await tasks(space), ["A work", "B last work", "B work", "C work"])
      })
    })

    for (const [name, spoil] of [
      ["cannot be read", async list => { await fs.rm(list); await fs.mkdir(list) }],
      ["is missing for a while", list => fs.rm(list)],
    ]) {
      it(`keeps the present repos and warns once when the watch list ${name}`, async t => {
        const { space, good } = await rescanSpace(t)
        const listed = path.join(space.root, "repo-listed")
        await writeLane(listed, "HANDOFF_B.md", work("B"))
        const list = path.join(space.root, "watch-paths.txt")
        space.env.HANDOFF_WATCH_CONFIG_PATH = list
        await fs.writeFile(list, `${listed}\n`)
        await watching(space, [good], await deafArgs(space), async run => {
          await spoil(list)
          await waitFor(() => run.output.includes("Keeping the present repos") || null, { label: "the warning" })
          for (const step of ["one", "two", "three"]) {
            await writeLane(listed, "HANDOFF_B.md", work(step))
            await recorded(space, `${step} work`, run)
          }
          assert.equal(run.output.split("Keeping the present repos").length, 2, run.output)
        })
      })
    }

    it("records a change whose folder event was not delivered, and warns once about a missing folder", async t => {
      const { space, good } = await rescanSpace(t)
      const missing = path.join(space.root, "repo-missing")
      await watching(space, [good, missing], await deafArgs(space), async run => {
        // Each step is recorded by a rescan of its own.
        for (const step of ["one", "two", "three"]) {
          await writeLane(good, "HANDOFF_A.md", work(step))
          await recorded(space, `${step} work`, run)
        }
        assert.equal(run.output.split("Skipping missing handoff folder").length, 2, run.output)
        await writeLane(missing, "HANDOFF_B.md", work("B"))
        await recorded(space, "B work", run)
        await fs.rm(missing, { recursive: true })
        await waitFor(() => run.output.split("Skipping missing handoff folder").length === 3 || null, { label: "a second warning" })
      })
    })

    it("does not repeat an entry when a folder goes away and comes back", async t => {
      const { space, good } = await rescanSpace(t)
      const moving = path.join(space.root, "repo-moving")
      const away = path.join(space.root, "repo-away")
      await writeLane(moving, "HANDOFF_B.md", work("B"))
      await watching(space, [good, moving], [], async run => {
        for (let round = 1; round <= 2; round += 1) {
          await fs.rename(moving, away)
          await waitFor(() => run.output.split("Skipping missing handoff folder").length > round || null, { label: "the missing folder to be seen" })
          await fs.rename(away, moving)
          await writeLane(moving, "HANDOFF_C.md", work(`C${round}`))
          await recorded(space, `C${round} work`, run)
        }
        assert.ok(!run.exited, run.output)
        assert.deepEqual(await tasks(space), ["A work", "B work", "C1 work", "C2 work"])
      })
    })

    it("reads the lanes of a folder that another folder replaced", async t => {
      const { space, good } = await rescanSpace(t)
      const collab = path.join(good, ".claude", "collab")
      await watching(space, [good], [], async run => {
        await fs.rename(collab, path.join(good, "old-collab"))
        await writeLane(good, "HANDOFF_B.md", work("B"))
        await recorded(space, "B work", run)
        assert.ok(!run.exited, run.output)
      })
    })

    it("adds an entry once, and reports once, while the state cannot be written", async t => {
      const { space, good } = await rescanSpace(t)
      const preload = path.join(space.root, "no-state.cjs")
      await fs.writeFile(preload, `
        const fs = require("node:fs/promises")
        const rename = fs.rename
        fs.rename = async (from, to) => {
          if (to === ${JSON.stringify(space.statePath)}) throw new Error("no state write")
          return rename(from, to)
        }
        require("node:module").syncBuiltinESMExports()
      `, "utf8")
      const late = path.join(space.root, "repo-late")
      await watching(space, [good, late], ["--require", preload], async run => {
        for (const step of ["one", "two", "three"]) {
          await writeLane(late, "HANDOFF_B.md", work(step))
          await recorded(space, `${step} work`, run)
        }
        assert.equal((await tasks(space)).filter(task => task === "A work").length, 1, run.output)
        assert.equal(run.output.split("HANDOFF_A.md: Error: no state write").length, 2, run.output)
      })
    })

    it("uses the default time for a value that is not a whole number from 50 up", async t => {
      await Promise.all(["49", "100.5", "-100", "fast", "99999999999"].map(async value => {
        const { space, good } = await rescanSpace(t, value)
        await watching(space, [good], await deafArgs(space), async run => {
          await writeLane(good, "HANDOFF_A.md", work("later"))
          await delay(700)
          assert.deepEqual(await tasks(space), ["A work"], value)
          run.child.kill("SIGTERM")
          assert.equal(await run.exit, 0, run.output)
          assert.deepEqual(await tasks(space), ["A work", "later work"], value)
        })
      }))
    })

    it("--once starts no timer", async t => {
      const { space, good } = await rescanSpace(t)
      const { code, output } = await runOnce(space, [good])
      assert.equal(code, 0, output)
    })
  })

  it("exits 0 on SIGINT", async t => {
    const space = await workspace(t)
    const repoRoot = path.join(space.root, "repo-sigint")
    await writeLane(repoRoot, "HANDOFF_A.md", currentFormat({
      task: "Lane A work",
      owner: "claude",
      reviewer: "codex-reviewer",
    }))

    const run = await startWatching(space, [repoRoot])
    try {
      run.child.kill("SIGINT")
      assert.equal(await run.exit, 0, run.output)
    } finally {
      run.child.kill("SIGKILL")
    }
  })
})
