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
    PATH: process.env.PATH ?? "",
    HANDOFF_HISTORY_PATH: space.historyPath,
    HANDOFF_HISTORY_STATE_PATH: space.statePath,
    HANDOFF_WATCH_PATHS: watchPaths.join(path.delimiter),
  }
}

function start(space, watchPaths, args = []) {
  const child = spawn(process.execPath, [WATCHER, ...args], {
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
  const exit = new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("close", code => resolve(code))
  })
  return {
    child,
    exit,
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

    const run = start(space, [repoRoot])
    t.after(() => {
      run.child.kill("SIGKILL")
    })

    await waitFor(() => run.output.includes("Watching") || null, { label: "the watcher to start" })

    await writeLane(repoRoot, "HANDOFF_D.md", currentFormat({
      task: "Lane D work",
      owner: "codex",
      reviewer: "claude-reviewer",
    }))

    const entries = await waitFor(
      async () => {
        const found = await historyEntries(space)
        return found.some(entry => path.basename(entry.handoff) === "HANDOFF_D.md") ? found : null
      },
      { label: "lane D to be recorded" },
    )
    const laneD = entries.find(entry => path.basename(entry.handoff) === "HANDOFF_D.md")
    assert.equal(laneD.task, "Lane D work")
    assert.equal(laneD.owner, "codex")
    assert.equal(laneD.reviewer, "claude-reviewer")

    run.child.kill("SIGTERM")
    assert.equal(await run.exit, 0, run.output)
  })
})
